const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { atomicWrite, readJSON, indexRecords, isLive, audioSpans, JITTER_SECONDS } = require('./archive-store');
const { relativeFile } = require('./meeting-artifacts');
const { timelineMedia, meetingDuration } = require('./archive-timeline');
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

// problem names what is wrong, for Recover's reason when a recovered file cannot be placed (admitRecovered).
const problem = (message, kind, details = {}) => Object.assign(fail(message), { problem: kind, ...details });
// One file of timeline media, placed as the export plan places it: seconds from the origin and, for audio, its sample
// spans. Throws when it cannot be placed.
function planItem(root, s, origin) {
  if (!['video', 'microphone', 'system'].includes(s.kind)) throw problem('Media does not say which source recorded it.', 'description');
  if (!Number.isFinite(s.startPTS?.seconds) || !Number.isFinite(s.endPTS?.seconds) || s.endPTS.seconds <= s.startPTS.seconds) throw problem('Invalid media time range.', 'description');
  const relative = `${s.recovered ? 'derived/recovery' : 'raw'}/${s.file}`;
  try { relativeFile(root, relative); } catch (error) { if (error.statusCode === 404) error.problem = 'missing'; throw error; }
  const item = { path: relative, startSeconds: s.startPTS.seconds - origin, durationSeconds: s.endPTS.seconds - s.startPTS.seconds };
  if (item.startSeconds < -JITTER_SECONDS) throw problem('Media PTS precedes the session origin.', 'before-origin');
  item.startSeconds = Math.max(0, item.startSeconds);
  if (s.kind === 'video') return item;
  let index;
  try { index = relativeFile(root, `raw/${s.index}`); }
  catch (error) { if (error.statusCode === 404) throw problem(`Audio is missing its PTS index: ${s.file}. Without it the audio cannot be placed on the meeting timeline.`, 'index'); throw error; }
  return { ...item, source: s.kind, sampleRate: s.sampleRate, spans: audioSpans(s, indexRecords(s, index), origin) };
}
// Media of one source may meet with at most the PTS jitter overlapping. The export worker trims that much and refuses
// more (native/ArchiveExport.swift), and the analysis helper refuses more too (native/AnalysisMedia.swift). Checked
// in their order: pictures by start; audio by each file's first span, then its spans in index order.
function checkOverlaps(video, audio) {
  const check = (label, runs) => {
    let previous = null;
    for (const run of runs) {
      if (previous && run.start < previous.end - JITTER_SECONDS) {
        throw problem(`Overlapping ${label} PTS require review: ${path.basename(run.path)} overlaps ${path.basename(previous.path)}.`, 'overlap',
          { files: [previous.path, run.path].map(file => path.basename(file)), overlapSeconds: previous.end - run.start });
      }
      previous = run;
    }
  };
  check('video', [...video].sort((a, b) => a.startSeconds - b.startSeconds).map(v => ({ path: v.path, start: v.startSeconds, end: v.startSeconds + v.durationSeconds })));
  for (const source of new Set(audio.map(a => a.source))) {
    check('audio', audio.filter(a => a.source === source).sort((a, b) => a.spans[0].startSeconds - b.spans[0].startSeconds)
      .flatMap(a => a.spans.map(span => ({ path: a.path, start: span.startSeconds, end: span.startSeconds + span.frames / a.sampleRate }))));
  }
}
function exportPlan(archives, id, { audioSources = ['system', 'microphone'], audioOnly = false } = {}) {
  const manifest = archives.refresh(id);
  if (isLive(archives.status(id)) || ['starting', 'recording', 'paused', 'finalizing'].includes(manifest.status)) throw fail('Stop and save the recording before exporting.', 409);
  if (!Array.isArray(audioSources) || audioSources.some(s => !['system', 'microphone'].includes(s))) throw fail('Invalid audio source.');
  const origin = manifest.timeline?.originPTS?.seconds;
  if (!Number.isFinite(origin)) throw fail('The recording has no unified timeline and cannot be merged safely.');
  // Playback preparation makes audio only: a picture it does not use cannot stop it.
  const segments = timelineMedia(manifest).filter(s => (s.kind === 'video' && !audioOnly) || audioSources.includes(s.kind));
  const items = segments.map(s => planItem(archives.dir(id), s, origin));
  const video = items.filter(item => !item.source), audio = items.filter(item => item.source);
  if (!video.length && !audio.length) throw fail('No committed media is available to export.');
  video.sort((a, b) => a.startSeconds - b.startSeconds);
  checkOverlaps(video, audio);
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
// How far after the recorder's last report (its heartbeat, written every second apart from the media queue, or its
// stop) recovered media may reach. An unfinished file holds what was written before the recorder ended, about a
// second past its last report; 60 s, the longest segment a recording can use, leaves room for a stalled report. An
// index that places samples later than that is not trusted: it would stretch the meeting by its error.
const RECOVERY_REACH_SECONDS = 60;
const tailName = file => file.replace('-recovered', '.partial');
// What the operator reads when a recovered file is not used. Each names the problem and what it means.
function refusalReason(error, r) {
  const base = r.file.replace('-recovered', '').replace(/\.(wav|mp4)$/, '');
  switch (error.problem) {
    case 'description': return `Its description file (${base}.json) is missing or incomplete, so MinuteShelf cannot tell which source recorded it or when it started.`;
    case 'missing': return 'Its recovered copy is missing from the meeting folder. Try recovery again to make it again.';
    case 'before-origin': return `Its ${r.kind === 'video' ? 'picture is' : 'audio is'} timed before the recording started, so it cannot be placed on the meeting timeline.`;
    case 'index': return `Its timing index (${base}.pts.jsonl) is missing or does not run continuously from its first sample, so the audio cannot be placed on the meeting timeline.`;
    case 'reach': return `Its media is timed ${clock(error.reachSeconds)} after the recorder last reported, more than the ${RECOVERY_REACH_SECONDS} s an unfinished file can hold, so its timing is not trusted.`;
    case 'duration': return 'With it the recording would be longer than 24 hours, more than export and analysis handle.';
    case 'overlap': return `It overlaps ${error.files.find(file => file !== r.file) || r.file}, recorded media of the same source, by ${error.overlapSeconds.toFixed(1)} s, so both cannot be placed on the meeting timeline.`;
    default: return `It cannot be placed on the meeting timeline: ${error.message}`;
  }
}
// Recovered media join the meeting only while the meeting, with them, still plans as playback, export and analysis
// plan it: each recovered file, in the order it was recovered, is placed by planItem with the saved segments and the
// files admitted before it, within RECOVERY_REACH_SECONDS of the later of the recorder's last report (recorderEnd)
// and the saved media. A file that does not fit is refused with the reason, as { file: its unfinished file, reason },
// and the rest of the meeting is planned without it. Saved segments are never refused.
function admitRecovered(root, manifest, recorderEnd) {
  const origin = manifest.timeline?.originPTS?.seconds, recovered = manifest.recovered || [];
  if (!Number.isFinite(origin) || !recovered.length) return { recovered, refused: [] };
  const placed = manifest.segments.flatMap(s => { try { return [planItem(root, s, origin)]; } catch { return []; } });
  const itemEnd = item => item.source ? Math.max(...item.spans.map(span => span.startSeconds + span.frames / item.sampleRate)) : item.startSeconds + item.durationSeconds;
  const reach = Math.max(Number.isFinite(recorderEnd) ? recorderEnd - origin : -Infinity, ...placed.map(itemEnd));
  const overlaps = items => { try { checkOverlaps(items.filter(i => !i.source), items.filter(i => i.source)); return null; } catch (error) { if (error.problem) return error; throw error; } };
  const admitted = [], refused = [];
  for (const r of recovered) {
    try {
      const item = planItem(root, r, origin);
      if (Number.isFinite(reach) && itemEnd(item) - reach > RECOVERY_REACH_SECONDS) throw problem('Recovered media lies too far after the recording ended.', 'reach', { reachSeconds: itemEnd(item) - reach });
      if (meetingDuration({ ...manifest, recovered: [...admitted, r] }, recorderEnd) > MAX_DURATION_SECONDS) throw problem('The recording would be longer than 24 hours.', 'duration');
      const overlap = !overlaps(placed) && overlaps([...placed, item]);
      if (overlap) throw overlap;
      admitted.push(r); placed.push(item);
    } catch (error) {
      refused.push({ file: tailName(r.file), reason: refusalReason(error, r) });
    }
  }
  return { recovered: admitted, refused };
}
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
// What a prepared file was made from: the timeline media of these kinds (their files, places and sizes, with the
// index sizes), the meeting's length and origin. Playback preparation is reused, and an export is current, only while
// it is unchanged. File times are not part of it: copying or restoring a data folder changes them, not the media.
function mediaRevision(archives, manifest, kinds = ['video', 'system', 'microphone']) {
  const root = archives.dir(manifest.id);
  const signature = file => fs.statSync(file).size;
  const files = timelineMedia(manifest).filter(s => kinds.includes(s.kind)).map(s => {
    const media = relativeFile(root, `${s.recovered ? 'derived/recovery' : 'raw'}/${s.file}`);
    return [s.kind, s.file, s.startPTS, s.endPTS, s.frames, s.sampleRate, signature(media), ...(s.kind === 'video' ? [] : [signature(relativeFile(root, `raw/${s.index}`))])];
  }).sort((a, b) => a[1].localeCompare(b[1]));
  return crypto.createHash('sha256').update(JSON.stringify({ version: 2, duration: manifest.durationSeconds, origin: manifest.timeline?.originPTS, files })).digest('hex');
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
    const media = timelineMedia(manifest);
    if (!media.length) return { status: 'no-media' };
    if (!media.some(s => ['system', 'microphone'].includes(s.kind))) return { status: 'video-only' };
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
    // A playback cache (audioOnly) merges every captured audio source once, retaining PTS gaps. It never waits for
    // full-resolution video re-encoding.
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
module.exports = { MediaExports, exportPlan, admitRecovered, tailName, audioSpans, audioRuns, workerLive };
