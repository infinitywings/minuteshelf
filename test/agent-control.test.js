// The recording-control channel: which request files the app carries out, refuses or ignores. Synthetic data folders and
// a stand-in recorder; tools/test-agent-control.mjs drives the native recorder through the real MCP server.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { ArchiveStore } = require('../server/archive-store');
const { SessionManager } = require('../server/archive-session');
const { defaults } = require('../server/archive-config');
const { createRecorderServer } = require('../server/index');
const { createContext, handle } = require('../mcp/minuteshelf-mcp.js');
const { writeAgentContract } = require('../tools/desktop-server');

const GRANTED = { screenRecording: 'granted', microphone: 'granted' };
const SOURCES = { windows: [{ id: 7, title: 'Zoom Meeting', app: 'zoom.us', bundleID: 'us.zoom.xos', widthPoints: 800, heightPoints: 600 }], displays: [{ id: 1, name: 'Display', widthPixels: 10, heightPixels: 10 }],
  microphones: [{ id: 'phone', name: 'Phone' }, { id: 'desk', name: 'Desk', default: true }] };
const WINDOW = { target: { kind: 'window', id: 7 }, microphone: true, systemAudio: true };

function fixture(t, { permissions = GRANTED, sources = SOURCES, freeBytes = 50e9 } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'minuteshelf-control-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new ArchiveStore(root), sessions = new SessionManager(store, defaults, '/nonexistent'), calls = [];
  let active = null;
  sessions.native = async args => { calls.push(args[0]); return args[0] === 'permissions' ? permissions : args[0] === 'list' ? sources : args[0] === 'preview' ? { jpeg: '' } : assert.fail(`unexpected ${args[0]}`); };
  // Everything of a start up to launching the recorder is real; then a live status stands for the recorder.
  const create = store.create.bind(store);
  store.create = (...args) => { const m = create(...args); active = m.id; sessions.binary = process.execPath; write(path.join(store.raw(m.id), 'capture-status.json'), { state: 'recording', pid: process.pid, updatedAt: new Date().toISOString() }); return m; };
  sessions.command = async (id, command, values) => { calls.push([id, command, values]); return { ok: true }; };
  sessions.stop = async (id, options) => {
    calls.push([id, 'stop', options]);
    write(path.join(store.raw(id), 'capture-status.json'), { state: 'recorded', pid: 1, endedBy: 'agent', endedByAgent: options.by.name });
    const m = store.manifest(id); m.status = 'recorded'; store.save(m); return { ...m, recordedSpans: { video: [[0, 4]] }, durationSeconds: 4 };
  };
  const runtime = createRecorderServer({ dataDir: root, store, sessions, config: defaults, token: 'control-test' }), { control } = runtime;
  control.freeBytes = () => freeBytes; control.log = message => assert.fail(message);
  control.ensure();
  const send = (kind, payload = {}, change = {}) => {
    const id = `c-${crypto.randomBytes(16).toString('hex')}`;
    const value = { schemaVersion: 1, id, kind, clientRequestId: 'r-1', agent: { name: 'claude-code', version: '1' }, createdAt: new Date().toISOString(), ttlSeconds: 60, payload, ...change };
    fs.writeFileSync(path.join(control.requests, `${id}.json`), JSON.stringify(value)); return id;
  };
  const result = id => { try { return JSON.parse(fs.readFileSync(path.join(control.results, `${id}.json`), 'utf8')); } catch { return null; } };
  const ask = async (...args) => { const id = send(...args); await control.tick(); return result(id); };
  return { root, store, sessions, runtime, control, calls, send, result, ask, waiting: () => fs.readdirSync(control.requests), activeId: () => active };
}
function write(file, value) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value)); }

test('a request runs once: it is claimed before it runs, and a copy of it afterwards does nothing', async t => {
  const f = fixture(t), id = f.send('sources'), file = path.join(f.control.requests, `${id}.json`), copy = fs.readFileSync(file);
  let during; const list = f.sessions.sources.bind(f.sessions);
  f.sessions.sources = async () => { during = { status: f.result(id).status, waiting: f.waiting() }; return list(); };
  await f.control.tick();
  assert.deepEqual(during, { status: 'running', waiting: [] }, 'accepted and consumed before the work starts');
  const first = f.result(id);
  assert.equal(first.status, 'done'); assert.deepEqual(first.result.windows, SOURCES.windows); assert.deepEqual(first.result.microphones.map(m => m.default), [false, true]);
  fs.writeFileSync(file, copy); await f.control.tick();
  assert.deepEqual(f.result(id), first, 'the first answer stands'); assert.deepEqual(f.waiting(), []);
  assert.equal(f.calls.filter(call => call === 'list').length, 1);
});

