// Times the archive routes on a synthetic archive shaped like real recordings:
// 10 meetings, each with 100 video and 400 audio segments (sidecars, PTS indexes).
// Usage: node tools/bench-archive.mjs [--meetings 10] [--runs 30]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { ArchiveStore, atomicWrite } = require('../server/archive-store');
const { createRecorderServer } = require('../server/index');
const { defaults } = require('../server/archive-config');

const option = (name, fallback) => { const index = process.argv.indexOf(`--${name}`); return index > 0 ? Number(process.argv[index + 1]) : fallback; };
const meetings = option('meetings', 10), runs = option('runs', 30);
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'meeting-bench-'));
const store = new ArchiveStore(root);
const segment = (kind, n, startSeconds, extra = {}) => ({ kind, file: `${kind}-${String(n).padStart(6, '0')}.${kind === 'video' ? 'mp4' : 'wav'}`,
  status: 'complete', frames: 300, startPTS: { seconds: startSeconds }, endPTS: { seconds: startSeconds + 10 }, ...extra });
let first;
for (let i = 0; i < meetings; i++) {
  const m = store.create({ window: { id: 1, title: 'Bench' }, microphone: true, systemAudio: true }, defaults.recording, `Bench meeting ${i}`);
  const raw = store.raw(m.id), events = [];
  for (let n = 1; n <= 100; n++) {
    const value = segment('video', n, 100 + n * 10);
    fs.writeFileSync(path.join(raw, value.file), Buffer.alloc(256 * 1024, n));
    atomicWrite(path.join(raw, `video-${String(n).padStart(6, '0')}.json`), JSON.stringify(value));
  }
  for (const source of ['microphone', 'system']) for (let n = 1; n <= 200; n++) {
    const base = `${source}-${String(n).padStart(6, '0')}`, value = segment(source, n, 100 + n * 5, { index: `${base}.pts.jsonl`, sampleRate: 48000, channels: 1 });
    fs.writeFileSync(path.join(raw, value.file), Buffer.alloc(64 * 1024, n));
    fs.writeFileSync(path.join(raw, value.index), Array.from({ length: 50 }, (_, k) => JSON.stringify({ pts: { seconds: 100 + n * 5 + k / 10 }, frames: 4800 })).join('\n') + '\n');
    atomicWrite(path.join(raw, `${base}.json`), JSON.stringify(value));
  }
  for (let n = 0; n < 600; n++) events.push({ event: n % 3 ? 'frame-state' : 'bookmark', usable: true, text: `event ${n}`, pts: { seconds: 100 + n } });
  events.push({ event: 'stopped', clean: true, endPTS: { seconds: 1100 } });
  fs.writeFileSync(path.join(raw, 'capture_events.jsonl'), events.map(e => JSON.stringify(e)).join('\n') + '\n');
  atomicWrite(path.join(raw, 'timeline.json'), JSON.stringify({ clock: 'SCK-presentation-time', originPolicy: 'earliest-written-source-PTS', originPTS: { seconds: 100 } }));
  atomicWrite(path.join(raw, 'capture-status.json'), JSON.stringify({ state: 'recorded', pid: 999999, updatedAt: new Date().toISOString() }));
  const exportDir = path.join(store.dir(m.id), 'exports', '00000000-0000-4000-8000-000000000000');
  fs.mkdirSync(exportDir, { recursive: true }); fs.writeFileSync(path.join(exportDir, 'meeting.mp4'), Buffer.alloc(4 * 1024 * 1024, 7));
  first ||= m;
}
const runtime = createRecorderServer({ dataDir: root, token: 'bench' });
await new Promise(resolve => runtime.server.listen(0, '127.0.0.1', resolve));
const port = runtime.server.address().port;
const request = (target, headers = {}) => new Promise((resolve, reject) => {
  const started = process.hrtime.bigint();
  http.get({ host: '127.0.0.1', port, path: target, headers: { Authorization: 'Bearer bench', ...headers } }, res => {
    res.on('data', () => {}); res.on('end', () => resolve({ status: res.statusCode, ms: Number(process.hrtime.bigint() - started) / 1e6 }));
  }).on('error', reject);
});
const range = { Range: 'bytes=0-65535' };
const routes = {
  'GET /api/meetings': () => request('/api/meetings'),
  'media Range (video segment)': () => request(`/api/meetings/${first.id}/media/video-000050.mp4`, range),
  'artifact Range (export mp4)': () => request(`/api/meetings/${first.id}/artifact?path=${encodeURIComponent('exports/00000000-0000-4000-8000-000000000000/meeting.mp4')}&inline=1`, range)
};
const report = {};
for (const [name, run] of Object.entries(routes)) {
  const times = [];
  for (let i = 0; i < runs + 1; i++) {
    const result = await run();
    if (![200, 206].includes(result.status)) throw new Error(`${name} returned ${result.status}`);
    times.push(result.ms);
  }
  const [firstCall, ...rest] = times; rest.sort((a, b) => a - b);
  report[name] = { firstMs: +firstCall.toFixed(2), medianMs: +rest[Math.floor(rest.length / 2)].toFixed(2), p90Ms: +rest[Math.floor(rest.length * 0.9)].toFixed(2) };
}
console.log(JSON.stringify({ meetings, segmentsPerMeeting: { video: 100, audio: 400 }, runs, node: process.version, report }, null, 2));
await new Promise(resolve => runtime.server.close(resolve));
fs.rmSync(root, { recursive: true, force: true });
