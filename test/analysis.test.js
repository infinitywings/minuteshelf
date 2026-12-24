const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { Readable } = require('node:stream');
const { ArchiveStore } = require('../server/archive-store');
const { ProjectStore } = require('../server/project-store');
const { MeetingArtifacts } = require('../server/meeting-artifacts');
const { defaults } = require('../server/archive-config');
const { AnalysisManager, normalizeSummary, transcriptSegments, parseObject } = require('../server/analysis-manager');
const { validateSettings, authorize, remote, revision } = require('../server/analysis-settings');

const disabled = { provider: 'disabled', endpoint: '', model: '', authentication: 'none' };
function preferences() { return { schemaVersion: 1, networkPolicy: 'selected-remote-allowed', uploads: { audio: false, images: false, transcriptsAndNotes: true, contextDocuments: false },
  manualAnalysisStart: true, pauseDuringRecording: true, automaticFallback: false,
  tasks: { transcription: { ...disabled, provider: 'imported-transcript' }, vision: { ...disabled }, summary: { provider: 'anthropic-api', endpoint: 'https://api.anthropic.com/v1', model: 'test-model', authentication: 'api-key' } } }; }
function response(text = 'The team agreed to test.') { return { text: JSON.stringify({ overview: [{ text, evidence_refs: ['t000001'] }], decisions: [{ text, evidence_refs: ['t000001'] }], actionItems: [], topics: [], openQuestions: [], uncertainties: [] }), provider: 'anthropic-api', model: 'test-model', usage: {} }; }
const transcript = JSON.stringify([{ source: 'system', startMs: 1000, endMs: 3000, text: '我们决定 test this app.' }]);
function fixture(t, overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'meeting-analysis-test-')); const store = new ArchiveStore(root); const projects = new ProjectStore(root, store); const artifacts = new MeetingArtifacts(store, projects);
  const meeting = store.create({ window: { id: 1, app: 'Fixture', title: 'Fixture' }, microphone: false, systemAudio: true }, defaults.recording, 'Synthetic analysis'); meeting.status = 'failed'; store.save(meeting);
  const original = path.join(store.raw(meeting.id), 'untouched-original.bin'); fs.writeFileSync(original, 'original media sentinel');
  let currentSettings = validateSettings(preferences()); const calls = { prepare: 0, generate: 0 };
  const dependencies = { loadSettings: () => currentSettings, exportPlan: () => ({ durationSeconds: 10, audioSources: ['system'], audio: [], video: [] }),
    readCredential: async config => config.config.authentication === 'api-key' ? 'synthetic-private-credential' : undefined,
    prepareMedia: async () => { calls.prepare++; return { audio: [], frames: [], uncertainties: [] }; },
    generate: async () => { calls.generate++; return response(); }, ...overrides };
  const manager = new AnalysisManager({ store, artifacts, dataDirectory: root, exports: { active: () => [] }, dependencies });
  t.after(async () => { await manager.shutdown(); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, store, artifacts, meeting, manager, calls, original, getSettings: () => currentSettings, setSettings: input => { currentSettings = validateSettings(input); } };
}
function start(f, options = {}) { const preview = f.manager.preview(f.meeting.id, options); return f.manager.start(f.meeting.id, { settingsRevision: preview.settingsRevision, transcript, ...options }); }
async function idle(manager) {
  for (let i = 0; i < 1000; i++) { if (!manager.worker && !manager.queue.length) return; await new Promise(resolve => setTimeout(resolve, 1)); }
  throw new Error('Synthetic analysis did not finish.');
}
test('settings strip credential-like extras and preserve auth isolation and loopback policy', () => {
  const input = preferences(); input.key = 'secret'; input.tasks.summary.apiKey = 'secret';
  const value = validateSettings(input); assert.equal(JSON.stringify(value).includes('secret'), false);
  const api = { provider: 'stt-api', endpoint: 'http://127.20.30.40:8000/v1', model: 'dedicated-stt', authentication: 'none' };
  input.tasks.transcription = api; assert.equal(validateSettings(input).tasks.transcription.authentication, 'none'); assert.equal(remote(api), false);
  assert.equal(remote({ provider: 'chatgpt-plan', endpoint: '' }), true); assert.equal(remote({ provider: 'claude-agent-sdk', endpoint: '' }), true);
  assert.throws(() => validateSettings({ ...input, tasks: { ...input.tasks, summary: { ...input.tasks.summary, authentication: 'claude-code-oauth-token' } } }), /authentication/);
  assert.throws(() => validateSettings({ ...input, tasks: { ...input.tasks, summary: { ...input.tasks.summary, endpoint: 'https://api.example/v1?key=secret' } } }));
});
test('scope authorization requires both selected-remote policy and each data category', () => {
  const settings = validateSettings(preferences()), config = settings.tasks.summary;
  authorize(config, settings, ['transcriptsAndNotes']); assert.throws(() => authorize(config, settings, ['images']), /images/);
  assert.throws(() => authorize(config, { ...settings, networkPolicy: 'local-only' }, ['transcriptsAndNotes']), /remote providers/);
  authorize({ provider: 'local-service', endpoint: 'http://127.0.0.1:11434' }, { ...settings, networkPolicy: 'local-only' }, ['images', 'audio']);
});
test('imported mixed-language transcript reaches evidence-linked summary without changing raw media', async t => {
  const f = fixture(t); f.store.notes(f.meeting.id, 'User note, not a quotation.'); const job = start(f); await idle(f.manager);
  const result = f.manager.result(f.meeting.id, job.id); assert.equal(result.job.status, 'ready'); assert.equal(result.transcript[0].text, '我们决定 test this app.');
  assert.equal(result.transcript[0].startMs, 1000); assert.deepEqual(result.summary.overview[0].evidence_refs, ['t000001']); assert.equal(result.transcript[0].speaker, null);
  assert.equal(result.evidence.find(e => e.id === 'n000001').kind, 'user-note'); assert.equal(fs.readFileSync(f.original, 'utf8'), 'original media sentinel');
  const output = path.join(f.store.dir(f.meeting.id), 'outputs', job.id); assert.match(fs.readFileSync(path.join(output, 'summary.md'), 'utf8'), /\[t000001\]/);
  for (const name of fs.readdirSync(output)) if (/\.json$/.test(name)) assert.equal(fs.readFileSync(path.join(output, name), 'utf8').includes('synthetic-private-credential'), false);
});
test('local-only or stale preview cannot enqueue a remote job', async t => {
  const f = fixture(t); const input = preferences(); input.networkPolicy = 'local-only'; f.setSettings(input);
  assert.throws(() => f.manager.preview(f.meeting.id), /remote providers/); assert.equal(f.calls.prepare, 0); assert.equal(f.calls.generate, 0);
  f.setSettings(preferences()); const preview = f.manager.preview(f.meeting.id); const next = preferences(); next.tasks.summary.model = 'changed-model'; f.setSettings(next);
  assert.throws(() => f.manager.start(f.meeting.id, { settingsRevision: preview.settingsRevision, transcript }), /settings changed/); assert.equal(f.manager.queue.length, 0);
});
test('settings changing between preview and enqueue cannot bypass the reviewed revision', t => {
  const f = fixture(t), before = f.getSettings(); const after = structuredClone(before); after.tasks.summary.model = 'unexpected-model';
  const reviewed = revision(before); let calls = 0;
  f.manager.dependencies.loadSettings = () => ++calls === 1 ? before : after;
  assert.throws(() => f.manager.start(f.meeting.id, { settingsRevision: reviewed, transcript }), /settings changed/i);
  assert.equal(f.manager.queue.length, 0);
});
test('context upload permission is checked separately, and excluded context remains local', async t => {
  let sent; const f = fixture(t, { generate: async options => { sent = options.prompt; return response(); } });
  await f.artifacts.importDocument(f.meeting.id, 'background.txt', Readable.from([Buffer.from('private background')]), 18);
  assert.throws(() => f.manager.preview(f.meeting.id), /context documents/);
  const job = start(f, { includeContext: false }); await idle(f.manager); assert.equal(f.manager.result(f.meeting.id, job.id).job.status, 'ready'); assert.equal(sent.includes('private background'), false);
});
test('the review names every kind of content each remote provider receives', async t => {
  const packs = require('../server/context-pack');
  let sent; const f = fixture(t, { generate: async options => { if (!options.images?.length) sent = options.prompt; return options.images?.length ? { text: JSON.stringify({ title: 'Slide', contentType: 'slide', visibleFacts: ['SCREEN-FACT'], uncertainties: [] }), provider: 'local-service', model: 'v' } : response(); },
    prepareMedia: async ({ runDirectory }) => { fs.mkdirSync(runDirectory, { recursive: true }); fs.writeFileSync(path.join(runDirectory, 'frame.png'), 'synthetic image'); return { audio: [], frames: [{ path: 'frame.png', startMs: 1000, endMs: 2000, sourceMs: 1000 }], uncertainties: [] }; } });
  const input = preferences(); input.uploads.contextDocuments = true;
  input.tasks.vision = { provider: 'local-service', endpoint: 'http://127.0.0.1:11434', model: 'local-vision', authentication: 'none' }; f.setSettings(input);
  f.store.notes(f.meeting.id, 'NOTE-TEXT');
  await f.artifacts.importDocument(f.meeting.id, 'background.txt', Readable.from([Buffer.from('DOCUMENT-TEXT')]), 13);
  await f.artifacts.importDocument(f.meeting.id, 'slides.key', Readable.from([Buffer.from('binary')]), 6);
  packs.writePack(f.store.dir(f.meeting.id), packs.makePack(packs.parseContent({ brief: 'BRIEF-TEXT', sources: [{ title: 'SOURCE-TITLE', url: 'https://example.com/source' }] }).value, { by: 'agent', agent: 'codex' }));
  const preview = f.manager.preview(f.meeting.id);
  const summary = preview.uploads.find(u => u.task === 'summary');
  assert.deepEqual(summary.content, ['transcriptsAndNotes', 'contextDocuments'], 'the existing field is unchanged');
  assert.deepEqual(summary.inputs.map(i => i.kind), ['transcript', 'notes', 'screenDescriptions', 'brief', 'sourceLinks', 'documents']);
  assert.equal(summary.inputs.find(i => i.kind === 'screenDescriptions').producedBy, 'local');
  assert.deepEqual(summary.inputs.find(i => i.kind === 'brief').preparedBy, { by: 'agent', agent: 'codex' });
  assert.equal(summary.inputs.find(i => i.kind === 'sourceLinks').count, 1);
  assert.deepEqual(summary.inputs.find(i => i.kind === 'documents').documents.map(d => [d.name, d.textSent]), [['background.txt', true], ['slides.key', false]]);
  assert.equal(preview.uploads.some(u => u.task === 'vision'), false, 'local vision uploads nothing');
  assert.equal(preview.reviewRevision, preview.settingsRevision);
  // What the review lists is what the summary request carries.
  start(f); await idle(f.manager);
  for (const sentinel of ['NOTE-TEXT', 'SCREEN-FACT', 'BRIEF-TEXT', 'SOURCE-TITLE', 'https://example.com/source', 'DOCUMENT-TEXT']) assert.match(sent, new RegExp(sentinel));
});
test('a confirmation covers the content it reviewed: changed context, documents or notes need a new review', async t => {
  const packs = require('../server/context-pack');
  const f = fixture(t), input = preferences(); input.uploads.contextDocuments = true; f.setSettings(input);
  const confirm = (preview, field = 'settingsRevision') => f.manager.start(f.meeting.id, { [field]: preview[field], transcript });
  const changes = [
    () => packs.writePack(f.store.dir(f.meeting.id), packs.makePack(packs.parseContent({ brief: 'Added by an agent while the review was open.' }).value, { by: 'agent', agent: 'codex' })),
    () => packs.writePack(f.store.dir(f.meeting.id), packs.makePack(packs.parseContent({ brief: 'Replaced by an agent.' }).value, { by: 'agent', agent: 'codex' })),
    () => f.artifacts.importDocument(f.meeting.id, 'late.txt', Readable.from([Buffer.from('late')]), 4),
    () => f.store.notes(f.meeting.id, 'Edited notes')];
  for (const change of changes) {
    const reviewed = f.manager.preview(f.meeting.id);
    await change();
    assert.throws(() => confirm(reviewed), /Meeting content changed\. Review what will be sent again\./);
    assert.throws(() => confirm(reviewed, 'reviewRevision'), /Meeting content changed/);
    assert.equal(f.manager.queue.length, 0);
  }
  const fresh = f.manager.preview(f.meeting.id);
  assert.equal(confirm(fresh, 'reviewRevision').status, 'queued');
});
test('failed analysis retries reuse completed stages while retaining raw response for review', async t => {
  let attempts = 0; const f = fixture(t, { generate: async () => { attempts++; return attempts === 1 ? { text: 'invalid synthetic model JSON', provider: 'test', model: 'test-model' } : response(); } });
  const first = start(f); await idle(f.manager); assert.equal(f.manager.jobs(f.meeting.id)[0].status, 'failed'); assert.equal(f.calls.prepare, 1);
  const directory = path.join(f.store.dir(f.meeting.id), 'outputs', first.id); assert.ok(fs.existsSync(path.join(directory, 'summary-part-0-raw.json')));
  const second = start(f, { retryRunId: first.id }); assert.equal(second.id, first.id); await idle(f.manager);
  assert.equal(f.manager.result(f.meeting.id, first.id).job.status, 'ready'); assert.equal(f.calls.prepare, 1); assert.equal(attempts, 2);
});
test('retry after a visual connection failure preserves local transcription and skips ASR', async t => {
  let prepares = 0, transcribes = 0, visuals = 0;
  const f = fixture(t, {
    prepareMedia: async ({ runDirectory }) => {
      prepares++; fs.mkdirSync(runDirectory,{recursive:true}); fs.writeFileSync(path.join(runDirectory,'frame.png'),'synthetic image');
      return { audio:[{path:'audio.wav',source:'system'}], frames:[{path:'frame.png',startMs:1000,endMs:3000,sourceMs:1000}], uncertainties:[] };
    },
    transcribeLocal: async () => { transcribes++; return {segments:JSON.parse(transcript),uncertainties:[]}; },
    generate: async ({config}) => {
      if(config.task==='vision') { if(++visuals===1) throw new Error('Synthetic connection rejected'); return {text:JSON.stringify({title:'Fixture',contentType:'slide',visibleFacts:['Synthetic label'],uncertainties:[]}),provider:'chatgpt-plan',model:'test-model'}; }
      return response();
    }
  });
  const settings=preferences();settings.uploads.images=true;
  settings.tasks.transcription={provider:'local-qwen',model:'synthetic-stt',endpoint:'',authentication:'none'};
  settings.tasks.vision={provider:'chatgpt-plan',model:'test-model',endpoint:'',authentication:'subscription-oauth-token'};f.setSettings(settings);
  const first=start(f);await idle(f.manager);
  assert.equal(first.status,'failed');assert.equal(first.stage,'visual');assert(first.completedStages.includes('transcript'));
  const file=path.join(f.store.dir(f.meeting.id),'outputs',first.id,'transcript.jsonl'),before=fs.readFileSync(file);
  start(f,{retryRunId:first.id});await idle(f.manager);
  assert.equal(f.manager.result(f.meeting.id,first.id).job.status,'ready');assert.equal(transcribes,1);assert.equal(prepares,1);
  assert.deepEqual(fs.readFileSync(file),before);assert.equal(fs.readFileSync(f.original,'utf8'),'original media sentinel');
});
test('the context pack glossary reaches the Neural Engine transcriber as ordered terms and is part of the run fingerprint', async t => {
  const seen = [];
  const f = fixture(t, {
    prepareMedia: async () => ({ audio: [{ path: 'audio.wav', source: 'system' }], frames: [], uncertainties: [] }),
    transcribeLocal: async ({ glossary }) => { seen.push(glossary); return { segments: JSON.parse(transcript), uncertainties: [] }; }
  });
  const settings = preferences(); settings.networkPolicy = 'local-only'; settings.tasks.summary = { ...disabled };
  settings.tasks.transcription = { provider: 'local-qwen-ane', model: 'raymondchins/qwen3-asr-1.7b-coreml-ane', endpoint: '', authentication: 'none' }; f.setSettings(settings);
  const pack = path.join(f.store.dir(f.meeting.id), 'context', 'pack.json'); fs.mkdirSync(path.dirname(pack), { recursive: true });
  const write = glossary => fs.writeFileSync(pack, JSON.stringify({ schemaVersion: 1, glossary, brief: 'Never sent to the transcriber.', sources: [], origin: { by: 'operator', agent: null, proposalId: null, upcomingId: null }, updatedAt: '2026-12-05T00:00:00Z' }));
  write([{ term: 'Kalman filter', aliases: ['common filter'], kind: 'term', weight: 2 }, { term: 'PyTorch', aliases: ['gecko'], kind: 'acronym', weight: 5 },
    { term: 'Lyapunov', aliases: [], kind: 'person', weight: 2 }]);
  const first = start(f); await idle(f.manager);
  assert.equal(f.manager.result(f.meeting.id, first.id).job.status, 'ready');
  assert.deepEqual(seen, [['PyTorch', 'Kalman filter', 'Lyapunov']], 'terms only, highest weight first, ties in list order');
  const inputs = JSON.parse(fs.readFileSync(path.join(f.store.dir(f.meeting.id), 'outputs', first.id, 'inputs.json'), 'utf8'));
  assert.deepEqual(inputs.glossary, ['PyTorch', 'Kalman filter', 'Lyapunov'], 'the run records which terms were sent');
  write([{ term: 'PyTorch', aliases: [], kind: 'acronym', weight: 5 }]);
  assert.throws(() => start(f, { retryRunId: first.id }), /changed/, 'an edited glossary cannot reuse the old transcript');
  const second = start(f); await idle(f.manager);
  assert.notEqual(second.fingerprint, first.fingerprint); assert.deepEqual(seen[1], ['PyTorch']);
  fs.rmSync(pack); const third = start(f); await idle(f.manager);
  assert.deepEqual(seen[2], []); assert.equal('glossary' in JSON.parse(fs.readFileSync(path.join(f.store.dir(f.meeting.id), 'outputs', third.id, 'inputs.json'), 'utf8')), false, 'no pack, no glossary field');
  // A pack the Files tab reports as invalid is not used in part: one invalid term, and no term reaches the transcriber.
  write([{ term: 'PyTorch', aliases: [], kind: 'acronym', weight: 5 }, { term: 'line\nbreak', aliases: [], kind: 'term', weight: 5 }]);
  assert.equal(f.manager.pack(f.meeting.id).error, 'The context pack file is invalid: glossary[1].term must be one line without control characters.');
  const invalid = start(f); await idle(f.manager);
  assert.deepEqual(seen[3], [], 'an invalid pack gives no glossary');
  assert.ok(f.manager.result(f.meeting.id, invalid.id).job.warnings.some(w => /context pack could not be read.*no glossary was used/.test(w)), 'and the run says so');
  settings.tasks.transcription = { provider: 'local-qwen', model: 'synthetic-stt', endpoint: '', authentication: 'none' }; f.setSettings(settings); write([{ term: 'PyTorch', aliases: [], kind: 'acronym', weight: 5 }]);
  start(f); await idle(f.manager); assert.deepEqual(seen[4], [], 'other transcribers get no glossary');
});
test('a retry survives an upgrade and an equivalent pack rewrite, but not a changed brief', async t => {
  const packs = require('../server/context-pack');
  let attempts = 0; const f = fixture(t, { generate: async () => ++attempts % 2 ? { text: 'invalid synthetic model JSON', provider: 'test', model: 'test-model' } : response() });
  const failed = async () => { const job = start(f); await idle(f.manager); assert.equal(f.manager.jobs(f.meeting.id).find(j => j.id === job.id).status, 'failed'); return job; };
  // A run started before 0.4.0 had no brief field in its context.
  const old = await failed(), directory = path.join(f.store.dir(f.meeting.id), 'outputs', old.id);
  const inputs = JSON.parse(fs.readFileSync(path.join(directory, 'inputs.json'), 'utf8')); delete inputs.context.brief;
  const job = JSON.parse(fs.readFileSync(path.join(directory, 'job.json'), 'utf8')); job.fingerprint = revision(inputs); fs.writeFileSync(path.join(directory, 'job.json'), JSON.stringify(job));
  start(f, { retryRunId: old.id }); await idle(f.manager);
  assert.equal(f.manager.result(f.meeting.id, old.id).job.status, 'ready', 'an upgrade alone does not change what the analysis uses');
  const input = preferences(); input.uploads.contextDocuments = true; f.setSettings(input);
  const write = (brief, proposal) => packs.writePack(f.store.dir(f.meeting.id), packs.makePack(packs.parseContent({ brief, sources: [{ title: 'Thread' }] }).value, { by: 'agent', agent: 'codex', proposalId: proposal }));
  write('Background', 'p-1'); const withBrief = await failed();
  write('Background', 'p-2'); // The same content again, from a new proposal and at a new time.
  start(f, { retryRunId: withBrief.id }); await idle(f.manager);
  assert.equal(f.manager.result(f.meeting.id, withBrief.id).job.status, 'ready', 'an equivalent rewrite keeps the completed stages');
  write('Background', 'p-3'); const third = await failed();
  write('Changed background', 'p-4');
  assert.throws(() => start(f, { retryRunId: third.id }), /changed/, 'a changed brief changes the summary input');
});
test('recognition warnings reach the summary and the brief keeps its sources and reaches every summary section', async t => {
  const packs = require('../server/context-pack');
  const prompts = []; const f = fixture(t, { generate: async options => { prompts.push(options.prompt); return response(); } });
  const input = preferences(); input.uploads.contextDocuments = true; f.setSettings(input);
  const sources = Array.from({ length: 50 }, (_, i) => ({ title: `SOURCE-${i}`, url: `https://example.com/${i}` }));
  packs.writePack(f.store.dir(f.meeting.id), packs.makePack(packs.parseContent({ brief: 'BRIEF-START ' + 'b'.repeat(59000) + ' BRIEF-END', sources }).value, { by: 'agent', agent: 'codex' }));
  await f.artifacts.importDocument(f.meeting.id, 'big.txt', Readable.from([Buffer.from('d'.repeat(400000))]), 400000);
  const lines = Array.from({ length: 60 }, (_, i) => ({ source: 'system', startMs: i * 100, endMs: i * 100 + 90, text: `line ${i} ${'w'.repeat(900)}`,
    ...(i === 3 ? { reviewRequired: true, reviewReason: 'Recognition reached its length limit; the text may be truncated or repeated.' } : {}) }));
  const job = start(f, { transcript: JSON.stringify(lines) }); await idle(f.manager);
  const result = f.manager.result(f.meeting.id, job.id), background = result.evidence.find(e => e.provenance?.contextPack);
  assert.match(background.text, /BRIEF-START b+ BRIEF-END/, 'the whole brief, though documents fill the rest of the budget');
  for (const source of sources) assert.ok(background.text.includes(source.title) && background.text.includes(source.url), `${source.title} is kept`);
  const transcriptPrompts = prompts.filter(p => /line \d+ w/.test(p));
  assert.ok(transcriptPrompts.length >= 3, 'a long transcript takes several summary sections');
  for (const prompt of transcriptPrompts) assert.match(prompt, new RegExp(`"id":"${background.id}"[^}]*BRIEF-START`), 'every section sees the prepared background under its evidence ID');
  assert.match(prompts.find(p => /line 3 w/.test(p)), /"review":"Recognition reached its length limit/, 'a flagged line carries its warning to the summary');
  assert.match(prompts[0], /needs review/i, 'the summary is told how to treat flagged lines');
});
test('a two-source transcript is in meeting-time order, and its line IDs follow that order', async t => {
  // The Neural Engine helper plans each source on its own and flushes them by source name: all microphone windows can
  // arrive before earlier system-audio windows.
  const arrival = [{ source: 'microphone', startMs: 3000, endMs: 4000, text: 'M1' }, { source: 'microphone', startMs: 7000, endMs: 8000, text: 'M2' },
    { source: 'system', startMs: 1000, endMs: 2000, text: 'S1' }, { source: 'system', startMs: 5000, endMs: 6000, text: 'S2' }, { source: 'system', startMs: 7000, endMs: 7500, text: 'S3' }];
  const f = fixture(t, { prepareMedia: async () => ({ audio: [{ path: 'audio.wav', source: 'system' }], frames: [], uncertainties: [] }),
    transcribeLocal: async () => ({ segments: arrival, uncertainties: [] }) });
  const settings = preferences(); settings.tasks.transcription = { provider: 'local-qwen', model: 'synthetic-stt', endpoint: '', authentication: 'none' }; f.setSettings(settings);
  const job = start(f); await idle(f.manager);
  const lines = f.manager.result(f.meeting.id, job.id).transcript;
  assert.deepEqual(lines.map(l => l.text), ['S1', 'M1', 'S2', 'S3', 'M2'], 'ordered by start, then end');
  assert.deepEqual(lines.map(l => l.id), ['t000001', 't000002', 't000003', 't000004', 't000005']);
  const file = fs.readFileSync(path.join(f.store.dir(f.meeting.id), 'outputs', job.id, 'transcript.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(file.map(l => l.text), ['S1', 'M1', 'S2', 'S3', 'M2'], 'the transcript file agents read has the same order');
});
test('a long pasted transcript reaches the transcript whole, in bounded lines, through the app route', async t => {
  const { createRecorderServer } = require('../server/index');
  const f = fixture(t), runtime = createRecorderServer({ dataDir: f.root, store: f.store, artifacts: f.artifacts, analysis: f.manager, config: defaults, token: 'import-test' });
  await new Promise(resolve => runtime.server.listen(0, '127.0.0.1', resolve)); t.after(() => runtime.server.close());
  const post = (route, value) => fetch(`http://127.0.0.1:${runtime.server.address().port}/api/meetings/${f.meeting.id}/${route}`,
    { method: 'POST', headers: { Authorization: 'Bearer import-test', 'Content-Type': 'application/json' }, body: JSON.stringify(value) });
  // 800,000 characters, the field's own limit: Chinese lines, 2.4 MB as UTF-8.
  const line = '我们讨论了预算审批流程和下周的发布计划。'.repeat(5) + '\n', pasted = line.repeat(Math.floor(800000 / line.length)) + '结束'.repeat((800000 % line.length) / 2);
  assert.equal(pasted.length, 800000);
  const { settingsRevision, limits } = await (await post('analysis-preview', {})).json();
  assert.deepEqual(limits, { transcriptCharacters: 800000, segmentCharacters: 16000, requestBytes: 4 * 1024 * 1024 }, 'the page shows the limits the server applies');
  const started = await post('analysis', { settingsRevision, transcript: pasted });
  assert.equal(started.status, 202, await started.clone().text());
  await idle(f.manager);
  const lines = f.manager.result(f.meeting.id, (await started.json()).id).transcript;
  assert.equal(lines.map(l => l.text).join(''), pasted, 'nothing is dropped');
  assert.ok(lines.length >= 50 && lines.every(l => l.text.length <= 16000 && l.timingAccuracy === 'whole-meeting-import' && l.startMs === 0 && l.endMs === 10000));
  assert.ok(lines.slice(0, -1).every(l => l.text.endsWith('\n')), 'lines are cut after a line break');
  const tooLong = await post('analysis', { settingsRevision, transcript: pasted + 'x' });
  assert.equal(tooLong.status, 400); assert.match((await tooLong.json()).error, /800,000 characters/);
});
test('a structured transcript line longer than 16,000 characters is refused, not cut', () => {
  assert.throws(() => transcriptSegments(JSON.stringify([{ text: 'x'.repeat(16001), startMs: 0, endMs: 1000 }]), 10000), /line 1 is longer than 16,000 characters/);
  assert.equal(transcriptSegments(JSON.stringify([{ text: 'x'.repeat(16000), startMs: 0, endMs: 1000 }]), 10000)[0].text.length, 16000);
  const unbroken = transcriptSegments('y'.repeat(40000), 10000);
  assert.deepEqual(unbroken.map(l => l.text.length), [16000, 16000, 8000], 'text without line breaks is cut at the bound');
});
test('changed transcript refuses checkpoint reuse instead of mixing evidence runs', async t => {
  const f = fixture(t); const job = start(f); await idle(f.manager);
  assert.throws(() => start(f, { retryRunId: job.id, transcript: 'Changed imported transcript.' }), /changed/);
  assert.equal(f.manager.result(f.meeting.id, job.id).transcript[0].text, '我们决定 test this app.');
});
test('new recording cancels the running request and pauses queued jobs before another heavy stage starts', async t => {
  let entered; const started = new Promise(resolve => { entered = resolve; }); let count = 0;
  const f = fixture(t, { generate: ({ signal }) => { count++; entered(); return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(new Error('cancelled synthetic request')), { once: true })); } });
  const first = start(f); await started;
  const secondMeeting = f.store.create({ window: { id: 2, app: 'Fixture', title: 'Fixture' }, microphone: false, systemAudio: true }, defaults.recording, 'Queued'); secondMeeting.status = 'failed'; f.store.save(secondMeeting);
  const preview = f.manager.preview(secondMeeting.id); const second = f.manager.start(secondMeeting.id, { settingsRevision: preview.settingsRevision, transcript });
  await f.manager.cancelForRecording(); assert.equal(f.manager.queue.length, 0); assert.equal(count, 1);
  assert.equal(f.manager.jobs(f.meeting.id).find(j => j.id === first.id).status, 'paused'); assert.equal(f.manager.jobs(secondMeeting.id).find(j => j.id === second.id).status, 'paused');
});
test('a run directory that disappears mid-job fails that job without crashing the server, and the next job still runs', async t => {
  const unhandled = []; const record = error => unhandled.push(error);
  process.on('unhandledRejection', record); t.after(() => process.off('unhandledRejection', record));
  let removals = 0;
  const f = fixture(t, { prepareMedia: async ({ runDirectory }) => {
    if (!removals++) fs.rmSync(path.dirname(path.dirname(runDirectory)), { recursive: true, force: true });
    return { audio: [], frames: [], uncertainties: [] };
  } });
  const lost = start(f); await idle(f.manager); await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(unhandled, []);
  assert.equal(lost.status, 'failed'); assert.match(lost.error, /ENOENT|no such file/);
  assert.equal(f.manager.worker, null);
  const next = start(f); await idle(f.manager);
  assert.equal(f.manager.result(f.meeting.id, next.id).job.status, 'ready');
  assert.deepEqual(unhandled, []);
});
test('pausing queued work for a new recording survives a job whose status cannot be written', async t => {
  const f = fixture(t), queued = start(f);
  f.manager.install = { running: true, controller: new AbortController(), done: Promise.resolve() }; // keeps the job queued
  fs.rmSync(path.join(f.store.dir(f.meeting.id), 'outputs', queued.id), { recursive: true, force: true });
  await f.manager.cancelForRecording();
  assert.equal(f.manager.queue.length, 0); assert.equal(queued.status, 'paused'); assert.match(queued.statusWriteError, /ENOENT|no such file/);
});
test('unowned persisted processing jobs recover as interrupted without discarding artifacts', async t => {
  const f = fixture(t); const job = start(f); await idle(f.manager);
  const file = path.join(f.store.dir(f.meeting.id), 'outputs', job.id, 'job.json'), value = JSON.parse(fs.readFileSync(file)); value.status = 'processing'; fs.writeFileSync(file, JSON.stringify(value));
  assert.equal(f.manager.jobs(f.meeting.id)[0].status, 'interrupted'); assert.ok(fs.existsSync(path.join(path.dirname(file), 'summary.md')));
});
test('summary validation drops fabricated citations and decisions supported only by slides', () => {
  const evidence = [{ id: 't000001' }, { id: 'v000001' }, { id: 'b000001' }];
  const result = normalizeSummary({ overview: [{ text: 'valid', evidence_refs: ['t000001'] }, { text: 'fabricated', evidence_refs: ['made-up'] }], decisions: [{ text: 'visual only', evidence_refs: ['v000001'] }, { text: 'background only', evidence_refs: ['b000001'] }, { text: 'spoken decision', evidence_refs: ['t000001'] }], actionItems: [{ text: 'follow up', evidence_refs: ['t000001'], owner: null, deadline: null }] }, evidence);
  assert.equal(result.overview.length, 1); assert.equal(result.decisions.length, 1); assert.equal(result.actionItems[0].owner, null); assert.ok(result.uncertainties.some(item => /Uncited/.test(item.text)));
  assert.throws(() => parseObject('not JSON')); assert.throws(() => transcriptSegments([{ text: 'bad', startMs: 0, endMs: 999999 }], 10000));
});

test('retry can reuse the saved imported transcript after reopening the app', async t => {
  const f = fixture(t); const first = start(f); await idle(f.manager);
  const preview = f.manager.preview(f.meeting.id);
  const retry = f.manager.start(f.meeting.id, { settingsRevision: preview.settingsRevision, retryRunId: first.id, transcript: '' });
  await idle(f.manager); assert.equal(retry.id, first.id); assert.equal(f.manager.result(f.meeting.id, first.id).job.status, 'ready');
});
test('edited context copies cannot be cited under an old provenance hash', async t => {
  const f = fixture(t); const settings = preferences(); settings.uploads.contextDocuments = true; f.setSettings(settings);
  const doc = await f.artifacts.importDocument(f.meeting.id, 'versioned.txt', Readable.from([Buffer.from('original')]), 8);
  fs.writeFileSync(path.join(f.store.dir(f.meeting.id), doc.path), 'edited');
  assert.throws(() => start(f), /document changed/i); assert.equal(f.calls.prepare, 0);
});
test('settings saved with a removed speech option fall back to the default local provider and say so', t => {
  for (const removed of ['local-mimo', 'local-whisper']) {
    const input = preferences(); input.tasks.transcription = { provider: removed, endpoint: '', model: 'large-v3-turbo', authentication: 'none' };
    const f = fixture(t); f.setSettings(input);
    const config = f.getSettings().tasks.transcription;
    assert.equal(config.provider, 'local-qwen-ane'); assert.equal(config.model, 'raymondchins/qwen3-asr-1.7b-coreml-ane');
    assert.match(f.manager.state(f.meeting.id).settingsNotice, /MiMo or whisper\.cpp.*removed/);
    assert.equal(JSON.stringify(f.getSettings()).includes('removed'), false);
    f.setSettings(preferences());
    assert.equal(f.manager.state(f.meeting.id).settingsNotice, null);
  }
});
test('a transcript line from a glossary decode keeps glossaryApplied into transcript.jsonl and evidence', () => {
  const lines = transcriptSegments([{ text: 'SINDy model', startMs: 0, endMs: 1000, source: 'system', glossaryApplied: true }, { text: 'plain', startMs: 1000, endMs: 2000, source: 'system', glossaryApplied: 'yes' }], 10000);
  assert.deepEqual(lines.map(line => line.glossaryApplied), [true, undefined]);
});
test('plain text that is also valid JSON is imported as text', () => {
  for (const text of ['2026', 'true', '"x"', 'null']) assert.deepEqual(transcriptSegments(text, 10000).map(line => line.text), [text], text);
  // JSON that is not a list of transcript lines is text too.
  for (const text of ['[1,2,3]', '["a","b"]', '{}', '[]', '{"segments":"x"}']) assert.deepEqual(transcriptSegments(text, 10000).map(line => line.text), [text], text);
  // Objects are transcript lines only when at least one has text and times.
  for (const text of ['[{"budget":3000}]', '{"segments":[{"category":"abc"}]}', '[{"text":"no times"}]']) assert.deepEqual(transcriptSegments(text, 10000).map(line => line.text), [text], text);
  assert.throws(() => transcriptSegments('[{"text":"a","startMs":0,"endMs":1},{"text":"no times"}]', 10000), /line 2 is not a transcript line/, 'a list of lines is still checked as a transcript');
  assert.equal(transcriptSegments('{"segments":[{"text":"a","startMs":0,"endMs":1}]}', 10000).length, 1);
});
test('an imported structured line without real times is refused, and the refusal names the line', () => {
  for (const line of [{ text: 'second', startMs: null, endMs: null }, { text: 'second', startMs: '1000', endMs: 2000 }, { text: 'second', startMs: 0, endMs: true }]) {
    assert.throws(() => transcriptSegments(JSON.stringify([{ text: 'first', startMs: 0, endMs: 500 }, line]), 10000),
      /^Error: Transcript line 2 is not a transcript line/, JSON.stringify(line));
  }
  assert.throws(() => transcriptSegments('[{"text":"a","startMs":0,"endMs":1},{"budget":3000},{"text":"b","startMs":1,"endMs":2}]', 10000),
    /Transcript line 2 is not a transcript line: each line needs text, and startMs and endMs as numbers of milliseconds/);
});
test('a structured transcript line over the limit is refused before a run is queued', t => {
  const f = fixture(t), outputs = path.join(f.store.dir(f.meeting.id), 'outputs');
  const long = JSON.stringify([{ source: 'system', startMs: 0, endMs: 1000, text: 'x'.repeat(16001) }]);
  assert.throws(() => start(f, { transcript: long }), error => error.statusCode === 400 && /line 1 is longer than 16,000 characters/.test(error.message));
  assert.deepEqual(fs.existsSync(outputs) ? fs.readdirSync(outputs) : [], [], 'no run was created');
  assert.equal(f.manager.queue.length, 0);
});
test('the analysis preview names a damaged context pack and says none of it is used', t => {
  const f = fixture(t), context = path.join(f.store.dir(f.meeting.id), 'context');
  fs.mkdirSync(context, { recursive: true });
  fs.writeFileSync(path.join(context, 'pack.json'), JSON.stringify({ schemaVersion: 1, glossary: [{ term: 'x'.repeat(49) }, { term: 'Valid' }], brief: 'Agenda', sources: [], origin: { by: 'agent', agent: 'codex' }, updatedAt: '2026-12-01T00:00:00.000Z' }));
  const preview = f.manager.preview(f.meeting.id);
  assert.match(preview.contextPack.error, /glossary\[0\]\.term is longer than 48 characters/);
  assert.match(preview.contextPack.effect, /none of it/);
  assert.equal(f.manager.preview(f.meeting.id, { includeContext: false }).contextPack.error !== undefined, true, 'the glossary is used even without background context');
});
test('a review covers the glossary terms and whether the pack can be used: changing either needs a new review', t => {
  const f = fixture(t), file = path.join(f.store.dir(f.meeting.id), 'context', 'pack.json');
  const settings = preferences(); settings.networkPolicy = 'local-only'; settings.tasks.summary = { ...disabled };
  settings.tasks.transcription = { provider: 'local-qwen-ane', model: 'raymondchins/qwen3-asr-1.7b-coreml-ane', endpoint: '', authentication: 'none' }; f.setSettings(settings);
  const write = glossary => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, glossary, brief: '', sources: [], origin: { by: 'operator', agent: null, proposalId: null, upcomingId: null }, updatedAt: '2026-12-05T00:00:00Z' })); };
  const revision = () => f.manager.preview(f.meeting.id).reviewRevision;
  write([{ term: 'x'.repeat(49), aliases: [], kind: 'term', weight: 3 }]);
  const damaged = revision();
  write([{ term: 'SINDy', aliases: [], kind: 'term', weight: 3 }]);
  const valid = revision();
  assert.notEqual(valid, damaged, 'a damaged pack made valid');
  assert.throws(() => f.manager.start(f.meeting.id, { reviewRevision: damaged }), error => error.statusCode === 409 && /Meeting content changed/.test(error.message));
  write([{ term: 'Kalman filter', aliases: [], kind: 'term', weight: 3 }]);
  assert.notEqual(revision(), valid, 'other glossary terms');
  write([{ term: 'Kalman filter', aliases: ['common filter'], kind: 'term', weight: 3 }]);
  assert.equal(f.manager.preview(f.meeting.id).reviewRevision, revision(), 'stable between previews');
});
test('a review covers the recording plan: media that a later Recover adds needs a new review', t => {
  // Recover added the microphone after the review: the plan now holds both sources.
  let plan = { durationSeconds: 10, originPTS: 100, audioSources: ['system'], video: [],
    audio: [{ path: 'derived/recovery/system-000001-recovered.wav', source: 'system', startSeconds: 0, durationSeconds: 10, sampleRate: 100, spans: [{ startSeconds: 0, frameOffset: 0, frames: 1000 }] }] };
  const f = fixture(t, { exportPlan: () => plan });
  for (const [name, settings] of [['imported transcript', preferences()], ['local speech', { ...preferences(), networkPolicy: 'local-only',
    tasks: { ...preferences().tasks, summary: { ...disabled }, transcription: { provider: 'local-qwen-ane', model: 'raymondchins/qwen3-asr-1.7b-coreml-ane', endpoint: '', authentication: 'none' } } }]]) {
    f.setSettings(settings);
    plan = { ...plan, audioSources: ['system'], audio: plan.audio.slice(0, 1) };
    const reviewed = f.manager.preview(f.meeting.id).reviewRevision;
    plan = { ...plan, audioSources: ['system', 'microphone'], audio: [...plan.audio, { ...plan.audio[0], path: 'derived/recovery/microphone-000001-recovered.wav', source: 'microphone' }] };
    assert.notEqual(f.manager.preview(f.meeting.id).reviewRevision, reviewed, `${name}: a new source`);
    assert.throws(() => f.manager.start(f.meeting.id, { reviewRevision: reviewed, transcript }), error => error.statusCode === 409 && /Meeting content changed/.test(error.message), name);
  }
});
test('local transcription that would need more than 20,000 audio pieces is refused at the preview, with the limit', t => {
  // 20,001 one-second runs of system audio with a second of silence between them.
  const spans = Array.from({ length: 20001 }, (_, i) => ({ startSeconds: 2 * i, frameOffset: i * 16000, frames: 16000 }));
  const f = fixture(t, { exportPlan: () => ({ durationSeconds: 40002, audioSources: ['system'], audio: [{ path: 'raw/system-000001.wav', source: 'system', sampleRate: 16000, spans }], video: [] }) });
  const settings = preferences(); settings.networkPolicy = 'local-only'; settings.tasks.summary = { ...disabled };
  settings.tasks.transcription = { provider: 'local-qwen-ane', model: 'raymondchins/qwen3-asr-1.7b-coreml-ane', endpoint: '', authentication: 'none' }; f.setSettings(settings);
  assert.throws(() => f.manager.preview(f.meeting.id), error => error.statusCode === 400 && /20,001 pieces/.test(error.message) && /at most 20,000/.test(error.message));
  // The same audio in 30-second runs is far below the limit.
  const fine = fixture(t, { exportPlan: () => ({ durationSeconds: 86400, audioSources: ['system'], audio: [{ path: 'raw/system-000001.wav', source: 'system', sampleRate: 16000, spans: [{ startSeconds: 0, frameOffset: 0, frames: 16000 * 86400 }] }], video: [] }) });
  fine.setSettings(settings);
  assert.doesNotThrow(() => fine.manager.preview(fine.meeting.id));
});
test('an imported line must start before the recording ends and end inside it, with the tolerance the error states for the end', () => {
  const imported = lines => JSON.stringify(lines.map(([startMs, endMs]) => ({ text: 'late', startMs, endMs })));
  const outside = error => error.statusCode === 400 && /line 2/.test(error.message) && /0\.25 seconds/.test(error.message);
  assert.throws(() => transcriptSegments(imported([[0, 1000], [74500, 74999]]), 74000), outside, 'a line entirely after the end');
  assert.throws(() => transcriptSegments(imported([[0, 1000], [73000, 74251]]), 74000), outside, 'an end beyond the tolerance');
  assert.equal(transcriptSegments(imported([[0, 1000], [73000, 74250]]), 74000).length, 2, 'within the tolerance');
  assert.throws(() => transcriptSegments(imported([[0, 1000], [74001, 74249]]), 74000), outside, 'a line that starts after the end, even within the tolerance');
  assert.throws(() => transcriptSegments(imported([[0, 1000], [74000, 74000]]), 74000), outside, 'a line that starts at the end');
  assert.equal(transcriptSegments(imported([[0, 1000], [73999, 74250]]), 74000).length, 2, 'a line that starts just before the end');
});
test('speech helper output is not capped at 20,000 lines; an imported transcript says its own limit', () => {
  const lines = Array.from({ length: 20001 }, (_, i) => ({ text: `line ${i}`, startMs: i * 4000, endMs: i * 4000 + 3000, source: 'system' }));
  assert.equal(transcriptSegments(lines, 20001 * 4000).length, 20001);
  assert.throws(() => transcriptSegments(JSON.stringify(lines), 20001 * 4000), /at most 20,000 lines; this one has 20,001/);
});

