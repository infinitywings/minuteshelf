// Recording control for agents. The MCP server only ever creates one request file in
// <data>/agent-control/requests/c-<32hex>.json; this module answers it in results/<same>.json.
//
// A request is a one-shot command, not a proposal (agent-inbox.js): it is looked at while a recording runs, it expires,
// and it runs at most once. Before anything is done, a "running" result is written and the request file is removed, so
// neither a crash nor a copy of the file can run it again. A request older than this service never runs. One request
// runs at a time. Everything in a request is untrusted data, checked here.
const fs = require('node:fs');
const path = require('node:path');
const { atomicWrite, isLive } = require('./archive-store');
const { captureTarget } = require('./archive-session');
const { agentOf } = require('./agent-inbox');
const { realDirectory, CONTROL } = require('./context-pack');
const { ID: UPCOMING_ID } = require('./upcoming');

// Request kinds and the methods that carry them out.
const COMMANDS = { sources: 'listSources', start: 'startMeeting', stop: 'stopMeeting', bookmark: 'addBookmark' }, KINDS = Object.keys(COMMANDS);
// What the MCP server needs to know, published in agent-contract.json (tools/desktop-server.js).
const CONTRACT = Object.freeze({ schemaVersion: 1, directory: 'agent-control', kinds: KINDS, ttlSeconds: 60, maxRequestBytes: 64 * 1024, maxWaiting: 20 });
const SETTING = 'Claude Code and Codex can start and stop recordings';
const ACCESS_OFF = 'Agent access is off for this meeting, so no transcript was started. The operator can start one in MinuteShelf.';
// Free space an agent's recording needs at its start: about an hour at the default 6 Mbit/s before the recorder's own
// warning at 2 GB. The operator can still start one by hand below it.
const MIN_FREE_BYTES = 5 * 1024 ** 3;
const FUTURE_MS = 5000, KEEP_RESULTS_MS = 24 * 3600 * 1000, MAX_RESULTS = 500;
// The list of open windows is for the call that asked. Its result file loses it after this time, and no result younger
// than this is pruned: while a copied request could still be in time, its result must be there to refuse it.
const KEEP_LIST_MS = 2 * 60 * 1000;
const PRUNE_MS = 60 * 1000, STALE_TEMPORARY_MS = 10 * 60 * 1000, MAX_SCAN = 1000, REFUSALS_PER_TICK = 20;
const REQUEST = /^(c-[a-f0-9]{32})\.json$/;
const MEETING_ID = /^[a-z0-9-]{1,100}$/, PROJECT_ID = /^[a-f0-9-]{36}$/, REQUEST_ID = /^[A-Za-z0-9._:-]{1,100}$/;
const LIVE = ['starting', 'recording', 'paused', 'finalizing'];
const object = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const fail = (message, statusCode) => Object.assign(new Error(message), { statusCode });
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

// Nothing was done, and why. status: rejected or expired.
class Refusal extends Error { constructor(message, status = 'rejected') { super(message); this.status = status; } }
const refuse = (message, status) => { throw new Refusal(message, status); };

// The name the app shows for an agent. The name is what the client calls itself: for display, not trust.
function agentLabel(name) {
  if (typeof name !== 'string' || !name) return null;
  return /^claude[ -]code$/i.test(name) ? 'Claude Code' : agentOf(name) === 'codex' ? 'Codex' : name.slice(0, 100);
}
// Who started a recording, who stopped it and who added each bookmark, when an agent did: names to show, or null.
// bookmarkAgents is in the order of manifest.bookmarks.
function attribution(manifest) {
  const by = manifest?.selection?.confirmedBy;
  return { startedBy: by?.kind === 'agent' ? agentLabel(by.name) : null,
    stoppedBy: manifest?.capture?.endedBy === 'agent' ? agentLabel(manifest.capture.endedByAgent) || 'an agent' : null,
    bookmarkAgents: (manifest?.bookmarks || []).map(({ by }) => by?.kind === 'agent' ? agentLabel(by.name) || 'an agent' : null) };
}

