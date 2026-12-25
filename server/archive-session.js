const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { atomicWrite, readJSON, isLive, jsonLines, indexRecords, recoverWav } = require('./archive-store');
const { tailName } = require('./media-export');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

// Bind consent to both kind and ID. Window and display IDs can overlap; a
// window preview must never authorize recording an entire display.
function captureTarget(input) {
  if (typeof input === 'number') input = { windowID: input }; // legacy preview caller
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Select a window or display.');
  let target;
  if (Object.hasOwn(input, 'target')) {
    if (Object.hasOwn(input, 'windowID') || Object.hasOwn(input, 'displayID')) throw new Error('Choose exactly one recording target.');
    target = input.target;
    if (!target || typeof target !== 'object' || Array.isArray(target)
      || Object.keys(target).length !== 2 || Object.keys(target).some(key => !['kind', 'id'].includes(key))) throw new Error('Invalid recording target.');
  } else {
    if (Object.hasOwn(input, 'displayID')) throw new Error('A display requires an explicit target kind.');
    target = { kind: 'window', id: input.windowID };
  }
  if (!['window', 'display'].includes(target.kind) || !Number.isInteger(target.id) || target.id <= 0 || target.id > 0xffffffff) throw new Error('Select a valid window or display.');
  return { kind: target.kind, id: target.id };
}
const sameTarget = (a, b) => a?.kind === b?.kind && a?.id === b?.id;
// Why a recorder exited before it recorded: the last error it printed, else its last line, else its exit.
function startupExit(file, { code, signal }) {
  let lines = [];
  try { lines = fs.readFileSync(file, 'utf8').slice(-4000).split('\n').map(line => line.trim()).filter(Boolean); } catch {}
  const said = lines.map(line => { try { return JSON.parse(line)?.detail; } catch { return null; } }).findLast(detail => typeof detail === 'string' && detail.trim()) || lines.at(-1);
  return said ? `The recorder stopped before recording started: ${said.slice(0, 500)}` : `The recorder stopped before recording started (${signal ? `signal ${signal}` : `exit code ${code}`}).`;
}

