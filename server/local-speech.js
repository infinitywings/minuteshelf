'use strict';
// Local speech on the Neural Engine: model location, install status, self-test record and the transcribe call.
// The app downloads the model (local-speech-install.js); the helper (.build/local-speech) never touches the network and runs
// inside a deny-network sandbox.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { atomicWrite, readJSON } = require('./archive-store');

const PROVIDER = 'local-qwen-ane';
const LOCK_FILE = path.join(__dirname, '..', 'tools', 'local-speech-model.lock.json');
const HELPER = path.join(__dirname, '..', '.build', 'local-speech');
const MODEL_DIRECTORY = 'qwen3-asr-1.7b-coreml-ane';
const SANDBOX = '(version 1) (allow default) (deny network*)';
const failure = message => Object.assign(new Error(message), { statusCode: 422 });

function readLock(file = LOCK_FILE) {
  const lock = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (lock.schemaVersion !== 1 || !/^[\w.-]+\/[\w.-]+$/.test(lock.repository) || !/^[0-9a-f]{40}$/.test(lock.revision) || !Array.isArray(lock.files) || !lock.files.length) throw new Error('Invalid local speech model lock.');
  for (const entry of lock.files) {
    if (typeof entry.file !== 'string' || entry.file.split('/').some(part => !part || part === '.' || part === '..') || path.isAbsolute(entry.file)
      || !Number.isSafeInteger(entry.bytes) || entry.bytes < 0 || !/^[0-9a-f]{64}$/.test(entry.sha256)) throw new Error('Invalid local speech model lock entry.');
  }
  return lock;
}
function speechRoot(dataDirectory) { return path.join(dataDirectory, 'connections', 'local-speech'); }
function modelPath(dataDirectory, lock = readLock()) { return path.join(speechRoot(dataDirectory), 'models', MODEL_DIRECTORY, lock.revision); }
function privateDirectory(directory) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (fs.lstatSync(directory).isSymbolicLink()) throw failure('Local speech folders must not be symbolic links.');
  return directory;
}
function size(file) { try { const stat = fs.lstatSync(file); return stat.isFile() ? stat.size : -1; } catch { return -1; } }
// Installed means every locked file is present with its exact size. Hashes are checked when files are written.
function modelInstalled(dataDirectory, lock = readLock()) {
  const directory = modelPath(dataDirectory, lock);
  return lock.files.every(entry => size(path.join(directory, entry.file)) === entry.bytes);
}
// The compiled Neural Engine program is rebuilt after an OS update, so a verdict is tied to the OS build too.
function systemBuild() { return `${os.release()} ${os.version()}`; }
function selfTestFile(dataDirectory) { return path.join(speechRoot(dataDirectory), 'selftest.json'); }
function currentSelfTest(dataDirectory, lock = readLock()) {
  const record = readJSON(selfTestFile(dataDirectory));
  return record?.revision === lock.revision && record?.system === systemBuild() && typeof record.result?.verdict === 'string' ? record : null;
}

function localSpeechStatus({ dataDirectory, lock = readLock() }) {
  const installed = modelInstalled(dataDirectory, lock), record = currentSelfTest(dataDirectory, lock);
  const verdict = record?.result.verdict || null, neuralEngine = verdict === 'neural-engine';
  const step = record?.result.decoderStep;
  const measured = step ? ` (${Number(step.medianMs).toFixed(0)} ms per decoder step, process CPU ${Number(step.processCPUToWall).toFixed(2)} of wall time)` : '';
  let reason;
  if (!installed) reason = 'Use Install Local STT to download the Qwen3-ASR Neural Engine model (2.7 GB) before analysis.';
  else if (!record) reason = 'Model installed. The Neural Engine self-test runs before the first transcription.';
  else if (neuralEngine) reason = `Model installed. Self-test passed on the Neural Engine${measured}.`;
  else reason = `Model installed, but the self-test found it running on the CPU${measured}. Transcription would be very slow on this Mac; choose another speech provider.`;
  return { ready: installed && verdict !== 'cpu-fallback', supported: true, installed, model: lock.repository, revision: lock.revision,
    selfTest: record ? { verdict, measuredAt: record.measuredAt, decoderStepMs: step?.medianMs ?? null, processCPUToWall: step?.processCPUToWall ?? null } : null,
    neuralEngine, reason };
}

