// Capture-recovery regressions. The real native recorder runs in fixture mode:
// fabricated pixels and sine waves, with stream faults injected through the
// same handlers ScreenCaptureKit calls. No SCK capture, permission request or
// user archive access.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const { ArchiveStore } = createRequire(import.meta.url)('../server/archive-store');
const binary = process.env.MEETING_CAPTURE_TEST_BINARY || path.join(root, '.build', 'archivecap');
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'meeting-capture-recovery-'));
const children = [];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const read = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
const lines = file => {
  try { return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } }); }
  catch { return []; }
};
async function wait(check, timeout = 20000, label = 'fixture') {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const value = check(); if (value) return value; await sleep(50); }
  throw new Error(`Capture recovery regression timed out waiting for ${label}`);
}
function segments(raw) {
  return fs.readdirSync(raw).filter(name => /^(video|system|microphone)-\d{6}\.json$/.test(name))
    .map(name => read(path.join(raw, name))).filter(value => value?.status === 'complete')
    .sort((a, b) => a.startPTS.seconds - b.startPTS.seconds);
}
// Runs one scenario for `seconds`, sampling capture-status.json, then stops it.
async function fixture(scenario, seconds, args = ['--mic', '--system-audio']) {
  // A scenario can run more than once in one suite, each in its own folder.
  let raw = path.join(data, scenario);
  for (let run = 2; fs.existsSync(raw); run++) raw = path.join(data, `${scenario}-${run}`);
  fs.mkdirSync(raw);
  const child = spawn(binary, ['fixture', '--dir', raw, '--window', '1', ...args, '--max-edge', '640',
    '--segment-seconds', '5', '--fixture-scenario', scenario], { stdio: 'ignore' });
  children.push(child);
  const statuses = [];
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end && child.exitCode === null) {
    const status = read(path.join(raw, 'capture-status.json'));
    if (status && statuses.at(-1)?.updatedAt !== status.updatedAt) statuses.push(status);
    await sleep(100);
  }
  if (child.exitCode === null) {
    const id = crypto.randomUUID(), command = path.join(raw, 'control', 'inbox', `${id}.json`);
    fs.writeFileSync(command + '.tmp', JSON.stringify({ command: 'stop' })); fs.renameSync(command + '.tmp', command);
  }
  await wait(() => child.exitCode !== null, 20000, `${scenario} exit`);
  const events = lines(path.join(raw, 'capture_events.jsonl'));
  return { raw, exitCode: child.exitCode, statuses, events, segments: segments(raw),
    origin: read(path.join(raw, 'timeline.json'))?.originPTS?.seconds,
    final: read(path.join(raw, 'capture-status.json')),
    errors: events.filter(event => event.event === 'error').map(event => event.detail) };
}
const ofKind = (run, kind) => run.segments.filter(segment => segment.kind === kind);
// Audio must have no hole wider than a few buffers from origin to the end.
function assertAudioContinuous(run, label) {
  for (const source of ['microphone', 'system']) {
    const audio = ofKind(run, source);
    assert(audio.length > 0, `${label}: ${source} audio saved`);
    for (let i = 1; i < audio.length; i++) {
      assert(audio[i].startPTS.seconds - audio[i - 1].endPTS.seconds < 0.25, `${label}: ${source} audio has no gap`);
    }
    assert(audio.at(-1).endPTS.seconds > run.final.endPTS.seconds - 0.5, `${label}: ${source} audio continues to the end`);
  }
}