class SessionManager {
  constructor(store, config, binary = path.join(__dirname, '..', '.build', 'archivecap')) {
    this.store = store; this.config = config; this.binary = binary; this.starting = false; this.startTimeoutMs = 30000;
    this.previews = new Map();
  }
  async native(args, timeoutMs = 30000) {
    if (!fs.existsSync(this.binary)) throw new Error('Build the native helper with npm run build:native first.');
    return new Promise((resolve, reject) => {
      const child = spawn(this.binary, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      let output = '', diagnostic = '';
      const timer = setTimeout(() => { child.kill(); reject(new Error('Native request timed out; check macOS permission dialogs')); }, timeoutMs);
      child.stdout.on('data', data => { output += data; if (output.length > 4e6) child.kill(); });
      child.stderr.on('data', data => { diagnostic = (diagnostic + data).slice(-4000); });
      child.on('error', error => { clearTimeout(timer); reject(error); });
      child.on('close', code => {
        clearTimeout(timer);
        let response;
        try { response = JSON.parse(output.trim()); } catch { return reject(new Error(diagnostic || 'Invalid native response')); }
        if (code || response.event === 'error') return reject(new Error(response.detail || diagnostic || `Native exit ${code}`));
        resolve(response);
      });
    });
  }
  sources() { return this.native(['list']); }
  permissions() { return this.native(['permissions']); }
  requestPermissions(input = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).some(key => !['screen', 'microphone'].includes(key))
      || Object.values(input).some(value => typeof value !== 'boolean')
      || !(input.screen || input.microphone)) throw new Error('Choose the screen or microphone permission to request.');
    const args = ['request-permissions'];
    if (input.screen) args.push('--screen');
    if (input.microphone) args.push('--mic');
    return this.native(args, 120000);
  }
  openPermissionSettings(permission) {
    if (!['screen', 'microphone'].includes(permission)) throw new Error('Invalid permission setting.');
    return this.native(['open-settings', '--permission', permission]);
  }
  async ensurePermissions(microphone, { request = true } = {}) {
    let state = await this.permissions();
    const screenNeeded = state.screenRecording !== 'granted';
    const microphoneNeeded = microphone && state.microphone !== 'granted';
    if (request && (screenNeeded || microphoneNeeded)) state = await this.requestPermissions({ screen: screenNeeded, microphone: microphoneNeeded });
    if (state.screenRecording !== 'granted') throw Object.assign(new Error('Allow Screen & System Audio Recording in System Settings, then check again. Restart the app if macOS asks you to.'), { statusCode: 403 });
    if (microphone && state.microphone !== 'granted') throw Object.assign(new Error('Allow microphone access in System Settings, or turn off Save microphone.'), { statusCode: 403 });
  }
  async preview(input) {
    const target = captureTarget(input);
    const response = await this.native(['preview', `--${target.kind}`, String(target.id)]);
    const previewID = crypto.randomUUID();
    this.previews.set(previewID, { target, expires: Date.now() + 120000 });
    for (const [id, p] of this.previews) if (p.expires < Date.now()) this.previews.delete(id);
    return { ...response, target, previewID };
  }
  // whileStarting(meetingId) runs once the recorder is launched, while it starts: work that must not delay the start.
  // confirmedBy: the agent that started this recording ({ kind, name, version, at }), instead of the operator. Then no
  // macOS permission dialog is opened. It never comes from `body`.
  async start(body, { whileStarting, confirmedBy } = {}) {
    if (this.starting || this.store.active().length) throw Object.assign(new Error('A recording is already running.'), { statusCode: 409 });
    const target = captureTarget(body);
    const p = this.previews.get(body.previewID);
    const previewTarget = p?.target || (p && { kind: 'window', id: p.windowID });
    if (!p || !sameTarget(previewTarget, target) || p.expires < Date.now() || body.confirmed !== true) throw new Error('Review and confirm a fresh preview of the selected window or display before recording.');
    if (typeof body.microphone !== 'boolean' || typeof body.systemAudio !== 'boolean') throw new Error('Explicitly choose whether to save each audio source.');
    if (![15, 30].includes(body.fps)) throw new Error('Frame rate must be 15 or 30 fps.');
    this.starting = true;
    let meeting;
    try {
      await this.ensurePermissions(body.microphone, { request: !confirmedBy });
      const available = await this.sources();
      const source = (target.kind === 'display' ? available.displays || [] : available.windows || []).find(value => value.id === target.id);
      if (!source) throw new Error(`The selected ${target.kind} is no longer available. Select another ${target.kind}.`);
      if (body.microphone && !available.microphones.some(m => m.id === body.microphoneID)) throw new Error('Select an available microphone.');
      if (this.previews.get(body.previewID) !== p || p.expires < Date.now()) throw new Error('The preview expired during permission or device checks. Review and confirm the target again.');
      await this.beforeStart?.();
      const selection = { target, [target.kind]: source, microphone: body.microphone, microphoneID: body.microphone ? body.microphoneID : null,
        systemAudio: body.systemAudio, ...(confirmedBy ? { confirmedBy } : { userConfirmedAt: new Date().toISOString() }) };
      const preset = { ...this.config.recording, fps: body.fps };
      meeting = this.store.create(selection, preset, body.title, { agentRead: body.agentRead });
      const args = ['record', '--dir', this.store.raw(meeting.id), `--${target.kind}`, String(target.id),
        '--fps', String(preset.fps), '--max-edge', String(preset.maxLongEdgePixels), '--bitrate', String(preset.bitrate),
        '--segment-seconds', String(preset.segmentSeconds)];
      if (body.microphone) args.push('--mic', '--mic-device', body.microphoneID);
      if (body.systemAudio) args.push('--system-audio');
      // The recorder reports a failure before its event log exists on stdout. A file, not a pipe, keeps it: the
      // recorder outlives this service.
      const output = path.join(this.store.dir(meeting.id), 'recorder-output.log'), descriptor = fs.openSync(output, 'a', 0o600);
      let child;
      try { child = spawn(this.binary, args, { detached: true, stdio: ['ignore', descriptor, descriptor] }); } finally { fs.closeSync(descriptor); }
      let spawnError, exited = null;
      child.on('error', error => { spawnError = error; });
      child.on('exit', (code, signal) => { exited = { code, signal }; });
      child.unref();
      try { whileStarting?.(meeting.id); } catch (error) { console.error(`Meeting ${meeting.id}: ${error.message}`); }
      const until = Date.now() + this.startTimeoutMs;
      while (Date.now() < until) {
        if (spawnError) throw spawnError;
        const gone = exited; // Read before its files, so what it wrote before exiting is seen.
        const status = this.store.status(meeting.id);
        if (isLive(status) && status.state === 'recording') return this.store.refresh(meeting.id);
        const error = jsonLines(path.join(this.store.raw(meeting.id), 'capture_events.jsonl')).findLast(e => e.event === 'error');
        if (error) throw new Error(error.detail);
        if (gone) throw new Error(startupExit(output, gone));
        await delay(150);
      }
      // A recorder that never reported recording is stopped: left running it would hold the recording lock, capturing
      // nothing the app shows. One that reports recording later than this is not touched.
      if (!exited) {
        const status = this.store.status(meeting.id);
        if (isLive(status) && status.state === 'recording') return this.store.refresh(meeting.id);
        for (const [signal, waitMs] of [['SIGTERM', 2000], ['SIGKILL', 1000]]) {
          if (exited) break;
          child.kill(signal);
          for (const stopBy = Date.now() + waitMs; !exited && Date.now() < stopBy;) await delay(50);
        }
      }
      throw new Error(`Recording startup timed out: the recorder did not start recording within ${Math.round(this.startTimeoutMs / 1000)} seconds and was stopped. Check the menu bar and permission dialogs. Meeting ID: ${meeting.id}`);
    } catch (error) {
      if (meeting && !isLive(this.store.status(meeting.id))) {
        meeting.status = 'failed'; meeting.startError = error.message; this.store.save(meeting);
      }
      throw error;
    } finally { this.starting = false; }
  }
  async command(id, command, values = {}) {
    const status = this.store.status(id);
    if (!isLive(status)) throw Object.assign(new Error('The recording host is not running.'), { statusCode: 409 });
    const name = `${Date.now()}-${crypto.randomUUID()}.json`;
    const root = path.join(this.store.raw(id), 'control');
    atomicWrite(path.join(root, 'inbox', name), JSON.stringify({ ...values, command }));
    const result = path.join(root, 'results', name);
    const until = Date.now() + 6000;
    while (Date.now() < until) {
      const response = readJSON(result);
      if (response) {
        fs.unlinkSync(result);
        if (!response.ok) throw new Error(response.error);
        return response;
      }
      await delay(100);
    }
    throw new Error('The recording command has not been confirmed. Check the menu bar status.');
  }
  // by: the agent that asked ({ kind: 'agent', name }); the operator when absent.
  async stop(id, { by } = {}) {
    await this.command(id, 'stop', by ? { by } : {});
    const until = Date.now() + 20000;
    while (Date.now() < until) {
      const m = this.store.refresh(id);
      if (!['recording', 'paused', 'finalizing'].includes(m.status)) return m;
      await delay(150);
    }
    return this.store.refresh(id); // honest finalizing state, never AI work
  }
  // Cumulative: recovered media is only ever added. A tail that failed moves to manifest.unrecoverable and is tried
  // again only with retryUnrecoverable. Returns this attempt's results. Originals are never changed.
  async recover(id, { retryUnrecoverable = false } = {}) {
    const manifest = this.store.refresh(id);
    if (isLive(this.store.status(id))) throw new Error('Stop recording before recovering media.');
    const directory = path.join(this.store.dir(id), 'derived', 'recovery');
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const results = [];
    const retry = retryUnrecoverable === true ? (manifest.unrecoverable || []).map(u => u.file) : [];
    for (const file of [...manifest.interruptedTail, ...retry]) {
      const source = path.join(this.store.raw(id), file);
      const base = file.replace('.partial', '').replace(/\.(wav|mp4)$/, '');
      const meta = readJSON(path.join(this.store.raw(id), base + '.json'), {});
      const outputName = file.replace('.partial', '-recovered');
      const output = path.join(directory, outputName);
      try {
        if (file.endsWith('.wav')) {
          const recovered = recoverWav(source, output);
          const index = meta.index || base + '.pts.jsonl';
          const records = indexRecords({ recovered: true, frames: recovered.frames }, path.join(this.store.raw(id), index));
          if (!records.length) { fs.rmSync(output, { force: true }); throw new Error('Its timing index covers none of its audio, so the audio cannot be placed on the meeting timeline.'); }
          const last = records.at(-1);
          results.push({ ...meta, ...recovered, file: outputName, recovered: true, status: 'recovered',
            index, endPTS: last && meta.sampleRate ? { seconds: last.pts.seconds + last.frames / meta.sampleRate } : null });
        } else {
          // What the helper says about an unreadable file ("Cannot Open") is for developers, not the operator.
          const unreadable = 'MinuteShelf could not read any picture from this unfinished video file.';
          let check;
          try { check = await this.native(['inspect', '--file', source]); } catch (error) { if (!fs.existsSync(this.binary)) throw error; throw new Error(unreadable); }
          if (!check.playable || !check.durationSeconds) throw new Error(unreadable);
          fs.copyFileSync(source, output);
          results.push({ ...meta, file: outputName, kind: 'video', bytes: fs.statSync(output).size,
            recovered: true, status: 'recovered', endPTS: { seconds: meta.startPTS?.seconds + check.durationSeconds } });
        }
      } catch (error) { results.push({ file, status: 'unrecoverable', error: error.message }); }
    }
    // Merge into the manifest as it is now, so a concurrent Recover's results are kept too.
    const current = this.store.manifest(id), kept = current.recovered || [], tried = new Set(results.map(r => r.file));
    current.recovered = [...kept, ...results.filter(r => r.recovered && !kept.some(k => k.file === r.file))];
    const recovered = new Set(current.recovered.map(r => r.file.replace('-recovered', '.partial')));
    current.unrecoverable = [...(current.unrecoverable || []).filter(u => !tried.has(u.file)),
      ...results.filter(r => !r.recovered).map(r => ({ file: r.file, reason: r.error }))].filter(u => !recovered.has(u.file));
    this.store.save(current);
    // The status, length and coverage derived from the recovered media are saved now, not when the app next reads it:
    // agents read the saved manifest. The refresh also refuses a recovered file the rest of the app cannot use, so
    // this attempt reports it as unrecoverable, not recovered.
    const refused = new Map((this.store.refresh(id).unrecoverable || []).map(u => [u.file, u.reason]));
    const outcome = results.map(r => r.recovered && refused.has(tailName(r.file)) ? { file: tailName(r.file), status: 'unrecoverable', error: refused.get(tailName(r.file)) } : r);
    const saved = this.store.manifest(id); saved.recoveryResults = outcome; this.store.save(saved);
    return outcome;
  }
}
module.exports = { SessionManager, captureTarget };
