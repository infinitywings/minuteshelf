// Private stdio contract for the native development app. No shell commands or
// paths are accepted over stdin. The independent recorder is never killed here.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const readline = require('node:readline');
const { spawnSync } = require('node:child_process');
const { createRecorderServer } = require('../server/index');
const { atomicWrite } = require('../server/archive-store');
const { CONTRACT: controlContract } = require('../server/agent-control');

function appVersion() {
  // Development: package.json. App bundle: Resources/build-info.json above runtime/.
  for (const file of [path.join(__dirname, '..', 'package.json'), path.join(__dirname, '..', '..', 'build-info.json')]) {
    try { const version = JSON.parse(fs.readFileSync(file, 'utf8')).version; if (typeof version === 'string') return version; } catch {}
  }
  return 'unknown';
}
// Tells the bundled MCP server which data format this app writes. Rewritten
// only when its content differs, so an unchanged start leaves the file alone.
function writeAgentContract(dataDir) {
  const file = path.join(dataDir, 'agent-contract.json');
  const content = JSON.stringify({ schemaVersion: 1, appVersion: appVersion(), dataDirectory: fs.realpathSync(dataDir), control: controlContract }, null, 2) + '\n';
  let current = null;
  try { current = fs.readFileSync(file, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (current !== content) atomicWrite(file, content);
}

// A pid alone is not an owner: after a crash the pid can belong to another
// process. The owner is the pid whose start time matches the lock.
function ownerRunning(owner) {
  if (!Number.isSafeInteger(owner?.pid) || owner.pid <= 0) return false;
  try { process.kill(owner.pid, 0); } catch (error) { if (error.code === 'ESRCH') return false; }
  const ps = spawnSync('/bin/ps', ['-o', 'lstart=', '-p', String(owner.pid)], { encoding: 'utf8' });
  if (ps.error) return true; // Cannot verify: never share the data folder.
  const started = Date.parse(ps.stdout.trim());
  return Number.isFinite(started) && Math.abs(started - Date.parse(owner.startedAt)) < 3000;
}
// One server per data folder. Returns a release function.
function lockDataDirectory(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const file = path.join(dataDir, 'server.lock');
  const mine = JSON.stringify({ pid: process.pid, startedAt: new Date(performance.timeOrigin).toISOString(), token: crypto.randomUUID() });
  const read = () => { try { return fs.readFileSync(file, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } };
  for (let attempt = 0; attempt < 3; attempt++) {
    try { fs.writeFileSync(file, mine, { flag: 'wx', mode: 0o600 }); return () => { if (read() === mine) fs.rmSync(file, { force: true }); }; }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    const text = read();
    let owner = null;
    try { owner = JSON.parse(text); } catch {}
    if (text !== null && ownerRunning(owner)) {
      throw Object.assign(new Error(`Another MinuteShelf service (process ${owner.pid}, started ${owner.startedAt}) is already using this data folder: ${dataDir}\n`
        + 'Quit the other MinuteShelf window, or wait for it to close, then open MinuteShelf again.'), { code: 'DATA_DIRECTORY_IN_USE' });
    }
    // Stale. Remove only the lock that was judged, not one a racing server just took.
    if (text !== null && read() === text) fs.rmSync(file, { force: true });
  }
  throw new Error(`Could not lock the data folder: ${dataDir}`);
}

function startDesktopServer(options = {}) {
  const input = options.input || process.stdin;
  const output = options.output || process.stdout;
  const dataDir = options.dataDir || process.env.MEETING_DATA || path.join(os.homedir(), 'Library', 'Application Support', 'Meeting Archive');
  const release = lockDataDirectory(dataDir);
  process.on('exit', release);
  // Agent access is optional: a failure here must not stop recording.
  try { writeAgentContract(dataDir); } catch (error) { console.error(`Agent contract: ${error.message}`); }
  const runtime = createRecorderServer({ ...options, dataDir });
  // After the app dies, stdout has no reader; a write must not crash teardown.
  output.on('error', () => {});
  const send = value => output.write(JSON.stringify(value) + '\n');
  let closing = false;
  const lines = readline.createInterface({ input, crlfDelay: Infinity });
  const close = async ({ graceMs }) => {
    closing = true;
    runtime.server.shuttingDown = true;
    runtime.inbox.stop();
    runtime.control.stop();
    try { await runtime.analysis.shutdown(); } catch (error) { console.error(`Analysis shutdown: ${error.message}`); }
    // Finish in-flight writes. A stuck media download must not hang app exit.
    const timer = setTimeout(() => runtime.server.closeAllConnections(), graceMs);
    timer.unref();
    await new Promise(resolve => runtime.server.close(() => { clearTimeout(timer); resolve(); }));
    release();
  };
  const shutdown = async () => {
    if (closing) return;
    try {
      if (runtime.sessions.starting || runtime.store.active().length) {
        send({ event: 'shutdown', ok: false, error: 'recording-active' });
        return;
      }
    } catch {
      send({ event: 'shutdown', ok: false, error: 'recording-status-unavailable' });
      return;
    }
    await close({ graceMs: 8000 });
    lines.close();
    input.pause();
    send({ event: 'shutdown', ok: true });
    options.onClosed?.();
  };
  // stdin closes when the app exits or crashes. Nobody is left to confirm a
  // quit or to download, so do not wait for either. The native recorder is a
  // separate process and keeps recording.
  lines.on('close', async () => {
    if (closing) return;
    options.onParentGone?.();
    await close({ graceMs: 0 });
    options.onClosed?.();
  });
  lines.on('line', line => {
    if (line.length > 1024) return send({ event: 'error', error: 'invalid-command' });
    try {
      const command = JSON.parse(line);
      if (command?.command !== 'shutdown' || Object.keys(command).length !== 1) throw new Error('Invalid command');
      shutdown();
    } catch { send({ event: 'error', error: 'invalid-command' }); }
  });
  runtime.server.listen(0, '127.0.0.1', () => {
    const port = runtime.server.address().port;
    send({ url: `http://127.0.0.1:${port}/`, port, token: runtime.token,
      nodeVersion: process.version, nodeExecPath: process.execPath });
    // Agent proposals: only once the app has its address, then every few seconds,
    // a few small files at a time, never while recording. Failures are logged.
    // Agents' recording requests: also while recording.
    if (!closing) { runtime.inbox.start(options.inboxIntervalMs); runtime.control.start(); }
  });
  return { ...runtime, shutdown };
}

if (require.main === module) {
  let runtime;
  try {
    runtime = startDesktopServer({
      onClosed: () => { process.exitCode = 0; },
      // Analysis children or a stuck socket must not keep an orphan alive.
      onParentGone: () => { setTimeout(() => process.exit(0), 10000).unref(); }
    });
  } catch (error) {
    // The app shows stderr when the service exits before it is ready.
    console.error(error.message);
    process.exitCode = 1;
  }
  if (runtime) {
    process.on('SIGTERM', runtime.shutdown);
    process.on('SIGINT', runtime.shutdown);
    runtime.server.on('error', error => { console.error(error.message); process.exit(1); });
  }
}
module.exports = { startDesktopServer, lockDataDirectory, writeAgentContract };
