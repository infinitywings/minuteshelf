'use strict';
// Local speech on the Neural Engine: provider dispatch, the helper's request/result contract (with a fake
// helper executable) and status reporting. No model, audio device or network is used.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { transcribeLocal, localASRStatus } = require('../server/analysis-media');
const localSpeech = require('../server/local-speech');
const { transcriptSegments } = require('../server/analysis-manager');
const { validateSettings } = require('../server/analysis-settings');

const config = { task: 'transcription', provider: 'local-qwen-ane', model: 'raymondchins/qwen3-asr-1.7b-coreml-ane', endpoint: '', authentication: 'none' };
const realLock = localSpeech.readLock();
function temporary(t, prefix = 'meeting-local-speech-') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
/// Files of the locked sizes, sparse so the test costs no disk. Installed status checks sizes only.
function placeModel(dataDirectory, lock = realLock) {
  const directory = localSpeech.modelPath(dataDirectory, lock);
  for (const entry of lock.files) { const file = path.join(directory, entry.file); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, ''); fs.truncateSync(file, entry.bytes); }
  return directory;
}
/// A fake helper: `selftest` prints a fixed verdict, `transcribe` records its request and writes a result.
function fakeHelper(root, { verdict = 'neural-engine', segments } = {}) {
  const file = path.join(root, 'fake-local-speech'), log = path.join(root, 'fake-helper-calls.jsonl');
  fs.writeFileSync(file, `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path');
const [command, flag, value] = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ command, flag, value, cwd: process.cwd(), parent: process.env.MEETING_ANALYSIS_PARENT_PID }) + '\\n');
if (command === 'selftest') {
  console.log(JSON.stringify({ schemaVersion: 1, verdict: ${JSON.stringify(verdict)}, decoderStep: { medianMs: ${verdict === 'neural-engine' ? 31 : 53}, processCPUToWall: ${verdict === 'neural-engine' ? 0.08 : 1.79}, steps: 32 }, parts: [] }));
} else if (command === 'transcribe') {
  const request = JSON.parse(fs.readFileSync(value, 'utf8'));
  fs.writeFileSync(path.join(request.runDirectory, 'seen-request.json'), JSON.stringify(request));
  const segments = ${JSON.stringify(segments ?? null)} || request.audio.map((chunk, index) => ({ id: 'asr_' + String(index).padStart(6, '0'), source: chunk.source,
    startMs: chunk.startMs, endMs: chunk.endMs, text: '测试 test ' + index, language: 'Chinese', model: request.model, modelRevision: request.revision,
    speaker: null, timing: 'chunk-boundary', audioPath: chunk.path, ...(index === 1 ? { reviewRequired: true, reviewReason: 'Recognition reached its length limit.' } : {}) }));
  fs.writeFileSync(path.join(request.runDirectory, 'local-transcript.json'), JSON.stringify({ segments, uncertainties: ['fixture'], model: request.model, revision: request.revision, stats: { windows: segments.length } }));
  console.log(JSON.stringify({ ok: true }));
} else process.exit(2);
`, { mode: 0o755 });
  return { file, calls: () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [] };
}
function run(t) {
  const data = temporary(t), output = path.join(data, 'meetings', 'm', 'outputs', 'run'); fs.mkdirSync(path.join(output, 'media', 'x', 'audio'), { recursive: true });
  const audio = [0, 1].map(index => {
    const relative = `media/x/audio/system-00000${index}.wav`; fs.writeFileSync(path.join(output, relative), 'RIFF');
    return { path: relative, source: index ? 'microphone' : 'system', startMs: 1000 + index * 30000, endMs: 31000 + index * 30000, sampleRate: 16000, frames: 480000,
      timeline: [{ derivedStartFrame: 0, frames: 480000, sessionStartMs: 1000 + index * 30000, sourcePath: 'raw/a.wav', sourceFrameOffset: 0, sourceSampleRate: 48000 }] };
  });
  return { data, output, audio };
}

test('the Neural Engine provider is accepted by settings and defaults to no endpoint', () => {
  const settings = validateSettings({ schemaVersion: 1, networkPolicy: 'local-only', uploads: {}, manualAnalysisStart: true, pauseDuringRecording: true, automaticFallback: false,
    tasks: { transcription: config, vision: { provider: 'disabled' }, summary: { provider: 'disabled' } } });
  assert.equal(settings.tasks.transcription.provider, 'local-qwen-ane');
  assert.throws(() => validateSettings({ ...settings, tasks: { ...settings.tasks, transcription: { ...config, endpoint: 'https://example.test/v1' } } }), /does not use an endpoint/);
});

