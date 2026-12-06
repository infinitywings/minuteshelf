// Per-meeting switch for what the MinuteShelf MCP server offers to agents.
// The sidecar is part of the contract with mcp/minuteshelf-mcp.js:
// <data>/meetings/<id>/agent-access.json = { schemaVersion: 1, read, updatedAt }.
// A missing sidecar means readable. A sidecar that exists is readable only when it
// parses with `read: true`; anything else (false, damaged, wrong shape) is off.
const fs = require('node:fs');
const path = require('node:path');
const { atomicWrite, readJSON } = require('./archive-store');

const FILE = 'agent-access.json';
const fail = (message, statusCode) => Object.assign(new Error(message), { statusCode });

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
  read(id) {
    const file = path.join(this.directory(id), FILE);
    if (!fs.existsSync(file)) return { read: true, updatedAt: null };
    const value = readJSON(file);
    return { read: value?.read === true, updatedAt: typeof value?.updatedAt === 'string' ? value.updatedAt : null };
  }
  write(id, read) {
    if (typeof read !== 'boolean') throw fail('Send read as true or false.', 400);
    const value = { schemaVersion: 1, read, updatedAt: new Date().toISOString() };
    atomicWrite(path.join(this.directory(id), FILE), JSON.stringify(value, null, 2));
    return { read, updatedAt: value.updatedAt };
  }
}
module.exports = { AgentAccess, FILE };
