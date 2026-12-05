'use strict';
// Installs the pinned Qwen3-ASR Neural Engine model. Runs in the app after an explicit user action; the
// sandboxed helper never downloads. Files are written to a staging folder, checked against the committed
// lock (tools/local-speech-model.lock.json) and renamed into place only when every file verifies.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { atomicWrite } = require('./archive-store');
const { readLock, speechRoot, modelPath, modelInstalled, privateDirectory, size, failure } = require('./local-speech');

const aborted = () => Object.assign(new Error('Model installation cancelled. Completed files are kept for the next attempt.'), { name: 'AbortError' });
function sha256(file) {
  const hash = crypto.createHash('sha256'), buffer = Buffer.allocUnsafe(4 * 1024 * 1024), descriptor = fs.openSync(file, 'r');
  try { let bytes; while ((bytes = fs.readSync(descriptor, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, bytes)); return hash.digest('hex'); }
  finally { fs.closeSync(descriptor); }
}

function remoteURL(baseURL, lock, file) {
  return `${baseURL.replace(/\/+$/, '')}/${lock.repository}/resolve/${lock.revision}/${file.split('/').map(encodeURIComponent).join('/')}`;
}
// Follows redirects by hand so that every hop stays on HTTPS (or on the base URL's own origin in tests).
async function request(url, { headers, signal, fetchImpl, baseURL }) {
  const origin = new URL(baseURL).origin;
  for (let hop = 0; hop < 6; hop++) {
    const target = new URL(url);
    if (target.protocol !== 'https:' && target.origin !== origin) throw failure('The model download was redirected to an insecure address.');
    const response = await fetchImpl(target.href, { headers, signal, redirect: 'manual', credentials: 'omit' });
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    await response.body?.cancel().catch(() => {});
    const location = response.headers.get('location');
    if (!location) throw failure('The model download returned an invalid redirect.');
    url = new URL(location, target).href;
  }
  throw failure('The model download was redirected too many times.');
}
async function downloadFile({ entry, target, lock, signal, fetchImpl, baseURL, onBytes }) {
  let offset = Math.max(0, size(target));
  if (offset > entry.bytes) { fs.rmSync(target, { force: true }); offset = 0; }
  if (offset === entry.bytes) { onBytes(offset); return; }
  const response = await request(remoteURL(baseURL, lock, entry.file), { headers: offset ? { Range: `bytes=${offset}-` } : {}, signal, fetchImpl, baseURL });
  if (response.status === 200) offset = 0;
  else if (response.status === 206) {
    const start = Number(/^bytes (\d+)-/.exec(response.headers.get('content-range') || '')?.[1]);
    if (start !== offset) { await response.body?.cancel().catch(() => {}); throw failure(`The model server resumed ${entry.file} at the wrong position. Retry the installation.`); }
  } else { await response.body?.cancel().catch(() => {}); throw failure(`The model download failed for ${entry.file} (HTTP ${response.status}). Check the network and retry; completed files are kept.`); }
  onBytes(offset);
  const descriptor = fs.openSync(target, offset ? 'a' : 'w', 0o600);
  try {
    for await (const chunk of response.body || []) {
      if (signal?.aborted) throw aborted();
      offset += chunk.length;
      if (offset > entry.bytes) throw failure(`The model server sent more data than expected for ${entry.file}.`);
      fs.writeSync(descriptor, chunk); onBytes(chunk.length);
    }
    fs.fsyncSync(descriptor);
  } finally { fs.closeSync(descriptor); }
  if (signal?.aborted) throw aborted();
}

// Downloads the pinned revision into a staging folder, verifies every file's size and SHA-256, and only then
// renames the folder into place. Partial files stay in the staging folder, so a later attempt resumes them.
async function installModel({ dataDirectory, signal, onProgress = () => {}, fetchImpl = globalThis.fetch, baseURL = 'https://huggingface.co', lock = readLock() }) {
  const root = privateDirectory(speechRoot(dataDirectory)), final = modelPath(dataDirectory, lock);
  if (modelInstalled(dataDirectory, lock)) return { installed: true, path: final, downloaded: 0 };
  if (fs.existsSync(final)) throw failure(`An incomplete model folder already exists at ${final}. Move it away, then retry.`);
  const staging = privateDirectory(path.join(root, 'downloads', lock.revision));
  const total = lock.files.reduce((sum, entry) => sum + entry.bytes, 0);
  const pending = lock.files.reduce((sum, entry) => sum + Math.max(0, entry.bytes - Math.max(0, size(path.join(staging, entry.file)))), 0);
  const disk = fs.statfsSync(root);
  if (disk.bavail * disk.bsize < pending + 1024 ** 3) throw failure(`Installing the speech model needs ${(pending / 1024 ** 3).toFixed(1)} GB plus 1 GB of free space.`);
  let done = 0, downloaded = 0, reported = 0;
  const report = force => {
    const now = Date.now(); if (!force && now - reported < 500) return; reported = now;
    onProgress({ phase: `Downloading the speech model: ${(done / 1024 ** 2).toFixed(0)} of ${(total / 1024 ** 2).toFixed(0)} MB` });
  };
  for (const entry of lock.files) {
    if (signal?.aborted) throw aborted();
    const target = path.join(staging, entry.file);
    privateDirectory(path.dirname(target));
    if (!path.resolve(target).startsWith(staging + path.sep)) throw failure('Invalid model file path.');
    let attempts = 0;
    while (true) {
      const before = Math.max(0, size(target));
      try {
        await downloadFile({ entry, target, lock, signal, fetchImpl, baseURL, onBytes: bytes => { done += bytes; report(false); } });
      } catch (error) {
        if (signal?.aborted || error?.name === 'AbortError') throw aborted();
        throw error;
      }
      downloaded += Math.max(0, size(target) - before);
      if (size(target) < entry.bytes) throw failure(`The download of ${entry.file} ended early. Retry the installation to resume it.`);
      if (size(target) === entry.bytes && sha256(target) === entry.sha256) break;
      // A complete file with the wrong content cannot be resumed: discard it and fetch it once more.
      done -= Math.max(0, size(target)); fs.rmSync(target, { force: true });
      if (++attempts >= 2) throw failure(`${entry.file} did not match its pinned checksum. Nothing was installed; retry later.`);
    }
    report(true);
  }
  atomicWrite(path.join(staging, 'meeting-archive-model.json'), JSON.stringify({ repository: lock.repository, revision: lock.revision, verifiedAt: new Date().toISOString(), files: lock.files.length }, null, 2) + '\n');
  privateDirectory(path.dirname(final));
  fs.renameSync(staging, final);
  return { installed: true, path: final, downloaded };
}

module.exports = { installModel, sha256 };
