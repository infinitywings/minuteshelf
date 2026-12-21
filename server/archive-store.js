const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { effectiveTimeline, meetingDuration, recordedSpans } = require('./archive-timeline');

function atomicWrite(file, content) {
  const temporary = `${file}.tmp-${crypto.randomUUID()}`;
  const fd = fs.openSync(temporary, 'wx', 0o600);
  try { fs.writeFileSync(fd, content); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(temporary, file);
}
function readJSON(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function statIfPresent(file) {
  try { return fs.statSync(file); } catch (error) {
    // Native commits rename temporary files while Node inventories the directory.
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}
const SIDECAR = /^(video|microphone|system)-\d{6}\.json$/;
const stamp = stat => stat ? `${stat.ino}:${stat.size}:${stat.mtimeMs}` : '-';
function isManifestError(error) { return ['MANIFEST_MISSING', 'MANIFEST_INVALID'].includes(error.code); }
function jsonLines(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').flatMap(line => {
    try { return line ? [JSON.parse(line)] : []; } catch { return []; } // interrupted last line
  });
}
const JITTER_SECONDS = 0.002;
const RECORDER_GONE = 'The recorder ended without saving its final status.';
// problem names what is wrong, for Recover's reason when a recovered file cannot be placed (media-export.js).
const spanError = (message, problem) => Object.assign(new Error(message), { statusCode: 400, problem });
// Map sample spans to PTS. Coalesce only if accumulated drift stays below 2ms;
// pauses/discontinuities create new spans, never disappear by concatenation.
// A recovered WAV is used up to what its index covers: the recorder writes samples before their index entry, so a
// crash can leave the last samples unindexed. Those are not placed on the meeting timeline.
function audioSpans(segment, records, origin) {
  if (!(segment.sampleRate > 0) || !Number.isSafeInteger(segment.frames) || segment.frames < 1) throw spanError('Audio format or frame count is missing.', 'description');
  if (!records.length) throw spanError(`Audio is missing its PTS index: ${segment.file}`, 'index');
  const spans = []; let previousFrame = 0;
  for (const record of records) {
    if (!Number.isFinite(record.pts?.seconds) || !Number.isSafeInteger(record.frameOffset) || !Number.isSafeInteger(record.frames)
      || record.frames < 1 || record.frameOffset !== previousFrame || record.frameOffset + record.frames > segment.frames) throw spanError(`The audio PTS index is not contiguous: ${segment.file}`, 'index');
    const start = record.pts.seconds - origin;
    if (start < -JITTER_SECONDS) throw spanError('Audio PTS precedes the session origin.', 'before-origin');
    const last = spans.at(-1), prediction = last && last.startSeconds + last.frames / segment.sampleRate;
    if (last && Math.abs(start - prediction) <= JITTER_SECONDS) last.frames += record.frames;
    else spans.push({ startSeconds: Math.max(0, start), frameOffset: record.frameOffset, frames: record.frames });
    previousFrame = record.frameOffset + record.frames;
  }
  if (!segment.recovered && previousFrame !== segment.frames) throw spanError(`The audio PTS index does not cover the complete file: ${segment.file}`, 'index');
  return spans;
}
// The index records that place a segment's samples. A recovered WAV keeps only those its complete samples cover.
function indexRecords(segment, file) {
  const records = jsonLines(file);
  return segment.recovered ? records.filter(r => r.frameOffset + r.frames <= segment.frames) : records;
}
function isLive(status) {
  if (!status || !['starting', 'recording', 'paused', 'finalizing'].includes(status.state)) return false;
  try { process.kill(status.pid, 0); } catch { return false; }
  // A stalled heartbeat must block a second recording while its host lives.
  // Verify stale PIDs to avoid confusing PID reuse with the original host.
  if (Date.now() - Date.parse(status.updatedAt) > 15000) {
    const { spawnSync } = require('node:child_process');
    const command = spawnSync('/bin/ps', ['-p', String(status.pid), '-o', 'comm='], { encoding:'utf8' }).stdout?.trim() || '';
    return /(?:^|\/)archivecap$/.test(command);
  }
  return true;
}
class ArchiveStore {
  constructor(dataDir) {
    this.root = path.join(dataDir, 'meetings');
    fs.mkdirSync(this.root, { recursive: true, mode: 0o700 });
    this.cache = new Map();
  }
  dir(id) {
    if (!/^[a-z0-9-]{1,100}$/.test(id)) throw new Error('Invalid meeting ID');
    return path.join(this.root, id);
  }
  raw(id) { return path.join(this.dir(id), 'raw'); }
  manifest(id) {
    let value;
    try { value = JSON.parse(fs.readFileSync(path.join(this.dir(id), 'manifest.json'), 'utf8')); }
    catch (error) {
      if (error.code === 'ENOENT') throw Object.assign(new Error('The meeting manifest is missing. Existing files are preserved; restore the manifest.'), { code: 'MANIFEST_MISSING', statusCode: 404 });
      if (error instanceof SyntaxError) throw Object.assign(new Error('The meeting manifest is damaged. Existing files are preserved; repair or restore the manifest.'), { code: 'MANIFEST_INVALID', statusCode: 422 });
      throw error;
    }
    if (!value || value.id !== id || typeof value.title !== 'string' || typeof value.status !== 'string'
      || typeof value.createdAt !== 'string' || !Number.isFinite(Date.parse(value.createdAt))) {
      throw Object.assign(new Error('The meeting manifest format is invalid. Existing files are preserved; repair or restore the manifest.'), { code: 'MANIFEST_INVALID', statusCode: 422 });
    }
    return value;
  }
  save(value) { atomicWrite(path.join(this.dir(value.id), 'manifest.json'), JSON.stringify(value, null, 2)); }
  // options.agentRead: this meeting's agent access, else the data folder's default (see beforeManifest in index.js).
  create(selection, preset, title, options = {}) {
    const id = `${new Date().toISOString().replace(/[:.]/g, '-').toLowerCase()}-${crypto.randomBytes(4).toString('hex')}`;
    fs.mkdirSync(this.raw(id), { recursive: true, mode: 0o700 });
    for (const directory of ['context/documents', 'outputs', 'exports']) fs.mkdirSync(path.join(this.dir(id), directory), { recursive: true, mode: 0o700 });
    // Agent access is decided before the manifest makes the meeting visible. Optional: never stops a recording.
    try { this.beforeManifest?.(this.dir(id), options); } catch (error) { if (error.stopsRecording) throw error; console.error(`New meeting ${id}: ${error.message}`); }
    const manifest = { schemaVersion: 1, id, title: String(title || 'Untitled meeting').slice(0, 300),
      createdAt: new Date().toISOString(), status: 'starting', selection, preset,
      clock: 'SCK-presentation-time', upstreamCommit: '8d048f7034b8ff75b04640f48cf0c4f569b3c274',
      recorderRevision: 'archive-recorder-0.1', liveInference: false, processingStatus: 'unavailable',
      segments: [], gaps: [], interruptedTail: [], audioScope: selection.systemAudio ? 'all-system' : 'disabled' };
    this.save(manifest);
    atomicWrite(path.join(this.dir(id), 'user_notes.md'), '');
    atomicWrite(path.join(this.dir(id), 'README.md'), `# ${manifest.title.replace(/[\r\n]/g, ' ')}\n\nMinuteShelf meeting ID: ${id}\n\nraw/: Original media; context/: Background documents; outputs/: Generated content; exports/: Video with audio and audio exports; user_notes.md: Your notes.\n`);
    return manifest;
  }
  ids() {
    // Include archives with a missing manifest: their independent host may live.
    return fs.readdirSync(this.root, { withFileTypes: true }).filter(entry => entry.isDirectory() && /^[a-z0-9-]{1,100}$/.test(entry.name)).map(entry => entry.name);
  }
  status(id) { return readJSON(path.join(this.raw(id), 'capture-status.json')); }
  unavailable(id, error, capture = this.status(id)) {
    return { id, title: 'Unavailable meeting', createdAt: (statIfPresent(this.dir(id))?.mtime || new Date(0)).toISOString(),
      status: 'unavailable', archiveError: { code: error.code, message: error.message }, capture,
      segments: [], gaps: [], interruptedTail: [] };
  }
  // Polling must not rescan an unchanged archive. The key is the stat of every
  // manifest input; raw/ itself covers the sidecar set, because native commits
  // each sidecar and segment by renaming it into raw/. A rebuild rereads only
  // sidecars whose stat changed, so a live recording stays cheap and fresh.
  refresh(id) {
    const raw = this.raw(id);
    // Stat before reading, so a write during the rebuild changes the next key.
    const inputs = [path.join(this.dir(id), 'manifest.json'), raw, ...['capture_events.jsonl', 'capture-status.json', 'timeline.json'].map(f => path.join(raw, f))];
    const status = this.status(id);
    const live = isLive(status);
    const key = `${inputs.map(file => stamp(statIfPresent(file))).join('|')}|${live}`, cached = this.cache.get(id);
    if (cached?.key === key) return JSON.parse(cached.json);
    const manifest = this.manifest(id);
    const previous = JSON.stringify(manifest);
    const events = jsonLines(path.join(raw, 'capture_events.jsonl'));
    // A file can disappear between listing and stat (native renames).
    const stats = new Map(fs.readdirSync(raw).flatMap(f => { const stat = statIfPresent(path.join(raw, f)); return stat ? [[f, stat]] : []; }));
    const files = [...stats.keys()], sidecars = new Map();
    const metadata = files.filter(f => SIDECAR.test(f)).map(f => {
      const version = stamp(stats.get(f)), known = cached?.sidecars.get(f);
      const value = known?.version === version ? known.value : readJSON(path.join(raw, f));
      sidecars.set(f, { version, value });
      return value;
    }).filter(Boolean);
    manifest.timeline = readJSON(path.join(raw, 'timeline.json'));
    manifest.segments = metadata.flatMap(m => {
      if (m.status !== 'complete') return [];
      const stat = stats.get(m.file) || statIfPresent(path.join(raw, m.file));
      return stat?.isFile() && stat.size > 0 ? [{ ...m, bytes: stat.size, ...this.recordedSpans(m, raw, stats, cached, sidecars) }] : [];
    });
    if (Array.isArray(manifest.recovered)) manifest.recovered = manifest.recovered.map(r => ({ ...r, ...this.recordedSpans(r, raw, stats, cached, sidecars) }));
    manifest.timeline = effectiveTimeline(manifest.timeline, manifest.segments, events);
    const stopped = events.findLast(e => e.event === 'stopped'), recorderEnd = stopped?.endPTS?.seconds ?? status?.clockPTS?.seconds;
    // Recovered media stay on the meeting timeline only while playback, export and analysis can use them; a file
    // that cannot be placed moves to unrecoverable with the reason, including one an earlier version recovered.
    if (Array.isArray(manifest.recovered) && manifest.recovered.length) {
      const { recovered, refused } = require('./media-export').admitRecovered(this.dir(id), manifest, recorderEnd);
      const moved = new Set(refused.map(item => item.file));
      manifest.recovered = recovered;
      manifest.unrecoverable = [...(Array.isArray(manifest.unrecoverable) ? manifest.unrecoverable : []).filter(item => !moved.has(item?.file)), ...refused];
    }
    // A tail that Recover turned into a derived copy, or tried and could not recover, is no longer waiting for Recover.
    // An unfinished file with nothing in it is neither: an earlier version listed such files as unrecoverable.
    const empty = f => /\.partial\.(mp4|wav)$/.test(f) && stats.get(f)?.isFile() && !holdsMedia(path.join(raw, f), stats.get(f).size);
    if (Array.isArray(manifest.unrecoverable)) manifest.unrecoverable = manifest.unrecoverable.filter(item => !empty(item?.file));
    const recovered = new Set((Array.isArray(manifest.recovered) ? manifest.recovered : []).map(item => item?.file).filter(Boolean));
    const unrecoverable = new Set((Array.isArray(manifest.unrecoverable) ? manifest.unrecoverable : []).map(item => item?.file).filter(Boolean));
    manifest.interruptedTail = live ? [] : files.filter(f => /\.partial\.(mp4|wav)$/.test(f) && !recovered.has(f.replace('.partial', '-recovered')) && !unrecoverable.has(f) && !empty(f));
    manifest.gaps = events.filter(e => ['gap', 'gap-end', 'error', 'warning', 'pause', 'resume', 'mic'].includes(e.event)
      || (e.event === 'frame-state' && !e.usable));
    manifest.bookmarks = events.filter(e => e.event === 'bookmark');
    // A recording that did not end cleanly is partial only when something was saved; with nothing saved it needs
    // recovery while unfinished media waits, and has failed once nothing does.
    const unclean = manifest.segments.length || recovered.size ? 'partial' : manifest.interruptedTail.length ? 'needs-recovery' : 'failed';
    if (live) manifest.status = status.state;
    else if (stopped) manifest.status = stopped.clean && !manifest.interruptedTail.length && !unrecoverable.size ? 'recorded' : unclean;
    else if (manifest.status !== 'starting' || Date.now() - Date.parse(manifest.createdAt) > 30000) {
      manifest.status = unclean;
      if (!manifest.gaps.some(g => g.reason === 'native-interrupted')) manifest.gaps.push({ event: 'gap', reason: 'native-interrupted', detail: 'Recording was interrupted. Uncommitted media may need recovery; the end of the gap is unknown.' });
    }
    // A recorder that is gone left its last running status: say how it ended, as its final status would have.
    // "needs-recovery", from a recorder or from here, lasts while unfinished media waits for Recover; then the capture
    // shows the meeting's status, as the page, the native list and agents do.
    manifest.capture = !live && ['recording', 'paused', 'finalizing'].includes(status?.state)
      ? { ...status, state: manifest.interruptedTail.length ? 'needs-recovery' : manifest.status, endedBy: status.endedBy || 'recorder', endDetail: status.endDetail || RECORDER_GONE }
      : !live && status?.state === 'needs-recovery' && !manifest.interruptedTail.length ? { ...status, state: manifest.status } : status;
    manifest.durationSeconds = meetingDuration(manifest, recorderEnd);
    manifest.recordedSpans = recordedSpans(manifest);
    manifest.bytes = [...stats.values()].reduce((n, stat) => n + (stat.isFile() ? stat.size : 0), 0);
    const json = JSON.stringify(manifest);
    if (json !== previous) this.save(manifest);
    // A starting manifest turns failed after 30 seconds with no file change.
    this.cache.set(id, { key: manifest.status === 'starting' ? null : key, json, sidecars });
    return manifest;
  }
  // An audio segment's audioSpans: [startPTS, endPTS] in seconds for each run of samples, from its PTS index, as the
  // export planner maps them. A gap inside one segment is not recorded time. Absent when the index cannot be read.
  // A recovered WAV keeps only the index records its complete samples cover, as the export planner does.
  recordedSpans(segment, raw, stats, cached, sidecars) {
    if (!['microphone', 'system'].includes(segment.kind) || typeof segment.index !== 'string' || !/^(microphone|system)-\d{6}\.pts\.jsonl$/.test(segment.index)) return {};
    const key = `index:${segment.index}`, version = `${stamp(stats.get(segment.index))}|${segment.frames}|${segment.sampleRate}`, known = cached?.sidecars.get(key);
    let value = known?.version === version ? known.value : null;
    if (!value) {
      try {
        const round = seconds => Math.round(seconds * 1e6) / 1e6;
        value = audioSpans(segment, indexRecords(segment, path.join(raw, segment.index)), 0).map(span => [round(span.startSeconds), round(span.startSeconds + span.frames / segment.sampleRate)]);
      } catch { value = []; }
    }
    sidecars.set(key, { version, value });
    return value.length ? { audioSpans: value } : {};
  }
  list() {
    // Any per-meeting read failure stays with that meeting; the rest still load.
    return this.ids().map(id => {
      try { return this.refresh(id); } catch (error) { return this.unavailable(id, error); }
    }).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  active() {
    // Recording safety depends on the native host, never on readable history.
    return this.ids().flatMap(id => {
      const capture = this.status(id), live = isLive(capture);
      let manifest;
      try { manifest = this.manifest(id); } catch (error) {
        if (!isManifestError(error)) throw error;
        return live ? [{ ...this.unavailable(id, error, capture), status: capture.state }] : [];
      }
      if (live) return [{ ...manifest, status: capture.state, capture }];
      // A newly launched native host has a brief interval before its first status.
      if ((!capture || capture.state === 'starting') && manifest.status === 'starting' && Date.now() - Date.parse(manifest.createdAt) <= 30000) return [manifest];
      return [];
    });
  }
  meeting(id) { return { manifest: this.refresh(id), notes: this.readNotes(id) }; }
  readNotes(id) {
    try { return fs.readFileSync(path.join(this.dir(id), 'user_notes.md'), 'utf8'); } catch (error) {
      if (error.code === 'ENOENT') return '';
      throw error;
    }
  }
  notes(id, value) { this.manifest(id); atomicWrite(path.join(this.dir(id), 'user_notes.md'), value); }
  // Read-only, once per Range request: a raw segment is served only when its
  // own sidecar commits it; a recovered one only when the manifest lists it.
  media(id, name) {
    const missing = () => Object.assign(new Error('Committed media not found'), { statusCode: 404 });
    const match = /^((?:video|microphone|system)-\d{6})(-recovered)?\.(?:mp4|wav)$/.exec(name);
    if (!match) throw missing();
    if (match[2]) {
      if (!(this.manifest(id).recovered || []).some(s => s.file === name)) throw missing();
      return path.join(this.dir(id), 'derived', 'recovery', name);
    }
    const file = path.join(this.raw(id), name), metadata = readJSON(path.join(this.raw(id), `${match[1]}.json`)), stat = statIfPresent(file);
    if (metadata?.status !== 'complete' || metadata.file !== name || !stat?.isFile() || !stat.size) throw missing();
    return file;
  }
}

// Where a WAV's samples start and how many bytes one frame takes, from its first bytes. AVAudioFile may write RIFF/WAVE
// with JUNK/fmt chunks before data. Errors are sentences for the operator: they are shown as the reason a tail failed.
function wavLayout(bytes) {
  if (bytes.length < 12 || bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WAVE') throw new Error('The file is not a WAV recording that MinuteShelf can read.');
  let offset = 12, blockAlign = 0;
  while (offset + 8 <= bytes.length) {
    const kind = bytes.toString('ascii', offset, offset + 4), size = bytes.readUInt32LE(offset + 4);
    if (kind === 'fmt ' && size >= 16 && offset + 8 + size <= bytes.length) blockAlign = bytes.readUInt16LE(offset + 20);
    if (kind === 'data' && blockAlign) return { blockAlign, dataOffset: offset + 8, dataSizeOffset: offset + 4 };
    offset += 8 + size + (size % 2);
  }
  throw new Error('The file has no audio format or no audio data, so there is nothing to recover from it.');
}
// Whether an unfinished file holds any media. A recorder killed as it opened a segment leaves no bytes, or a header
// with no samples or fragments: there is nothing to recover, so it is not a tail. A file that cannot be read here is
// left to Recover, which says why it fails.
function holdsMedia(file, size) {
  if (!size) return false;
  const descriptor = fs.openSync(file, 'r');
  try {
    const read = (position, length) => { const buffer = Buffer.alloc(length); return buffer.subarray(0, fs.readSync(descriptor, buffer, 0, length, position)); };
    if (file.endsWith('.wav')) {
      try { const layout = wavLayout(read(0, Math.min(size, 65536))); return size - layout.dataOffset >= layout.blockAlign; } catch { return true; }
    }
    // An MP4 holds media once a box of samples (mdat) has bytes in it.
    if (size < 8) return true;
    for (let offset = 0; offset + 8 <= size;) {
      const head = read(offset, 16), declared = head.readUInt32BE(0), type = head.toString('latin1', 4, 8);
      const header = declared === 1 ? 16 : 8, length = declared === 0 ? size - offset : declared === 1 ? Number(head.readBigUInt64BE(8)) : declared;
      if ((offset === 0 && type !== 'ftyp') || !/^[\x20-\x7e]{4}$/.test(type) || length < header) return true;
      if (type === 'mdat') return Math.min(size, offset + length) > offset + header;
      offset += length;
    }
    return false;
  } finally { fs.closeSync(descriptor); }
}
// Restore an interrupted WAV into a DERIVED copy. Original bytes are retained.
function recoverWav(input, output) {
  const bytes = fs.readFileSync(input), { blockAlign, dataOffset, dataSizeOffset } = wavLayout(bytes);
  const completeBytes = Math.floor((bytes.length - dataOffset) / blockAlign) * blockAlign;
  if (!completeBytes) throw new Error('The file holds no complete audio samples.');
  const result = Buffer.from(bytes.subarray(0, dataOffset + completeBytes));
  result.writeUInt32LE(result.length - 8, 4); result.writeUInt32LE(completeBytes, dataSizeOffset);
  atomicWrite(output, result);
  return { frames: completeBytes / blockAlign, truncatedBytes: bytes.length - result.length, bytes: result.length };
}
module.exports = { audioSpans, indexRecords, holdsMedia, JITTER_SECONDS, ArchiveStore, atomicWrite, readJSON, jsonLines, isLive, recoverWav };