// Speech on this Mac, screen and summary through one managed connection, as in the installed app.
const codex = { provider: 'chatgpt-plan', endpoint: '', model: 'test-model', authentication: 'subscription-oauth-token' };
function localSpeech() {
  const settings = preferences(); settings.uploads.images = true;
  settings.tasks = { transcription: { provider: 'local-qwen-ane', endpoint: '', model: 'raymondchins/qwen3-asr-1.7b-coreml-ane', authentication: 'none' }, vision: { ...codex }, summary: { ...codex } };
  return settings;
}
const notConnected = async () => { throw new Error('Codex is not connected. Connect it in Settings → Analysis.'); };
function speechFixture(t, overrides = {}) {
  const calls = { transcribe: 0, video: [] };
  const f = fixture(t, { prepareMedia: async ({ plan }) => { calls.video.push(plan.video.length); return { audio: [{ path: 'audio.wav', source: 'system' }], frames: [], uncertainties: [] }; },
    exportPlan: () => ({ durationSeconds: 10, audioSources: ['system'], audio: [], video: [] }),
    transcribeLocal: async () => { calls.transcribe++; return { segments: JSON.parse(transcript), uncertainties: ['Synthetic speech note.'] }; }, checkCodex: async () => {}, ...overrides });
  f.setSettings(localSpeech()); return Object.assign(f, { speech: calls });
}
test('a transcript-only run transcribes, ends ready and reaches no screen or summary provider', async t => {
  const f = speechFixture(t, { checkCodex: notConnected });
  f.store.notes(f.meeting.id, 'Private note');
  const { transcriptOnly } = await f.manager.review(f.meeting.id);
  assert.deepEqual(transcriptOnly.uploads, [], 'local speech sends nothing'); assert.deepEqual(transcriptOnly.blocked, []);
  const job = await f.manager.begin(f.meeting.id, { scope: 'transcript', reviewRevision: transcriptOnly.reviewRevision }); await idle(f.manager);
  const result = f.manager.result(f.meeting.id, job.id), directory = path.join(f.store.dir(f.meeting.id), 'outputs', job.id);
  assert.equal(result.job.status, 'ready', result.job.error); assert.equal(result.job.scope, 'transcript');
  assert.deepEqual(result.job.completedStages, ['prepare-media', 'transcript']); assert.deepEqual(result.job.files.map(file => file.name), ['transcript.jsonl']);
  assert.ok(result.job.warnings.includes('Synthetic speech note.'));
  assert.equal(result.transcript.length, 1); assert.equal(result.summary, null); assert.equal(f.calls.generate, 0);
  assert.match(fs.readFileSync(path.join(directory, 'transcript.jsonl'), 'utf8'), /t000001/);
  assert.deepEqual(fs.readdirSync(directory).filter(name => /visual|summary|evidence/.test(name)), []);
});
test('a transcript-only run with a speech API reviews and needs that upload only', async t => {
  const f = speechFixture(t), settings = localSpeech(); settings.uploads = { audio: true };
  settings.tasks.transcription = { provider: 'stt-api', endpoint: 'https://stt.example.test/v1', model: 'stt', authentication: 'none' }; f.setSettings(settings);
  const review = await f.manager.review(f.meeting.id);
  assert.equal(review.reviewRevision, null, 'images are not allowed, so there is no full run to confirm'); assert.match(review.blocked[0].message, /Allow images/);
  assert.deepEqual(review.transcriptOnly.uploads.map(u => [u.task, u.inputs.map(i => i.kind)]), [['transcription', ['audio']]]);
});
test('a failed transcript-only run is retried as a transcript', async t => {
  let attempts = 0;
  const f = speechFixture(t, { transcribeLocal: async () => { if (!attempts++) throw new Error('Synthetic speech failure'); return { segments: JSON.parse(transcript), uncertainties: [] }; } });
  const first = start(f, { scope: 'transcript' }); await idle(f.manager); assert.equal(first.status, 'failed');
  f.store.notes(f.meeting.id, 'Notes are not part of a transcript');
  const review = await f.manager.review(f.meeting.id, { retryRunId: first.id });
  assert.equal(review.scope, 'transcript'); assert.equal(review.transcriptOnly, null);
  await f.manager.begin(f.meeting.id, { retryRunId: first.id, reviewRevision: review.reviewRevision }); await idle(f.manager);
  const { job } = f.manager.result(f.meeting.id, first.id); assert.equal(job.status, 'ready'); assert.equal(f.calls.generate, 0);
});
test('a review of one kind of run does not confirm the other', async t => {
  const f = speechFixture(t), settings = localSpeech(); settings.tasks.vision = { ...disabled }; settings.tasks.summary = { ...disabled }; f.setSettings(settings);
  const review = await f.manager.review(f.meeting.id);
  await assert.rejects(f.manager.begin(f.meeting.id, { reviewRevision: review.transcriptOnly.reviewRevision }), { statusCode: 409 });
  await assert.rejects(f.manager.begin(f.meeting.id, { scope: 'transcript', reviewRevision: review.reviewRevision }), { statusCode: 409 });
  await assert.rejects(f.manager.begin(f.meeting.id, { scope: 'summary' }), { statusCode: 400 });
});
test('a missing connection is named in the review and refuses the full run before anything is queued', async t => {
  let checks = 0; const f = speechFixture(t, { checkCodex: async () => { checks++; return notConnected(); } });
  const review = await f.manager.review(f.meeting.id);
  assert.deepEqual(review.blocked, [{ tasks: ['vision', 'summary'], provider: 'chatgpt-plan', message: 'Codex is not connected. Connect it in Settings → Analysis.' }]);
  assert.equal(checks, 1, 'one check for both tasks');
  await assert.rejects(f.manager.begin(f.meeting.id, { reviewRevision: review.reviewRevision }), error => error.statusCode === 409 && /Nothing was started\. Codex is not connected/.test(error.message));
  assert.deepEqual(f.manager.jobs(f.meeting.id), []); assert.equal(f.speech.transcribe, 0);
  f.manager.dependencies.checkCodex = async () => {};
  assert.deepEqual((await f.manager.review(f.meeting.id)).blocked, []);
  await f.manager.begin(f.meeting.id, { reviewRevision: review.reviewRevision }); await idle(f.manager); assert.equal(f.speech.transcribe, 1, 'connected, the same review starts');
});
test('a credential that is missing or unreadable blocks its tasks', async t => {
  let saved = { stored: false, readable: false, required: true };
  const f = speechFixture(t, { readCredential: async ({ config, operation }) => config.authentication === 'none' ? { stored: false, required: false } : operation === 'status' ? saved : 'key' });
  const settings = localSpeech(); settings.tasks.vision = { ...disabled }; settings.tasks.summary = { ...preferences().tasks.summary }; f.setSettings(settings);
  const blocked = async () => (await f.manager.review(f.meeting.id)).blocked.map(item => [item.tasks, item.message]);
  assert.match((await blocked())[0][1], /No credential is saved/);
  saved = { stored: true, readable: false, required: true }; assert.match((await blocked())[0][1], /Authorize Access/);
  saved = { stored: true, readable: true, required: true }; assert.deepEqual(await blocked(), []);
});
