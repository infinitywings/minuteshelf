// Upcoming meetings: prepared, not yet recorded. One folder each:
// <data>/upcoming/<id>/upcoming.json and an optional pack.json (context-pack format).
// { schemaVersion: 1, id, title, startsAt, projectId, participants, state: open|used|dismissed,
//   meetingId, createdAt, origin }
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { atomicWrite } = require('./archive-store');
const packs = require('./context-pack');

const ID = /^u-[a-f0-9]{32}$/;
const STATES = ['open', 'used', 'dismissed'];
const object = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const fail = packs.fail;

// An agent's upcoming meeting takes its ID from the proposal ID, so a replayed
// proposal finds the meeting it already created, and an agent can attach a
// context pack to it before the app has run. Others get a random ID.
const idForProposal = proposalId => `u-${/^p-([a-f0-9]{32})$/.exec(proposalId)[1]}`;

function read(file) {
  let value;
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 64 * 1024) return null; // A regular file of a bounded size: it is read while a recording starts.
    value = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch { return null; }
  if (!object(value) || value.schemaVersion !== 1 || !ID.test(value.id) || typeof value.title !== 'string' || !STATES.includes(value.state)) return null;
  return value;
}

class UpcomingStore {
  constructor(dataDir) { this.root = path.join(dataDir, 'upcoming'); }
  ensureRoot() { fs.mkdirSync(this.root, { recursive: true, mode: 0o700 }); return packs.realDirectory(this.root); }
  // The folder of an existing upcoming meeting, never through a symbolic link.
  directory(id) {
    if (typeof id !== 'string' || !ID.test(id)) throw fail('Invalid upcoming meeting ID.', 400);
    const directory = path.join(this.root, id);
    try { packs.realDirectory(this.root); packs.realDirectory(directory); }
    catch (error) { if (error.code === 'ENOENT') throw fail('Upcoming meeting not found.', 404); throw error; }
    return directory;
  }
  get(id) {
    const value = read(path.join(this.directory(id), 'upcoming.json'));
    if (!value || value.id !== id) throw fail('The upcoming meeting file is damaged.', 422);
    return value;
  }
  pack(id) { return packs.readPack(packs.packFile(this.directory(id), false)); }
  writePack(id, pack) { return packs.writePack(this.directory(id), pack, { nested: false }); }
  // details are parsed by the caller (the inbox): title, startsAt, projectId, participants.
  create(details, origin, { id = `u-${crypto.randomBytes(16).toString('hex')}`, now = new Date() } = {}) {
    const directory = path.join(this.ensureRoot(), id);
    try { fs.mkdirSync(directory, { mode: 0o700 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    packs.realDirectory(directory);
    const existing = read(path.join(directory, 'upcoming.json'));
    if (existing) return existing; // Idempotent: a replay returns what the first run wrote.
    const value = { schemaVersion: 1, id, title: details.title, startsAt: details.startsAt, projectId: details.projectId,
      participants: details.participants, state: 'open', meetingId: null, createdAt: now.toISOString(), origin };
    atomicWrite(path.join(directory, 'upcoming.json'), JSON.stringify(value, null, 2) + '\n');
    return value;
  }
  save(value) { atomicWrite(path.join(this.directory(value.id), 'upcoming.json'), JSON.stringify(value, null, 2) + '\n'); return value; }
  // The open meetings' values and folders, unordered.
  open() {
    let entries;
    try { packs.realDirectory(this.root); entries = fs.readdirSync(this.root, { withFileTypes: true }); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    return entries.filter(entry => entry.isDirectory() && ID.test(entry.name)).flatMap(entry => {
      const value = read(path.join(this.root, entry.name, 'upcoming.json'));
      return value && value.id === entry.name && value.state === 'open' ? [{ value, folder: path.join(this.root, entry.name) }] : [];
    });
  }
  openFolders() { return this.open().map(item => item.folder); }
  // Open meetings, soonest first; those without a time after the timed ones.
  list() {
    return this.open().map(({ value }) => {
      let pack = null;
      try { pack = this.pack(value.id); } catch (error) { pack = { error: error.message }; }
      return { ...value, pack };
    }).sort((a, b) => (a.startsAt ? 0 : 1) - (b.startsAt ? 0 : 1) || String(a.startsAt).localeCompare(String(b.startsAt)) || a.createdAt.localeCompare(b.createdAt));
  }
  dismiss(id) {
    const value = this.get(id);
    if (value.state === 'dismissed') return value;
    if (value.state === 'used') throw fail('This upcoming meeting was already recorded.', 409);
    return this.save({ ...value, state: 'dismissed', dismissedAt: new Date().toISOString() });
  }
  markUsed(id, meetingId) {
    const value = this.get(id);
    if (value.state === 'used' && value.meetingId === meetingId) return value;
    if (value.state !== 'open') throw fail(`This upcoming meeting is ${value.state}.`, 409);
    return this.save({ ...value, state: 'used', meetingId, usedAt: new Date().toISOString() });
  }
}
module.exports = { UpcomingStore, idForProposal, ID };