test('expired, future-dated and earlier requests are answered and never carried out', async t => {
  const f = fixture(t), at = ms => new Date(Date.now() + ms).toISOString();
  f.control.startedAt = Date.now() - 3600e3;
  const old = await f.ask('sources', {}, { createdAt: at(-61e3) }); assert.equal(old.status, 'expired'); assert.match(old.reasons[0], /within 60 seconds/);
  assert.equal((await f.ask('sources', {}, { createdAt: at(-6e3), ttlSeconds: 5 })).status, 'expired');
  assert.equal((await f.ask('sources', {}, { createdAt: at(30e3) })).status, 'rejected');
  // In time, but sent before this service started: by its own date, or by the file's.
  f.control.startedAt = Date.now() + 1000;
  assert.match((await f.ask('sources')).reasons[0], /before MinuteShelf was opened/);
  const forged = await f.ask('sources', {}, { createdAt: at(2000) }); assert.equal(forged.status, 'expired', 'a later date in the file does not help it');
  assert.deepEqual(f.calls, []); assert.deepEqual(f.waiting(), []);
});

test('a request left running by a service that ended is closed as failed, and an old window list is dropped', async t => {
  const f = fixture(t), interrupted = `c-${'a'.repeat(32)}`, listed = await f.ask('sources');
  write(path.join(f.control.results, `${interrupted}.json`), { schemaVersion: 1, id: interrupted, kind: 'start', status: 'running', reasons: [], result: null });
  f.control.closeInterrupted();
  assert.equal(f.result(interrupted).status, 'failed'); assert.match(f.result(interrupted).reasons[0], /closed before this request finished/);
  assert.equal(f.result(listed.id).result, null); assert.equal(f.result(listed.id).status, 'done');
});

test('malformed requests are refused with a reason; links and folders are never read', async t => {
  const f = fixture(t);
  for (const [change, reason] of [[{ schemaVersion: 2 }, /schema version/], [{ id: 'c-0' }, /does not match/], [{ kind: 'quit' }, /Unknown request kind/], [{ kind: 'constructor' }, /Unknown request kind/], [{ extra: 1 }, /Unknown field/],
    [{ agent: {} }, /agent name/], [{ agent: { name: 'a\nb' } }, /agent name/], [{ ttlSeconds: 61 }, /1 to 60/], [{ createdAt: 'now' }, /createdAt/], [{ payload: [] }, /no payload/], [{ payload: { all: true } }, /Unknown field in the payload/], [{ payload: { x: 'x'.repeat(65536) } }, /larger than 64 KB/]]) {
    const answer = await f.ask('sources', {}, change); assert.equal(answer.status, 'rejected', JSON.stringify(change).slice(0, 80)); assert.match(answer.reasons[0], reason);
  }
  const outside = path.join(f.root, 'outside.json'), id = f.send('sources'), file = path.join(f.control.requests, `${id}.json`);
  fs.renameSync(file, outside); fs.symlinkSync(outside, file);
  const folder = `c-${'b'.repeat(32)}`; fs.mkdirSync(path.join(f.control.requests, `${folder}.json`));
  await f.control.tick();
  for (const name of [id, folder]) { assert.equal(f.result(name).status, 'rejected'); assert.match(f.result(name).reasons[0], /not a regular file/); }
  assert.ok(fs.existsSync(outside)); assert.deepEqual(f.waiting(), []); assert.deepEqual(f.calls, []);
});

test('one request runs at a time; the next waits and can expire', async t => {
  const f = fixture(t); let release; const gate = new Promise(resolve => { release = resolve; });
  f.sessions.sources = async () => { await gate; return SOURCES; };
  const first = f.send('sources'); const running = f.control.tick(); await new Promise(resolve => setTimeout(resolve, 20));
  const second = f.send('sources'); await f.control.tick();
  assert.equal(f.result(first).status, 'running'); assert.equal(f.result(second), null);
  release(); await running; assert.equal(f.result(first).status, 'done');
  const now = f.control.now; f.control.now = () => now() + 61e3; await f.control.tick();
  assert.equal(f.result(second).status, 'expired');
});