test('transcribeLocal dispatches to the helper with the Python worker request and returns its result', async t => {
  const { data, output, audio } = run(t), helper = fakeHelper(data); placeModel(data);
  const result = await transcribeLocal({ config, audio, runDirectory: output, dataDirectory: data, speechHelper: helper.file });
  const request = JSON.parse(fs.readFileSync(path.join(output, 'seen-request.json'), 'utf8'));
  assert.deepEqual(Object.keys(request).sort(), ['attemptID', 'audio', 'model', 'modelPath', 'provider', 'revision', 'runDirectory']);
  assert.equal(request.provider, 'local-qwen-ane'); assert.equal(request.model, realLock.repository); assert.equal(request.revision, realLock.revision);
  assert.equal(request.modelPath, path.join(data, 'connections', 'local-speech', 'models', 'qwen3-asr-1.7b-coreml-ane', realLock.revision));
  assert.equal(request.runDirectory, output); assert.match(request.attemptID, /^[0-9a-f-]{36}$/);
  // Only the fields the helper decodes: a long meeting's time map must stay far below its 16 MB request limit.
  assert.deepEqual(request.audio, audio.map(({ path, source, startMs, endMs, timeline }) => ({ path, source, startMs, endMs,
    timeline: timeline.map(({ derivedStartFrame, frames, sessionStartMs }) => ({ derivedStartFrame, frames, sessionStartMs })) })));
  assert.equal(result.segments.length, 2); assert.equal(result.segments[0].startMs, 1000); assert.equal(result.segments[1].reviewRequired, true);
  assert.equal(result.selfTest.verdict, 'neural-engine');
  const calls = helper.calls();
  assert.deepEqual(calls.map(call => call.command), ['selftest', 'transcribe'], 'the first transcription runs the self-test first');
  assert.equal(calls[1].cwd, output); assert.equal(calls[1].parent, String(process.pid));
  await transcribeLocal({ config, audio, runDirectory: output, dataDirectory: data, speechHelper: helper.file });
  assert.deepEqual(helper.calls().map(call => call.command), ['selftest', 'transcribe', 'transcribe'], 'a current self-test verdict is reused');
  // Review fields survive into the stored transcript.
  const stored = transcriptSegments(result.segments, 120000);
  assert.equal(stored[1].reviewRequired, true); assert.equal(stored[1].reviewReason, 'Recognition reached its length limit.'); assert.equal(stored[0].reviewRequired, undefined);
});

test('a glossary reaches the helper request as ordered terms; without one the request is unchanged', async t => {
  const { data, output, audio } = run(t), helper = fakeHelper(data); placeModel(data);
  await transcribeLocal({ config, audio, runDirectory: output, dataDirectory: data, speechHelper: helper.file, glossary: ['PyTorch', 'LoRA', '张伟'] });
  const request = JSON.parse(fs.readFileSync(path.join(output, 'seen-request.json'), 'utf8'));
  assert.deepEqual(request.glossary, ['PyTorch', 'LoRA', '张伟']);
  await transcribeLocal({ config, audio, runDirectory: output, dataDirectory: data, speechHelper: helper.file, glossary: [] });
  assert.equal('glossary' in JSON.parse(fs.readFileSync(path.join(output, 'seen-request.json'), 'utf8')), false);
});

test('glossary terms come from the context pack: terms only, by weight, valid and once', t => {
  const entry = (term, weight, extra = {}) => ({ term, aliases: ['alias never sent'], kind: 'term', weight, ...extra });
  const pack = { schemaVersion: 1, brief: 'brief never sent', sources: [], glossary: [entry('Kalman filter', 2), entry(' PyTorch ', 5), entry('Lyapunov', 2), entry('x'.repeat(49), 5),
    entry('two\nlines', 5), entry('tab\there', 5), entry('PyTorch', 4), entry('', 3), entry('no weight', undefined), entry('fraction', 2.5), entry('too heavy', 6), { term: 42, weight: 3 }, entry('张伟', 3), entry('x'.repeat(48), 1)] };
  assert.deepEqual(localSpeech.glossaryTerms(pack), ['PyTorch', '张伟', 'Kalman filter', 'Lyapunov', 'x'.repeat(48)]);
  assert.deepEqual(localSpeech.glossaryTerms({ ...pack, schemaVersion: 2 }), [], 'an unknown pack version gives no glossary');
  assert.deepEqual(localSpeech.glossaryTerms(null), []);
  const many = { schemaVersion: 1, glossary: Array.from({ length: 250 }, (_, i) => entry(`term ${i}`, 3)) };
  assert.equal(localSpeech.glossaryTerms(many).length, 200, 'at most 200 entries are read');

  const meeting = temporary(t); fs.mkdirSync(path.join(meeting, 'context'));
  assert.deepEqual(localSpeech.meetingGlossary(meeting), [], 'no pack, no glossary');
  fs.writeFileSync(path.join(meeting, 'context', 'pack.json'), '{ not json');
  assert.deepEqual(localSpeech.meetingGlossary(meeting), [], 'an unreadable pack gives no glossary');
  fs.writeFileSync(path.join(meeting, 'context', 'pack.json'), JSON.stringify(pack));
  assert.deepEqual(localSpeech.meetingGlossary(meeting), ['PyTorch', '张伟', 'Kalman filter', 'Lyapunov', 'x'.repeat(48)]);
  const elsewhere = path.join(meeting, 'elsewhere.json'); fs.renameSync(path.join(meeting, 'context', 'pack.json'), elsewhere); fs.symlinkSync(elsewhere, path.join(meeting, 'context', 'pack.json'));
  assert.deepEqual(localSpeech.meetingGlossary(meeting), [], 'a linked pack is not followed');
});

