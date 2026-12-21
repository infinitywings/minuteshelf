// Actual AVFoundation mux/export verification with synthetic pixels/tone only.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const { ArchiveStore } = require('../server/archive-store');
const { SessionManager } = require('../server/archive-session');
const { ProjectStore } = require('../server/project-store');
const { MeetingArtifacts } = require('../server/meeting-artifacts');
const { MediaExports, exportPlan } = require('../server/media-export');
const { defaults } = require('../server/archive-config');
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url))), data = fs.mkdtempSync(path.join(os.tmpdir(), 'meeting-export-validation-'));
const exportBinary = process.env.MEETING_EXPORT_TEST_BINARY || path.join(root, '.build', 'archive-export');
const archives = new ArchiveStore(data), projects = new ProjectStore(data, archives), artifacts = new MeetingArtifacts(archives, projects);
const exports = new MediaExports(archives, artifacts, { binary: exportBinary }), manager = new SessionManager(archives, defaults);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
// Resolves to 'timeout' without keeping the process alive after the race.
const deadline = ms => new Promise(resolve => setTimeout(() => resolve('timeout'), ms).unref());
const hash = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
// Regression for the playback hang: AVFoundation deadlocked when many short
// audio edits sat at nanosecond times off the sample grid. Build that input
// shape directly: many files per source placed with sub-sample jitter, a
// source whose format changes between files, a pause and a trailing gap.
function wav(file, rate, channels, frames, amplitude, hertz) {
  const data = Buffer.alloc(frames * channels * 2);
  for (let i = 0; i < frames; i++) for (let c = 0; c < channels; c++) data.writeInt16LE(Math.round(Math.sin(2 * Math.PI * hertz * i / rate) * amplitude * 32767), (i * channels + c) * 2);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0); header.writeUInt32LE(36 + data.length, 4); header.write('WAVEfmt ', 8); header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); header.writeUInt16LE(channels, 22); header.writeUInt32LE(rate, 24); header.writeUInt32LE(rate * channels * 2, 28);
  header.writeUInt16LE(channels * 2, 32); header.writeUInt16LE(16, 34); header.write('data', 36); header.writeUInt32LE(data.length, 40);
  fs.writeFileSync(file, Buffer.concat([header, data]));
}
async function fragmentedAudioRegression() {
  const meeting = path.join(data, 'meetings', 'fragmented-audio-fixture'), raw = path.join(meeting, 'raw'), jobId = crypto.randomUUID(), job = path.join(meeting, 'exports', jobId);
  fs.mkdirSync(raw, { recursive: true }); fs.mkdirSync(job, { recursive: true });
  // Real recordings commit one ~10 s file per source and place each at its
  // own PTS. The old composition hung on this shape about 70 s in: the
  // microphone starts 0.16 sample off the grid and files have odd lengths;
  // system files alternate +-42 ns of jitter.
  const files = 14, pauseAfter = 10, pauseSeconds = 2, trailingSeconds = 3, audio = [];
  for (const source of ['microphone', 'system']) {
    let start = source === 'microphone' ? 0.15 + 0.16 / 48000 : 0;
    for (let index = 0; index < files; index++) {
      if (index === pauseAfter) start += pauseSeconds;
      // After the pause the microphone switches from 48 kHz to 24 kHz mono.
      const [rate, channels] = source === 'system' ? [48000, 2] : index < pauseAfter ? [48000, 1] : [24000, 1];
      const frames = source === 'system' ? 10 * rate : Math.round(480256 * rate / 48000);
      const jitter = source === 'system' && index > 0 ? (index % 2 ? 42e-9 : -42e-9) : 0;
      const name = `${source}-${String(index + 1).padStart(6, '0')}.wav`;
      // Distinct tones per source, so mixing can never cancel them out.
      wav(path.join(raw, name), rate, channels, frames, 0.2, source === 'system' ? 660 : 440);
      audio.push({ path: `raw/${name}`, source, sampleRate: rate, spans: [{ startSeconds: start + jitter, frameOffset: 0, frames }] });
      start += frames / rate;
    }
  }
  const pause = audio.find(a => a.path === `raw/system-${String(pauseAfter + 1).padStart(6, '0')}.wav`).spans[0].startSeconds - pauseSeconds;
  const durationSeconds = Math.max(...audio.map(a => a.spans[0].startSeconds + a.spans[0].frames / a.sampleRate)) + trailingSeconds;
  const audioEnd = Math.max(...audio.flatMap(a => a.spans.map(s => s.startSeconds + s.frames / a.sampleRate)));
  assert(durationSeconds - audioEnd > 2.5, 'The fixture keeps a trailing silent gap');
  fs.writeFileSync(path.join(job, 'export-plan.json'), JSON.stringify({ durationSeconds, video: [], audio, mixedAudioGainPerSource: 0.5, jitterToleranceMs: 2 }));
  fs.writeFileSync(path.join(job, 'export-status.json'), JSON.stringify({ id: jobId, createdAt: new Date().toISOString(), status: 'queued', files: [] }));
  for (const name of fs.readdirSync(raw)) fs.chmodSync(path.join(raw, name), 0o400);
  const before = fs.readdirSync(raw).map(name => [name, hash(path.join(raw, name))]);
  const started = Date.now(), worker = spawn(exportBinary, ['--archive', meeting, '--job', jobId], { stdio: 'ignore' });
  const exit = await Promise.race([new Promise(resolve => worker.on('exit', code => resolve(code))), deadline(60000)]);
  if (exit === 'timeout') worker.kill('SIGKILL');
  assert.equal(exit, 0, `Fragmented audio export must finish (got ${exit} after ${((Date.now() - started) / 1000).toFixed(1)} s)`);
  const status = JSON.parse(fs.readFileSync(path.join(job, 'export-status.json')));
  assert.equal(status.status, 'ready', status.error);
  const output = path.join(job, 'recording.m4a'), times = [1.05, 72, pause + 1, pause + pauseSeconds + 2, audioEnd + 1, durationSeconds - 0.3, pause + pauseSeconds - 0.12, pause + pauseSeconds + 0.01];
  const report = JSON.parse(execFileSync(exportBinary, ['--inspect', output, '--sample-times', times.join(',')], { encoding: 'utf8' }));
  assert(Math.abs(report.durationSeconds - durationSeconds) < 0.01, `Mixed audio lasts ${report.durationSeconds}s, not ${durationSeconds}s`);
  // The last two samples bracket where audio resumes, within 0.12 s.
  for (const index of [0, 1, 3, 7]) assert(report.samples[index].audioRMS > 0.02, `Audio is missing at ${times[index]} s`);
  for (const index of [2, 4, 5, 6]) assert(report.samples[index].audioRMS < 0.001, `Gap at ${times[index]} s must stay silent`);
  assert.deepEqual(fs.readdirSync(job).filter(name => name.includes('.partial.')), [], 'No temporary output remains');
  for (const [name, digest] of before) assert.equal(hash(path.join(raw, name)), digest);
  return { seconds: (Date.now() - started) / 1000, spans: audio.reduce((n, a) => n + a.spans.length, 0), durationSeconds: report.durationSeconds };
}
const fragmented = await fragmentedAudioRegression();
console.log(`Fragmented audio regression: ${fragmented.spans} spans mixed in ${fragmented.seconds.toFixed(1)} s`);
// A worker that stops advancing must end itself with a clear reason. A FIFO
// with no writer blocks the first read forever, like a parked AVFoundation.
async function stalledWorkerRegression() {
  const meeting = path.join(data, 'meetings', 'stalled-worker-fixture'), raw = path.join(meeting, 'raw'), jobId = crypto.randomUUID(), job = path.join(meeting, 'exports', jobId);
  fs.mkdirSync(raw, { recursive: true }); fs.mkdirSync(job, { recursive: true });
  execFileSync('/usr/bin/mkfifo', [path.join(raw, 'microphone-000001.wav')]);
  fs.writeFileSync(path.join(job, 'export-plan.json'), JSON.stringify({ durationSeconds: 5, video: [], mixedAudioGainPerSource: 1, jitterToleranceMs: 2,
    audio: [{ path: 'raw/microphone-000001.wav', source: 'microphone', sampleRate: 48000, spans: [{ startSeconds: 0, frameOffset: 0, frames: 48000 }] }] }));
  fs.writeFileSync(path.join(job, 'export-status.json'), JSON.stringify({ id: jobId, createdAt: new Date().toISOString(), status: 'queued', files: [] }));
  const started = Date.now(), worker = spawn(exportBinary, ['--archive', meeting, '--job', jobId], { stdio: 'ignore', env: { ...process.env, MEETING_EXPORT_STALL_SECONDS: '2' } });
  const exit = await Promise.race([new Promise(resolve => worker.on('exit', code => resolve(code))), deadline(20000)]);
  if (exit === 'timeout') worker.kill('SIGKILL');
  assert.notEqual(exit, 'timeout', 'A stalled worker must stop itself');
  const status = JSON.parse(fs.readFileSync(path.join(job, 'export-status.json')));
  assert.equal(status.status, 'failed'); assert.equal(status.reason, 'stalled'); assert.match(status.error, /without progress/);
  assert(Date.now() - started < 10000, 'The stall is detected near its limit');
}
await stalledWorkerRegression();
console.log('Stalled worker regression: failed itself with reason "stalled"');
const m = archives.create({ window: { id: 1, app: 'Fixture', title: 'Synthetic export validation' }, microphone: true, systemAudio: true }, defaults.recording, '合成数据 · 会议资料和音视频合并');
const child = spawn(path.join(root, '.build', 'archivecap'), ['fixture', '--dir', archives.raw(m.id), '--mic', '--system-audio', '--segment-seconds', '5'], { stdio: 'ignore' });
async function wait(fn, timeout = 30000) { const end = Date.now() + timeout; while (Date.now() < end) { const value = fn(); if (value) return value; await sleep(100); } throw new Error('Export validation timed out'); }
try {
  await wait(() => archives.status(m.id)?.state === 'recording');
  await sleep(1200); await manager.command(m.id, 'pause'); await sleep(1200); await manager.command(m.id, 'resume');
  await sleep(1300); await manager.stop(m.id);
  const manifest = archives.refresh(m.id), before = manifest.segments.map(s => [s.file, hash(path.join(archives.raw(m.id), s.file))]);
  const plan = exportPlan(archives, m.id), pause = manifest.gaps.find(e => e.event === 'pause'), resume = manifest.gaps.find(e => e.event === 'resume');
  const gap = ((pause.pts.seconds + resume.pts.seconds) / 2) - plan.originPTS;
  const job = exports.start(m.id), completed = await wait(() => { const job = exports.jobs(m.id)[0]; return ['ready','failed','interrupted'].includes(job.status) && job; });
  assert.equal(completed.status, 'ready', completed.error);
  // Sound is checked where the recorder delivered audio: under load its PTS index can start with a gap (seen from
  // 0.067 to 0.733 s), which the export rightly keeps silent. The inspector reads 0.1 s around each time.
  const runs = plan.audio.flatMap(part => part.spans.map(span => [span.startSeconds, span.startSeconds + span.frames / part.sampleRate])).sort((a, b) => a[0] - b[0]);
  const sound = runs.find(([start, end]) => end - start >= 0.3 && end < gap - 0.2);
  assert(sound, `No audio run before the pause: ${JSON.stringify(runs.slice(0, 5))}`);
  const inspect = (file, times = [sound[0] + 0.15, gap, manifest.durationSeconds - 0.5]) => JSON.parse(execFileSync(exportBinary, ['--inspect', file, '--sample-times', times.join(',')], { encoding: 'utf8' }));
  const video = inspect(path.join(archives.dir(m.id), 'exports', job.id, 'meeting.mp4'));
  const audio = inspect(path.join(archives.dir(m.id), 'exports', job.id, 'recording.m4a'));
  assert.equal(video.videoTracks, 1); assert.equal(video.audioTracks, 1); assert.equal(audio.videoTracks, 0); assert.equal(audio.audioTracks, 1);
  assert(video.videoCodecs.includes('avc1')); assert(video.audioCodecs.includes('aac '));
  assert(Math.abs(video.durationSeconds - manifest.durationSeconds) < 0.1);
  assert(Math.abs(audio.durationSeconds - manifest.durationSeconds) < 0.1);
  assert(video.samples[0].meanRGB > 15); assert(video.samples[1].meanRGB < 2); assert(video.samples[2].meanRGB > 15);
  assert(video.samples[0].audioRMS > 0.02); assert(video.samples[1].audioRMS < 0.001); assert(video.samples[2].audioRMS > 0.02);
  assert(audio.samples[1].audioRMS < 0.001);
  // A long unavailable-picture tail must contain decodable black frames, even
  // while late audio continues. No later video clip exists to extend the track.
  const tailJob = crypto.randomUUID(), tailDirectory = path.join(archives.dir(m.id), 'exports', tailJob);
  fs.mkdirSync(tailDirectory, { recursive: true });
  const tailAudio = plan.audio.find(part => part.source === 'system') || plan.audio[0];
  const tailSpans = tailAudio.spans.map(span => ({ ...span, startSeconds: 26 + span.startSeconds - tailAudio.spans[0].startSeconds }));
  const tailDuration = Math.max(...tailSpans.map(span => span.startSeconds + span.frames / tailAudio.sampleRate));
  const tailPlan = { ...plan, durationSeconds: tailDuration,
    video: [{ ...plan.video[0], startSeconds: 11.911, durationSeconds: 1.019312 }],
    audio: [{ ...tailAudio, spans: tailSpans }], mixedAudioGainPerSource: 1 };
  fs.writeFileSync(path.join(tailDirectory, 'export-plan.json'), JSON.stringify(tailPlan));
  fs.writeFileSync(path.join(tailDirectory, 'export-status.json'), JSON.stringify({ id: tailJob, createdAt: new Date().toISOString(), status: 'queued', files: [] }));
  execFileSync(exportBinary, ['--archive', archives.dir(m.id), '--job', tailJob], { encoding: 'utf8' });
  const trailingGap = inspect(path.join(tailDirectory, 'meeting.mp4'), [0.5, 12.5, 15, 26, tailDuration - 0.2]);
  assert(Math.abs(trailingGap.durationSeconds - tailDuration) < 0.1);
  assert(trailingGap.samples[1].meanRGB > 15);
  for (const index of [0, 2, 3, 4]) assert(trailingGap.samples[index].meanRGB < 2, `Gap at ${trailingGap.samples[index].seconds}s must decode as black`);
  assert(trailingGap.samples[3].audioRMS > 0.02, 'Late audio must remain audible after video ends');
  for (const [file, digest] of before) assert.equal(hash(path.join(archives.raw(m.id), file)), digest);
  const report = { checkedAt: new Date().toISOString(), syntheticOnly: true, dataPath: data, meetingId: m.id, exportId: job.id,
    durationSeconds: manifest.durationSeconds, pauseMidpointSeconds: gap, video, audio, trailingGap,
    checks: { mp4HasVideoAndMixedAudio: true, standaloneM4a: true, durationPreserved: true, gapVideoIsBlack: true, gapAudioIsSilent: true,
      beforeAfterGapPlayable: true, longTrailingGapDecodesBlack: true, lateAudioAfterVideoPreserved: true, rawHashesUnchanged: true }, exporterSourceSHA256: hash(path.join(root, 'native', 'ArchiveExport.swift')) };
  const reportFile = path.join(root, '.build', 'reports', 'export-validation.json');
  fs.mkdirSync(path.dirname(reportFile), { recursive: true });
  fs.writeFileSync(reportFile, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} finally { if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM'); for (const { job } of exports.active()) process.kill(job.pid, 'SIGTERM'); }
