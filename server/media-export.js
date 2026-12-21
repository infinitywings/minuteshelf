const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { atomicWrite, readJSON, indexRecords, isLive, audioSpans, JITTER_SECONDS } = require('./archive-store');
const { relativeFile } = require('./meeting-artifacts');
const { timelineMedia } = require('./archive-timeline');
const fail = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });
// The worker stops itself after 2 minutes without progress; this is the
// server's backstop for a worker that cannot (a hung process, an old build).
const STALL_MS = 5 * 60 * 1000, KILL_GRACE_MS = 5000;
const RUNNING = ['queued', 'processing'], ABANDONED = ['failed', 'cancelled', 'interrupted'];
// A job that did not finish keeps only its record and log. Its partial and
// temporary media, and any file it published before failing, are removed.
function prune(directory) {
  for (const name of fs.readdirSync(directory)) {
    if (!['export-status.json', 'worker.log'].includes(name)) fs.rmSync(path.join(directory, name), { recursive: true, force: true });
  }
}

function exportPlan(archives, id, { audioSources = ['system', 'microphone'] } = {}) {
  const manifest = archives.refresh(id);
  if (isLive(archives.status(id)) || ['starting', 'recording', 'paused', 'finalizing'].includes(manifest.status)) throw fail('Stop and save the recording before exporting.', 409);
  if (!Array.isArray(audioSources) || audioSources.some(s => !['system', 'microphone'].includes(s))) throw fail('Invalid audio source.');
  const origin = manifest.timeline?.originPTS?.seconds;
  if (!Number.isFinite(origin)) throw fail('The recording has no unified timeline and cannot be merged safely.');
  const segments = timelineMedia(manifest).filter(s => s.kind === 'video' || audioSources.includes(s.kind));
  const video = [], audio = [];
  for (const s of segments) {
    if (!Number.isFinite(s.startPTS?.seconds) || !Number.isFinite(s.endPTS?.seconds) || s.endPTS.seconds <= s.startPTS.seconds) throw fail('Invalid media time range.');
    const directory = s.recovered ? 'derived/recovery' : 'raw', relative = `${directory}/${s.file}`;
    relativeFile(archives.dir(id), relative);
    const item = { path: relative, startSeconds: s.startPTS.seconds - origin, durationSeconds: s.endPTS.seconds - s.startPTS.seconds };
    if (item.startSeconds < -JITTER_SECONDS) throw fail('Media PTS precedes the session origin.');
    item.startSeconds = Math.max(0, item.startSeconds);
    if (s.kind === 'video') video.push(item);
    else {
      let index;
      try { index = relativeFile(archives.dir(id), `raw/${s.index}`); }
      catch (error) { if (error.statusCode === 404) throw fail(`Audio is missing its PTS index: ${s.file}. Without it the audio cannot be placed on the meeting timeline.`); throw error; }
      audio.push({ ...item, source: s.kind, sampleRate: s.sampleRate, spans: audioSpans(s, indexRecords(s, index), origin) });
    }
  }
  if (!video.length && !audio.length) throw fail('No committed media is available to export.');
  video.sort((a, b) => a.startSeconds - b.startSeconds);
  const usedSources = [...new Set(audio.map(a => a.source))];
  // The meeting timeline's length (archive-timeline.js), which the page checks prepared audio against.
  const durationSeconds = manifest.durationSeconds;
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) throw fail('Unsupported meeting duration.');
  // The export and analysis helpers (native/ArchiveExport.swift, AnalysisMedia.swift, LocalSpeechCore.swift) take at most 24 hours.
  if (durationSeconds > MAX_DURATION_SECONDS) throw fail(`This recording is ${clock(durationSeconds)} long. Export and analysis handle at most 24 hours of one recording. The recorded files are kept unchanged.`);
  // Breaks in the audio, not segment files: a clean recording in short segments is one unbroken run.
  if (audioRuns(audio).length > 20000) throw fail('The timeline is too fragmented: its audio has more than 20,000 breaks. Check its PTS before exporting; no potentially unsynchronized file was generated.');
  return { schemaVersion: 'meeting-export-plan-1', meetingId: id, originPTS: origin, durationSeconds,
    video, audio, audioSources: usedSources, mixedAudioGainPerSource: usedSources.length > 1 ? 0.5 : 1,
    jitterToleranceMs: JITTER_SECONDS * 1000, gapPolicy: 'preserve-time-black-video-silent-audio', knownGaps: manifest.gaps,
    interruptedTail: manifest.interruptedTail, rawUnchanged: true };
}
const MAX_DURATION_SECONDS = 86400;
function clock(seconds) {
  const whole = Math.round(seconds), h = Math.floor(whole / 3600), m = Math.floor(whole % 3600 / 60), s = whole % 60;
  return `${h} h ${m} min ${s} s`;
}
// Each source's audio as unbroken runs [start, end] in seconds: spans that continue one another within the PTS jitter
// tolerance, across segment files, are one run, as the analysis helper reads them.
function audioRuns(audio) {
  const bySource = new Map();
  for (const item of audio) for (const span of item.spans) {
    if (!bySource.has(item.source)) bySource.set(item.source, []);
    bySource.get(item.source).push([span.startSeconds, span.startSeconds + span.frames / item.sampleRate]);
  }
  return [...bySource.values()].flatMap(spans => {
    const runs = [];
    for (const [start, end] of spans.sort((a, b) => a[0] - b[0])) {
      const last = runs.at(-1);
      if (last && start - last[1] <= JITTER_SECONDS) last[1] = Math.max(last[1], end); else runs.push([start, end]);
    }
    return runs;
  });
}
function workerLive(state) {
  if (!state?.pid || !RUNNING.includes(state.status)) return false;
  try { process.kill(state.pid, 0); } catch { return false; }
  const command = spawnSync('/bin/ps', ['-p', String(state.pid), '-o', 'comm='], { encoding: 'utf8' }).stdout?.trim() || '';
  return /(?:^|\/)archive-export$/.test(command);
}
// What a prepared file was made from: the timeline media of these kinds (their files, places and bytes), the meeting's
// length and origin. Playback preparation is reused, and an export is current, only while it is unchanged.
function mediaRevision(archives, manifest, kinds = ['video', 'system', 'microphone']) {
  const root = archives.dir(manifest.id);
  const signature = file => { const stat = fs.statSync(file); return [stat.size, stat.mtimeMs]; };
  const files = timelineMedia(manifest).filter(s => kinds.includes(s.kind)).map(s => {
    const media = relativeFile(root, `${s.recovered ? 'derived/recovery' : 'raw'}/${s.file}`);
    return [s.kind, s.file, s.startPTS, s.endPTS, s.frames, s.sampleRate, signature(media), ...(s.kind === 'video' ? [] : [signature(relativeFile(root, `raw/${s.index}`))])];
  }).sort((a, b) => a[1].localeCompare(b[1]));
  return crypto.createHash('sha256').update(JSON.stringify({ version: 1, duration: manifest.durationSeconds, origin: manifest.timeline?.originPTS, files })).digest('hex');
}
const playbackRevision = (archives, manifest) => mediaRevision(archives, manifest, ['system', 'microphone']);
class MediaExports {
  constructor(archives, artifacts, { binary = path.join(__dirname, '..', '.build', 'archive-export'), spawnWorker = spawn,
    stallMs = STALL_MS, killGraceMs = KILL_GRACE_MS } = {}) {
    this.archives = archives; this.artifacts = artifacts; this.binary = binary; this.spawnWorker = spawnWorker;
    this.stallMs = stallMs; this.killGraceMs = killGraceMs;
    // One worker runs at a time; it shares the media encoders and disk with
    // every other. Later requests wait here, in order, instead of failing.
    this.waiting = []; this.running = null; this.retryTimer = null;
  }
  // An export made before the meeting's media changed (a later Recover) is marked outOfDate, as an old playback
  // preparation is no longer offered. Exports from before exports recorded their media are not judged.
  jobs(id) {
    this.archives.manifest(id);
    const jobs = this.jobStates(id);
    if (!jobs.some(job => job.mediaRevision)) return jobs;
    let current = null;
    try { current = mediaRevision(this.archives, this.archives.refresh(id)); } catch { /* Media unreadable now: not judged. */ }
    return jobs.map(job => current && job.mediaRevision && job.purpose !== 'playback' && job.mediaRevision !== current ? { ...job, outOfDate: true } : job);
  }
  jobStates(id) {
    // Worker lifecycle is independent of the meeting manifest. A damaged old
    // archive must not prevent cancelling live exports for a new recording.
    const root = path.join(this.archives.dir(id), 'exports');
    if (!fs.existsSync(root)) return [];
    return fs.readdirSync(root).filter(id => /^[a-f0-9-]{36}$/.test(id)).map(jobId => {
      const state = this.jobState(id, path.join(root, jobId, 'export-status.json'));
      if (ABANDONED.includes(state?.status)) prune(path.join(root, jobId));
      return state;
    }).filter(Boolean).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  jobState(id, file) {
    const state = readJSON(file);
    if (!state) return null;
    if (state.status === 'queued' && !state.pid && this.waiting.some(item => item.jobId === state.id)) return state;
    if (RUNNING.includes(state.status) && !workerLive(state)) {
      // The independent worker can commit its terminal status and exit
      // between our initial read and the PID check. Preserve that commit.
      const latest = readJSON(file);
      if (!latest || !RUNNING.includes(latest.status) || latest.pid !== state.pid) return latest;
      latest.status = 'interrupted'; latest.error = 'Export was interrupted. Try exporting again; the originals are preserved.';
      atomicWrite(file, JSON.stringify(latest, null, 2));
      return latest;
    }
    // A live process proves nothing: judge by when progress last advanced.
    // updatedAt is rewritten even while the worker is stuck.
    const advancedAt = Date.parse(state.progressAt || state.startedAt || state.createdAt);
    if (RUNNING.includes(state.status) && Date.now() - advancedAt > this.stallMs) {
      return this.terminate(id, state, { status: 'failed', reason: 'stalled',
        error: `Stopped after ${Math.round(this.stallMs / 60000)} minutes without progress. Try again; the originals are preserved.` });
    }
    return state;
  }
  active() { return this.archives.ids().flatMap(id => this.jobStates(id).filter(workerLive).map(job => ({ meetingId: id, job }))); }
  playback(id, { create = false, retry = false } = {}) {
    const manifest = this.archives.refresh(id);
    if (['starting', 'recording', 'paused', 'finalizing'].includes(manifest.status) || isLive(this.archives.status(id))) return { status: 'recording' };
    if (!timelineMedia(manifest).some(s => ['system', 'microphone'].includes(s.kind))) return { status: 'video-only' };
    const revision = playbackRevision(this.archives, manifest);
    const job = this.jobStates(id).find(j => j.purpose === 'playback' && j.inputRevision === revision);
    const audio = job?.files?.find(f => f.path === `exports/${job.id}/recording.m4a`);
    if (job?.status === 'ready' && audio) {
      try {
        const file = relativeFile(this.archives.dir(id), audio.path);
        if (fs.statSync(file).size > 0) {
          // The cache for an older revision is superseded once this one is ready.
          for (const old of this.jobStates(id)) {
            if (old.purpose === 'playback' && old.id !== job.id && !RUNNING.includes(old.status)) fs.rmSync(path.join(this.archives.dir(id), 'exports', old.id), { recursive: true, force: true });
          }
          return { status: 'ready', revision, jobId: job.id, path: audio.path, durationSeconds: manifest.durationSeconds };
        }
      } catch { /* Rebuild a missing cache; raw recordings are unchanged. */ }
    }
    // Retry replaces a job that is still running, e.g. one the user judges stuck.
    if (job && RUNNING.includes(job.status) && retry && create) this.terminate(id, job, { status: 'cancelled', reason: 'cancelled', error: 'Replaced by a new attempt.' });
    else if (job && RUNNING.includes(job.status)) return { status: 'preparing', revision, jobId: job.id, progress: job.progress || 0, ...(job.pid ? {} : { queued: true }) };
    if (create) {
      try {
        const started = this.start(id, { audioOnly: true, purpose: 'playback', inputRevision: revision });
        return { status: 'preparing', revision, jobId: started.id, progress: 0, ...(started.pid ? {} : { queued: true }) };
      } catch (error) { if (error.statusCode === 409) return { status: 'blocked', error: error.message }; throw error; }
    }
    return { status: job?.status === 'ready' ? 'missing' : job?.status || 'missing', revision, error: job?.error };
  }
  start(id, options = {}) {
    if (!fs.existsSync(this.binary)) throw fail('Build the media export helper with npm run build:native first.');
    if (this.archives.active().length) throw fail('A recording is in progress. Export after it is saved.', 409);
    const plan = exportPlan(this.archives, id, options), root = this.artifacts.ensure(id), jobId = crypto.randomUUID();
    // A playback cache merges every captured audio source once, retaining PTS
    // gaps. It never waits for full-resolution video re-encoding.
    if (options.audioOnly === true) plan.video = [];
    const directory = path.join(root, 'exports', jobId); fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    atomicWrite(path.join(directory, 'export-plan.json'), JSON.stringify(plan, null, 2));
    const stateFile = path.join(directory, 'export-status.json'), createdAt = new Date().toISOString();
    const state = { id: jobId, meetingId: id, createdAt, status: 'queued', progress: 0, files: [],
      ...(options.purpose === 'playback' ? { purpose: 'playback', inputRevision: options.inputRevision } : { mediaRevision: mediaRevision(this.archives, this.archives.refresh(id)) }) };
    atomicWrite(stateFile, JSON.stringify(state, null, 2));
    this.waiting.push({ meetingId: id, jobId });
    this.pump();
    return readJSON(stateFile, state);
  }
  statusFile(meetingId, jobId) { return path.join(this.archives.dir(meetingId), 'exports', jobId, 'export-status.json'); }
  // Starts the oldest waiting job when nothing else runs. A recording keeps
  // everything waiting; a worker left by an earlier server is waited out.
  pump() {
    if (this.running || !this.waiting.length || this.archives.active().length) return;
    if (this.active().length) {
      this.retryTimer ||= setTimeout(() => { this.retryTimer = null; this.pump(); }, 2000).unref();
      return;
    }
    while (this.waiting.length) {
      const { meetingId, jobId } = this.waiting.shift(), state = readJSON(this.statusFile(meetingId, jobId));
      if (state?.status === 'queued' && !state.pid) return this.launch(meetingId, state);
    }
  }
  launch(meetingId, state) {
    const stateFile = this.statusFile(meetingId, state.id), directory = path.dirname(stateFile);
    const log = fs.openSync(path.join(directory, 'worker.log'), 'a', 0o600);
    const finished = () => { if (this.running?.jobId === state.id) { this.running = null; this.pump(); } };
    try {
      const child = this.spawnWorker(this.binary, ['--archive', this.archives.dir(meetingId), '--job', state.id], { detached: true, stdio: ['ignore', log, log] });
      this.running = { meetingId, jobId: state.id };
      state.pid = child.pid; state.startedAt = new Date().toISOString(); atomicWrite(stateFile, JSON.stringify(state, null, 2));
      child.on('error', error => {
        const latest = readJSON(stateFile, state);
        if (RUNNING.includes(latest.status)) { latest.status = 'failed'; latest.error = error.message; atomicWrite(stateFile, JSON.stringify(latest, null, 2)); }
        finished();
      });
      child.on('close', code => {
        try {
          const latest = readJSON(stateFile, state);
          if (RUNNING.includes(latest.status)) { latest.status = 'interrupted'; latest.error = `Export did not complete (exit ${code}); the originals are preserved.`; atomicWrite(stateFile, JSON.stringify(latest, null, 2)); }
        } finally { finished(); }
      });
      child.unref();
    } finally { fs.closeSync(log); }
  }
  // Records the verdict first, then stops the worker's whole process group.
  // The verdict is written again once the worker is gone, so a status write
  // racing the signal cannot resurrect the job.
  terminate(meetingId, job, verdict) {
    const file = this.statusFile(meetingId, job.id);
    const final = { ...(readJSON(file) || job), ...verdict, updatedAt: new Date().toISOString() };
    atomicWrite(file, JSON.stringify(final, null, 2));
    this.waiting = this.waiting.filter(item => item.jobId !== job.id);
    if (job.pid) {
      const signal = name => { try { process.kill(-job.pid, name); } catch { try { process.kill(job.pid, name); } catch {} } };
      const named = workerLive(job);
      if (named) signal('SIGTERM');
      setTimeout(() => {
        if (named && workerLive(job)) signal('SIGKILL');
        // The meeting may have been moved to the trash meanwhile.
        try { atomicWrite(file, JSON.stringify(final, null, 2)); prune(path.dirname(file)); } catch {}
      }, this.killGraceMs).unref();
    }
    return final;
  }
  cancel(id, jobId) {
    const job = this.jobStates(id).find(j => j.id === jobId);
    if (!job) throw fail('Export not found.', 404);
    if (!RUNNING.includes(job.status)) return job;
    return this.terminate(id, job, { status: 'cancelled', reason: 'cancelled', error: 'Cancelled.' });
  }
  cancelForRecording() {
    for (const { meetingId, jobId } of [...this.waiting]) {
      const job = readJSON(this.statusFile(meetingId, jobId));
      if (job) this.terminate(meetingId, job, { status: 'interrupted', reason: 'recording', error: 'Export stopped to prioritize a new recording. You can export again later.' });
    }
    this.waiting = [];
    for (const { meetingId, job } of this.active()) {
      this.terminate(meetingId, job, { status: 'interrupted', reason: 'recording', error: 'Export stopped to prioritize a new recording. You can export again later.' });
    }
  }
}
module.exports = { MediaExports, exportPlan, audioSpans, audioRuns, workerLive };