function fields(value, allowed, what) {
  if (!object(value)) refuse(`${what} is not a JSON object.`);
  for (const key of Object.keys(value)) if (!allowed.includes(key)) refuse(`Unknown field in ${what}: ${JSON.stringify(key.slice(0, 50))}.`);
}
function boolean(value, name) { if (typeof value !== 'boolean') refuse(`${name} must be true or false.`); return value; }
function parseEnvelope(value, fileId) {
  fields(value, ['schemaVersion', 'id', 'kind', 'clientRequestId', 'agent', 'createdAt', 'ttlSeconds', 'payload'], 'the request');
  if (value.schemaVersion !== 1) refuse(`Unknown request schema version: ${JSON.stringify(value.schemaVersion)}.`);
  if (value.id !== fileId) refuse('The request ID does not match its file name.');
  if (!KINDS.includes(value.kind)) refuse('Unknown request kind.');
  if (typeof value.clientRequestId !== 'string' || !REQUEST_ID.test(value.clientRequestId)) refuse('clientRequestId is missing or invalid.');
  fields(value.agent, ['name', 'version'], 'the agent');
  const { name, version = null } = value.agent;
  if (typeof name !== 'string' || !name.trim() || name.length > 100 || CONTROL.test(name)) refuse('The agent name is missing or invalid.');
  if (version !== null && (typeof version !== 'string' || version.length > 50 || CONTROL.test(version))) refuse('The agent version is invalid.');
  if (typeof value.createdAt !== 'string' || !Number.isFinite(Date.parse(value.createdAt))) refuse('createdAt is missing or invalid.');
  const { ttlSeconds = CONTRACT.ttlSeconds } = value;
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > CONTRACT.ttlSeconds) refuse(`ttlSeconds must be a whole number from 1 to ${CONTRACT.ttlSeconds}.`);
  if (!object(value.payload)) refuse('The request has no payload.');
  return { ...value, agent: { name, version }, ttlSeconds };
}

class AgentControl {
  // startRecording: the app's own start (server/index.js), so an agent's recording gets the same project, access and
  // prepared context as the operator's. shuttingDown: true once the app is quitting.
  constructor({ dataDir, store, sessions, lifecycle, analysis, exports, agentAccess, upcoming, projects, startRecording, fps, shuttingDown = () => false,
    freeBytes = () => { const disk = fs.statfsSync(dataDir); return disk.bavail * disk.bsize; }, log = message => console.error(`Agent control: ${message}`) }) {
    Object.assign(this, { store, sessions, lifecycle, analysis, exports, agentAccess, upcoming, projects, startRecording, shuttingDown, freeBytes, log });
    this.fps = [15, 30].includes(fps) ? fps : 15;
    this.root = path.join(dataDir, CONTRACT.directory);
    this.requests = path.join(this.root, 'requests'); this.results = path.join(this.root, 'results');
    this.settingFile = path.join(dataDir, 'settings', 'agent-control.json');
    this.now = () => Date.now();
    this.startedAt = this.now(); // No request from before this is carried out.
    this.exportWaitMs = 30000; this.timer = null; this.busy = false; this.lastPrune = 0;
    this.lists = new Map(); // Results that still hold a list of windows: ID to when it was written.
  }

  // ---------- The operator's setting ----------
  // Missing means on, the operator's choice. Anything else that is not { schemaVersion: 1, recording: true } is off.
  readSetting() {
    let descriptor;
    try { descriptor = fs.openSync(this.settingFile, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW); }
    catch (error) { return { recording: error.code === 'ENOENT' }; }
    try {
      const stat = fs.fstatSync(descriptor);
      if (!stat.isFile() || stat.size > 64 * 1024) return { recording: false };
      const value = JSON.parse(fs.readFileSync(descriptor, 'utf8'));
      return { recording: object(value) && value.schemaVersion === 1 && value.recording === true };
    } catch { return { recording: false }; } finally { fs.closeSync(descriptor); }
  }
  writeSetting(recording) {
    if (typeof recording !== 'boolean') throw fail('Send recording as true or false.', 400);
    fs.mkdirSync(path.dirname(this.settingFile), { recursive: true, mode: 0o700 });
    atomicWrite(this.settingFile, JSON.stringify({ schemaVersion: 1, recording }, null, 2) + '\n');
    return { recording };
  }

