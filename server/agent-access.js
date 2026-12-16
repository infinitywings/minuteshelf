// Per-meeting switch for what the MinuteShelf MCP server offers to agents.
// The sidecar is part of the contract with mcp/minuteshelf-mcp.js:
// <data>/meetings/<id>/agent-access.json = { schemaVersion: 1, read, updatedAt }.
// New meetings take the data folder's default, in the same format:
// <data>/settings/agent-access-default.json (missing: readable, as before).
const fs = require('node:fs');
const path = require('node:path');
const { atomicWrite } = require('./archive-store');

const FILE = 'agent-access.json';
const fail = (message, statusCode) => Object.assign(new Error(message), { statusCode });
const OFF = Object.freeze({ read: false, updatedAt: null });

// The one rule, also in mcp/minuteshelf-mcp.js (a test runs both on the same
// files): only a missing file (ENOENT) means readable. Otherwise the file must
// be a regular file, not a link, holding { schemaVersion: 1, read: true|false };
// anything else, or any error reading it, is off.
function save(file, read) {
  if (typeof read !== 'boolean') throw fail('Send read as true or false.', 400);
  const value = { schemaVersion: 1, read, updatedAt: new Date().toISOString() };
  atomicWrite(file, JSON.stringify(value, null, 2));
  return { read, updatedAt: value.updatedAt };
}
function readSidecar(file) {
  let descriptor;
  try { descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW); }
  catch (error) { return error.code === 'ENOENT' ? { read: true, updatedAt: null } : OFF; }
  try {
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile() || stat.size > 64 * 1024) return OFF;
    const value = JSON.parse(fs.readFileSync(descriptor, 'utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value) || value.schemaVersion !== 1 || typeof value.read !== 'boolean') return OFF;
    return { read: value.read, updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : null };
  } catch { return OFF; } finally { fs.closeSync(descriptor); }
}

class AgentAccess {
  constructor({ store, lifecycle }) { Object.assign(this, { store, lifecycle }); }
  directory(id) {
    const directory = this.store.dir(id);
    let stat;
    try { stat = fs.lstatSync(directory); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      if (fs.existsSync(path.join(this.lifecycle.root, id))) throw fail('Restore this meeting from Recently Deleted before changing agent access.', 409);
      throw fail('Meeting not found.', 404);
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw fail('The meeting directory is not a regular local archive.', 409);
    return directory;
  }
  read(id) { return readSidecar(path.join(this.directory(id), FILE)); }
  write(id, read) { return save(path.join(this.directory(id), FILE), read); }
  // The default follows the sidecar rule: missing means readable, a damaged file means off.
  defaultFile() { return path.join(path.dirname(this.store.root), 'settings', 'agent-access-default.json'); }
  readDefault() { return readSidecar(this.defaultFile()); }
  writeDefault(read) {
    fs.mkdirSync(path.dirname(this.defaultFile()), { recursive: true, mode: 0o700 });
    return save(this.defaultFile(), read);
  }
  // For a meeting being created: called before its manifest exists, so no
  // reader sees the meeting before its access is decided. `read` is the start
  // request's choice, else the default. Off must hold, since a missing file
  // means readable: failing to write it stops the recording from starting.
  applyDefault(directory, read = this.readDefault().read) {
    try { save(path.join(directory, FILE), read); } catch (error) { throw Object.assign(error, { stopsRecording: !read }); }
  }
}
module.exports = { AgentAccess, FILE, readSidecar };
