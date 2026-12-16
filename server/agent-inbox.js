// The agent inbox the app owns. The MCP server only ever creates
// <data>/agent-inbox/pending/<proposalId>.json. This module validates each
// pending proposal, applies it, writes a receipt to done/<proposalId>.json and
// removes the pending file. Agent content is untrusted data: it is parsed and
// stored, never executed or followed.
//
// Crash safety: applying is idempotent (an upcoming meeting's ID and a pack's
// origin.proposalId come from the proposal ID), the receipt is written before
// the pending file is removed, and a pending file whose receipt exists is only
// removed. A crash at any point converges on one applied proposal and one receipt.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { atomicWrite } = require('./archive-store');
const packs = require('./context-pack');
const { idForProposal, ID: UPCOMING_ID } = require('./upcoming');

const MAX_BYTES = 256 * 1024;
const MAX_PENDING = 200;
const PER_TICK = 5;
// Directory entries one tick looks at. The MCP server keeps at most MAX_PENDING
// proposals there, so this only matters when something else fills the folder.
const MAX_SCAN = 1000;
const KEEP_RECEIPTS_MS = 30 * 24 * 3600 * 1000;
const STALE_TEMPORARY_MS = 10 * 60 * 1000;
const PROPOSAL = /^p-[a-f0-9]{32}$/;
const MEETING_ID = /^[a-z0-9-]{1,100}$/;
const REQUEST_ID = /^[A-Za-z0-9._:-]{1,100}$/;
const KINDS = ['upcoming-meeting', 'context'];
const object = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

// Shared with mcp/minuteshelf-mcp.js: one agent and one client request ID are one proposal.
function proposalId(agentName, clientRequestId) {
  return `p-${crypto.createHash('sha256').update(`${agentName}\n${clientRequestId}`).digest('hex').slice(0, 32)}`;
}
// Self-reported by the agent at MCP initialize; for display, not trust.
function agentOf(name) { return /claude/i.test(name) ? 'claude-code' : /codex/i.test(name) ? 'codex' : null; }

class Rejection extends Error { constructor(reasons) { super(reasons[0]); this.reasons = reasons; } }
const reject = (...reasons) => { throw new Rejection(reasons); };

function parseEnvelope(value, fileId) {
  if (!object(value)) reject('The proposal is not a JSON object.');
  if (value.schemaVersion !== 1) reject(`Unknown proposal schema version: ${JSON.stringify(value.schemaVersion)}.`);
  if (value.id !== fileId) reject('The proposal ID does not match its file name.');
  if (!KINDS.includes(value.kind)) reject(`Unknown proposal kind: ${JSON.stringify(value.kind)}.`);
  if (typeof value.clientRequestId !== 'string' || !REQUEST_ID.test(value.clientRequestId)) reject('clientRequestId is missing or invalid.');
  if (!object(value.agent) || typeof value.agent.name !== 'string' || !value.agent.name || value.agent.name.length > 100) reject('The agent name is missing.');
  if (value.id !== proposalId(value.agent.name, value.clientRequestId)) reject('The proposal ID does not match the agent and client request ID.');
  if (typeof value.createdAt !== 'string' || !Number.isFinite(Date.parse(value.createdAt))) reject('createdAt is missing or invalid.');
  if (!object(value.payload)) reject('The proposal has no payload.');
  return value;
}

function oneLine(value, max, label) {
  const text = typeof value === 'string' ? value.normalize('NFC').trim() : '';
  if (!text || packs.CONTROL.test(text) || [...text].length > max) reject(`${label} must be one line of 1 to ${max} characters.`);
  return text;
}

class AgentInbox {
  // busy: true while a recording starts, runs or is saved. The inbox shares the
  // recorder service's event loop, so it waits until then.
  constructor({ dataDir, store, lifecycle, agentAccess, upcoming, projects, busy = () => false, log = message => console.error(`Agent inbox: ${message}`) }) {
    Object.assign(this, { store, lifecycle, agentAccess, upcoming, projects, busy, log });
    this.root = path.join(dataDir, 'agent-inbox');
    this.pending = path.join(this.root, 'pending'); this.done = path.join(this.root, 'done');
    this.timer = null; this.lastPrune = 0;
  }
  ensure() {
    for (const directory of [this.root, this.pending, this.done]) { fs.mkdirSync(directory, { recursive: true, mode: 0o700 }); packs.realDirectory(directory); }
  }
  // Called once the service listens: the first tick runs on the next turn of the
  // event loop, then on a short timer. Never throws.
  start(intervalMs = 2000) {
    try { this.ensure(); } catch (error) { this.log(error.message); }
    this.timer = setInterval(() => this.tick(), intervalMs); this.timer.unref();
    setImmediate(() => { if (this.timer) this.tick(); });
    return this;
  }
  stop() { clearInterval(this.timer); this.timer = null; }
  // No inbox work and no pruning while a recording starts, runs or is saved.
  tick() {
    try {
      let busy;
      try { busy = this.busy(); } catch { busy = true; } // Unknown counts as recording.
      if (busy) return;
      this.processPending(); this.prune();
    } catch (error) { this.log(error.message); }
  }