test('results are kept a day, at most 500; the list of windows two minutes', async t => {
  const f = fixture(t), { id } = await f.ask('sources'), real = f.control.now;
  f.control.now = () => real() + 121e3; f.control.prune(); assert.equal(f.result(id).result, null, 'window titles do not stay on disk');
  for (let i = 0; i < 505; i++) { const file = path.join(f.control.results, `c-${String(i).padStart(32, '0')}.json`); fs.writeFileSync(file, '{}'); fs.utimesSync(file, new Date(real() - 600e3 - i * 1000), new Date(real() - 600e3 - i * 1000)); }
  f.control.prune(); assert.equal(fs.readdirSync(f.control.results).length, 500); assert.ok(f.result(id), 'the newest stay');
  f.control.now = () => real() + 25 * 3600e3; f.control.prune(); assert.deepEqual(fs.readdirSync(f.control.results), []);
});

test('the setting is on when missing, off when switched off or damaged, and off refuses every kind', async t => {
  const f = fixture(t); assert.deepEqual(f.control.readSetting(), { recording: true });
  f.control.writeSetting(false);
  for (const kind of ['sources', 'start', 'stop', 'bookmark']) { const answer = await f.ask(kind, {}); assert.equal(answer.status, 'rejected'); assert.match(answer.reasons[0], /Claude Code and Codex can start and stop recordings/); }
  assert.deepEqual(JSON.parse(fs.readFileSync(f.control.settingFile, 'utf8')), { schemaVersion: 1, recording: false });
  for (const damaged of ['{', '{"schemaVersion":2,"recording":true}', '{"schemaVersion":1,"recording":"yes"}']) { fs.writeFileSync(f.control.settingFile, damaged); assert.deepEqual(f.control.readSetting(), { recording: false }); }
  assert.throws(() => f.control.writeSetting('on'), /true or false/); assert.deepEqual(f.calls, []);
});

test('an agent start is attributed to the agent, takes the default microphone and never asks macOS for a permission', async t => {
  const f = fixture(t), answer = await f.ask('start', WINDOW);
  assert.equal(answer.status, 'done', answer.reasons[0]);
  assert.deepEqual(answer.result, { meetingId: f.activeId(), title: 'Untitled meeting', state: 'recording', target: { kind: 'window', title: 'Zoom Meeting', app: 'zoom.us' },
    microphone: { enabled: true, name: 'Desk', chosenBy: 'system-default' }, systemAudio: true, agentAccess: 'on' });
  const { selection } = f.store.manifest(f.activeId());
  assert.equal(selection.confirmedBy.kind, 'agent'); assert.equal(selection.confirmedBy.name, 'claude-code'); assert.ok(selection.confirmedBy.at); assert.equal(selection.userConfirmedAt, undefined);
  assert.deepEqual([...new Set(f.calls)], ['permissions', 'list', 'preview']);
  assert.match((await f.ask('start', WINDOW)).reasons[0], /already running/);
});

test('an agent start uses the prepared meeting\'s title and says when the agent cannot read the meeting', async t => {
  const f = fixture(t), prepared = f.runtime.upcoming.create({ title: 'Prepared title', startsAt: null, projectId: null, participants: [] }, null);
  f.runtime.upcoming.dismiss(f.runtime.upcoming.create({ title: 'Old', startsAt: null, projectId: null, participants: [] }, null, { id: `u-${'d'.repeat(32)}` }).id);
  assert.match((await f.ask('start', { ...WINDOW, upcomingId: `u-${'d'.repeat(32)}` })).reasons[0], /dismissed/);
  assert.match((await f.ask('start', { ...WINDOW, upcomingId: `u-${'e'.repeat(32)}` })).reasons[0], /not found/);
  write(path.join(f.root, 'settings', 'agent-access-default.json'), { schemaVersion: 1, read: false });
  const answer = await f.ask('start', { ...WINDOW, microphone: false, upcomingId: prepared.id });
  assert.equal(answer.result.title, 'Prepared title'); assert.deepEqual(answer.result.upcoming, { id: prepared.id, attached: true }); assert.deepEqual(answer.result.microphone, { enabled: false, name: null });
  assert.equal(answer.result.agentAccess, 'off'); assert.match(answer.reasons[0], /cannot read its transcript/);
});