async function runSelfTest({ dataDirectory, signal, run, environment, binary = HELPER, lock = readLock() }) {
  if (!fs.existsSync(binary)) throw failure('The local speech helper is missing. Reinstall the app.');
  const output = await run('/usr/bin/sandbox-exec', ['-p', SANDBOX, binary, 'selftest', '--model', modelPath(dataDirectory, lock)],
    { signal, cwd: privateDirectory(speechRoot(dataDirectory)), env: environment, timeout: 10 * 60 * 1000 });
  let result;
  try { result = JSON.parse(String(output).trim().split('\n').pop()); } catch { throw failure('The local speech self-test returned no readable result.'); }
  if (!['neural-engine', 'cpu-fallback'].includes(result?.verdict)) throw failure('The local speech self-test returned no verdict.');
  const record = { revision: lock.revision, system: systemBuild(), measuredAt: new Date().toISOString(), result };
  atomicWrite(selfTestFile(dataDirectory), JSON.stringify(record, null, 2) + '\n');
  return record;
}

// MARK: transcription

async function transcribe({ config, audio, runDirectory, signal, dataDirectory, run, environment, binary = HELPER, lock = readLock(), glossary = [] }) {
  if (!modelInstalled(dataDirectory, lock)) throw failure('The local speech model is not installed. Use Install Local STT in Analysis settings, then retry.');
  if (!fs.existsSync(binary)) throw failure('The local speech helper is missing. Reinstall the app.');
  const record = currentSelfTest(dataDirectory, lock) || await runSelfTest({ dataDirectory, signal, run, environment, binary, lock });
  if (record.result.verdict !== 'neural-engine') {
    const step = record.result.decoderStep || {};
    throw failure(`The speech model did not run on the Neural Engine on this Mac (self-test: ${Number(step.medianMs).toFixed(0)} ms per step, process CPU ${Number(step.processCPUToWall).toFixed(2)} of wall time). Choose another speech provider in Analysis settings.`);
  }
  const requestFile = path.join(runDirectory, 'asr-request.json');
  // Only what the helper decodes (SpeechChunk, SpeechTimeMap): it refuses a request above 16 MB.
  const chunks = audio.map(({ path: file, source, startMs, endMs, timeline }) => ({ path: file, source, startMs, endMs,
    ...(Array.isArray(timeline) ? { timeline: timeline.map(({ derivedStartFrame, frames, sessionStartMs }) => ({ derivedStartFrame, frames, sessionStartMs })) } : {}) }));
  atomicWrite(requestFile, JSON.stringify({ provider: PROVIDER, model: lock.repository, modelPath: modelPath(dataDirectory, lock), revision: lock.revision,
    runDirectory, audio: chunks, attemptID: crypto.randomUUID(), ...(glossary.length ? { glossary } : {}) }));
  fs.rmSync(path.join(runDirectory, 'local-transcript.json'), { force: true });
  await run('/usr/bin/sandbox-exec', ['-p', SANDBOX, binary, 'transcribe', '--request', requestFile],
    { signal, cwd: runDirectory, env: environment, timeout: 24 * 60 * 60 * 1000 });
  const result = readJSON(path.join(runDirectory, 'local-transcript.json'));
  if (!result || !Array.isArray(result.segments)) throw failure('Local speech recognition returned no readable transcript.');
  for (const segment of result.segments) {
    if (!Number.isFinite(segment?.startMs) || !Number.isFinite(segment?.endMs) || segment.endMs < segment.startMs || typeof segment.text !== 'string') throw failure('Local speech recognition returned an invalid segment.');
  }
  return { ...result, selfTest: { verdict: record.result.verdict, measuredAt: record.measuredAt } };
}

module.exports = { PROVIDER, readLock, speechRoot, modelPath, modelInstalled, privateDirectory, size, failure, localSpeechStatus, runSelfTest, transcribe };