  // ---------- The channel ----------
  ensure() {
    for (const directory of [this.root, this.requests, this.results]) { fs.mkdirSync(directory, { recursive: true, mode: 0o700 }); realDirectory(directory); }
  }
  // Called once the service listens. Never throws.
  start(intervalMs = 500) {
    try { this.ensure(); this.closeInterrupted(); } catch (error) { this.log(error.message); }
    this.timer = setInterval(() => { void this.tick(); }, intervalMs); this.timer.unref();
    return this;
  }
  stop() { clearInterval(this.timer); this.timer = null; }
  // A result left at "running" by a service that ended: what it did is unknown, and nothing continues it.
  closeInterrupted() {
    for (const { file, value } of this.savedResults()) {
      if (value.status === 'running') this.save(file, { ...value, status: 'failed', reasons: ['MinuteShelf closed before this request finished. Check whether a recording is running.'], result: null, processedAt: new Date(this.now()).toISOString() });
      else if (value.kind === 'sources' && value.result) this.save(file, { ...value, result: null });
    }
  }
  savedResults() {
    return fs.readdirSync(this.results).filter(name => REQUEST.test(name)).flatMap(name => {
      const file = path.join(this.results, name);
      try { const value = JSON.parse(this.readRegular(file, 1024 * 1024)); return object(value) ? [{ file, value }] : []; } catch { return []; }
    });
  }
  // Refuses what cannot run, a bounded number at a time, and runs the oldest request that can. Never throws.
  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      this.ensure();
      if (this.now() - this.lastPrune >= PRUNE_MS) this.prune();
      let refused = 0;
      for (const item of this.scan()) {
        if (refused >= REFUSALS_PER_TICK) break;
        const request = this.admit(item);
        if (request) { await this.run(request); break; }
        refused++;
      }
    } catch (error) { this.log(error.message); } finally { this.busy = false; }
  }
  scan() {
    const files = [], directory = fs.opendirSync(this.requests);
    try {
      for (let entry, scanned = 0; scanned < MAX_SCAN && (entry = directory.readSync()); scanned++) {
        const file = path.join(this.requests, entry.name), match = REQUEST.exec(entry.name);
        let stat; try { stat = fs.lstatSync(file); } catch { continue; }
        if (/^\..*\.tmp$/.test(entry.name)) { if (stat.isFile() && this.now() - stat.mtimeMs > STALE_TEMPORARY_MS) try { fs.unlinkSync(file); } catch {} }
        else if (match) files.push({ id: match[1], file, stat });
      }
    } finally { directory.closeSync(); }
    return files.sort((a, b) => a.stat.mtimeMs - b.stat.mtimeMs || a.id.localeCompare(b.id));
  }
  // The request, claimed: from here on it can only run once. Null when it was refused or already answered.
  admit({ id, file, stat }) {
    // A copy of a request that was answered: its first answer stands.
    if (fs.existsSync(path.join(this.results, `${id}.json`))) { this.remove(file); return null; }
    let request = null, claimed = false;
    try {
      if (!stat.isFile()) refuse('The request is not a regular file.');
      let value;
      try { value = JSON.parse(this.readRegular(file, CONTRACT.maxRequestBytes)); }
      catch (error) { if (error instanceof Refusal) throw error; refuse('The request is not valid JSON.'); }
      request = parseEnvelope(value, id);
      const created = Date.parse(request.createdAt), now = this.now();
      if (created > now + FUTURE_MS) refuse('The request is dated in the future.');
      if (created < this.startedAt || stat.mtimeMs < this.startedAt) refuse('The request was sent before MinuteShelf was opened, so it was not carried out. Send it again if it is still wanted.', 'expired');
      if (now > created + request.ttlSeconds * 1000) refuse(`The request was not carried out: MinuteShelf could not start it within ${request.ttlSeconds} seconds. Send it again if it is still wanted.`, 'expired');
      if (!this.readSetting().recording) refuse(`The operator switched off “${SETTING}” in MinuteShelf (Files tab of any meeting, under Claude Code and Codex).`);
      this.answer(id, request, { status: 'running' }); claimed = true;
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      this.answer(id, request, { status: error.status, reasons: [error.message] });
    }
    this.remove(file);
    return claimed ? request : null;
  }
  async run(request) {
    let outcome;
    try { outcome = { status: 'done', ...await this[COMMANDS[request.kind]](request.payload, request.agent) }; }
    catch (error) {
      // A status code below 500 is the app's own refusal; anything else went wrong while it was carried out.
      const refused = error instanceof Refusal || (Number.isInteger(error.statusCode) && error.statusCode < 500);
      outcome = { status: refused ? 'rejected' : 'failed', reasons: [error.message] };
    }
    this.answer(request.id, request, outcome);
    if (request.kind === 'sources' && outcome.result) this.lists.set(request.id, this.now());
  }
  answer(id, request, { status, reasons = [], result = null }) {
    this.save(path.join(this.results, `${id}.json`), { schemaVersion: 1, id, kind: request?.kind ?? null, agent: request?.agent ?? null, createdAt: request?.createdAt ?? null,
      status, reasons: reasons.map(reason => String(reason).slice(0, 1000)), result, processedAt: new Date(this.now()).toISOString() });
  }
  save(file, value) { atomicWrite(file, JSON.stringify(value, null, 2) + '\n'); }
  readRegular(file, limit) {
    const descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const stat = fs.fstatSync(descriptor);
      if (!stat.isFile()) refuse('The request is not a regular file.');
      if (stat.size > limit) refuse(`The request is larger than ${limit / 1024} KB.`);
      return fs.readFileSync(descriptor, 'utf8');
    } finally { fs.closeSync(descriptor); }
  }
  // A file, or an empty folder in its place. One that stays is not run: its result exists.
  remove(file) { try { fs.rmSync(file, { force: true }); } catch { try { fs.rmdirSync(file); } catch (error) { this.log(`cannot remove a request: ${error.message}`); } } }
  prune() {
    const now = this.now(); this.lastPrune = now;
    for (const [id, writtenAt] of this.lists) {
      if (now - writtenAt < KEEP_LIST_MS) continue;
      this.lists.delete(id);
      const file = path.join(this.results, `${id}.json`);
      try { this.save(file, { ...JSON.parse(this.readRegular(file, 1024 * 1024)), result: null }); } catch (error) { if (error.code !== 'ENOENT') this.log(error.message); }
    }
    const kept = [];
    for (const name of fs.readdirSync(this.results).filter(name => REQUEST.test(name))) {
      const file = path.join(this.results, name);
      let stat; try { stat = fs.lstatSync(file); } catch { continue; }
      if (now - stat.mtimeMs > KEEP_RESULTS_MS) this.remove(file); else kept.push({ file, mtimeMs: stat.mtimeMs });
    }
    for (const { file, mtimeMs } of kept.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(MAX_RESULTS)) if (now - mtimeMs > KEEP_LIST_MS) this.remove(file);
  }

  // ---------- The four commands: each returns { result, reasons? } ----------
  // Never asks macOS for a permission: a dialog nobody expects could appear in the middle of a meeting.
  async permissions(microphone = false) {
    const state = await this.sessions.permissions();
    if (state.screenRecording !== 'granted') refuse('MinuteShelf does not have the Screen & System Audio Recording permission. The operator can allow it in System Settings → Privacy & Security, then restart MinuteShelf if macOS asks.');
    if (microphone && state.microphone !== 'granted') refuse('MinuteShelf does not have microphone access. The operator can allow it in System Settings → Privacy & Security, or the recording can start with the microphone off.');
    return state;
  }
  async listSources(payload) {
    fields(payload, [], 'the payload');
    const permissions = await this.permissions(), list = await this.sessions.sources();
    const text = value => typeof value === 'string' ? value.slice(0, 300) : '';
    return { result: {
      windows: (list.windows || []).slice(0, 500).map(w => ({ id: w.id, title: text(w.title), app: text(w.app), bundleID: text(w.bundleID), widthPoints: w.widthPoints, heightPoints: w.heightPoints })),
      displays: (list.displays || []).slice(0, 50).map(d => ({ id: d.id, name: text(d.name), widthPixels: d.widthPixels, heightPixels: d.heightPixels })),
      microphones: (list.microphones || []).slice(0, 50).map(m => ({ id: text(m.id), name: text(m.name), default: m.default === true })),
      permissions: { screenRecording: permissions.screenRecording, microphone: permissions.microphone } } };
  }
  refuseSecondRecording() {
    if (this.sessions.starting || this.store.active().length) refuse('A recording is already running. Stop it before starting another.');
  }
  async startMeeting(payload, agent) {
    fields(payload, ['target', 'title', 'upcomingId', 'projectId', 'microphone', 'microphoneId', 'systemAudio'], 'the payload');
    let target; try { target = captureTarget({ target: payload.target }); } catch (error) { refuse(error.message); }
    const microphone = boolean(payload.microphone, 'microphone'), systemAudio = boolean(payload.systemAudio, 'systemAudio');
    const { title = null, upcomingId = null, projectId = null, microphoneId = null } = payload;
    if (title !== null && (typeof title !== 'string' || !title.trim() || [...title].length > 300 || CONTROL.test(title))) refuse('title must be one line of 1 to 300 characters.');
    if (microphoneId !== null && (typeof microphoneId !== 'string' || !microphone)) refuse('microphoneId names a microphone to record, so microphone must be true.');
    if (projectId !== null && !(typeof projectId === 'string' && PROJECT_ID.test(projectId) && this.projects.read().projects.some(p => p.id === projectId))) refuse('No project has this projectId.');
    this.refuseSecondRecording();
    // Checked before the start, so a wrong ID never costs the operator the prepared context of a running meeting.
    let prepared = null;
    if (upcomingId !== null) {
      if (typeof upcomingId !== 'string' || !UPCOMING_ID.test(upcomingId)) refuse('upcomingId is not an upcoming meeting ID.');
      try { prepared = this.upcoming.get(upcomingId); } catch (error) { refuse(`The prepared meeting cannot be used: ${error.message}`); }
      if (prepared.state !== 'open') refuse(`The prepared meeting is ${prepared.state}. Choose an open one, or start without it.`);
    }
    let free; try { free = this.freeBytes(); } catch { free = 0; } // Unknown counts as full.
    if (free < MIN_FREE_BYTES) refuse(`The disk has ${(free / 1024 ** 3).toFixed(1)} GB free; an agent's recording needs at least 5 GB. The operator can free up space, or start the recording in MinuteShelf.`);
    await this.permissions(microphone);
    const available = await this.sessions.sources();
    const source = ((target.kind === 'display' ? available.displays : available.windows) || []).find(item => item.id === target.id);
    if (!source) refuse(`The ${target.kind} is not open or not on screen now. List what can be recorded again and choose from that list.`);
    let device = null;
    if (microphone) {
      const list = available.microphones || [], preferred = list.find(m => m.default === true);
      device = microphoneId !== null ? list.find(m => m.id === microphoneId) : preferred || list[0];
      if (!device) refuse(microphoneId !== null ? 'This microphone is not connected.' : 'No microphone is connected. Start with the microphone off, or connect one.');
      device = { id: device.id, name: device.name, chosenBy: microphoneId !== null ? 'request' : preferred ? 'system-default' : 'first-listed' };
    }
    const { previewID } = await this.sessions.preview({ target });
    // The operator can start or quit while the checks above run. From here to the start nothing else can.
    if (this.shuttingDown()) refuse('MinuteShelf is quitting. Open it again before starting a recording.');
    this.refuseSecondRecording();
    const meeting = await this.startRecording({ target, previewID, confirmed: true, fps: this.fps, microphone, ...(device ? { microphoneID: device.id } : {}), systemAudio,
      title: title?.trim() || prepared?.title || 'Untitled meeting', ...(upcomingId !== null ? { upcomingId } : {}), ...(projectId !== null ? { projectId } : {}) },
    { confirmedBy: { kind: 'agent', name: agent.name, version: agent.version, at: new Date(this.now()).toISOString() } });
    const readable = meeting.agentAccess?.read === true, notes = [];
    if (meeting.projectError) notes.push(meeting.projectError);
    if (!readable) notes.push('Agent access is off for this meeting, so you cannot read its transcript. The operator can switch it on under Claude Code and Codex on the meeting\'s Files tab.');
    return { reasons: notes, result: { meetingId: meeting.id, title: meeting.title, state: meeting.status,
      target: { kind: target.kind, title: (target.kind === 'display' ? source.name : source.title) || '', app: source.app || null },
      microphone: device ? { enabled: true, name: device.name, chosenBy: device.chosenBy } : { enabled: false, name: null }, systemAudio,
      ...(meeting.upcoming ? { upcoming: { id: meeting.upcoming.id, attached: meeting.upcoming.attached, ...(meeting.upcoming.error ? { error: meeting.upcoming.error } : {}) } } : {}),
      agentAccess: readable ? 'on' : 'off' } };
  }
  // onlyReadable: a recording whose agent access is off is refused, in the same words whichever meetingId was sent, so
  // that trying IDs does not tell which meeting is being recorded.
  activeMeeting(meetingId, { onlyReadable = false } = {}) {
    if (meetingId !== undefined && meetingId !== null && !(typeof meetingId === 'string' && MEETING_ID.test(meetingId))) refuse('meetingId is invalid.');
    let active = this.store.active();
    if (!active.length) refuse('No recording is running.');
    if (onlyReadable && !(active = active.filter(m => this.readable(m.id))).length) refuse('Agent access is off for the meeting being recorded, so nothing was added. The operator can switch it on in MinuteShelf.');
    const found = meetingId ? active.find(m => m.id === meetingId) : active.length === 1 ? active[0] : refuse('More than one recording is running. Give the meeting ID.');
    return found || refuse(`The meeting ${meetingId} is not being recorded now.`);
  }
  // Whether agents may know of and write to a meeting: its access switch alone decides. An agent's name is what it calls
  // itself, so having started the recording gives nothing.
  readable(id) {
    try { return this.agentAccess.read(id).read; } catch { return false; }
  }
  async stopMeeting(payload, agent) {
    fields(payload, ['meetingId', 'transcribe'], 'the payload');
    const transcribe = payload.transcribe === undefined ? true : boolean(payload.transcribe, 'transcribe');
    const { id } = this.activeMeeting(payload.meetingId);
    let release = null;
    try {
      release = this.lifecycle.begin(id);
      const saved = await this.sessions.stop(id, { by: { kind: 'agent', name: agent.name } });
      const transcript = transcribe ? await this.transcribe(id, saved) : { started: false, reason: 'No transcript was asked for.' };
      if (!this.readable(id)) return { result: { status: saved.status, agentAccess: 'off', transcript: { started: transcript.started, reason: transcript.started ? null : transcribe ? ACCESS_OFF : transcript.reason } } };
      return { result: { meetingId: id, status: saved.status, durationSeconds: saved.durationSeconds ?? null, coverageSeconds: coverage(saved), transcript } };
    } catch (error) {
      if (this.readable(id)) throw error;
      // The error can name the meeting or its folder.
      this.log(`stop: ${error.message}`);
      throw fail('MinuteShelf could not confirm that the recording was stopped and saved. Check recording_status, and ask the operator to look in MinuteShelf.', error.statusCode);
    } finally { release?.(); }
  }
  // A transcript-only run, when agents may read the meeting and the speech provider the operator chose is ready and
  // works on this Mac. Never a full analysis, and never an upload: the operator reviews those in the app.
  async transcribe(id, manifest) {
    const skip = reason => ({ started: false, reason });
    if (!this.readable(id)) return skip(ACCESS_OFF);
    if (LIVE.includes(manifest.status) || isLive(this.store.status(id))) return skip('The recording is still being saved. The operator can choose Review & analyze, then Transcript only, once it is.');
    try {
      const { provider } = this.analysis.settings().tasks.transcription;
      if (provider === 'disabled') return skip('Speech recognition is off in Settings → Analysis.');
      if (provider === 'imported-transcript') return skip('Settings → Analysis uses transcripts the operator imports, so none is made here.');
      const speech = this.analysis.speechStatus();
      if (speech && !speech.ready) return skip(speech.reason || 'The local speech model is not installed.');
      // An export, or the page preparing playback of the recording just saved, comes first.
      for (const until = Date.now() + this.exportWaitMs; this.exports.active().length && Date.now() < until;) await delay(250);
      const review = await this.analysis.review(id, { scope: 'transcript' });
      if (review.uploads.length) return skip('The speech provider in Settings → Analysis is not on this Mac, so the audio would be uploaded. The operator can start the transcript in MinuteShelf, where the upload plan is shown: Review & analyze, then Transcript only.');
      if (review.blocked.length) return skip(review.blocked.map(item => item.message).join(' '));
      if (!review.audioSources.length) return skip('No audio was recorded.');
      if (!this.readable(id)) return skip(ACCESS_OFF); // Switched off while this waited.
      // The revision covers the uploads: a provider changed since the review refuses the run.
      const job = await this.analysis.begin(id, { scope: 'transcript', reviewRevision: review.reviewRevision });
      return { started: true, runId: job.id };
    } catch (error) { return skip(error.message); }
  }
  async addBookmark(payload, agent) {
    fields(payload, ['meetingId', 'text'], 'the payload');
    if (typeof payload.text !== 'string' || !payload.text.trim() || payload.text.length > 4000 || payload.text.includes('\0')) refuse('text must be 1 to 4,000 characters.');
    const { id } = this.activeMeeting(payload.meetingId, { onlyReadable: true }), release = this.lifecycle.begin(id);
    try { await this.sessions.command(id, 'bookmark', { text: payload.text.trim(), by: { kind: 'agent', name: agent.name } }); return { result: { meetingId: id, added: true } }; } finally { release(); }
  }
}
// Seconds recorded per source, as the MCP server's get_meeting reports them.
function coverage(manifest) {
  return Object.fromEntries(Object.entries(manifest.recordedSpans || {}).map(([kind, spans]) => [kind === 'video' ? 'picture' : kind,
    Math.round(spans.reduce((sum, [start, end]) => sum + end - start, 0) * 10) / 10]));
}
module.exports = { AgentControl, CONTRACT, attribution, agentLabel };
