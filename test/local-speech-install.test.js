'use strict';
// The Neural Engine model installer against a local fake server with small fake files. Nothing is downloaded.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const crypto = require('node:crypto');
const localSpeech = require('../server/local-speech');
const { installModel } = require('../server/local-speech-install');
const { AnalysisManager } = require('../server/analysis-manager');
const { validateSettings } = require('../server/analysis-settings');

const config = { task: 'transcription', provider: 'local-qwen-ane', model: 'raymondchins/qwen3-asr-1.7b-coreml-ane', endpoint: '', authentication: 'none' };
function temporary(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'meeting-speech-install-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function fakeModel(files) {
  const entries = Object.entries(files).map(([file, content]) => ({ file, bytes: content.length, sha256: crypto.createHash('sha256').update(content).digest('hex') }));
  return { schemaVersion: 1, repository: 'example/fake-speech', revision: 'a'.repeat(40), files: entries };
}
async function fakeServer(t, contents, behave = () => null) {
  const requests = [];
  const server = http.createServer((request, response) => {
    const match = /^\/example\/fake-speech\/resolve\/a{40}\/(.+)$/.exec(request.url.split('?')[0]);
    const file = match && decodeURIComponent(match[1]); requests.push({ url: request.url, range: request.headers.range || null, file });
    if (behave(request, response, file, requests)) return;
    if (!file || !(file in contents)) { response.writeHead(404); return response.end(); }
    const body = Buffer.from(contents[file]), start = Number(/^bytes=(\d+)-$/.exec(request.headers.range || '')?.[1] ?? 0);
    if (request.headers.range) { response.writeHead(206, { 'content-range': `bytes ${start}-${body.length - 1}/${body.length}`, 'content-length': body.length - start }); response.end(body.subarray(start)); }
    else { response.writeHead(200, { 'content-length': body.length }); response.end(body); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  return { baseURL: `http://127.0.0.1:${server.address().port}`, requests };
}
const contents = { 'README.md': 'model card', 'encoder.mlmodelc/weights/weight.bin': Buffer.alloc(300000, 7), 'speakey.json': '{"version":1}' };

test('install downloads every locked file, verifies it and renames the folder into place', async t => {
  const data = temporary(t), lock = fakeModel(contents), server = await fakeServer(t, contents), phases = [];
  const result = await installModel({ dataDirectory: data, lock, baseURL: server.baseURL, onProgress: value => phases.push(value.phase) });
  const final = localSpeech.modelPath(data, lock);
  assert.equal(result.path, final); assert.equal(localSpeech.modelInstalled(data, lock), true);
  for (const [file, content] of Object.entries(contents)) assert.deepEqual(fs.readFileSync(path.join(final, file)), Buffer.from(content));
  assert.equal(JSON.parse(fs.readFileSync(path.join(final, 'meeting-archive-model.json'), 'utf8')).revision, lock.revision);
  assert.equal(fs.existsSync(path.join(data, 'connections', 'local-speech', 'downloads', lock.revision)), false, 'the staging folder became the model folder');
  assert.match(phases.at(-1), /Downloading the speech model/);
  assert.equal(server.requests.length, 3);
  await installModel({ dataDirectory: data, lock, baseURL: server.baseURL });
  assert.equal(server.requests.length, 3, 'an installed model is not downloaded again');
});

test('an interrupted download resumes from the bytes already on disk', async t => {
  const data = temporary(t), lock = fakeModel(contents); let dropped = false;
  const server = await fakeServer(t, contents, (request, response, file) => {
    if (file !== 'encoder.mlmodelc/weights/weight.bin' || dropped) return false;
    dropped = true; response.writeHead(200, { 'content-length': 300000 }); response.write(Buffer.alloc(120000, 7)); setTimeout(() => response.destroy(), 20); return true;
  });
  await assert.rejects(installModel({ dataDirectory: data, lock, baseURL: server.baseURL }));
  const partial = path.join(data, 'connections', 'local-speech', 'downloads', lock.revision, 'encoder.mlmodelc', 'weights', 'weight.bin');
  assert.equal(fs.statSync(partial).size, 120000); assert.equal(localSpeech.modelInstalled(data, lock), false);
  assert.equal(fs.existsSync(localSpeech.modelPath(data, lock)), false, 'nothing is published before every file verifies');
  await installModel({ dataDirectory: data, lock, baseURL: server.baseURL });
  assert.equal(server.requests.find(r => r.range)?.range, 'bytes=120000-');
  assert.equal(server.requests.filter(r => r.file === 'README.md').length, 1, 'verified files are not fetched again');
  assert.equal(localSpeech.modelInstalled(data, lock), true);
  assert.deepEqual(fs.readFileSync(path.join(localSpeech.modelPath(data, lock), 'encoder.mlmodelc/weights/weight.bin')), contents['encoder.mlmodelc/weights/weight.bin']);
});

test('a server that ignores the range request restarts the file instead of corrupting it', async t => {
  const data = temporary(t), lock = fakeModel(contents), server = await fakeServer(t, contents, (request, response, file) => {
    if (!request.headers.range) return false;
    response.writeHead(200, { 'content-length': Buffer.from(contents[file]).length }); response.end(Buffer.from(contents[file])); return true;
  });
  const staging = path.join(data, 'connections', 'local-speech', 'downloads', lock.revision);
  fs.mkdirSync(staging, { recursive: true }); fs.writeFileSync(path.join(staging, 'README.md'), 'model');
  await installModel({ dataDirectory: data, lock, baseURL: server.baseURL });
  assert.equal(fs.readFileSync(path.join(localSpeech.modelPath(data, lock), 'README.md'), 'utf8'), 'model card');
});

test('a file that fails its checksum installs nothing', async t => {
  const data = temporary(t), lock = fakeModel(contents), served = { ...contents, 'speakey.json': '{"version":2}' }, server = await fakeServer(t, served);
  await assert.rejects(installModel({ dataDirectory: data, lock, baseURL: server.baseURL }), /speakey\.json did not match its pinned checksum/);
  assert.equal(server.requests.filter(r => r.file === 'speakey.json').length, 2, 'a mismatching file is fetched once more before giving up');
  assert.equal(fs.existsSync(localSpeech.modelPath(data, lock)), false); assert.equal(localSpeech.modelInstalled(data, lock), false);
  assert.equal(fs.existsSync(path.join(data, 'connections', 'local-speech', 'downloads', lock.revision, 'speakey.json')), false);
});

test('redirects must stay on HTTPS or the original origin', async t => {
  const data = temporary(t), lock = fakeModel(contents);
  const local = await fakeServer(t, contents, (request, response, file) => {
    if (file !== 'README.md' || request.url.includes('?moved')) return false;
    response.writeHead(302, { location: `${request.url}?moved` }); response.end(); return true;
  });
  await installModel({ dataDirectory: data, lock, baseURL: local.baseURL });
  assert.ok(local.requests.some(r => r.url.endsWith('README.md?moved')), 'a same-origin redirect is followed');
  const other = temporary(t), insecure = await fakeServer(t, contents, (request, response) => {
    response.writeHead(302, { location: 'http://example.invalid/file' }); response.end(); return true;
  });
  await assert.rejects(installModel({ dataDirectory: other, lock, baseURL: insecure.baseURL }), /insecure address/);
});

test('a new recording cancels the install; the next attempt resumes and completes', async t => {
  const data = temporary(t), lock = fakeModel(contents); let stall = true, arrived;
  const reached = new Promise(resolve => { arrived = resolve; });
  const server = await fakeServer(t, contents, (request, response, file) => {
    if (file !== 'encoder.mlmodelc/weights/weight.bin' || !stall) return false;
    stall = false; response.writeHead(200, { 'content-length': 300000 }); response.write(Buffer.alloc(50000, 7), arrived); return true; // never ends
  });
  const settings = validateSettings({ schemaVersion: 1, networkPolicy: 'local-only', uploads: {}, manualAnalysisStart: true, pauseDuringRecording: true, automaticFallback: false,
    tasks: { transcription: config, vision: { provider: 'disabled' }, summary: { provider: 'disabled' } } });
  const manager = new AnalysisManager({ store: { active: () => [] }, artifacts: {}, dataDirectory: data, exports: { active: () => [] },
    dependencies: { loadSettings: () => settings, setupLocalASR: ({ dataDirectory, signal, onProgress }) => installModel({ dataDirectory, signal, onProgress, baseURL: server.baseURL, lock }) } });
  const state = manager.installRuntime();
  assert.equal(state.status, 'installing');
  await reached; await new Promise(resolve => setTimeout(resolve, 50));
  await manager.cancelForRecording();
  assert.equal(manager.install.state.status, 'paused'); assert.match(manager.install.state.message, /cancelled/);
  const partial = path.join(data, 'connections', 'local-speech', 'downloads', lock.revision, 'encoder.mlmodelc', 'weights', 'weight.bin');
  assert.equal(fs.statSync(partial).size, 50000); assert.equal(fs.existsSync(localSpeech.modelPath(data, lock)), false);
  manager.installRuntime(); await manager.install.done;
  assert.equal(manager.install.state.status, 'ready', manager.install.state.message);
  assert.equal(server.requests.find(r => r.range)?.range, 'bytes=50000-');
  assert.equal(localSpeech.modelInstalled(data, lock), true);
});

test('a response that ends early keeps the partial file for the next attempt', async t => {
  const data = temporary(t), lock = fakeModel(contents), server = await fakeServer(t, contents); let short = true;
  const fetchImpl = async (url, options) => {
    if (short && url.endsWith('weight.bin')) { short = false; return new Response(Buffer.alloc(1000, 7), { status: 200 }); }
    return fetch(url, options);
  };
  await assert.rejects(installModel({ dataDirectory: data, lock, baseURL: server.baseURL, fetchImpl }), /ended early/);
  const partial = path.join(data, 'connections', 'local-speech', 'downloads', lock.revision, 'encoder.mlmodelc', 'weights', 'weight.bin');
  assert.equal(fs.statSync(partial).size, 1000);
  await installModel({ dataDirectory: data, lock, baseURL: server.baseURL, fetchImpl });
  assert.equal(server.requests.find(r => r.range)?.range, 'bytes=1000-');
  assert.equal(localSpeech.modelInstalled(data, lock), true);
});