test('an agent start is refused, before anything is recorded, for each thing that is missing', async t => {
  const cases = [[{ permissions: { ...GRANTED, screenRecording: 'not-granted' } }, WINDOW, /Screen & System Audio Recording permission/], [{ permissions: { ...GRANTED, microphone: 'denied' } }, WINDOW, /microphone access/],
    [{ freeBytes: 4 * 1024 ** 3 }, WINDOW, /4\.0 GB free/], [{}, { ...WINDOW, target: { kind: 'window', id: 1 } }, /not open or not on screen/], [{}, { ...WINDOW, target: { kind: 'app', id: 7 } }, /valid window or display/],
    [{}, { ...WINDOW, microphoneId: 'gone' }, /not connected/], [{ sources: { ...SOURCES, microphones: [] } }, WINDOW, /No microphone/], [{}, { target: WINDOW.target, systemAudio: true }, /microphone must be true or false/],
    [{}, { ...WINDOW, projectId: crypto.randomUUID() }, /No project/], [{}, { ...WINDOW, title: 'two\nlines' }, /one line/], [{}, { ...WINDOW, confirmed: true }, /Unknown field/], [{}, { ...WINDOW, agentRead: true }, /Unknown field/]];
  for (const [options, payload, reason] of cases) { const f = fixture(t, options), answer = await f.ask('start', payload); assert.equal(answer.status, 'rejected'); assert.match(answer.reasons[0], reason); assert.deepEqual(f.store.ids(), []); }
  // Quit while the preview is taken.
  const f = fixture(t), preview = f.sessions.preview.bind(f.sessions); f.sessions.preview = async input => { f.runtime.server.shuttingDown = true; return preview(input); };
  assert.match((await f.ask('start', WINDOW)).reasons[0], /quitting/); assert.deepEqual(f.store.ids(), []);
});

test('stop ends the one active recording for the agent and explains why no transcript was made', async t => {
  const f = fixture(t); assert.match((await f.ask('stop', {})).reasons[0], /No recording is running/);
  await f.ask('start', WINDOW); const id = f.activeId();
  assert.match((await f.ask('stop', { meetingId: 'another' })).reasons[0], /not being recorded/);
  assert.equal((await f.ask('bookmark', { text: ' Decision ' })).result.added, true); assert.deepEqual(f.calls.at(-1), [id, 'bookmark', { text: 'Decision', by: { kind: 'agent', name: 'claude-code' } }]);
  assert.match((await f.ask('bookmark', { text: 'x'.repeat(4001) })).reasons[0], /4,000/);
  const { result, status } = await f.ask('stop', {});
  assert.equal(status, 'done'); assert.deepEqual(f.calls.find(call => call[1] === 'stop')[2], { by: { kind: 'agent', name: 'claude-code' } });
  assert.deepEqual(result, { meetingId: id, status: 'recorded', durationSeconds: 4, coverageSeconds: { picture: 4 }, transcript: { started: false, reason: 'Open Settings → Analysis and choose providers.' } });
});