test('a CPU fallback verdict refuses transcription instead of running slowly', async t => {
  const { data, output, audio } = run(t), helper = fakeHelper(data, { verdict: 'cpu-fallback' }); placeModel(data);
  await assert.rejects(transcribeLocal({ config, audio, runDirectory: output, dataDirectory: data, speechHelper: helper.file }), /did not run on the Neural Engine.*53 ms per step.*1\.79/);
  assert.deepEqual(helper.calls().map(call => call.command), ['selftest']);
  assert.equal(fs.existsSync(path.join(output, 'local-transcript.json')), false);
  const status = localASRStatus({ config, dataDirectory: data });
  assert.equal(status.installed, true); assert.equal(status.ready, false); assert.equal(status.neuralEngine, false); assert.equal(status.selfTest.verdict, 'cpu-fallback');
  assert.match(status.reason, /running on the CPU/);
});

test('a missing model reports its install step and never starts the helper', async t => {
  const { data, output, audio } = run(t), helper = fakeHelper(data);
  const status = localASRStatus({ config, dataDirectory: data });
  assert.deepEqual([status.ready, status.installed, status.neuralEngine, status.selfTest], [false, false, false, null]);
  assert.match(status.reason, /Install Local STT/);
  await assert.rejects(transcribeLocal({ config, audio, runDirectory: output, dataDirectory: data, speechHelper: helper.file }), /not installed/);
  assert.deepEqual(helper.calls(), []);
  // One file of the wrong size is not an installed model.
  const directory = placeModel(data); fs.truncateSync(path.join(directory, 'embeddings.i8'), 10);
  assert.equal(localASRStatus({ config, dataDirectory: data }).installed, false);
});

test('status reports the last self-test verdict and expires it when the OS build changes', async t => {
  const data = temporary(t), helper = fakeHelper(data); placeModel(data);
  let status = localASRStatus({ config, dataDirectory: data });
  assert.deepEqual([status.ready, status.installed, status.selfTest], [true, true, null]); assert.match(status.reason, /self-test runs before the first transcription/);
  await localSpeech.runSelfTest({ dataDirectory: data, binary: helper.file, run: async (executable, args) => require('node:child_process').execFileSync(executable, args, { encoding: 'utf8' }) });
  status = localASRStatus({ config, dataDirectory: data });
  assert.deepEqual([status.ready, status.neuralEngine, status.selfTest.verdict, status.selfTest.decoderStepMs], [true, true, 'neural-engine', 31]);
  assert.match(status.reason, /passed on the Neural Engine \(31 ms per decoder step/);
  const file = path.join(data, 'connections', 'local-speech', 'selftest.json'), record = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...record, system: 'an older macOS build' }));
  assert.equal(localASRStatus({ config, dataDirectory: data }).selfTest, null);
});

test('the committed lock pins every file of the model revision', () => {
  assert.equal(realLock.repository, 'raymondchins/qwen3-asr-1.7b-coreml-ane');
  assert.match(realLock.revision, /^[0-9a-f]{40}$/);
  for (const name of ['encoder.mlmodelc/weights/weight.bin', 'decoder-ane-a.mlmodelc/weights/weight.bin', 'decoder-ane-b.mlmodelc/weights/weight.bin', 'embeddings.i8', 'vocab.json', 'mel.bin', 'speakey.json', 'LICENSE'])
    assert.ok(realLock.files.some(entry => entry.file === name), name);
  assert.equal(realLock.files.reduce((sum, entry) => sum + entry.bytes, 0), 2674182658);
});