  // Oldest first, a bounded number per call: the work per tick stays small.
  processPending(limit = PER_TICK) {
    this.ensure();
    const files = this.scanPending();
    files.sort((a, b) => a.mtimeMs - b.mtimeMs || a.id.localeCompare(b.id));
    const results = [];
    for (const item of files.slice(0, Math.min(limit, MAX_PENDING))) {
      try { results.push(this.processOne(item)); } catch (error) { this.log(`${item.id}: ${error.message}`); }
    }
    return results;
  }
  // At most MAX_SCAN directory entries; stale temporaries are removed on the way.
  scanPending(now = Date.now()) {
    const files = [], directory = fs.opendirSync(this.pending);
    try {
      for (let entry, scanned = 0; scanned < MAX_SCAN && (entry = directory.readSync()); scanned++) {
        const file = path.join(this.pending, entry.name);
        if (/^\..*\.tmp$/.test(entry.name)) {
          // An MCP write that crashed before its rename. Only regular files, only when old.
          try { const stat = fs.lstatSync(file); if (stat.isFile() && now - stat.mtimeMs > STALE_TEMPORARY_MS) fs.unlinkSync(file); } catch {}
          continue;
        }
        const match = /^(p-[a-f0-9]{32})\.json$/.exec(entry.name);
        if (!match) continue;
        let stat; try { stat = fs.lstatSync(file); } catch { continue; }
        files.push({ id: match[1], file, stat, mtimeMs: stat.mtimeMs });
      }
    } finally { directory.closeSync(); }
    return files;
  }
  processOne({ id, file, stat }) {
    const receiptFile = path.join(this.done, `${id}.json`);
    if (fs.existsSync(receiptFile)) { fs.rmSync(file, { force: true }); return { id, status: 'already-processed' }; }
    let proposal = null, outcome;
    try {
      if (!stat.isFile()) reject('The proposal is not a regular file.');
      if (stat.size > MAX_BYTES) reject(`The proposal is larger than ${MAX_BYTES / 1024} KB.`);
      let value;
      try { value = JSON.parse(this.readRegular(file)); } catch (error) { if (error instanceof Rejection) throw error; reject('The proposal is not valid JSON.'); }
      proposal = parseEnvelope(value, id);
      outcome = { status: 'applied', reasons: [], result: {}, ...this.apply(proposal) };
    } catch (error) {
      if (!(error instanceof Rejection)) throw error; // Unexpected failure: keep the pending file and retry later.
      outcome = { status: 'rejected', reasons: error.reasons, result: {} };
    }
    const receipt = { ...(proposal || { id }), receipt: { ...outcome, processedAt: new Date().toISOString() } };
    atomicWrite(receiptFile, JSON.stringify(receipt, null, 2) + '\n');
    fs.rmSync(file, { force: true });
    return { id, ...receipt.receipt };
  }
  readRegular(file) {
    const descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const stat = fs.fstatSync(descriptor);
      if (!stat.isFile()) reject('The proposal is not a regular file.');
      if (stat.size > MAX_BYTES) reject(`The proposal is larger than ${MAX_BYTES / 1024} KB.`);
      return fs.readFileSync(descriptor, 'utf8');
    } finally { fs.closeSync(descriptor); }
  }
  apply(proposal) {
    const origin = { by: 'agent', agent: agentOf(proposal.agent.name), proposalId: proposal.id };
    return proposal.kind === 'upcoming-meeting' ? this.applyUpcoming(proposal, origin) : this.applyContext(proposal, origin);
  }
  applyUpcoming(proposal, origin) {
    const payload = proposal.payload, reasons = [];
    for (const key of Object.keys(payload)) if (!['title', 'startsAt', 'project', 'participants'].includes(key)) reject(`Unknown field in the upcoming meeting: ${key}.`);
    const title = oneLine(payload.title, 300, 'title');
    let startsAt = null;
    if (payload.startsAt !== undefined && payload.startsAt !== null) {
      if (typeof payload.startsAt !== 'string' || payload.startsAt.length > 40 || !Number.isFinite(Date.parse(payload.startsAt))) reject('startsAt must be an ISO 8601 time.');
      startsAt = new Date(payload.startsAt).toISOString();
    }
    const participants = payload.participants === undefined ? [] : payload.participants;
    if (!Array.isArray(participants) || participants.length > 50) reject('participants must be a list of at most 50 names.');
    const names = [...new Set(participants.map((name, index) => oneLine(name, 100, `participants[${index}]`)))];
    let projectId = null;
    if (payload.project !== undefined && payload.project !== null) {
      const wanted = oneLine(payload.project, 200, 'project');
      let list = [];
      try { list = this.projects.read().projects; } catch {}
      const found = list.find(p => p.id === wanted) || list.find(p => p.name.toLowerCase() === wanted.toLowerCase());
      if (found) projectId = found.id; else reasons.push(`No project matches "${wanted}"; the upcoming meeting has no project.`);
    }
    const upcoming = this.upcoming.create({ title, startsAt, projectId, participants: names },
      { by: 'agent', agent: origin.agent, proposalId: proposal.id }, { id: idForProposal(proposal.id) });
    return { reasons, result: { upcomingId: upcoming.id } };
  }
  applyContext(proposal, origin) {
    const { target, ...content } = proposal.payload;
    for (const key of Object.keys(content)) if (!['glossary', 'brief', 'sources'].includes(key)) reject(`Unknown field in the context: ${key}.`);
    if (!object(target) || Object.keys(target).length !== 1) reject('The target must name exactly one meeting_id or upcoming_id.');
    const parsed = packs.parseContent(content);
    if (parsed.reasons) reject(...parsed.reasons);
    if (target.meetingId !== undefined) {
      const id = target.meetingId;
      if (typeof id !== 'string' || !MEETING_ID.test(id)) reject('The target meeting ID is invalid.');
      const directory = this.meetingDirectory(id);
      const current = this.readCurrent(() => packs.readPack(packs.packFile(directory, true)));
      if (current?.origin.proposalId === proposal.id) return { result: { meetingId: id } }; // Replay after a crash.
      this.refuseOperatorEdit(current, 'meeting');
      packs.writePack(directory, packs.makePack(parsed.value, origin));
      return { result: { meetingId: id } };
    }
    if (target.upcomingId !== undefined) {
      const id = target.upcomingId;
      if (typeof id !== 'string' || !UPCOMING_ID.test(id)) reject('The target upcoming meeting ID is invalid.');
      let upcoming;
      try { upcoming = this.upcoming.get(id); } catch { reject(`No upcoming meeting has the ID ${id}.`); }
      if (upcoming.state !== 'open') reject(`The upcoming meeting ${id} is ${upcoming.state}; add context to the recorded meeting instead.`);
      const current = this.readCurrent(() => this.upcoming.pack(id));
      if (current?.origin.proposalId === proposal.id) return { result: { upcomingId: id } };
      this.refuseOperatorEdit(current, 'upcoming meeting');
      this.upcoming.writePack(id, packs.makePack(parsed.value, { ...origin, upcomingId: id }));
      return { result: { upcomingId: id } };
    }
    reject('The target must name meeting_id or upcoming_id.');
  }
  readCurrent(read) {
    // A damaged pack is replaced; an operator's pack never is.
    try { return read(); } catch (error) { if (error.statusCode === 422) return null; throw error; }
  }
  refuseOperatorEdit(current, what) {
    if (current?.origin.by === 'operator') reject(`The operator edited this ${what}'s context pack in MinuteShelf, so agent proposals do not replace it. Ask the operator to change it in the app, or to delete it there first.`);
  }
  meetingDirectory(id) {
    const directory = this.store.dir(id);
    let stat;
    try { stat = fs.lstatSync(directory); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      if (fs.existsSync(path.join(this.lifecycle.root, id))) reject(`The meeting ${id} is in Recently Deleted.`);
      reject(`No meeting has the ID ${id}.`);
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) reject(`The meeting ${id} is not a regular local archive.`);
    try { this.store.manifest(id); } catch { reject(`The meeting ${id} has no readable manifest.`); }
    let access;
    try { access = this.agentAccess.read(id); } catch { access = { read: false }; }
    if (!access.read) reject(`Agent access is off for the meeting ${id}. The operator controls this in MinuteShelf.`);
    return directory;
  }
  // Receipts older than 30 days; at most once an hour.
  prune(now = Date.now()) {
    if (now - this.lastPrune < 3600 * 1000) return 0;
    this.lastPrune = now; let removed = 0;
    for (const entry of fs.readdirSync(this.done, { withFileTypes: true })) {
      if (!entry.isFile() || !/^p-[a-f0-9]{32}\.json$/.test(entry.name)) continue;
      const file = path.join(this.done, entry.name);
      try { if (now - fs.lstatSync(file).mtimeMs > KEEP_RECEIPTS_MS) { fs.unlinkSync(file); removed++; } } catch {}
    }
    return removed;
  }
}
module.exports = { AgentInbox, proposalId, agentOf, MAX_BYTES, MAX_PENDING, PROPOSAL };