test('with access off, whoever started the recording: no bookmark, no transcript, and a stop that names nothing', async t => {
  const f = fixture(t); f.control.log = () => {};
  await f.ask('start', { ...WINDOW, title: 'Private title' }); const id = f.activeId(), access = path.join(f.store.dir(id), 'agent-access.json');
  const begun = []; f.control.analysis.begin = async () => { begun.push(1); return { id: 'run-1' }; };
  // Off, and unreadable, which counts as off. The same words for the right ID, another one and none.
  for (const content of ['{"schemaVersion":1,"read":false}', '{']) {
    fs.writeFileSync(access, content);
    const answers = []; for (const extra of [{}, { meetingId: id }, { meetingId: 'another' }]) answers.push(await f.ask('bookmark', { text: 'x', ...extra }));
    for (const answer of answers) { assert.equal(answer.status, 'rejected'); assert.equal(answer.result, null); assert.match(answer.reasons[0], /Agent access is off/); }
    assert.equal(new Set(answers.map(answer => answer.reasons[0])).size, 1); assert.doesNotMatch(JSON.stringify(answers), new RegExp(`${id}|Private`));
  }
  assert.equal(f.calls.some(call => call[1] === 'bookmark'), false);
  const stop = f.sessions.stop; f.sessions.stop = async () => { throw new Error(`ENOENT: ${f.store.dir(id)}`); };
  const failed = await f.ask('stop', {}); assert.equal(failed.status, 'failed'); assert.doesNotMatch(JSON.stringify(failed), new RegExp(id));
  f.sessions.stop = stop;
  const { status, result } = await f.ask('stop', {});
  assert.equal(status, 'done'); assert.deepEqual(Object.keys(result).sort(), ['agentAccess', 'status', 'transcript']); assert.equal(result.agentAccess, 'off');
  assert.equal(result.transcript.started, false); assert.match(result.transcript.reason, /Agent access is off/); assert.deepEqual(begun, []);
});

test('stop starts a transcript-only run only when the chosen speech provider is ready', async t => {
  const f = fixture(t), begun = [], manifest = { status: 'recorded' };
  let provider = 'local-qwen-ane', speech = { ready: false, reason: 'Install the model.' }, blocked = [], uploads = [];
  Object.assign(f.control.analysis, { settings: () => ({ tasks: { transcription: { provider } } }), speechStatus: () => speech,
    review: async (id, options) => { assert.deepEqual(options, { scope: 'transcript' }); return { blocked, uploads, audioSources: ['system'], reviewRevision: 'r1' }; }, begin: async (id, options) => { begun.push(options); return { id: 'run-1' }; } });
  const meeting = f.store.create({ window: SOURCES.windows[0] }, defaults.recording, 'x'); write(path.join(f.store.raw(meeting.id), 'capture-status.json'), { state: 'recorded', pid: 1 });
  const transcribe = () => f.control.transcribe(meeting.id, manifest);
  assert.deepEqual(await transcribe(), { started: false, reason: 'Install the model.' });
  provider = 'disabled'; assert.match((await transcribe()).reason, /off in Settings/); provider = 'imported-transcript'; assert.match((await transcribe()).reason, /imports/);
  provider = 'stt-api'; speech = null; blocked = [{ message: 'No credential is saved.' }]; assert.equal((await transcribe()).reason, 'No credential is saved.');
  blocked = [];
  // Its audio would leave this Mac: only the operator, who sees the upload plan, can start that.
  uploads = [{ task: 'transcription', provider: 'stt-api' }]; assert.match((await transcribe()).reason, /would be uploaded.*operator can start the transcript in MinuteShelf/);
  uploads = []; const access = path.join(f.store.dir(meeting.id), 'agent-access.json');
  write(access, { schemaVersion: 1, read: false }); assert.match((await transcribe()).reason, /Agent access is off/); fs.unlinkSync(access);
  assert.deepEqual(begun, []);
  // The page prepares playback of a recording just saved: the transcript waits for it.
  let jobs = 2; f.control.exports.active = () => jobs-- > 0 ? [{}] : [];
  assert.deepEqual(await transcribe(), { started: true, runId: 'run-1' }); assert.deepEqual(begun, [{ scope: 'transcript', reviewRevision: 'r1' }]);
  assert.match((await f.control.transcribe(meeting.id, { status: 'finalizing' })).reason, /still being saved/);
});

test('a command\'s values cannot replace the command', async t => {
  const f = fixture(t), sessions = new SessionManager(f.store, defaults, '/nonexistent'), { id } = f.store.create({ window: SOURCES.windows[0] }, defaults.recording, 'x'), control = path.join(f.store.raw(id), 'control');
  for (const name of ['inbox', 'results']) fs.mkdirSync(path.join(control, name), { recursive: true });
  const done = sessions.command(id, 'bookmark', { command: 'stop', text: 'x' }), [name] = fs.readdirSync(path.join(control, 'inbox'));
  assert.equal(JSON.parse(fs.readFileSync(path.join(control, 'inbox', name), 'utf8')).command, 'bookmark');
  write(path.join(control, 'results', name), { ok: true }); await done;
});

