// What is wrong with a running recording, in the operator's words. The page (served as
// /recording-health.js, loaded before recorder.js) and the MCP server (recording_status)
// use this one file, so they never disagree. No dependencies: it runs in both.
const audioStateText = { waiting:'waiting for audio', restarting:'reconnecting', unavailable:'unavailable', paused:'paused', off:'Off' };
// The shared recording-health contract. A media snapshot 5 s or older
// confirms nothing. A source waiting, stalled, reconnecting or unavailable
// for 10 s of recording time is a failure. troubleSeconds counts that time
// across changes between those states; a recorder without it reports only
// stateSeconds, and one without either keeps the earlier rule, where only
// waiting is not one.
const staleMedia = capture => Number(capture?.mediaQueueAgeSeconds) >= 5;
const troubleStates = ['waiting','stalled','restarting','unavailable'];
// A recorder from before troubleSeconds, still running during an update,
// reports only stateSeconds, which restarts at each change between trouble
// states. For it the page adds up, per recording and source, the time of the
// trouble states it saw, in recorder clock order; delivering audio or the
// source turned off ends the run, a pause holds it.
const troubleRuns = new Map();
function troubleSeconds(manifest, source) {
  const capture = manifest.capture, state = capture?.audioSources?.[source];
  if (Number.isFinite(state?.troubleSeconds)) return state.troubleSeconds;
  const key = `${manifest.id}/${source}`, run = troubleRuns.get(key), clock = capture?.clockPTS?.seconds;
  if (run && clock < run.clock) return state?.stateSeconds;
  if (!troubleStates.includes(state?.state) || !Number.isFinite(state.stateSeconds)) {
    if (state?.state !== 'paused') troubleRuns.delete(key);
    return state?.stateSeconds;
  }
  const earlier = !run ? 0 : run.state === state.state && state.stateSeconds >= run.stateSeconds ? run.earlier : run.earlier + run.stateSeconds;
  troubleRuns.set(key, { state:state.state, stateSeconds:state.stateSeconds, earlier, clock });
  return earlier + state.stateSeconds;
}
function audioSourceFault(manifest, source) {
  const state = manifest.capture?.audioSources?.[source], trouble = troubleSeconds(manifest, source);
  if (!troubleStates.includes(state?.state)) return '';
  if (Number.isFinite(trouble) ? trouble < 10 : state.state === 'waiting') return '';
  if (state.state === 'stalled') return `no audio for ${Math.floor(state.lastWriteAgeSeconds)} s`;
  if (state.state === 'waiting') return `no audio for ${Math.floor(trouble)} s`;
  return audioStateText[state.state];
}
// One line naming each failing source of a running recording. Paused sources
// and sources the user turned off are choices, not faults.
// The recorder stops by itself below 100 MB free and warns below 2 GB.
const lowStorageBytes = 2e9;
function recordingHealthWarning(manifest) {
  if (!['recording','paused'].includes(manifest?.status)) return '';
  const capture = manifest.capture || {}, issues = [];
  const storage = Number(capture.freeBytes) < lowStorageBytes ? `Low storage: ${(Math.max(0, capture.freeBytes) / 1e9).toFixed(1)} GB free. Recording stops on its own when less than 100 MB is free.` : '';
  if (staleMedia(capture)) return [`Cannot confirm that the meeting is still being recorded: no update from the recorder for ${Math.floor(capture.mediaQueueAgeSeconds)} s`, storage].filter(Boolean).join(' · ');
  if (manifest.status !== 'recording') return storage;
  if (storage) issues.push(storage);
  const audio = [['Microphone', 'microphone', manifest.selection?.microphone && capture.micEnabled], ['System audio', 'system', manifest.selection?.systemAudio]].filter(([, , enabled]) => enabled);
  if (capture.videoAvailable === false) issues.push('Picture missing');
  for (const [label, source] of audio) {
    const fault = audioSourceFault(manifest, source);
    if (fault) issues.push(`${label}: ${fault}`);
  }
  if (capture.videoAvailable === false && !audio.length) issues.push('No audio source is recording');
  return issues.join(' · ');
}
if (typeof module === 'object') module.exports = { recordingHealthWarning };