const report = { syntheticOnly: true, requestedPermissions: false, dataPath: data, checks: {} };
const only = process.argv[2];
try {
  if (!only || only === 'video') {
    // Defect 1: the stream stops with an error while the selected window still
    // exists. The recorder must reconnect to the same window, not give up.
    const run = await fixture('video-stream-error', 6);
    assert.deepEqual(run.errors, [], 'a stopped video stream is not a recording error');
    assert.equal(run.exitCode, 0);
    assert.equal(run.final.state, 'recorded');
    const gap = run.events.find(event => event.event === 'gap' && event.source === 'video');
    assert(gap, 'the stream stop is recorded as a video gap');
    assert.match(gap.detail ?? gap.reason, /Failed to find any displays or windows to capture/);
    const gapEnd = run.events.find(event => event.event === 'gap-end' && event.source === 'video');
    assert(gapEnd, 'frames return after reconnecting: the video gap ends');
    assert.equal(gapEnd.startPTS.seconds, gap.pts.seconds, 'gap-end closes the stream-stop gap on the same media clock');
    assert(gapEnd.pts.seconds > gap.pts.seconds && gapEnd.pts.seconds - gap.pts.seconds < 2, 'reconnect is prompt');
    const attempts = run.events.filter(event => event.event === 'stream-restart' && event.source === 'video');
    assert.deepEqual(attempts.map(event => event.ok), [false, true], 'a failed attempt is retried after a backoff');
    const video = ofKind(run, 'video');
    for (const segment of video) {
      assert(segment.endPTS.seconds <= gap.pts.seconds || segment.startPTS.seconds >= gapEnd.pts.seconds,
        'no video is fabricated inside the gap');
    }
    const after = video.filter(segment => segment.startPTS.seconds >= gapEnd.pts.seconds);
    assert(after.length > 0, 'video segments are saved after the reconnect');
    assert(after.at(-1).endPTS.seconds > run.final.endPTS.seconds - 0.5, 'video continues to the end of the recording');
    assert.equal(run.final.diagnostics.videoState, 'complete');
    assertAudioContinuous(run, 'video-stream-error');
    report.checks.videoReconnectsToSameTarget = { passed: true, gapSeconds: gapEnd.pts.seconds - gap.pts.seconds,
      attempts: attempts.length, videoSegmentsAfter: after.length };

    // The selected window is truly gone: today's behaviour, after bounded retries.
    const gone = await fixture('video-target-gone', 10);
    assert.deepEqual(gone.errors, []);
    assert.equal(gone.exitCode, 0);
    assert.equal(gone.final.state, 'recorded');
    const goneGap = gone.events.find(event => event.event === 'gap' && event.source === 'video');
    assert(goneGap);
    assert(!gone.events.some(event => event.event === 'gap-end' && event.source === 'video'), 'no picture returns');
    const goneAttempts = gone.events.filter(event => event.event === 'stream-restart' && event.source === 'video');
    assert(goneAttempts.length >= 3 && goneAttempts.every(event => !event.ok), 'absent target is retried a bounded number of times');
    assert(ofKind(gone, 'video').every(segment => segment.endPTS.seconds <= goneGap.pts.seconds));
    assert.equal(gone.final.diagnostics.videoState, 'unavailable', 'after the bounded retries video is reported unavailable');
    assert(gone.statuses.some(status => status.videoState === 'reconnecting'), 'status reports the reconnect while it is in progress');
    assertAudioContinuous(gone, 'video-target-gone');
    report.checks.videoTargetGoneKeepsAudio = { passed: true, attempts: goneAttempts.length };
  }
  if (!only || only === 'audio') {
    // Defect 2: the shared microphone/system-audio stream stops with an error.
    // It must be restarted, with a gap and gap-end per source.
    const run = await fixture('audio-stream-error', 6);
    assert.deepEqual(run.errors, []);
    assert.equal(run.exitCode, 0);
    assert.equal(run.final.state, 'recorded');
    const attempts = run.events.filter(event => event.event === 'stream-restart' && event.source === 'audio');
    assert.deepEqual(attempts.map(event => event.ok), [false, true], 'a failed restart is retried after a backoff');
    const restored = {};
    for (const source of ['microphone', 'system']) {
      // The stream stop's own gap: under load an audio-PTS-discontinuity gap can come first (seen: 0.27 s late audio).
      const gap = run.events.find(event => event.event === 'gap' && event.source === source && event.reason === 'stream-stopped');
      assert(gap, `${source}: the stream stop is recorded as a gap`);
      const gapEnd = run.events.find(event => event.event === 'gap-end' && event.source === source && event.reason === 'stream-restarted');
      assert(gapEnd, `${source}: audio returns after the restart and the gap ends`);
      assert.equal(gapEnd.startPTS.seconds, gap.pts.seconds, `${source}: gap-end closes the gap on the same media clock`);
      assert(gapEnd.pts.seconds > gap.pts.seconds && gapEnd.pts.seconds - gap.pts.seconds < 2);
      const audio = ofKind(run, source);
      for (const segment of audio) {
        assert(segment.endPTS.seconds <= gap.pts.seconds + 0.001 || segment.startPTS.seconds >= gapEnd.pts.seconds,
          `${source}: no audio is fabricated inside the gap (segment ${segment.startPTS.seconds}-${segment.endPTS.seconds}, gap ${gap.pts.seconds}-${gapEnd.pts.seconds})`);
      }
      const after = audio.filter(segment => segment.startPTS.seconds >= gapEnd.pts.seconds);
      assert(after.length > 0 && after.at(-1).endPTS.seconds > run.final.endPTS.seconds - 0.5, `${source}: audio continues to the end`);
      restored[source] = gapEnd.pts.seconds - gap.pts.seconds;
    }
    assert(!run.events.some(event => ['gap', 'gap-end'].includes(event.event) && event.source === 'video'), 'video is unaffected');
    report.checks.audioStreamRestarts = { passed: true, gapSeconds: restored, attempts: attempts.length };

    // The audio stream cannot be restored: video continues, and status stops
    // claiming that audio is live.
    const lost = await fixture('audio-stream-lost', 15);
    assert.deepEqual(lost.errors, []);
    assert.equal(lost.exitCode, 0);
    assert.equal(lost.final.state, 'recorded');
    const video = ofKind(lost, 'video');
    assert(video.length > 0 && video.at(-1).endPTS.seconds > lost.final.endPTS.seconds - 0.5, 'video continues to the end');
    const before = lost.statuses.find(status => status.audioSources?.microphone?.state === 'live');
    assert(before, 'status reports live audio before the stop');
    assert(before.levels.microphone > 0 && before.audioSources.microphone.lastWriteAgeSeconds < 1);
    const restarting = lost.statuses.find(status => status.audioSources?.microphone?.state === 'restarting');
    assert(restarting, 'status reports the restart while it is in progress');
    const last = lost.statuses.at(-1);
    for (const source of ['microphone', 'system']) {
      for (const status of [restarting, last]) {
        assert.equal(status.levels[source], 0, `${source}: the level meter drops to zero when no audio arrives`);
        assert.equal(status.audioSources[source].level, 0);
      }
      assert.equal(last.audioSources[source].state, 'unavailable', `${source}: reported unavailable after bounded restarts`);
      assert(last.audioSources[source].lastWriteAgeSeconds > 5, `${source}: the age of the last written buffer keeps growing`);
      // troubleSeconds counts the whole loss: restarting then unavailable is
      // one loss, so it never restarts at a state change and keeps pace with
      // the age of the last written buffer.
      const recording = lost.statuses.filter(status => status.state === 'recording' && status.audioSources?.[source]);
      assert(recording.every(status => Number.isFinite(status.audioSources[source].troubleSeconds)), `${source}: every status reports troubleSeconds`);
      assert(recording.filter(status => status.audioSources[source].state === 'live').every(status => status.audioSources[source].troubleSeconds === 0),
        `${source}: a live source has no trouble`);
      const trouble = recording.filter(status => status.audioSources[source].state !== 'live' && status.audioSources[source].lastWriteAgeSeconds !== undefined);
      for (let i = 1; i < trouble.length; i++) {
        const [a, b] = [trouble[i - 1].audioSources[source], trouble[i].audioSources[source]];
        assert(b.troubleSeconds >= a.troubleSeconds, `${source}: troubleSeconds does not restart at ${a.state} -> ${b.state} (${a.troubleSeconds} -> ${b.troubleSeconds})`);
      }
      for (const status of trouble) {
        const { troubleSeconds, lastWriteAgeSeconds } = status.audioSources[source];
        assert(troubleSeconds <= lastWriteAgeSeconds + 0.5 && troubleSeconds >= lastWriteAgeSeconds - 1.6,
          `${source}: troubleSeconds ${troubleSeconds} follows the last write age ${lastWriteAgeSeconds}`);
      }
      const due = trouble.find(status => status.audioSources[source].lastWriteAgeSeconds >= 11.7);
      assert(due, `${source}: the loss lasted long enough to be announced`);
      assert(due.audioSources[source].troubleSeconds >= 10, `${source}: the 10 s rule is met on time (${due.audioSources[source].troubleSeconds})`);
    }
    report.checks.audioLivenessIsReported = { passed: true,
      restartAttempts: lost.events.filter(event => event.event === 'stream-restart' && event.source === 'audio').length };
  }
  if (!only || only === 'waiting') {
    // A selected microphone that never delivers a buffer stays `waiting`.
    // stateSeconds says for how long, in recording time: a pause from 4 s
    // to 7 s does not count, and the count continues after Resume.
    const raw = path.join(data, 'microphone-silent'); fs.mkdirSync(raw);
    const child = spawn(binary, ['fixture', '--dir', raw, '--window', '1', '--mic', '--system-audio', '--max-edge', '640',
      '--segment-seconds', '5', '--fixture-scenario', 'microphone-silent'], { stdio: 'ignore' });
    children.push(child);
    const statusFile = path.join(raw, 'capture-status.json'), statuses = [];
    const command = async value => {
      const name = `${crypto.randomUUID()}.json`, file = path.join(raw, 'control', 'inbox', name);
      fs.writeFileSync(file + '.tmp', JSON.stringify(value)); fs.renameSync(file + '.tmp', file);
      const reply = await wait(() => read(path.join(raw, 'control', 'results', name)), 5000, `${value.command} reply`);
      assert.equal(reply.ok, true, `${value.command} is applied`);
    };
    await wait(() => read(statusFile)?.state === 'recording', 10000, 'recording');
    const started = Date.now();
    const sample = async until => {
      while (Date.now() - started < until) {
        const status = read(statusFile);
        if (status && statuses.at(-1)?.updatedAt !== status.updatedAt) statuses.push({ ...status, wall: (Date.now() - started) / 1000 });
        await sleep(100);
      }
    };
    await sample(4000); await command({ command: 'pause' });
    await sample(7000); await command({ command: 'resume' });
    await sample(13500); await command({ command: 'stop' });
    await wait(() => child.exitCode !== null, 15000, 'microphone-silent exit');
    const recording = statuses.filter(status => status.state === 'recording');
    assert(recording.every(status => status.audioSources.microphone.state === 'waiting'), 'the silent microphone stays waiting');
    // System audio reads stalled briefly after Resume until its next buffer is written.
    assert(recording.filter(status => status.wall > 9).every(status => status.audioSources.system.state === 'live'), 'system audio is live');
    assert(recording.every(status => Number.isFinite(status.audioSources.microphone.stateSeconds)
      && Number.isFinite(status.audioSources.system.stateSeconds)), 'every source reports stateSeconds');
    const paused = statuses.filter(status => status.state === 'paused');
    assert(paused.length && paused.every(status => status.audioSources.microphone.state === 'paused'), 'pause is reported per source');
    const beforePause = recording.filter(status => status.wall < 4).at(-1), last = recording.at(-1);
    const afterResume = recording.filter(status => status.wall > 7.5);
    for (let i = 1; i < afterResume.length; i++) {
      assert(afterResume[i].audioSources.microphone.stateSeconds >= afterResume[i - 1].audioSources.microphone.stateSeconds, 'stateSeconds grows');
    }
    const mic = last.audioSources.microphone.stateSeconds;
    // About 4 s before the pause and 6.5 s after it: about 10.5 s, not 13.5 s.
    assert(mic > beforePause.audioSources.microphone.stateSeconds + 4, `the count continues after Resume (${mic})`);
    assert(mic >= 9 && mic < last.wall - 2, `paused time is excluded from stateSeconds (${mic} s waiting at ${last.wall} s)`);
    assert(last.audioSources.system.stateSeconds < last.wall - 2, 'system audio reports its live time without the pause');
    // One continuous waiting spell: trouble is the same span, also without the pause.
    assert(Math.abs(last.audioSources.microphone.troubleSeconds - mic) < 0.01, `troubleSeconds excludes the pause (${last.audioSources.microphone.troubleSeconds})`);
    assert(paused.every(status => status.audioSources.microphone.troubleSeconds === 0),
      'a paused source is not in trouble');
    report.checks.waitingStateSeconds = { passed: true, microphoneStateSeconds: mic, wallSeconds: last.wall };
  }
  if (!only || only === 'ending') {
    // The final status says who ended the recording, so the app can tell an
    // operator's Stop from a recording that ended on its own.
    const stopped = await fixture('normal', 2);
    assert.equal(stopped.final.state, 'recorded');
    assert.equal(stopped.final.endedBy, 'operator', 'a Stop command is recorded as the operator ending the recording');
    assert.equal(stopped.final.endDetail, undefined); assert.equal(stopped.final.endedByAgent, undefined);
    assert(stopped.statuses.every(status => status.state !== 'recording' || Number.isFinite(status.freeBytes)), 'status reports free space');
    // Free space falls below the recorder's 100 MB limit 3 s after the start.
    const full = await fixture('low-disk', 10);
    assert.equal(full.exitCode, 1, 'the recorder stops on its own');
    assert(full.statuses.some(status => status.state === 'recording' && status.freeBytes === 1500000000), 'status reports the low free space before the limit');
    assert(full.events.some(event => event.event === 'warning' && /Less than 2 GB free/.test(event.detail)));
    assert.equal(full.final.state, 'partial');
    assert.equal(full.final.endedBy, 'recorder', 'a recording ended by the recorder is not attributed to the operator');
    assert.match(full.final.endDetail, /Less than 100 MB free/);
    // The selected window is gone and no audio was selected: nothing remains.
    const gone = await fixture('video-target-gone', 10, []);
    assert.equal(gone.final.endedBy, 'recorder');
    assert.match(gone.final.endDetail, /No available audio source remains/);
    report.checks.endedByIsRecorded = { passed: true, lowDisk: full.final.endDetail, targetGone: gone.final.endDetail };
  }
  if (!only || only === 'backlog') {
    // Defect 3: three video segments still committing. Video pauses as a gap;
    // the recording and its audio continue.
    const run = await fixture('commit-backlog', 7);
    assert.deepEqual(run.errors, [], 'a commit backlog does not abort the recording');
    assert.equal(run.exitCode, 0);
    assert.equal(run.final.state, 'recorded');
    const gap = run.events.find(event => event.event === 'gap' && event.source === 'video' && event.reason === 'commit-backlog');
    assert(gap, 'the backlog is recorded as a video gap');
    const gapEnd = run.events.find(event => event.event === 'gap-end' && event.source === 'video' && event.pts.seconds > gap.pts.seconds);
    assert(gapEnd, 'video resumes once the backlog clears');
    assert(gapEnd.pts.seconds - run.origin > 3.5, 'video waits for the held commits instead of queueing frames');
    const video = ofKind(run, 'video');
    assert(!video.some(segment => segment.startPTS.seconds >= gap.pts.seconds && segment.startPTS.seconds < gapEnd.pts.seconds),
      'no segment is opened during the backlog, so memory stays bounded');
    assert(video.some(segment => segment.startPTS.seconds >= gapEnd.pts.seconds), 'video segments are saved after the backlog');
    assert(video.at(-1).endPTS.seconds > run.final.endPTS.seconds - 0.5, 'video continues to the end');
    assert(run.final.diagnostics.counters.dropped.commitBacklog > 0, 'dropped frames are counted');
    assertAudioContinuous(run, 'commit-backlog');
    report.checks.commitBacklogIsAGap = { passed: true, gapSeconds: gapEnd.pts.seconds - gap.pts.seconds,
      droppedFrames: run.final.diagnostics.counters.dropped.commitBacklog };
  }
  if (!only || only === 'silence') {
    // Audit 16: the selected window moved off screen and macOS stopped
    // delivering video callbacks without any error. Video callbacks stop at
    // 2 s, return at 5 s, stop again at 7 s and stay silent until Stop.
    const run = await fixture('callback-silence', 7.4);
    const frame = 1 / 15;
    assert.deepEqual(run.errors, [], 'callback silence is not a recording error');
    assert.equal(run.exitCode, 0);
    const gap = run.events.find(event => event.event === 'gap' && event.source === 'video' && event.reason === 'callback-silence');
    assert(gap, 'silent video callbacks are recorded as a gap');
    assert(Math.abs(gap.pts.seconds - run.origin - 2) < 0.01, 'the gap starts one frame after the last written frame');
    const gapEnd = run.events.find(event => event.event === 'gap-end' && event.source === 'video' && event.pts.seconds > gap.pts.seconds);
    assert(gapEnd, 'the next usable frame ends the gap');
    assert.equal(gapEnd.startPTS.seconds, gap.pts.seconds);
    assert(Math.abs(gapEnd.pts.seconds - run.origin - 5) < 0.1, 'the gap ends when callbacks return');
    const video = ofKind(run, 'video');
    const before = video.filter(segment => segment.startPTS.seconds < gap.pts.seconds);
    assert(Math.abs(before.at(-1).endPTS.seconds - gap.pts.seconds) < 0.001, 'the open segment ends at its last frame plus one frame');
    assert(!video.some(segment => segment.startPTS.seconds < gapEnd.pts.seconds && segment.endPTS.seconds > gap.pts.seconds + 0.001),
      'no picture is stretched over the silent interval');
    const last = video.at(-1);
    assert(last.endPTS.seconds - run.origin <= 7 + frame + 0.01, 'Stop never stretches a stale frame to the stop time');
    assert(run.final.endPTS.seconds - last.endPTS.seconds > 0.3, 'the recording continued after the last frame');
    const silent = run.statuses.find(status => status.videoState === 'no-callbacks');
    assert(silent, 'status reports that the selected source stopped sending video');
    assert.equal(silent.videoAvailable, false);
    assert.match(silent.videoWarning, /stopped sending video/);
    // The app notifies when this reaches about 10 s.
    // Silence is detected one second after the last frame, and the loss is
    // counted from the gap start, not from detection.
    assert(run.statuses.filter(status => status.videoState === 'no-callbacks').every(status => status.pictureMissingSeconds >= 0.9),
      'status reports how long usable picture has been missing');
    const recovered = run.statuses.find(status => status.videoState === 'complete' && Date.parse(status.updatedAt) > Date.parse(silent.updatedAt));
    assert(recovered && recovered.pictureMissingSeconds === undefined, 'picture loss clears when frames return');
    assertAudioContinuous(run, 'callback-silence');
    report.checks.callbackSilenceIsAGap = { passed: true, gapSeconds: gapEnd.pts.seconds - gap.pts.seconds,
      lastVideoEnd: last.endPTS.seconds - run.origin, stopAt: run.final.endPTS.seconds - run.origin };
  }
  if (!only || only === 'watchdog') {
    // Audit 6: a blocked media queue (a writer that never finishes) must not
    // hang Stop. The heartbeat, control commands and signals keep running, and
    // the recorder exits within its bound, leaving .partial files to recover.
    for (const how of ['control', 'signal']) {
      const raw = path.join(data, `media-queue-hang-${how}`); fs.mkdirSync(raw);
      const child = spawn(binary, ['fixture', '--dir', raw, '--window', '1', '--mic', '--system-audio', '--max-edge', '640',
        '--segment-seconds', '5', '--fixture-scenario', 'media-queue-hang'], { stdio: 'ignore' });
      children.push(child);
      const statusFile = path.join(raw, 'capture-status.json');
      // The media queue blocks 2 s after the fixture starts.
      await wait(() => read(statusFile)?.state === 'recording', 10000, 'recording');
      await sleep(3500);
      const blocked = read(statusFile);
      await sleep(1500);
      const later = read(statusFile);
      assert(Date.parse(later.updatedAt) > Date.parse(blocked.updatedAt), `${how}: the heartbeat runs while the media queue is blocked`);
      assert(later.mediaQueueAgeSeconds > 2, `${how}: status reports how long the media queue has been unresponsive`);
      assert(later.pictureMissingSeconds > 2, `${how}: a blocked media queue counts as missing picture`);
      const stopAt = Date.now();
      if (how === 'control') {
        const name = `${crypto.randomUUID()}.json`, command = path.join(raw, 'control', 'inbox', name);
        fs.writeFileSync(command + '.tmp', JSON.stringify({ command: 'stop' })); fs.renameSync(command + '.tmp', command);
        const reply = await wait(() => read(path.join(raw, 'control', 'results', name)), 3000, 'stop acknowledgment');
        assert.equal(reply.ok, true, 'stop is acknowledged while the media queue is blocked');
      } else child.kill('SIGTERM');
      await wait(() => child.exitCode !== null, 15000, `${how}: exit within the stop bound`);
      const stopSeconds = (Date.now() - stopAt) / 1000;
      assert(stopSeconds < 8, `${how}: Stop finishes within a bounded time`);
      assert.equal(child.exitCode, 1);
      const final = read(statusFile), events = lines(path.join(raw, 'capture_events.jsonl'));
      assert.equal(final.state, 'needs-recovery', `${how}: final status marks the recording as needing recovery`);
      const stopped = events.findLast(event => event.event === 'stopped');
      assert(stopped?.clean === false && stopped.needsRecovery === true, `${how}: the event log is flushed with a stop record`);
      assert(fs.readdirSync(raw).some(name => /^video-\d{6}\.partial\.mp4$/.test(name)), `${how}: the open segment stays as a .partial file`);
      // The existing server recovery path takes over: not live, with an interrupted tail; partial when a segment was saved
      // before the queue blocked, else needs-recovery, as a killed recorder's meeting is.
      const store = new ArchiveStore(path.join(data, `store-${how}`)), id = `hang-${how}`;
      fs.mkdirSync(store.dir(id));
      fs.cpSync(raw, store.raw(id), { recursive: true });
      store.save({ id, title: 'hang', status: 'finalizing', createdAt: new Date().toISOString(), segments: [], gaps: [], interruptedTail: [] });
      const manifest = store.refresh(id);
      assert.equal(manifest.status, manifest.segments.length ? 'partial' : 'needs-recovery', `${how}: the server no longer reports finalizing`);
      assert(manifest.interruptedTail.some(name => name.endsWith('.partial.mp4')), `${how}: the .partial files are offered for recovery`);
      assert.deepEqual(store.active(), [], `${how}: the recorder is not treated as active`);
      report.checks[`stopWatchdog_${how}`] = { passed: true, stopSeconds, interruptedTail: manifest.interruptedTail };
    }
  }
  const output = path.join(data, 'capture-recovery-validation.json');
  fs.writeFileSync(output, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ ...report, reportFile: output }, null, 2));
} finally {
  for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
}