test('the MCP tools say what is wrong when the app is closed, too old or the client has no name, and send nothing', async t => {
  const f = fixture(t), context = createContext(f.root), call = async (name, client = { name: 'claude-code' }) => { context.client = client; const reply = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: {} } }, context); return { error: reply.result.isError, text: reply.result.content.map(c => c.text).join('\n') }; };
  write(path.join(f.root, 'agent-contract.json'), { schemaVersion: 1, appVersion: '0.4.1', dataDirectory: f.root });
  assert.match((await call('stop_recording')).text, /newer MinuteShelf/);
  writeAgentContract(f.root);
  assert.match((await call('stop_recording')).text, /not running.*open MinuteShelf, then retry/);
  assert.match((await call('stop_recording', { version: '1' })).text, /clientInfo\.name/);
  assert.equal((await call('recording_status', null)).error, false, 'reading the status needs no name');
  assert.deepEqual(f.waiting(), []);
});

test('a request the app has not answered comes back as pending, and recording_status then has its outcome', async t => {
  const f = fixture(t), context = Object.assign(createContext(f.root), { client: { name: 'claude-code' }, controlWaitMs: 400 });
  const call = async (name, args = {}) => JSON.parse((await handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, context)).result.content.at(-1).text);
  writeAgentContract(f.root);
  const ps = require('node:child_process').spawnSync('/bin/ps', ['-o', 'lstart=', '-p', String(process.pid)], { encoding: 'utf8' });
  write(path.join(f.root, 'server.lock'), { pid: process.pid, startedAt: new Date(ps.stdout.trim()).toISOString() });
  const pending = await call('start_recording', { target_kind: 'window', target_id: 7, title: 'Weekly' });
  assert.equal(pending.status, 'pending'); assert.match(pending.message, /recording_status/); assert.equal((await call('recording_status')).lastRequest.status, 'waiting');
  await f.control.tick();
  const status = await call('recording_status'); assert.equal(status.active, true); assert.equal(status.title, 'Weekly'); assert.deepEqual({ id: status.lastRequest.requestId, status: status.lastRequest.status }, { id: pending.requestId, status: 'done' });
  // The same words as on the page, from the same file.
  write(path.join(f.store.raw(f.activeId()), 'capture-status.json'), { state: 'recording', pid: process.pid, updatedAt: new Date().toISOString(), videoAvailable: false, micEnabled: true, freeBytes: 1e9, audioSources: { system: { state: 'stalled', troubleSeconds: 12, lastWriteAgeSeconds: 12 } } });
  assert.equal((await call('recording_status')).warning, 'Low storage: 1.0 GB free. Recording stops on its own when less than 100 MB is free. · Picture missing · System audio: no audio for 12 s');
  // The name is self-declared: another session with the same one does not get this session's requests.
  const twin = Object.assign(createContext(f.root), { client: { name: 'claude-code' } });
  assert.equal(JSON.parse((await handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'recording_status', arguments: {} } }, twin)).result.content.at(-1).text).lastRequest, undefined);
  // Once access is off, every client, also the one that started it, learns only that a recording runs.
  write(path.join(f.store.dir(f.activeId()), 'agent-access.json'), { schemaVersion: 1, read: false });
  for (const name of ['claude-code', 'codex']) {
    context.client = { name }; const off = await call('recording_status');
    assert.deepEqual(Object.keys(off).sort(), ['active', 'agentAccess', 'appRunning', 'elapsedSeconds', 'lastRequest', 'message', 'state', 'warning']); assert.equal(off.active, true); assert.equal(off.agentAccess, 'off');
    assert.deepEqual(off.lastRequest, { requestId: pending.requestId, kind: 'start', status: 'done' }); assert.doesNotMatch(JSON.stringify(off), new RegExp(`Weekly|Zoom|${f.activeId()}`));
  }
  // Asking by ID does not tell whether that meeting is the one being recorded.
  const other = f.store.create({ window: SOURCES.windows[0] }, defaults.recording, 'Other'); f.store.save({ ...other, status: 'recorded' });
  write(path.join(f.store.dir(other.id), 'agent-access.json'), { schemaVersion: 1, read: false });
  assert.deepEqual(await call('recording_status', { meeting_id: f.activeId() }), await call('recording_status', { meeting_id: other.id }));
});
