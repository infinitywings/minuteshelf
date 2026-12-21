'use strict';
const $ = id => document.getElementById(id);
const stateNames = { starting:'Starting', recording:'Recording', paused:'Paused', finalizing:'Saving', recorded:'Saved', partial:'Partially saved · Gaps detected', 'needs-recovery':'Needs recovery', failed:'Recording failed', unavailable:'Archive unavailable' };
const stateName = status => stateNames[status] || 'Status unavailable';
let current = null, selected = null, previewID = null, connected = false, notesDirty = false;
let captureSources = { windows:[], displays:[] }, sourceListRevision = 0, previewRequestRevision = 0, sourcesLoaded = false;
let localProjects = [], meetingCatalog = [], deletedMeetings = [], lastProjectId = null, projectViewId = null, view = 'home', firstRefresh = true;
let artifactState = null, exportSignature = '', exportPolling = false;
let notesTimer = null, notesRevision = 0, notesSaving = null, notesMeetingId = null, meetingTab = 'notes';
let meetingLoadRevision = 0, meetingLoading = false;
let meetingPlayback = null, playbackRequest = null, audioReady = null, meetingPlayError = null;
let sourceJumpRevision = 0;
let playbackGroup = 'raw';
let rawPosition = 0, rawPlaying = false, rawStartedAt = 0, rawStartedPosition = 0, playbackRevision = 0, videoLoadError = null, audioWaiting = false;
let timelineGesture = null, lastTimelineCommit = null;
const audioIndexes = new Map();
let permissionState = null, permissionTask = null, archiveRoot = '', settingsReturnFocus = null, closeTask = null, composingText = false;
let nativeShell = false, desktopStatus = null, desktopSettingsError = null, desktopStateSignature = '';
let desktopCommandQueue = Promise.resolve(), pendingDesktopCommands = 0;
let recordingCommandQueue = Promise.resolve(), pendingRecordingCommands = 0, recordingCommandInFlight = null, activeRecordingIds = null;
let catalogRefreshRevision = 0;
let meetingMutationInFlight = false;
const renderedLists = new WeakMap();
const countLabel = (count, noun) => `${count} ${noun}${count === 1 ? '' : 's'}`;
const seconds = n => { n = Math.max(0, Math.floor(n || 0)); return `${Math.floor(n / 60).toString().padStart(2,'0')}:${(n % 60).toString().padStart(2,'0')}`; };
let messageTimer = null, dismissedPollingError = '';
// Errors stay until dismissed or replaced; info clears itself. The same text
// is not written again, so assistive technology does not repeat it. A
// recording message (a failed recording command or start step) is replaced
// only by a newer recording message or by dismissing it.
function showMessage(message, kind = 'error') {
  const bar = $('message-bar'), text = $('message');
  if (message && kind !== 'recording' && !bar.hidden && bar.dataset.kind === 'recording') return;
  clearTimeout(messageTimer); messageTimer = null;
  if (!message) { bar.hidden = true; text.textContent = ''; }
  else if (bar.hidden || text.textContent !== message || bar.dataset.kind !== kind) {
    text.textContent = message; bar.dataset.kind = kind; bar.classList.toggle('info', kind === 'info');
    text.setAttribute('role', kind === 'info' ? 'status' : 'alert'); bar.hidden = false;
  }
  if (message && kind === 'info') messageTimer = setTimeout(() => { if (text.textContent === message) showMessage(''); }, 5000);
  publishDesktopState();
}
// Background polling repeats its failure every few seconds. Once dismissed,
// the same failure stays hidden until a refresh succeeds.
function reportPollingError(error) { if (error.message !== dismissedPollingError) showMessage(error.message); }
// The web controller remains the sole owner of navigation and unsaved notes.
// Native controls receive detached display data and send bounded commands back.
function desktopSnapshot() {
  const active = desktopStatus?.active?.[0];
  return {
    version:1, nativeShell, view, connected, busy:pendingDesktopCommands > 0 || pendingRecordingCommands > 0 || meetingLoading || !!closeTask,
    selectedMeetingId:selected, selectedProjectId:view === 'project' ? projectViewId : view === 'meeting' ? current?.projectId || null : null,
    projects:localProjects.map(p => ({ id:p.id, name:p.name })),
    meetings:meetingCatalog.map(m => ({ id:m.id, title:m.title, createdAt:m.createdAt, status:m.status,
      projectId:m.projectId || null, notesPreview:m.notesPreview || '', durationSeconds:m.durationSeconds || 0, mutationBlocked:!!m.mutationBlocked })),
    deletedMeetings:deletedMeetings.map(m => ({ id:m.id, title:m.title })),
    activeRecording:active ? { id:active.id, title:active.title || 'Active recording', status:active.status,
      micEnabled:!!active.capture?.micEnabled,
      microphoneSelected:!!(active.capture?.micAuthorized ?? active.selection?.microphone),
      warning:recordingHealthWarning(active), pendingCommand:recordingCommandInFlight?.id === active.id ? recordingCommandInFlight.action : null } : null,
    archivePath:archiveRoot, freeBytes:Number.isFinite(desktopStatus?.freeBytes) ? desktopStatus.freeBytes : null,
    notesDirty, message:$('message-bar').hidden ? '' : $('message').textContent, messageKind:$('message-bar').hidden ? '' : $('message-bar').dataset.kind,
    settings:{ checking:!!permissionTask, error:desktopSettingsError,
      permissions:{ screenCapture:permissionState?.screenRecording || 'unknown', microphone:permissionState?.microphone || 'unknown', accessibility:'not-required' } }
  };
}
function publishDesktopState(force = false) {
  if (!nativeShell) return;
  const handler = window.webkit?.messageHandlers?.meetingArchiveState;
  if (!handler?.postMessage) return;
  const state = desktopSnapshot(), signature = JSON.stringify(state);
  if (!force && signature === desktopStateSignature) return;
  try { handler.postMessage(state); desktopStateSignature = signature; } catch { /* Web UI remains usable if the native host is unavailable. */ }
}
function enableNativeShell() {
  if (!window.webkit?.messageHandlers?.meetingArchiveState?.postMessage) return false;
  nativeShell = true; document.body.classList.toggle('native-shell', true);
  $('auth-hint').textContent = 'MinuteShelf could not connect to its recording service. Quit and reopen MinuteShelf.';
  closeSettings(false); publishDesktopState(true); return true;
}
// `tab` lets a page control open a specific Settings tab; ⌘, sends none and
// the native window keeps the tab last used.
function sendNativeCommand(action, tab) {
  if (!nativeShell || !['search','settings'].includes(action)) return false;
  try { window.webkit.messageHandlers.meetingArchiveState.postMessage({ version:1, event:'command', action, ...(action === 'settings' && tab === 'analysis' ? { tab } : {}) }); return true; }
  catch { return false; }
}
function validatedDesktopCommand(action, payload) {
  const definitions = { library:[], 'new-project':[], new:[], save:[], search:[], 'settings-refresh':[],
    'settings-request-permission':['permission'], 'settings-open-permission':['permission'],
    meeting:['id'], project:['id'], pause:['id'], resume:['id'], stop:['id'], mic:['id','enabled'],
    'meeting-rename':['id','title'], 'meeting-trash':['id'], 'meeting-restore':['id'] };
  if (typeof action !== 'string' || !Object.hasOwn(definitions, action) || !payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const keys = Object.keys(payload), expected = definitions[action];
  if (keys.length !== expected.length || keys.some(key => !expected.includes(key))) return null;
  if (expected.includes('id') && (typeof payload.id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9-]{0,99}$/.test(payload.id))) return null;
  if (action === 'mic' && typeof payload.enabled !== 'boolean') return null;
  if (action === 'meeting-rename' && (typeof payload.title !== 'string' || !payload.title.trim()
      || [...payload.title].length > 300 || /[\u0000-\u001f\u007f]/.test(payload.title))) return null;
  if (expected.includes('permission') && !['screen','microphone'].includes(payload.permission)) return null;
  return { action, payload:{ ...payload } };
}
async function desktopMeetingAction(action, payload) {
  // Save edits before any archive mutation. Failure leaves the meeting and
  // the current selection intact; the explicit right-click target is retained.
  catalogRefreshRevision++;
  meetingMutationInFlight = true; setMeetingLoading(meetingLoading);
  try {
    await flushNotes();
    if (action === 'meeting-restore') {
      await post(`/api/trash/${payload.id}/restore`, {});
      await refresh(); await openMeeting(payload.id);
      showMessage('Meeting restored.', 'info'); return;
    }
    await post(`/api/meetings/${payload.id}/${action === 'meeting-rename' ? 'rename' : 'trash'}`,
      action === 'meeting-rename' ? { title:payload.title } : {});
    if (action === 'meeting-trash' && selected === payload.id) {
      clearPlayback(); showView('home'); $('heading').textContent = 'All meetings';
    }
    await refresh();
    showMessage(action === 'meeting-trash' ? 'Meeting moved to Recently Deleted. You can restore it from the sidebar.' : 'Meeting renamed.', 'info');
  } finally {
    // Keep the editor locked through every await, including a restored
    // meeting's detail load. Its own loading state remains authoritative.
    meetingMutationInFlight = false; setMeetingLoading(meetingLoading);
  }
}
async function desktopCaptureAction(action, payload) {
  // Revalidate the explicitly chosen recording. A changed selection or a new
  // recording cannot redirect an in-flight native button to another session.
  const status = await api('/api/status'); desktopStatus = status;
  const active = status.active.find(m => m.id === payload.id);
  if (!active || !['recording','paused'].includes(active.status)) throw new Error('That recording is no longer available for this action.');
  if ((action === 'pause' && active.status !== 'recording') || (action === 'resume' && active.status !== 'paused')) throw new Error('Recording state changed. Check the current controls and try again.');
  if (action === 'mic' && !(active.capture?.micAuthorized ?? active.selection?.microphone)) throw new Error('Microphone recording was not enabled for this session.');
  try { await post(`/api/meetings/${payload.id}/${action}`, action === 'mic' ? { enabled:payload.enabled } : {}); }
  catch (error) { throw action === 'stop' ? new Error(`Stop could not be confirmed. Check the MinuteShelf item in the menu bar. ${error.message}`) : error; }
  // The command was carried out; a failed refresh after it is a polling error.
  await refresh().catch(reportPollingError);
}
// Recording commands have their own queue. An input-method composition, a
// quit or close lock, a meeting load or a permission request never refuses
// or delays Stop, Pause or the microphone; only the keyboard shortcut waits
// for a composition to end.
const recordingActions = ['pause','resume','stop','mic'];
function dispatchRecordingCommand({ action, payload }) {
  if (!connected) return Promise.resolve(false);
  // A second Stop for the same recording while one is in flight is the same request.
  if (action === 'stop' && recordingCommandInFlight?.action === 'stop' && recordingCommandInFlight.id === payload.id) return recordingCommandInFlight.result;
  pendingRecordingCommands++; publishDesktopState();
  const command = { action, id:payload.id };
  const result = recordingCommandQueue.then(async () => {
    recordingCommandInFlight = command; renderRecordingCommand(); publishDesktopState();
    try { await desktopCaptureAction(action, payload); return true; }
    catch (error) { showMessage(error.message, 'recording'); return false; }
  }).finally(() => { pendingRecordingCommands--; if (recordingCommandInFlight === command) recordingCommandInFlight = null; renderRecordingCommand(); publishDesktopState(); });
  command.result = result;
  recordingCommandQueue = result.then(() => undefined, () => undefined);
  return result;
}
function dispatchDesktopAction(action, payload = {}) {
  const command = validatedDesktopCommand(action, payload);
  if (command && recordingActions.includes(command.action)) return dispatchRecordingCommand(command);
  if (!command || !connected || composingText || document.body.inert || closeTask) return Promise.resolve(false);
  // Permission prompts and links must follow the current click, never a stale
  // duplicate queued while another dialog or native action is still in flight.
  if (action.startsWith('settings-') && (permissionTask || pendingDesktopCommands)) return Promise.resolve(false);
  pendingDesktopCommands++; publishDesktopState();
  const result = desktopCommandQueue.then(async () => {
    if (!connected || composingText || document.body.inert) return false;
    try {
      const { action, payload } = command;
      if (!action.startsWith('settings-')) closeSettings(false);
      if (action === 'library' || action === 'search') await openLibrary(false);
      else if (action === 'meeting') { await openMeeting(payload.id); return selected === payload.id && !meetingLoading; }
      else if (action === 'project' || action === 'new-project') { const id = action === 'project' ? payload.id : null; await openProject(id); return view === 'project' && projectViewId === id; }
      else if (action === 'new') await newMeeting();
      else if (['meeting-rename','meeting-trash','meeting-restore'].includes(action)) await desktopMeetingAction(action, payload);
      else if (action === 'settings-refresh') { await refreshSettings(); return !desktopSettingsError; }
      else if (action === 'settings-request-permission' || action === 'settings-open-permission') return await settingsPermissionAction(action, payload.permission);
      else if (action === 'save') { if (!notesMeetingId || meetingLoading || view !== 'meeting') return false; await flushNotes(); }
      return true;
    } catch (error) { showMessage(error.message); return false; }
  }).finally(() => { pendingDesktopCommands--; publishDesktopState(); });
  desktopCommandQueue = result.then(() => undefined, () => undefined);
  return result;
}
function sizeNotes() {
  const editor = $('notes'); editor.style.height = 'auto';
  const style = getComputedStyle(editor);
  const border = (parseFloat(style.borderTopWidth) || 0) + (parseFloat(style.borderBottomWidth) || 0);
  editor.style.height = `${Math.max(parseFloat(style.minHeight) || 0, editor.scrollHeight + border)}px`;
}
// Polling keeps unchanged nodes intact. When content changes, restore the same
// logical item; if it was removed, focus its nearest neighbour or a stable control.
function updateList(id, signature, draw, fallbackId) {
  const root = $(id), serialized = JSON.stringify(signature), previous = renderedLists.get(root);
  if (previous?.signature === serialized && previous.text === root.textContent
      && previous.children.length === root.children.length && previous.children.every((node, index) => root.children[index] === node)) return;
  const active = document.activeElement, hadFocus = root.contains(active);
  const oldItems = [...root.querySelectorAll('[data-focus-key]')];
  const focusKey = active?.dataset?.focusKey, oldIndex = oldItems.indexOf(active);
  const scrollTop = root.scrollTop, scrollLeft = root.scrollLeft;
  draw(root);
  renderedLists.set(root, { signature:serialized, children:[...root.children], text:root.textContent });
  if (hadFocus && !root.contains(document.activeElement)) {
    const items = [...root.querySelectorAll('[data-focus-key]')].filter(node => !node.disabled);
    const target = [items.find(node => node.dataset.focusKey === focusKey), items[Math.min(Math.max(oldIndex, 0), items.length - 1)],
      fallbackId ? $(fallbackId) : null, $('heading'), $('all-meetings')].find(node => node && !node.disabled && !node.closest('[hidden]'));
    target?.focus({ preventScroll:true });
  }
  root.scrollTop = scrollTop; root.scrollLeft = scrollLeft;
}
function updateOptions(element, options, value = element.value) {
  updateList(element.id, options, root => root.replaceChildren(...options.map(([label, id]) => new Option(label, id))));
  element.value = options.some(([, id]) => String(id) === value) ? value : (options[0]?.[1] || '');
}
function markCurrent(element, active) {
  if (active) element.setAttribute('aria-current', 'page'); else element.removeAttribute('aria-current');
}
function updateNavigationCurrent() {
  markCurrent($('all-meetings'), view === 'home'); $('all-meetings').classList.toggle('selected', view === 'home');
  for (const button of $('meetings').children) { const active = view === 'meeting' && button.dataset.focusKey === selected; markCurrent(button, active); button.classList.toggle('selected', active); }
  for (const button of $('projects').children) { const active = view === 'project' && button.dataset.focusKey === projectViewId; markCurrent(button, active); button.classList.toggle('selected', active); }
}
function focusHeading() { if (!$('settings-dialog').open) $('heading').focus({ preventScroll:true }); }
async function api(url, options = {}) {
  const response = await fetch(url, { ...options, headers: { 'Content-Type':'application/json', ...options.headers } });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    if (response.status === 401) { connected = false; $('auth').hidden = false; $('connection').textContent = 'Not connected'; }
    throw Object.assign(new Error(data.error || `MinuteShelf could not complete this request (error ${response.status}).`), { status:response.status, data });
  }
  return data;
}
const post = (url, value = {}) => api(url, { method:'POST', body:JSON.stringify(value) });
const run = fn => async () => { try { await fn(); } catch (error) { showMessage(error.message); } };
function captureKind() { return $('capture-kind').value === 'display' ? 'display' : 'window'; }
function selectedCaptureTarget() { return { kind:captureKind(), id:Number($('window').value) }; }
// The server keeps a preview for 120 s from when it was taken. Expire it
// here a little earlier, so Start never sends one the server will refuse.
const previewLifetimeMs = 115000;
let previewExpiresAt = 0, previewExpired = false, startingRecording = false;
function expirePreview() { resetPreview(); previewExpired = true; setStart(); }
function resetPreview() { previewRequestRevision++; previewID = null; previewExpiresAt = 0; previewExpired = false; $('confirmed').checked = false; $('confirmed').disabled = true; $('preview-image').removeAttribute('src'); $('preview-image').hidden = true; $('preview-placeholder').hidden = false; setStart(); }
function renderCaptureTargets() {
  const kind = captureKind(), display = kind === 'display';
  $('source-label').textContent = display ? 'Display' : 'Window';
  $('preview').textContent = display ? 'Preview display' : 'Preview window';
  $('preview-image').alt = `Recording preview of the selected ${kind}`;
  $('preview-placeholder').textContent = `The selected ${kind} will appear here`;
  $('confirmed-label').textContent = display ? 'Record this entire display, including other visible apps and notifications' : 'This is the window I want to record';
  $('capture-scope').textContent = display ? 'Records everything visible on this display, including other apps and notifications. Use this for presenting across windows. Protected content may still be unavailable.' : 'Records only the selected window. When presenting in Zoom, select the actual shared content window; the original Zoom window may stop providing a picture.';
  $('window').replaceChildren(new Option(`Choose a ${kind}`, ''));
  for (const source of display ? captureSources.displays : captureSources.windows) {
    const label = display ? `${source.name || 'Display'} · ${source.widthPixels} × ${source.heightPixels}` : `${source.app} · ${source.title || 'Untitled window'}`;
    $('window').append(new Option(label, source.id));
  }
  $('window').value = ''; resetPreview();
}
// The recorder reports per-source liveness; a level alone cannot tell
// silence from a stream that stopped delivering audio.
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
function audioMeterText(manifest, source, label, enabled) {
  const capture = manifest.capture;
  if (!enabled) return `${label} Off`;
  if (staleMedia(capture)) return `${label} not confirmed`;
  const state = capture?.audioSources?.[source], fault = audioSourceFault(manifest, source);
  if (fault) return `${label} ${fault}`;
  if (state?.state === 'stalled') return `${label} no audio for ${Math.floor(state.lastWriteAgeSeconds)} s`;
  if (state && state.state !== 'live') return `${label} ${audioStateText[state.state] || state.state}`;
  return `${label} ${(capture?.levels?.[source] || 0).toFixed(2)}`;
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
function setStart() {
  const kind = captureKind();
  const blocked = startingRecording ? 'Starting recording…'
    : permissionTask ? 'Checking permissions. Respond to any macOS permission dialog.'
    : !permissionState ? 'Check recording permissions before starting.'
    : permissionState.screenRecording !== 'granted' ? 'Allow Screen & System Audio access before starting.'
    : !previewID ? (previewExpired ? `The preview expired. Preview the selected ${kind} again.` : $('window').value ? `Preview the selected ${kind} before starting.` : `Choose a ${kind} and preview it before starting.`)
    : !$('confirmed').checked ? `Confirm that the preview shows the ${kind} you want to record.`
    : $('mic').checked && permissionState.microphone !== 'granted' ? 'Allow microphone access, or turn off Record microphone.'
    : $('mic').checked && !$('mic-device').value ? 'Choose a microphone in Audio, or turn off Record microphone.'
    : '';
  // Without the microphone the operator's own side of the conversation is
  // lost, so this stays in the start status whatever else blocks Start.
  const micOff = !startingRecording && !$('mic').checked && $('system').checked ? ' Your microphone will not be recorded.' : '';
  $('start').disabled = !!blocked;
  $('start-status').textContent = (blocked || (noAudioSelected() ? 'No audio will be recorded. Turn on system audio or the microphone.' : 'Ready to record.')) + micOff;
  $('mic-include').hidden = $('mic').checked;
}
function noAudioSelected() { return !$('mic').checked && !$('system').checked; }
// Picture-only recording stays possible, but never by accident. Cancel is
// the default button and Escape.
function confirmPictureOnly() {
  const dialog = $('no-audio-dialog');
  return new Promise(resolve => {
    const finish = value => { dialog.oncancel = dialog.onclose = $('no-audio-cancel').onclick = $('no-audio-confirm').onclick = null; if (dialog.open) dialog.close(); resolve(value); };
    $('no-audio-cancel').onclick = () => finish(false);
    $('no-audio-confirm').onclick = () => finish(true);
    dialog.oncancel = event => { event.preventDefault(); finish(false); };
    dialog.onclose = () => finish(false);
    dialog.showModal(); $('no-audio-cancel').focus();
  });
}
function renderPermissions() {
  const screenGranted = permissionState?.screenRecording === 'granted', micGranted = permissionState?.microphone === 'granted';
  const microphoneNames = { granted:'Allowed', 'not-determined':'Not requested', denied:'Denied · Allow in System Settings', restricted:'Restricted by system policy' };
  $('permission-screen').textContent = permissionState ? (screenGranted ? 'Allowed' : 'Allow access in macOS') : 'Not checked';
  $('permission-microphone').textContent = microphoneNames[permissionState?.microphone] || 'Not checked';
  $('permission-screen-request').hidden = screenGranted;
  $('permission-microphone-request').hidden = !$('mic').checked || micGranted;
  $('permission-screen-settings').hidden = !permissionState || screenGranted;
  $('permission-microphone-settings').hidden = !$('mic').checked || !permissionState || micGranted;
  for (const id of ['permissions-refresh','permission-screen-request','permission-microphone-request','permission-screen-settings','permission-microphone-settings']) $(id).disabled = !!permissionTask;
  $('permission-hint').textContent = permissionTask ? 'Checking permissions. Respond to any macOS permission dialog.'
    : permissionState && (!screenGranted || ($('mic').checked && !micGranted))
      ? 'Access is not yet allowed. Enable it in System Settings, then check again. Restart MinuteShelf if macOS asks. Accessibility permission is not required.'
      : 'Screen and system audio access is requested when choosing a recording source. Microphone access is requested when enabled. Accessibility permission is not required.';
  renderSettingsPermissions(); setStart(); publishDesktopState();
}
async function updatePermissions(request = {}, { explicitMicrophone = false } = {}) {
  // Keep system permission dialogs serialized; a later mic request is not lost
  // if the user enables it while the screen permission dialog is still open.
  if (permissionTask) {
    await permissionTask;
    return request.screen || request.microphone ? updatePermissions(request, { explicitMicrophone }) : permissionState;
  }
  const task = Promise.resolve().then(async () => {
    permissionState = await api('/api/permissions');
    const screen = !!request.screen && permissionState.screenRecording !== 'granted';
    const microphone = !!request.microphone && (explicitMicrophone || $('mic').checked) && permissionState.microphone !== 'granted';
    if (screen || microphone) permissionState = await post('/api/permissions/request', { screen, microphone });
    return permissionState;
  });
  permissionTask = task; renderPermissions();
  try { return await task; }
  catch (error) { permissionState = null; throw error; }
  finally { permissionTask = null; renderPermissions(); }
}
async function openPermissionSettings(permission) {
  if (!['screen','microphone'].includes(permission)) throw new Error('Choose a recording permission.');
  if (permissionTask) { await permissionTask; return openPermissionSettings(permission); }
  const task = Promise.resolve().then(async () => {
    await post('/api/permissions/settings', { permission });
    permissionState = await api('/api/permissions');
    return permissionState;
  });
  permissionTask = task; renderPermissions();
  try { return await task; }
  finally { permissionTask = null; renderPermissions(); }
}
async function settingsPermissionAction(action, permission) {
  if (permissionTask) return false;
  desktopSettingsError = null;
  try {
    if (action === 'settings-request-permission') await updatePermissions({ [permission]:true }, { explicitMicrophone:true });
    else await openPermissionSettings(permission);
    return true;
  } catch (error) {
    desktopSettingsError = `Could not ${action === 'settings-request-permission' ? 'request access' : 'open System Settings'}: ${error.message}`;
    throw error;
  } finally { renderSettingsPermissions(); publishDesktopState(); }
}
function renderMicrophones(microphones) {
  const previous = $('mic-device').value;
  $('mic-device').replaceChildren(new Option(microphones.length ? 'Choose a microphone' : 'No microphone found', ''), ...microphones.map(m => new Option(m.name, m.id)));
  if (microphones.some(m => m.id === previous)) $('mic-device').value = previous;
  else if (microphones.length === 1) $('mic-device').value = microphones[0].id;
}
async function loadSources() {
  const revision = ++sourceListRevision;
  resetPreview();
  const state = await updatePermissions({ screen:true });
  if (state.screenRecording !== 'granted' || revision !== sourceListRevision) return;
  const data = await api('/api/sources');
  if (revision !== sourceListRevision) return;
  captureSources = { windows:data.windows || [], displays:data.displays || [] }; renderCaptureTargets();
  renderMicrophones(data.microphones || []); sourcesLoaded = true;
  setStart();
}
// Access granted outside the page, in System Settings, lists the sources as
// soon as it is seen, without Refresh list.
async function checkPermissions(request) {
  await updatePermissions(request);
  if (view === 'setup' && !sourcesLoaded && permissionState?.screenRecording === 'granted') await loadSources();
}
// A microphone list found empty is listed again when the microphone is
// turned on; the preview and the window list are kept.
async function relistMicrophones() {
  if (view !== 'setup' || !sourcesLoaded || $('mic-device').children.length > 1) return;
  const revision = sourceListRevision, data = await api('/api/sources');
  if (revision === sourceListRevision && view === 'setup') { renderMicrophones(data.microphones || []); setStart(); }
}
function renderSettingsPermissions() {
  const labels = { granted:'Allowed', 'not-granted':'Not allowed', 'not-determined':'Not requested', denied:'Denied', restricted:'Restricted by system policy' };
  $('settings-permissions-refresh').disabled = !!permissionTask;
  for (const permission of ['screen','microphone']) {
    const status = permissionState?.[permission === 'screen' ? 'screenRecording' : 'microphone'];
    $(`settings-permission-${permission}`).textContent = labels[status] || 'Not checked';
    $(`settings-permission-${permission}-request`).disabled = !!permissionTask || ['granted','denied','restricted'].includes(status);
    $(`settings-permission-${permission}-settings`).disabled = !!permissionTask;
  }
  $('settings-permission-status').textContent = desktopSettingsError || (permissionTask ? 'Checking permissions. Respond to any macOS permission dialog.' : permissionState
    ? `Screen and system audio: ${labels[permissionState.screenRecording] || 'Unknown'}; Microphone: ${labels[permissionState.microphone] || 'Unknown'}. Accessibility permission is not required.`
    : 'Permissions have not been checked.');
}
async function refreshSettings() {
  desktopSettingsError = null;
  const results = await Promise.allSettled([
    api('/api/status').then(status => { desktopStatus = status; archiveRoot = status.archivePath; $('settings-archive-path').textContent = archiveRoot; }),
    updatePermissions()
  ]);
  const errors = results.filter(result => result.status === 'rejected').map(result => result.reason.message);
  desktopSettingsError = errors.length ? `Could not load settings: ${errors.join('; ')}. Please try again.` : null;
  if (desktopSettingsError) $('settings-permission-status').textContent = desktopSettingsError;
  publishDesktopState();
}
async function openSettings() {
  const dialog = $('settings-dialog');
  if (!dialog.open) { settingsReturnFocus = document.activeElement; dialog.showModal(); }
  $('settings-archive-path').textContent = archiveRoot || 'Loading save location…';
  renderSettingsPermissions();
  await refreshSettings();
}
function closeSettings(restoreFocus = true) { if ($('settings-dialog').open) { if (!restoreFocus) settingsReturnFocus = null; $('settings-dialog').close(); } }
function restoreSettingsFocus() {
  if (!settingsReturnFocus) return;
  const target = settingsReturnFocus?.isConnected && !settingsReturnFocus.disabled && !settingsReturnFocus.closest('[hidden]') ? settingsReturnFocus : $('settings-open');
  settingsReturnFocus = null; target.focus({ preventScroll:true });
}
async function openLibrary(focusSearch = false) {
  if (notesDirty && notesMeetingId) await flushNotes();
  clearPlayback(); lastProjectId = null; showView('home'); $('heading').textContent = 'All meetings'; renderLibrary(); window.scrollTo(0, 0);
  if (!nativeShell) {
    if (focusSearch) { $('meeting-search').focus(); $('meeting-search').select(); } else focusHeading();
  }
  await refresh();
}
// Prepared meetings are optional. If they cannot be listed, the form stays
// exactly as it was without them; starting a recording never waits on them.
let upcomingMeetings = [];
function upcomingLabel(item) {
  const when = item.startsAt ? shortTime(item.startsAt) : '', terms = packOf(item.pack)?.glossary.length || 0;
  return [item.title || 'Untitled meeting', when, countLabel(terms, 'term')].filter(Boolean).join(' · ');
}
function renderUpcoming(list, value = $('upcoming').value) {
  upcomingMeetings = list;
  $('upcoming').replaceChildren(new Option('None', ''), ...list.map(item => new Option(upcomingLabel(item), item.id)));
  $('upcoming').value = list.some(item => item.id === value) ? value : '';
  $('upcoming-row').hidden = !list.length; renderUpcomingPreview();
}
function renderUpcomingPreview() {
  const item = upcomingMeetings.find(entry => entry.id === $('upcoming').value), pack = packOf(item?.pack);
  $('upcoming-dismiss').hidden = !item; $('upcoming-preview').hidden = !item;
  if (!item) { $('upcoming-preview').replaceChildren(); return; }
  const summary = document.createElement('strong'), brief = document.createElement('p');
  summary.textContent = pack ? `${countLabel(pack.glossary.length, 'term')} · ${packOrigin(pack)}` : 'No context attached';
  brief.textContent = (pack?.brief || '').split('\n').map(line => line.trim()).filter(Boolean).slice(0, 3).join('\n');
  $('upcoming-preview').replaceChildren(summary, ...(brief.textContent ? [brief] : []));
}
async function loadUpcoming(revision = meetingLoadRevision) {
  let list = [];
  try { const data = await api('/api/upcoming'); list = (Array.isArray(data) ? data : data?.upcoming || []).filter(item => item && typeof item.id === 'string' && item.state === 'open'); }
  catch { list = []; }
  if (view === 'setup' && revision === meetingLoadRevision) renderUpcoming(list);
}
// The title and project filled in from a prepared meeting follow the
// selection; a value the operator changed is kept, and None keeps the form.
let upcomingFilled = { title:null, projectId:null };
$('upcoming').onchange = () => {
  const item = upcomingMeetings.find(entry => entry.id === $('upcoming').value);
  if (item) {
    const title = item.title || '', projectId = item.projectId && localProjects.some(p => p.id === item.projectId) ? item.projectId : '';
    if (!$('title').value || $('title').value === upcomingFilled.title) $('title').value = title;
    if (!$('setup-project').value || $('setup-project').value === upcomingFilled.projectId) $('setup-project').value = projectId;
    upcomingFilled = { title, projectId };
  }
  renderUpcomingPreview();
};
$('upcoming-dismiss').onclick = run(async () => {
  const id = $('upcoming').value; if (!id) return;
  await post(`/api/upcoming/${encodeURIComponent(id)}/dismiss`);
  renderUpcoming(upcomingMeetings.filter(item => item.id !== id), '');
  showMessage('Prepared meeting dismissed.', 'info');
});
async function newMeeting() {
  if (notesDirty) await flushNotes();
  clearPlayback(); const revision = meetingLoadRevision;
  showView('setup'); resetPreview(); sourcesLoaded = false; upcomingFilled = { title:null, projectId:null }; setupAgentRead = null; renderAccessDefault(); $('system').checked = true; $('title').value = ''; $('setup-project').value = lastProjectId || ''; $('heading').textContent = 'New meeting'; $('title').focus(); window.scrollTo(0, 0);
  renderUpcoming([], ''); void loadUpcoming(revision);
  void loadAccessDefault();
  await refresh();
  if (view === 'setup' && revision === meetingLoadRevision) await loadSources();
}
async function performDesktopAction(action) {
  if (composingText || !['new','search','save','settings'].includes(action)) return false;
  if (nativeShell && ['search','settings'].includes(action)) return sendNativeCommand(action);
  if (nativeShell) return dispatchDesktopAction(action);
  try {
    if (action === 'settings') { await openSettings(); return true; }
    if ($('settings-dialog').open) closeSettings(false);
    if (action === 'new') await newMeeting();
    else if (action === 'search') await openLibrary(true);
    else if (view === 'meeting' && notesMeetingId && !meetingLoading) await flushNotes();
    else { showMessage('Open a meeting to save its notes.', 'info'); return false; }
    return true;
  } catch (error) { showMessage(error.message); return false; }
}
function prepareToClose() {
  if (composingText) { showMessage('Finish the current text input before closing the window.'); return Promise.resolve(false); }
  if (closeTask) return closeTask;
  closeTask = Promise.resolve().then(async () => {
    try {
      await desktopCommandQueue;
      if (composingText) { showMessage('Finish the current text input before closing the window.'); return false; }
      await flushNotes();
      if (composingText) { showMessage('Finish the current text input before closing the window.'); return false; }
      return !notesDirty;
    }
    catch (error) { showMessage(`The window is still open because notes could not be saved: ${error.message}`); return false; }
  }).finally(() => { closeTask = null; publishDesktopState(); });
  publishDesktopState();
  return closeTask;
}
async function authenticate(token) { await post('/api/session', { token }); $('auth').hidden = true; connected = true; $('connection').textContent = 'Connected locally'; showMessage(''); await refresh(); }
async function refresh() {
  const refreshRevision = ++catalogRefreshRevision;
  const [status, meetings, projects, trashed] = await Promise.all([api('/api/status'), api('/api/meetings'), api('/api/projects'), nativeShell ? api('/api/trash') : []]);
  if (refreshRevision !== catalogRefreshRevision) return;
  dismissedPollingError = '';
  window.meetingAnalysis?.setAvailable(status.processingAvailable === true);
  desktopStatus = status; localProjects = projects; meetingCatalog = meetings; deletedMeetings = trashed; renderProjectNavigation();
  announceEndedRecordings(status.active, meetings);
  connected = true; $('auth').hidden = true; $('connection').textContent = status.active.length ? 'Recorder running' : 'Connected locally';
  $('connection').classList.toggle('recording', status.active.length > 0);
  $('storage').textContent = `${(status.freeBytes / 1e9).toFixed(1)} GB free`;
  $('storage').title = status.archivePath; archiveRoot = status.archivePath; $('settings-archive-path').textContent = archiveRoot;
  if (!status.nativeBuilt) showMessage(nativeShell ? 'A required recording component is missing. Reinstall MinuteShelf.' : 'The recorder helper is not built. Run npm run build:native in the project folder.');
  updateList('meetings', meetings.map(m => [m.id, m.title, m.createdAt, m.status]), root => {
    root.replaceChildren();
    for (const m of meetings) {
      const button = document.createElement('button'); button.dataset.focusKey = m.id;
      const title = document.createElement('strong'); title.textContent = m.title;
      const info = document.createElement('small'); info.textContent = `${new Date(m.createdAt).toLocaleDateString('en-US')} · ${stateName(m.status)}`;
      button.append(title, info); button.onclick = run(() => openMeeting(m.id)); root.append(button);
    }
  }, 'all-meetings');
  updateNavigationCurrent();
  if (!selected && view === 'home') renderLibrary();
  if (!selected && firstRefresh && status.active.length) await openMeeting(status.active[0].id);
  else if (selected && !meetingLoading) { const id = selected, revision = meetingLoadRevision; const value = await api(`/api/meetings/${id}`); if (refreshRevision === catalogRefreshRevision && id === selected && revision === meetingLoadRevision && !meetingLoading) { renderMeeting(value, false); if (contextLoaded) void loadContextPack(id, revision).catch(() => {}); } }
  else if (view === 'project' && projectViewId) {
    const id = projectViewId, value = await api(`/api/projects/${id}`);
    if (refreshRevision === catalogRefreshRevision && view === 'project' && id === projectViewId) renderProjectTimeline(value);
  }
  if (refreshRevision !== catalogRefreshRevision) return;
  firstRefresh = false; publishDesktopState();
}
// However a recording ended (Stop here, the menu bar, quit, or the recorder
// itself), one that left unfinished or missing media is announced and stays
// until dismissed.
function announceEndedRecordings(active, meetings) {
  const ids = new Set(active.map(m => m.id));
  for (const id of activeRecordingIds || []) {
    const ended = !ids.has(id) && meetings.find(m => m.id === id);
    if (ended && ['partial','needs-recovery','failed'].includes(ended.status)) showMessage(`“${ended.title}” ended with unfinished or missing media. Open it to see what was saved${ended.interruptedTail?.length ? ' and recover unfinished media' : ''}.`, 'recording');
  }
  activeRecordingIds = ids;
}
function showView(name) {
  view = name;
  for (const [id, target] of [['home','home'], ['setup','setup'], ['review','meeting'], ['project-view','project']]) { const hidden = name !== target; if ($(id).hidden !== hidden) $(id).hidden = hidden; }
  updateNavigationCurrent();
  $('page-kicker').textContent = name === 'project' ? 'Project space' : name === 'meeting' ? 'Meeting notes' : name === 'setup' ? 'Start a discussion' : 'Your meeting space';
  publishDesktopState();
}
function selectMeetingTab(name, focus = false) {
  const leavingFocusedPanel = name !== meetingTab && $(`panel-${meetingTab}`).contains(document.activeElement);
  if (name !== 'playback') pauseRawPlayback();
  meetingTab = name;
  if (name === 'playback' && current) void ensureMeetingPlayback(true).catch(e => showMessage(e.message));
  for (const key of ['notes','playback','artifacts']) {
    $(`panel-${key}`).hidden = key !== name;
    $(`tab-${key}`).setAttribute('aria-selected', String(key === name));
    $(`tab-${key}`).tabIndex = key === name ? 0 : -1;
  }
  if (focus || leavingFocusedPanel) $(`tab-${name}`).focus();
  if (name === 'notes') sizeNotes();
}
function renderLibrary() {
  const query = $('meeting-search').value.trim().toLocaleLowerCase();
  const matches = meetingCatalog.filter(m => `${m.title}\n${m.notesPreview || ''}`.toLocaleLowerCase().includes(query));
  $('library-count').textContent = query ? `${countLabel(matches.length, 'meeting')} found` : `${countLabel(meetingCatalog.length, 'meeting')} · Notes, recordings, and materials together`;
  $('library-empty').hidden = meetingCatalog.length > 0;
  updateList('library-list', [query, meetingCatalog.length, matches.map(m => [m.id, m.title, m.createdAt, m.status, m.durationSeconds, m.notesPreview, m.archiveError, localProjects.find(p => p.id === m.projectId)?.name])], root => {
    root.replaceChildren();
    for (const m of matches) {
      const button = document.createElement('button'); button.className = 'library-meeting'; button.dataset.focusKey = m.id;
      const glyph = document.createElement('span'); glyph.className = 'meeting-glyph'; glyph.textContent = '▤'; glyph.setAttribute('aria-hidden','true');
      const copy = document.createElement('div'); copy.className = 'library-copy';
      const title = document.createElement('strong'); title.textContent = m.title;
      const info = document.createElement('small'), project = localProjects.find(p => p.id === m.projectId);
      info.textContent = `${new Date(m.createdAt).toLocaleDateString('en-US')} · ${seconds(m.durationSeconds)}${project ? ` · ${project.name}` : ''} · ${stateName(m.status)}`;
      const note = document.createElement('p'); note.textContent = m.archiveError?.message || m.notesPreview || 'Open this meeting to add notes or organize materials';
      const arrow = document.createElement('span'); arrow.className = 'library-arrow'; arrow.textContent = '↗'; arrow.setAttribute('aria-hidden','true');
      copy.append(title, info, note); button.append(glyph, copy, arrow); button.onclick = run(() => openMeeting(m.id)); root.append(button);
    }
    if (!matches.length && meetingCatalog.length) { const row = document.createElement('p'); row.className = 'hint'; row.textContent = 'No matching meetings.'; root.append(row); }
  }, 'meeting-search');
}
function setMeetingLoading(loading) {
  meetingLoading = loading;
  $('notes').disabled = loading || meetingMutationInFlight || !notesMeetingId;
  $('save-notes').disabled = loading || meetingMutationInFlight || !notesMeetingId;
  publishDesktopState();
}
async function openMeeting(id) {
  const unavailable = meetingCatalog.find(m => m.id === id && m.status === 'unavailable');
  if (unavailable) { meetingLoadRevision++; setMeetingLoading(false); showMessage(`This meeting archive is unavailable: ${unavailable.archiveError?.message || 'Check the original archive files'}`); return; }
  const revision = ++meetingLoadRevision;
  setMeetingLoading(true);
  try {
    if (notesDirty && notesMeetingId) await flushNotes();
    if (revision !== meetingLoadRevision) return;
    const value = await api(`/api/meetings/${id}`);
    if (revision !== meetingLoadRevision) return;
    // Commit the selected meeting and its editor together, only after a successful load.
    pauseRawPlayback(); selected = id; resetPictures(); resetMeetingAudio();
    pauseAudio(); showView('meeting'); selectMeetingTab('notes');
    artifactState = null; exportSignature = ''; $('archive-path').textContent = 'Loading meeting folder…';
    $('document-list').replaceChildren(); $('artifact-list').replaceChildren(); $('export-files').replaceChildren(); $('document-state').textContent = 'Up to 100 MB per file';
    $('document-files').value = ''; agentAccessRevision++; renderAgentAccess(null);
    $('export-state').textContent = 'Loading files…'; $('export-cancel').hidden = true; $('export-cancel').dataset.job = ''; $('export-media').disabled = true;
    renderMeeting(value, true); setMeetingLoading(false); focusHeading(); window.scrollTo(0, 0);
    window.meetingAnalysis?.open(id);
    contextLoaded = false; renderContextPack(null);
    void loadAccessDefault();
    await Promise.all([loadArtifacts(id, revision), loadContextPack(id, revision)].map(task => task.catch(error => { if (revision === meetingLoadRevision) showMessage(error.message); })));
  } catch (error) {
    if (revision === meetingLoadRevision) throw error;
  } finally {
    if (revision === meetingLoadRevision) setMeetingLoading(false);
  }
}
function origin() { return current?.manifest.timeline?.originPTS?.seconds || 0; }
// Playback polls several times a second; derive the clip list once for each
// manifest the server returns, not on every tick.
const clipIndexes = new WeakMap();
function clipIndex(manifest = current?.manifest) {
  if (!manifest) return { video:[], hasAudio:false, hasMedia:false };
  let index = clipIndexes.get(manifest);
  if (!index) {
    const clips = [...(manifest.segments || []), ...(manifest.recovered || [])];
    index = { video:clips.filter(s => s.kind === 'video').sort((a,b) => a.startPTS.seconds - b.startPTS.seconds),
      hasAudio:clips.some(c => ['system','microphone'].includes(c.kind)), hasMedia:clips.some(c => ['video','system','microphone'].includes(c.kind)) };
    clipIndexes.set(manifest, index);
  }
  return index;
}
function videoClips() { return clipIndex().video; }
const playbackNow = () => typeof performance !== 'undefined' ? performance.now() : Date.now();
function sessionDuration() { return Math.max(0, Number(current?.manifest.durationSeconds) || 0); }
// The picture plays on the session clock while combined audio is preparing,
// failed or cancelled; audio joins only once its prepared file is ready.
function canPlayMeeting() {
  const state = meetingPlayback?.status;
  return sessionDuration() > 0 && hasPlayableMedia() && (['ready','video-only'].includes(state) || (!!state && state !== 'recording' && videoClips().length > 0));
}
function meetingAudioActive() { return hasMeetingAudio() && meetingPlayback?.status === 'ready'; }
function sessionPosition() {
  if (rawPlaying && meetingAudioActive()) return Math.min(sessionDuration(), $('meeting-audio').currentTime || 0);
  return rawPlaying ? Math.min(sessionDuration(), rawStartedPosition + (playbackNow() - rawStartedAt) / 1000) : rawPosition;
}
function currentTimelineGesture(gesture = timelineGesture) { return gesture && gesture.id === selected && gesture.revision === meetingLoadRevision; }
function renderSessionPosition(position = sessionPosition()) {
  // A timer or metadata refresh must not move the native range thumb between
  // the user's input and change events. Playback continues until the seek is
  // committed, so canceling a drag does not pause or rewind the meeting.
  const previewing = currentTimelineGesture() && !timelineGesture.canceled;
  const displayed = previewing ? timelineGesture.position : position;
  if (!previewing) $('timeline').value = position;
  $('position').textContent = seconds(displayed);
  $('playback-duration').textContent = seconds(sessionDuration());
  $('timeline').setAttribute('aria-valuetext', `${seconds(displayed)} of ${seconds(sessionDuration())}`);
  $('play-session').textContent = rawPlaying ? 'Pause' : position >= sessionDuration() && sessionDuration() > 0 ? 'Replay' : 'Play';
  $('play-session').setAttribute('aria-label', rawPlaying ? 'Pause meeting playback' : 'Play meeting recording');
  $('play-session').disabled = !canPlayMeeting();
}
function beginTimelineGesture() {
  if (!current || !sessionDuration()) return;
  timelineGesture = { id:selected, revision:meetingLoadRevision, position:Number($('timeline').value) || 0, hasInput:false, canceled:false };
  lastTimelineCommit = null;
}
function previewTimelineGesture() {
  // A pointer that began on another meeting must not seek the new selection.
  if (timelineGesture && !currentTimelineGesture()) return;
  if (!timelineGesture || timelineGesture.canceled) beginTimelineGesture();
  if (!timelineGesture) return;
  timelineGesture.position = Math.max(0, Math.min(Number($('timeline').value) || 0, sessionDuration()));
  timelineGesture.hasInput = true; renderSessionPosition();
}
function cancelTimelineGesture() {
  if (timelineGesture) timelineGesture.canceled = true;
  renderSessionPosition();
}
async function commitTimelineGesture(source = 'change') {
  const gesture = timelineGesture;
  if (gesture && (!currentTimelineGesture(gesture) || gesture.canceled)) {
    if (source === 'change') timelineGesture = null;
    renderSessionPosition(); return;
  }
  if (source !== 'change' && (!gesture || !gesture.hasInput)) { cancelTimelineGesture(); return; }
  const position = gesture?.hasInput ? gesture.position : Number($('timeline').value);
  // WebKit may dispatch change before or after pointerup/keyup. Commit once;
  // a direct accessibility change without input remains supported.
  if (!gesture && lastTimelineCommit?.id === selected && lastTimelineCommit.revision === meetingLoadRevision
      && lastTimelineCommit.position === position) { lastTimelineCommit = null; return; }
  timelineGesture = null;
  lastTimelineCommit = { id:selected, revision:meetingLoadRevision, position };
  await seek(position, rawPlaying);
}
function pauseRawPlayback() {
  playbackRevision++;
  rawPosition = sessionPosition(); rawPlaying = false; audioWaiting = false;
  pausePictures(); pauseAudio(); renderSessionPosition();
}
const clockText = n => { n = Math.max(0, Math.round(n || 0)); return `${Math.floor(n / 60)}:${(n % 60).toString().padStart(2, '0')}`; };
// Merged [start, end] spans clipped to [0, limit], and their total length.
function mergeSpans(spans, limit) {
  const merged = [];
  for (const [start, end] of spans.map(([a, b]) => [Math.max(0, a), Math.min(limit, b)]).filter(([a, b]) => b > a).sort((a, b) => a[0] - b[0])) {
    const last = merged.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(last[1], end); else merged.push([start, end]);
  }
  return merged;
}
const spanLength = spans => spans.reduce((total, [start, end]) => total + end - start, 0);
const spanOverlap = (a, b) => a.reduce((total, [s, e]) => total + b.reduce((n, [t, u]) => n + Math.max(0, Math.min(e, u) - Math.max(s, t)), 0), 0);
// Time the operator chose not to record: pauses for every source, and the
// microphone turned off for the microphone.
function deliberateSpans(m, origin, duration) {
  const paused = [], micOff = []; let pausedAt = null, micOffAt = null;
  for (const e of m.gaps || []) {
    const at = e.pts?.seconds - origin;
    if (!Number.isFinite(at)) continue;
    if (e.event === 'pause' && pausedAt === null) pausedAt = at;
    else if (e.event === 'resume' && pausedAt !== null) { paused.push([pausedAt, at]); pausedAt = null; }
    else if (e.event === 'mic' && e.enabled === false && micOffAt === null) micOffAt = at;
    else if (e.event === 'mic' && e.enabled === true && micOffAt !== null) { micOff.push([micOffAt, at]); micOffAt = null; }
  }
  if (pausedAt !== null) paused.push([pausedAt, duration]);
  if (micOffAt !== null) micOff.push([micOffAt, duration]);
  return { paused:mergeSpans(paused, duration), micOff:mergeSpans(micOff, duration) };
}
// Seconds of the meeting each recorded source covers, against the time that
// source was meant to record. What a source recorded is the meeting timeline
// the service computes (manifest.recordedSpans, in meeting seconds, overlaps
// merged): the same spans agents count.
function sourceCoverage(m) {
  const duration = m.durationSeconds;
  if (!Number.isFinite(m.timeline?.originPTS?.seconds) || !(duration > 0)) return { sources:[], notes:[] };
  const { paused, micOff } = deliberateSpans(m, m.timeline.originPTS.seconds, duration);
  const coverage = kind => {
    const excluded = mergeSpans(kind === 'microphone' ? [...paused, ...micOff] : paused, duration);
    const spans = mergeSpans(m.recordedSpans?.[kind] || [], duration);
    return { seconds:spanLength(spans) - spanOverlap(spans, excluded), expected:duration - spanLength(excluded) };
  };
  const sources = [['Picture', 'video', true], ['Microphone', 'microphone', m.selection?.microphone], ['System audio', 'system', m.selection?.systemAudio]]
    .filter(([, , selected]) => selected).map(([label, kind]) => ({ label, ...coverage(kind) }));
  const pausedSeconds = spanLength(paused), micOffSeconds = m.selection?.microphone ? spanLength(micOff) - spanOverlap(micOff, paused) : 0;
  const notes = [...(pausedSeconds >= 1 ? [`Paused by you for ${clockText(pausedSeconds)}`] : []), ...(micOffSeconds >= 1 ? [`Microphone off by you for ${clockText(micOffSeconds)}`] : [])];
  return { sources, notes };
}
// The recorder's event codes, in words.
const eventReasons = { 'native-interrupted':'The recorder was interrupted', 'callback-silence':'The source stopped sending audio', 'frame-unavailable':'The window stopped sending a picture',
  'frame-available':'The picture returned', 'commit-backlog':'Saving fell behind', 'encoder-backpressure':'The video encoder fell behind', 'audio-PTS-discontinuity':'Audio gap',
  'audio-format-epoch':'The audio format changed', 'stream-stopped':'Capture stopped', 'stream-restarted':'Capture restarted', 'stop-timeout':'Saving took too long' };
function renderMeeting(value, initial) {
  const audioKey = manifest => JSON.stringify([manifest?.durationSeconds, manifest?.timeline?.originPTS,
    [...(manifest?.segments || []), ...(manifest?.recovered || [])].filter(s => ['system','microphone'].includes(s.kind)).map(s => [s.file,s.frames,s.startPTS,s.endPTS,s.recovered])]);
  if (!initial && current && audioKey(current.manifest) !== audioKey(value.manifest)) { pauseRawPlayback(); resetMeetingAudio(); }
  current = value; const m = value.manifest;
  showView('meeting'); $('heading').textContent = m.title;
  const active = ['recording','paused'].includes(m.status), live = active || m.status === 'finalizing';
  $('export-media').disabled = exportBlocked() || artifactState.exports.some(e => e.purpose !== 'playback' && ['processing','queued'].includes(e.status));
  const project = localProjects.find(p => p.id === value.projectId);
  $('meeting-date').textContent = new Date(m.createdAt).toLocaleString('en-US', {month:'long',day:'numeric',hour:'2-digit',minute:'2-digit'});
  $('meeting-duration').textContent = seconds(m.durationSeconds);
  $('project-quick').textContent = project?.name || '＋ Add to project';
  document.querySelector('.capture-bar').classList.toggle('live', live);
  const unavailable = m.capture?.videoAvailable === false && m.status === 'recording', health = recordingHealthWarning(m);
  const { sources:coverage, notes:deliberate } = live || m.status === 'starting' ? { sources:[], notes:[] } : sourceCoverage(m), total = m.durationSeconds;
  $('coverage').hidden = !coverage.length;
  $('coverage').textContent = [...coverage.map((c, i) => `${c.label} ${clockText(c.seconds)}${i ? '' : ` of ${clockText(total)}`}`), ...deliberate].join(' · ');
  // A saved meeting is judged by how much of the time each source was meant
  // to record it covers, so a pause or a microphone turned off is no fault,
  // a sub-second gap never raises the banner, and low coverage is named.
  const low = coverage.filter(c => c.seconds < 0.95 * c.expected);
  const gapsDetected = m.interruptedTail?.length || m.unrecoverable?.length || m.gaps?.some(e => e.event === 'error') || (coverage.length
    ? coverage.some(c => c.expected - c.seconds >= 1)
    : m.gaps?.some(e => e.event === 'gap' || (e.event === 'frame-state' && e.usable === false)));
  $('capture-warning').textContent = health ? health
    : low.length ? `${low.map(c => `${c.label} was recorded for ${clockText(c.seconds)} of ${clockText(c.expected)} (${Math.round(100 * c.seconds / c.expected)}%).`).join(' ')} See playback for details.`
    : 'Recording gaps detected. See playback for details.';
  $('capture-warning').hidden = !health && !low.length && !gapsDetected;
  const sourceLabel = m.selection.display ? `Entire display · ${m.selection.display.name || 'Display'}` : `${m.selection.window?.app || 'Window'} · ${m.selection.window?.title || 'Untitled window'}`;
  $('target').textContent = `${sourceLabel} · ${m.preset.fps} fps · ${m.audioScope === 'all-system' ? 'System audio: on' : 'System audio: off'}`;
  $('stop').hidden = !active; $('pause').hidden = !active; $('pause').textContent = m.status === 'paused' ? 'Resume' : 'Pause';
  $('mic-toggle').hidden = !active || !m.capture?.micAuthorized; $('mic-toggle').textContent = m.capture?.micEnabled ? 'Stop Recording Microphone' : 'Record Microphone';
  renderRecordingCommand(); renderEndedNotice(m); renderAttachmentNotice(m.id, value.upcomingAttachment);
  // Recover is for media still unfinished. What a recovery could not save is
  // tried again only when the operator asks for it.
  $('recover').hidden = live || !m.interruptedTail?.length;
  $('retry-recovery').hidden = live || !m.unrecoverable?.length;
  $('bookmark').disabled = $('bookmark-text').disabled = !active;
  $('clock').textContent = `Duration ${seconds(m.durationSeconds)}`;
  $('size').textContent = `${(m.bytes / 1e9).toFixed(3)} GB${m.durationSeconds > 60 ? ` · ${(m.bytes / 1e9 * 3600 / m.durationSeconds).toFixed(2)} GB/hour` : ''}`;
  $('level-mic').textContent = active ? audioMeterText(m, 'microphone', 'Microphone', m.capture?.micEnabled) : '';
  $('level-system').textContent = active ? audioMeterText(m, 'system', 'System audio', m.selection.systemAudio) : '';
  const last = m.capture?.lastWrittenPTS?.video?.seconds;
  const elapsed = m.capture?.clockPTS?.seconds - last;
  $('write-health').textContent = active && staleMedia(m.capture) ? `No update from the recorder for ${Math.floor(m.capture.mediaQueueAgeSeconds)} s`
    : m.status === 'paused' ? 'Recording paused' : unavailable ? m.capture?.videoWarning || 'No current picture from the selected source' : (active && Number.isFinite(elapsed) ? `Last picture write ${elapsed.toFixed(1)} seconds ago` : 'Original media saved');
  $('timeline').max = Math.max(1, m.durationSeconds || 1);
  $('manifest').href = `/api/meetings/${selected}/manifest`;
  if (initial) { $('bookmark-text').value = bookmarkDrafts.get(m.id) || ''; rawPlaying = false; rawPosition = 0; playbackGroup = 'raw'; videoLoadError = null; resetPictures(); resetMeetingAudio(); notesMeetingId = m.id; $('notes').value = value.notes; sizeNotes(); notesDirty = false; notesRevision++; $('notes-state').textContent = value.notes ? 'Saved' : ''; $('meeting-project').value = value.projectId || ''; }
  $('open-project').hidden = !value.projectId;
  updateList('gaps', [m.id, m.gaps, m.interruptedTail, m.unrecoverable, origin()], root => {
  root.replaceChildren();
  for (const e of m.gaps || []) {
    const row = document.createElement('div'); row.className = 'event';
    const labels = { mic:'Microphone recording changed', pause:'Recording paused', resume:'Recording resumed', error:'Recording error', gap:'Media gap', 'gap-end':'Picture restored', warning:'Warning', 'frame-state':'Picture unavailable' };
    const label = e.event === 'gap-end' && ['microphone', 'system'].includes(e.source) ? 'Audio restored' : labels[e.event] || 'Recording event';
    const source = { microphone:'Microphone', system:'System audio', video:'Picture' }[e.source];
    // A known code becomes words; free text from the recorder is shown as
    // it is; an unknown code is left out.
    const cause = eventReasons[e.reason] || eventReasons[e.detail] || (e.detail && !/^[a-z]+(-[a-zA-Z]+)+$/.test(e.detail) ? e.detail : '');
    row.textContent = [Number.isFinite(e.pts?.seconds) && e.pts.seconds >= origin() ? seconds(e.pts.seconds - origin()) : 'Time unknown', label,
      ...(e.enabled === undefined ? [] : [e.enabled ? 'On' : 'Off']), ...(source && label !== 'Audio restored' && label !== 'Picture restored' ? [source] : []), ...(cause ? [cause] : [])].join(' · ');
    root.append(row);
  }
  for (const file of m.interruptedTail || []) { const row = document.createElement('div'); row.className='event'; row.textContent=`Unfinished recording segment: ${file}. Recovery keeps the original file.`; root.append(row); }
  for (const { file, reason } of m.unrecoverable || []) { const row = document.createElement('div'); row.className='event'; row.textContent=[`${file} could not be recovered; the original unfinished file is kept in the meeting folder.`, reason].filter(Boolean).join(' '); root.append(row); }
  if (!m.gaps.length && !m.interruptedTail.length && !m.unrecoverable?.length) root.textContent = 'No recording issues were reported.';
  });
  updateList('bookmarks', [m.id, m.bookmarks, origin()], root => {
    root.replaceChildren();
    for (const [index, b] of (m.bookmarks || []).entries()) { const button = document.createElement('button'); button.className = 'bookmark'; button.dataset.focusKey = b.id || `${b.pts.seconds}/${index}`; button.textContent = `${seconds(b.pts.seconds - origin())}  ${b.text || 'Bookmark'}`; button.onclick = run(() => { selectMeetingTab('playback'); return seek(b.pts.seconds - origin(), false); }); root.append(button); }
  }, 'bookmark-text');
  const clips = videoClips(); $('video-empty').hidden = clips.length > 0 || !hasPlayableMedia();
  renderSessionPosition(playbackGroup === 'raw' ? sessionPosition() : Number($('timeline').value));
  if (playbackGroup === 'raw') updateSessionVideo();
  // A Recover can add the first picture or audio (new audio also resets the playback state): a state that needed no
  // preparation, or none yet, is judged again.
  if (initial || !meetingPlayback || ['no-media','video-only'].includes(meetingPlayback.status)) { meetingPlayback = withoutPreparation(); renderPlaybackState(); }
  if (meetingTab === 'playback' && !meetingPlayback) void ensureMeetingPlayback(true).catch(e => showMessage(e.message));
}
// Notices a meeting page keeps until the operator dismisses them, as the
// native notification does. Dismissals are kept across launches.
function dismissible(notice, storageKey) {
  const dismissed = new Set((() => { try { return JSON.parse(localStorage.getItem(storageKey) || '[]'); } catch { return []; } })());
  $(`${notice}-dismiss`).onclick = () => {
    const key = $(`${notice}-notice`).dataset.key; if (!key) return;
    dismissed.add(key); try { localStorage.setItem(storageKey, JSON.stringify([...dismissed].slice(-200))); } catch { /* Kept for this session. */ }
    $(`${notice}-notice`).hidden = true;
  };
  // text: the notice for this meeting, or '' for none.
  return (key, text) => {
    const show = !!text && !dismissed.has(key);
    $(`${notice}-notice`).hidden = !show; $(`${notice}-notice`).dataset.key = show ? key : '';
    if (show) $(`${notice}-text`).textContent = text;
  };
}
// A recording that ended without the operator's Stop says why.
const showEndedNotice = dismissible('ended', 'endedDismissed');
function renderEndedNotice(m) {
  const by = m.capture?.endedBy;
  if (!by || by === 'operator' || ['starting','recording','paused','finalizing'].includes(m.status)) return showEndedNotice(m.id, '');
  const detail = String(m.capture.endDetail || '').trim();
  const reason = detail ? (/[.!?]$/.test(detail) ? detail : `${detail}.`) : by === 'signal' ? 'macOS asked the recorder to quit.' : 'The recorder ended without saving its final status.';
  const saved = hasPlayableMedia(m) ? '' : ' Nothing playable was saved.';
  showEndedNotice(m.id, `This recording stopped without you stopping it. ${reason} ${m.interruptedTail?.length ? 'Unfinished media was kept: use Recover unfinished media.'
    : m.unrecoverable?.length ? `Some unfinished media could not be recovered; the original unfinished files are kept in the meeting folder.${saved}`
    : saved ? saved.trim() : 'What was recorded until then is saved.'}`);
}
// A prepared meeting whose context could not be attached when the recording
// started, or that could not be marked as recorded afterwards.
const showAttachmentNotice = dismissible('attachment', 'attachmentDismissed');
function renderAttachmentNotice(id, attachment) {
  const sentence = text => /[.!?]$/.test(text) ? text : `${text}.`, error = String(attachment?.error || '').trim();
  showAttachmentNotice(`${id}/${attachment?.at}`, !attachment ? ''
    : attachment.attached === false ? `The prepared meeting's context could not be attached when this recording started: ${sentence(error || 'no reason given')} Its glossary and brief are not in this meeting; add terms under Meeting context on the Files tab.`
    : error ? `The prepared context was attached. ${sentence(error)} It may still be offered under Prepared meeting; dismiss it there.` : '');
}
// While a recording command for the open meeting is in flight its buttons are
// disabled, and a Stop shows at once instead of waiting for the save.
function renderRecordingCommand() {
  const m = current?.manifest; if (!m) return;
  const pending = recordingCommandInFlight?.id === m.id ? recordingCommandInFlight.action : null;
  for (const id of ['stop', 'pause', 'mic-toggle']) $(id).disabled = !!pending;
  $('state').textContent = pending === 'stop' && ['recording','paused'].includes(m.status) ? 'Stop requested…' : stateName(m.status);
}
function hasMeetingAudio() { return clipIndex().hasAudio; }
// Picture or audio on the meeting timeline. A meeting without either has a length but nothing to play or export.
function hasPlayableMedia(manifest) { return clipIndex(manifest).hasMedia; }
// The playback state of a meeting with no audio to prepare, else null.
function withoutPreparation() { return !hasPlayableMedia() ? {status:'no-media'} : hasMeetingAudio() ? null : {status:'video-only'}; }
function resetMeetingAudio() {
  const audio = $('meeting-audio'); audio.pause();
  audioReady?.reject(new Error('Playback selection changed.'));
  audioReady = null; meetingPlayback = null; playbackRequest = null; meetingPlayError = null;
  audio.onloadedmetadata = null; audio.onerror = null; audio.removeAttribute('src'); audio.dataset.clip = '';
}
function pauseAudio() { $('meeting-audio').pause(); }
function activatePlayback(group) {
  if (group !== 'raw') pauseRawPlayback();
  playbackGroup = group;
}
function renderPlaybackState() {
  const state = meetingPlayback?.status;
  const labels = {
    recording:'Playback is available after the recording is saved.',
    preparing:'Preparing combined audio…',
    ready:'Combined audio is ready.',
    'video-only':'No audio was recorded for this meeting.',
    'no-media':'Nothing playable was saved for this meeting.',
    missing:'Prepare this meeting for continuous playback.',
    failed:'Playback preparation failed.',
    interrupted:'Playback preparation was interrupted.',
    cancelled:'Playback preparation was cancelled.',
    blocked:'Playback preparation is waiting.'
  };
  const pictureOnly = !['ready','video-only','no-media','recording'].includes(state) && canPlayMeeting() ? ' You can play the picture without audio meanwhile.' : '';
  const waiting = state === 'preparing' && meetingPlayback.queued;
  $('playback-state').textContent = (waiting ? 'Waiting for another export or playback preparation to finish.' : labels[state] || 'Preparing playback…')
    + (state === 'preparing' && !waiting ? ` ${Math.round((meetingPlayback.progress || 0) * 100)}%` : '')
    + (meetingPlayback?.error ? ` ${meetingPlayback.error}` : '') + pictureOnly;
  $('playback-prepare').hidden = !['missing','failed','interrupted','cancelled','blocked','preparing'].includes(state);
  $('playback-prepare').textContent = state === 'missing' ? 'Prepare playback' : 'Retry preparation';
  $('playback-cancel').hidden = state !== 'preparing' || !meetingPlayback?.jobId;
  $('playback-audio-note').hidden = !hasMeetingAudio();
  $('play-session').disabled = !canPlayMeeting();
  if (state === 'ready' && audioReady && !audioReady.loaded) $('playback-state').textContent = 'Loading combined audio…';
}
function applyPlaybackState(state) {
  // Picture-only playback ran on the wall clock. Stop it where it is, so the
  // audio clock takes over from the same position on the next Play.
  if (state.status === 'ready' && meetingPlayback?.status !== 'ready' && rawPlaying) pauseRawPlayback();
  meetingPlayback = state;
  if (state.status === 'ready') {
    const audio = $('meeting-audio'), url = artifactURL(selected, state.path, true);
    if (audio.dataset.clip !== url) {
      audioReady?.reject(new Error('Playback audio changed.'));
      let resolve, reject;
      const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
      promise.catch(() => {}); // Metadata can arrive before a Play request.
      const ready = { promise, resolve, reject, loaded:false, id:selected, revision:meetingLoadRevision };
      audioReady = ready; audio.dataset.clip = url;
      const valid = () => audioReady === ready && ready.id === selected && ready.revision === meetingLoadRevision;
      audio.onloadedmetadata = () => {
        if (!valid()) return;
        if (Number.isFinite(audio.duration) && Math.abs(audio.duration - sessionDuration()) > .15) {
          ready.reject(new Error('Prepared audio does not match the meeting timeline.'));
          meetingPlayback = { status:'failed', error:'Prepared audio has an unexpected duration.' }; renderPlaybackState(); return;
        }
        ready.loaded = true; audio.currentTime = Math.min(rawPosition, Number.isFinite(audio.duration) ? audio.duration : rawPosition);
        ready.resolve(); renderPlaybackState();
      };
      audio.onerror = () => {
        if (!valid()) return;
        const error = new Error('Combined audio could not load. Retry preparation.');
        ready.reject(error); pauseRawPlayback();
        meetingPlayback = { status:'failed', error:error.message }; renderPlaybackState();
      };
      audio.src = url; audio.load();
    }
  }
  renderPlaybackState();
}
async function ensureMeetingPlayback(create = false) {
  if (!selected || !current) return;
  if (['starting','recording','paused','finalizing'].includes(current.manifest.status)) {
    applyPlaybackState({status:'recording'}); return meetingPlayback;
  }
  if (withoutPreparation()) { applyPlaybackState(withoutPreparation()); return meetingPlayback; }
  if (playbackRequest) return playbackRequest;
  if (meetingPlayback?.status === 'ready' && audioReady?.loaded) return meetingPlayback;
  const id = selected, revision = meetingLoadRevision;
  const request = (async () => {
    let state = await api(`/api/meetings/${id}/playback`);
    if (id !== selected || revision !== meetingLoadRevision) return;
    // Only a never-prepared meeting starts on its own. A failed, cancelled or
    // interrupted attempt waits for Retry, so Play cannot restart a stuck job.
    if (create && ['missing','blocked'].includes(state.status)) state = await post(`/api/meetings/${id}/playback`);
    if (id !== selected || revision !== meetingLoadRevision) return;
    if (create && state.status === 'ready' && meetingPlayback?.status === 'failed') $('meeting-audio').dataset.clip = '';
    applyPlaybackState(state); return state;
  })();
  playbackRequest = request;
  try { return await request; }
  catch (error) { if (id === selected && revision === meetingLoadRevision) applyPlaybackState({status:'failed',error:error.message}); throw error; }
  finally { if (playbackRequest === request) playbackRequest = null; }
}
// Two <video> elements alternate as the picture. The front one is shown; the
// other loads the next segment and seeks to its start ahead of time, so a
// boundary swaps in a decoded picture instead of emptying the element and
// fetching, parsing and decoding the next file while nothing is shown.
const pictures = ['video', 'video-next'].map(id => ({ element:$(id), clip:null, positioned:false, generation:0 }));
let front = 0, boundaryTimer = null;
// Measured in WebKit: a rate held for seconds and then reset made the picture
// jump back to its last keyframe, so the rate only trims offsets up to 0.25 s.
const PRELOAD_SECONDS = 4, SEEK_DRIFT = .25, STEER_DRIFT = .1, SETTLED_DRIFT = .03;
const frontPicture = () => pictures[front], backPicture = () => pictures[1 - front];
function pictureTarget(picture, global = origin() + sessionPosition()) {
  const { element, clip } = picture, end = Number.isFinite(element.duration) ? element.duration : clip.endPTS.seconds - clip.startPTS.seconds;
  return Math.min(Math.max(0, global - clip.startPTS.seconds), Math.max(0, end - .01));
}
// The front picture is on top; a loaded back picture stays rendered under it
// so swapping never waits for a new video layer. A gap shows neither.
function showPictures(visible) {
  for (const picture of pictures) {
    const isFront = picture === frontPicture(), hidden = !visible || !(isFront || picture.clip);
    if (picture.element.hidden !== hidden) picture.element.hidden = hidden;
    picture.element.classList.toggle('picture-back', !isFront);
    picture.element.setAttribute('aria-hidden', String(!isFront));
  }
}
function pausePictures() {
  for (const { element } of pictures) { element.pause(); setPictureRate(element, 1); }
}
function resetPictures() {
  clearTimeout(boundaryTimer); boundaryTimer = null; front = 0;
  for (const picture of pictures) {
    picture.generation++; picture.clip = null; picture.positioned = false;
    picture.element.pause(); picture.element.removeAttribute('src');
  }
}
// Ready means positioned at its target with a decoded frame to show.
function pictureReady(picture) {
  return !!picture.clip && picture.positioned && picture.element.readyState >= 2 && !picture.element.seeking;
}
// One seek at a time: a pending seek ends in 'seeked', which re-evaluates.
function positionPicture(picture, target, tolerance = .02) {
  const { element } = picture;
  if (picture.positioned && !element.seeking && Math.abs(element.currentTime - target) > tolerance) element.currentTime = target;
}
function loadPicture(picture, clip) {
  const { element } = picture, generation = ++picture.generation, id = selected;
  const valid = () => generation === picture.generation && id === selected;
  picture.clip = clip; picture.positioned = false;
  element.onloadedmetadata = () => {
    if (!valid()) return;
    picture.positioned = true;
    const target = pictureTarget(picture);
    if (target > 0) element.currentTime = target;
    updateSessionVideo();
  };
  element.onloadeddata = element.onseeked = () => { if (valid()) updateSessionVideo(); };
  element.onerror = () => { if (valid()) { videoLoadError = clip.file; picture.clip = null; updateSessionVideo(); } };
  element.muted = true; element.preload = 'auto';
  element.src = `/api/meetings/${selected}/media/${clip.file}`;
  element.load();
}
function playPicture(picture) {
  const id = selected, generation = picture.generation, epoch = playbackRevision;
  picture.element.play().catch(error => {
    if (id === selected && generation === picture.generation && epoch === playbackRevision && playbackGroup === 'raw' && rawPlaying && picture === frontPicture()) {
      videoLoadError = picture.clip?.file; showMessage(`The picture could not play. Combined audio continues. ${error.message}`);
    }
  });
}
function setPictureRate(video, rate) { if (Math.abs((video.playbackRate || 1) - rate) >= .01) video.playbackRate = rate; }
// Follow the meeting clock without fighting the decoder: wait out a pending
// seek or a short buffer, steer small offsets with the playback rate (the
// picture is muted), and seek only when the picture is far off.
function followClock(picture, target) {
  const video = picture.element;
  if (!rawPlaying) { setPictureRate(video, 1); positionPicture(picture, target); return; }
  if (audioWaiting) { if (!video.paused) video.pause(); setPictureRate(video, 1); return; }
  if (!picture.positioned || video.seeking || video.readyState < 3) return;
  const drift = video.currentTime - target;
  if (Math.abs(drift) > SEEK_DRIFT) { setPictureRate(video, 1); positionPicture(picture, target); return; }
  // Hysteresis: start steering past 0.1 s, stop within 0.03 s. WebKit can
  // jump back to a keyframe when the rate changes, so tiny tweaks are avoided.
  const steering = (video.playbackRate || 1) !== 1;
  if (Math.abs(drift) < (steering ? SETTLED_DRIFT : STEER_DRIFT)) setPictureRate(video, 1);
  else setPictureRate(video, Math.round(20 * Math.min(1.25, Math.max(.75, 1 - drift / 2))) / 20);
  if (video.paused && !video.ended) playPicture(picture);
}
// Polling runs every 150 ms; a timer lands the swap on the boundary itself.
function scheduleBoundary(secondsAhead) {
  clearTimeout(boundaryTimer); boundaryTimer = null;
  if (rawPlaying && secondsAhead > 0 && secondsAhead < 1) boundaryTimer = setTimeout(() => { boundaryTimer = null; updateSessionPlayback(); }, Math.ceil(secondsAhead * 1000) + 1);
}
// A manifest refresh returns new clip objects for the same files, so a
// picture is matched to its clip by file.
const pictureFor = clip => pictures.find(picture => picture.clip?.file === clip.file);
function preloadPicture(clip, global) {
  if (!clip || clip.startPTS.seconds - global >= PRELOAD_SECONDS || pictureFor(clip)) return;
  loadPicture(backPicture(), clip);
}
// The meeting clock, rather than a ten-second video file, owns playback time.
// A missing picture leaves audio on its original PTS timeline.
function updateSessionVideo() {
  if (!current || playbackGroup !== 'raw') return;
  const clips = videoClips(), global = origin() + sessionPosition(), placeholder = $('video-gap');
  const index = clips.findIndex(value => value.startPTS.seconds <= global && value.endPTS.seconds > global), clip = clips[index];
  if (clip && clip.file === videoLoadError) {
    pausePictures(); showPictures(false); placeholder.hidden = false;
    placeholder.textContent = 'The original picture could not be loaded. Press Play to retry.'; return;
  }
  if (!clip) {
    // A gap shows the placeholder, never the last picture before it.
    pausePictures(); showPictures(false); placeholder.hidden = false;
    const next = clips.find(value => value.startPTS.seconds > global);
    placeholder.textContent = (next ? `No picture at this time. The next saved picture starts at ${seconds(next.startPTS.seconds - origin())}.` : 'No picture at this time.')
      + (hasMeetingAudio() ? ' Combined audio continues during playback.' : ' No audio was saved for this recording.');
    preloadPicture(next, global);
    scheduleBoundary(next ? next.startPTS.seconds - global : Infinity);
    return;
  }
  const showing = !!frontPicture().clip && !frontPicture().element.hidden;
  let picture = pictureFor(clip);
  if (!picture) { picture = showing ? backPicture() : frontPicture(); loadPicture(picture, clip); }
  // A waiting picture that fell more than two frames behind the clock (a
  // seek, or a poll that came late) moves to it before it is shown.
  if (picture !== frontPicture() && picture.element.paused) positionPicture(picture, pictureTarget(picture, global), .15);
  // The old picture stays until the new one has a decoded frame.
  if (picture !== frontPicture() && (pictureReady(picture) || !showing)) {
    const previous = frontPicture().element;
    front = pictures.indexOf(picture); previous.pause(); setPictureRate(previous, 1);
  }
  placeholder.hidden = true; showPictures(true);
  if (picture !== frontPicture()) return;
  followClock(picture, pictureTarget(picture, global));
  preloadPicture(clips[index + 1], global);
  scheduleBoundary(clip.endPTS.seconds - global);
}
async function updateSessionPlayback() {
  if (!current || playbackGroup !== 'raw') return;
  const position = sessionPosition();
  if (rawPlaying && position >= sessionDuration()) pauseRawPlayback();
  renderSessionPosition(position); updateSessionVideo();
}
async function seek(relative, play) {
  sourceJumpRevision++;
  pauseRawPlayback();
  activatePlayback('raw');
  videoLoadError = null;
  rawPosition = Math.max(0, Math.min(Number(relative) || 0, sessionDuration()));
  const id = selected, revision = playbackRevision;
  if (hasMeetingAudio()) {
    try { await ensureMeetingPlayback(true); }
    catch (error) { if (id !== selected || revision !== playbackRevision) return; throw error; }
    if (id !== selected || revision !== playbackRevision) return;
    if (meetingAudioActive()) {
      try { await audioReady?.promise; }
      catch (error) { if (id !== selected || revision !== playbackRevision) return; throw error; }
      if (id !== selected || revision !== playbackRevision) return;
      $('meeting-audio').currentTime = rawPosition;
    }
  }
  if (play && !canPlayMeeting()) { renderSessionPosition(); updateSessionVideo(); return; }
  if (play && rawPosition < sessionDuration()) {
    rawPlaying = true; rawStartedAt = playbackNow(); rawStartedPosition = rawPosition;
    if (meetingAudioActive()) {
      try { await $('meeting-audio').play(); }
      catch (error) { if (id === selected && revision === playbackRevision) { pauseRawPlayback(); meetingPlayError = `Combined audio could not start: ${error.message}. Press Play to retry.`; throw new Error(meetingPlayError); } }
      if (id !== selected || revision !== playbackRevision) { if (!rawPlaying) pauseAudio(); return; }
      if (meetingPlayError && $('message').textContent === meetingPlayError) showMessage('');
      meetingPlayError = null;
    }
  }
  // Explicit seeks reposition even within the same fragment.
  const global = origin() + rawPosition, picture = pictures.find(value => value.clip && value.clip.startPTS.seconds <= global && value.clip.endPTS.seconds > global);
  if (picture) positionPicture(picture, pictureTarget(picture, global));
  await updateSessionPlayback();
}
// Evidence timestamps belong to the session clock. Audio WAV offsets do not:
// pauses and capture gaps can occur inside one file. Resolve through its PTS
// index before seeking, and never substitute system audio for a mic reference.
async function jumpToSource(evidence) {
  if (!current || !selected || !Number.isFinite(evidence?.startMs) || evidence.startMs < 0) throw new Error('This evidence has no valid recording time.');
  const id = selected, meetingRevision = meetingLoadRevision, jumpRevision = ++sourceJumpRevision;
  const isCurrent = () => selected === id && meetingLoadRevision === meetingRevision && sourceJumpRevision === jumpRevision;
  const originalTime = origin() + evidence.startMs / 1000;
  const source = ['system', 'microphone'].includes(evidence.source) ? evidence.source : null;
  selectMeetingTab('playback'); activatePlayback('none'); pauseAudio();
  let time = Math.max(origin(), originalTime - 2), audioClip;
  if (source) {
    audioClip = [...current.manifest.segments, ...(current.manifest.recovered || [])].find(clip => clip.kind === source && clip.startPTS?.seconds <= originalTime && clip.endPTS?.seconds > originalTime);
    if (!audioClip || !Number.isFinite(audioClip.sampleRate) || audioClip.sampleRate <= 0) throw new Error(`No saved ${source === 'microphone' ? 'microphone' : 'system'} audio covers this time, so this passage cannot be played.`);
    const key = `${id}/${audioClip.file}`;
    if (!audioIndexes.has(key)) {
      const request = api(`/api/meetings/${id}/index/${audioClip.file}`).catch(error => { if (audioIndexes.get(key) === request) audioIndexes.delete(key); throw error; });
      audioIndexes.set(key, request);
      if (audioIndexes.size > 64) audioIndexes.delete(audioIndexes.keys().next().value);
    }
    let records;
    try { records = await audioIndexes.get(key); }
    catch (error) { if (isCurrent()) throw error; return; }
    if (!isCurrent()) return;
    if (!Array.isArray(records)) throw new Error('The original audio timeline is unavailable.');
    const mapped = records.filter(record => Number.isFinite(record.pts?.seconds) && Number.isSafeInteger(record.frameOffset) && record.frameOffset >= 0 && Number.isSafeInteger(record.frames) && record.frames > 0)
      .map(record => ({ ...record, end: record.pts.seconds + record.frames / audioClip.sampleRate })).sort((a, b) => a.pts.seconds - b.pts.seconds);
    const index = mapped.findIndex(record => record.pts.seconds <= originalTime && record.end > originalTime);
    if (index < 0) throw new Error('This passage falls in an audio gap. Choose another time.');
    // A lead-in may cross ordinary sample buffers, but never a time/sample gap.
    let first = index;
    while (first > 0 && mapped[first].pts.seconds > time && Math.abs(mapped[first - 1].end - mapped[first].pts.seconds) <= 0.002
      && mapped[first - 1].frameOffset + mapped[first - 1].frames === mapped[first].frameOffset) first--;
    time = Math.max(time, mapped[first].pts.seconds);
    const record = mapped.slice(first, index + 1).find(value => value.pts.seconds <= time && value.end > time) || mapped[index];
    time = Math.max(time, record.pts.seconds);
  }
  if (!isCurrent()) return;
  await seek(time - origin(), false);

}
async function saveNotes() {
  if (!notesMeetingId || !notesDirty) return;
  if (notesSaving) { await notesSaving; return notesDirty ? saveNotes() : undefined; }
  const id = notesMeetingId, revision = notesRevision, text = $('notes').value;
  clearTimeout(notesTimer); $('notes-state').textContent = 'Saving…';
  notesSaving = api(`/api/meetings/${id}/notes`, { method:'PUT', body:JSON.stringify({ notes:text }) });
  try { await notesSaving; if (id === notesMeetingId && revision === notesRevision) { notesDirty = false; $('notes-state').textContent = 'Saved'; } }
  catch (error) { if (id === notesMeetingId) $('notes-state').textContent = 'Save failed. Please try again.'; throw error; }
  finally { notesSaving = null; publishDesktopState(); }
}
async function flushNotes() { clearTimeout(notesTimer); while (notesDirty && notesMeetingId) await saveNotes(); }
const artifactURL = (id, relative, inline = false) => `/api/meetings/${id}/artifact?path=${encodeURIComponent(relative)}${inline ? '&inline=1' : ''}`;
function artifactLink(id, relative, name) {
  const link = document.createElement('a'); link.className = 'artifact-link'; link.dataset.focusKey = `${id}/${relative}`; link.href = artifactURL(id, relative); link.textContent = name || relative; return link;
}
// Agent access loads on its own, never behind the file list, and shows
// unknown until the server confirms it. Every read and save takes a new
// revision, so a read that started before a change cannot undo it.
let agentAccessRevision = 0;
function renderAgentAccess(access, error = '') {
  const box = $('agent-access');
  box.indeterminate = !access; box.checked = access?.read === true; box.disabled = !access;
  $('agent-access-state').textContent = access ? '' : error ? `Access unknown: ${error}` : 'Checking agent access…';
  $('agent-access-retry').hidden = !error;
}
async function loadAgentAccess(id = selected, revision = meetingLoadRevision) {
  const request = ++agentAccessRevision;
  const fresh = () => selected === id && revision === meetingLoadRevision && request === agentAccessRevision;
  try { const access = await api(`/api/meetings/${id}/agent-access`); if (fresh()) renderAgentAccess(access); }
  catch (error) { if (fresh()) renderAgentAccess(null, error.message); }
}
async function loadArtifacts(id = selected, revision = meetingLoadRevision) {
  void loadAgentAccess(id, revision);
  let data;
  try { data = await api(`/api/meetings/${id}/artifacts`); }
  catch (error) { if (selected === id && revision === meetingLoadRevision && !artifactState) $('export-state').textContent = 'Files could not be loaded. Use Refresh files to try again.'; throw error; }
  if (selected !== id || revision !== meetingLoadRevision) return;
  artifactState = data; $('archive-path').textContent = data.folder;
  updateList('document-list', [id, data.documents], root => {
    root.replaceChildren();
    for (const d of data.documents) {
      const link = artifactLink(id, d.path, d.name), size = document.createElement('small'); size.textContent = `${(d.bytes / 1e6).toFixed(2)} MB · Local copy saved`; link.append(size); root.append(link);
    }
  }, 'document-files');
  updateList('artifact-list', [id, data.entries.map(item => item.path), data.generatedContentAvailable], root => {
    root.replaceChildren();
    for (const item of data.entries) root.append(artifactLink(id, item.path));
    if (!data.generatedContentAvailable) { const row = document.createElement('p'); row.className = 'hint'; row.textContent = 'Transcripts and AI notes are not available yet. Generated files will appear in outputs/.'; root.append(row); }
  }, 'artifacts-refresh');
  renderExports(data.exports);
}
// The server refuses an export while any recording is in progress.
const liveStates = ['starting','recording','paused','finalizing'];
function recordingInProgress() { return !!desktopStatus?.active?.some(m => liveStates.includes(m.status)) || liveStates.includes(current?.manifest.status); }
function exportBlocked() { return !artifactState || recordingInProgress() || !hasPlayableMedia(); }
function renderExports(jobs) {
  // Playback preparation is not an export; it waits in the same queue.
  const userJobs = jobs.filter(job => job.purpose !== 'playback');
  if (current) $('export-media').disabled = exportBlocked() || userJobs.some(e => ['processing','queued'].includes(e.status));
  if (artifactState) artifactState.exports = jobs;
  exportSignature = JSON.stringify(jobs.map(j => [j.id, j.status, j.files?.length]));
  const latest = userJobs[0];
  const labels = { queued:latest?.pid ? 'Starting export' : 'Waiting for another job to finish', processing:'Exporting', ready:'Saved', failed:'Export failed', interrupted:'Export interrupted. Try again.', cancelled:'Export cancelled' };
  $('export-state').textContent = recordingInProgress() && !userJobs.some(e => ['processing','queued'].includes(e.status)) ? 'Export is available after the active recording is saved.'
    : !hasPlayableMedia() && !latest ? 'Nothing playable was saved, so there is nothing to export.'
    : latest ? `${labels[latest.status] || latest.status}${latest.status === 'processing' ? ` · ${Math.round((latest.progress || 0) * 100)}%` : ''}${latest.error ? ` · ${latest.error}` : ''}${latest.outOfDate ? ' · Out of date: media was recovered after this export. Export again to include it.' : ''}` : 'No export yet';
  const running = userJobs.find(job => ['queued','processing'].includes(job.status));
  $('export-cancel').hidden = !running; $('export-cancel').dataset.job = running?.id || '';
  const exportedFiles = jobs.flatMap(job => (job.files || []).filter(item => artifactState?.entries.some(e => e.path === item.path)).map(item => [item.path, job.createdAt, !!job.outOfDate]));
  updateList('export-files', [selected, exportedFiles], root => {
    root.replaceChildren();
    for (const [file, createdAt, outOfDate] of exportedFiles) root.append(artifactLink(selected, file, `${file.endsWith('.mp4') ? 'Picture and combined audio (MP4)' : 'Combined audio (M4A)'} · ${new Date(createdAt).toLocaleTimeString('en-US')}${outOfDate ? ' · out of date' : ''}`));
  }, 'export-media');

}
async function pollExports() {
  if (!selected || !artifactState || exportPolling || !artifactState.exports.some(e => ['queued','processing'].includes(e.status))) return;
  const id = selected; exportPolling = true;
  try {
    const jobs = await api(`/api/meetings/${id}/exports`); if (selected !== id) return;
    const signature = JSON.stringify(jobs.map(j => [j.id, j.status, j.files?.length]));
    if (signature !== exportSignature) await loadArtifacts(id); else renderExports(jobs);
  } finally { exportPolling = false; }
}
$('open-folder').onclick = run(async () => { const id = selected, result = await post(`/api/meetings/${id}/open-folder`); if (artifactState && selected === id) $('archive-path').textContent = result.folder; });
$('artifacts-refresh').onclick = run(() => loadArtifacts());
$('agent-access-retry').onclick = run(() => { renderAgentAccess(null); return loadAgentAccess(); });
$('agent-access').onchange = run(async () => {
  const id = selected, revision = meetingLoadRevision, request = ++agentAccessRevision, box = $('agent-access'), read = box.checked;
  box.disabled = true;
  const fresh = () => selected === id && revision === meetingLoadRevision;
  try {
    const saved = await api(`/api/meetings/${id}/agent-access`, { method:'PUT', body:JSON.stringify({ read }) });
    if (!fresh()) return;
    if (request === agentAccessRevision) renderAgentAccess(saved);
    showMessage(saved.read ? 'Claude Code and Codex can read this meeting through MinuteShelf.' : 'Claude Code and Codex can no longer read this meeting through MinuteShelf.', 'info');
  } catch (error) { if (fresh() && request === agentAccessRevision) renderAgentAccess({ read:!read }); throw error; }
});
// The data folder's access default for new meetings, kept on the Files card.
// New meeting asks for this recording instead: its switch starts from the
// default until the operator sets it, and Start sends what it shows. Unknown
// is never shown as on, and an unknown switch leaves the choice to the server.
let accessDefault = null, accessDefaultError = '', accessDefaultRevision = 0, accessDefaultSaving = false, setupAgentRead = null;
const accessDefaultHint = $('agent-access-default-state').textContent, setupAgentReadHint = $('setup-agent-read-state').textContent;
function renderAccessDefault() {
  const box = $('agent-access-default');
  box.checked = accessDefault?.read === true; box.indeterminate = !accessDefault; box.disabled = !accessDefault || accessDefaultSaving;
  $('agent-access-default-state').textContent = accessDefaultError ? `Could not check this setting: ${accessDefaultError}` : accessDefault ? accessDefaultHint : 'Checking whether new meetings can be read by agents…';
  const read = setupAgentRead ?? accessDefault?.read ?? null, setup = $('setup-agent-read');
  setup.checked = read === true; setup.indeterminate = read === null; setup.disabled = startingRecording;
  $('setup-agent-read-state').textContent = setupAgentRead === null && accessDefaultError ? `Could not check the default for new meetings: ${accessDefaultError.replace(/[.!?]$/, '')}. Without a choice here, the recording takes that default.` : setupAgentReadHint;
}
async function loadAccessDefault() {
  const revision = ++accessDefaultRevision;
  try { const value = await api('/api/settings/agent-access-default'); if (revision === accessDefaultRevision) { accessDefault = value; accessDefaultError = ''; } }
  catch (error) { if (revision === accessDefaultRevision) { accessDefault = null; accessDefaultError = error.message; } }
  renderAccessDefault();
}
$('setup-agent-read').onchange = () => { setupAgentRead = $('setup-agent-read').checked; renderAccessDefault(); };
$('agent-access-default').onchange = run(async () => {
  const read = $('agent-access-default').checked, revision = ++accessDefaultRevision; accessDefaultSaving = true; renderAccessDefault();
  try {
    const saved = await api('/api/settings/agent-access-default', { method:'PUT', body:JSON.stringify({ read }) });
    if (revision === accessDefaultRevision) { accessDefault = saved; accessDefaultError = ''; }
    showMessage(saved.read ? 'New meetings can be read by Claude Code and Codex through MinuteShelf.' : 'New meetings will not be readable by Claude Code and Codex. Meetings that already exist keep their own setting.', 'info');
  } finally { accessDefaultSaving = false; renderAccessDefault(); }
});
// The meeting context pack: a glossary of terms for the local transcriber and
// a brief with sources. Everything in it may come from an agent, so it is
// written as text, never as HTML, and only http(s) sources become links.
const agentNames = { 'claude-code':'Claude Code', codex:'Codex' };
const glossaryLimits = { entries:200, length:48, defaultWeight:3 };
// contextPack is the latest pack read from the server. An unsaved glossary is
// a draft kept per meeting with the updatedAt of the pack it started from, so
// polling, a newer agent pack or a visit to another meeting never replaces it,
// and Save asks before overwriting a pack that changed since.
let contextPack = null, contextSaving = null, contextLoaded = false;
const glossaryDrafts = new Map();
function packOf(value) { const pack = value?.pack !== undefined ? value.pack : value; return pack && Array.isArray(pack.glossary) ? pack : null; }
function shortTime(iso) { const date = new Date(iso); return Number.isNaN(date.getTime()) ? '' : date.toLocaleString('en-US', { month:'short', day:'numeric', hour:'numeric', minute:'2-digit' }); }
// origin is who last changed the pack; briefOrigin who wrote its brief. A
// pack from before briefOrigin has its brief from origin, as on the server.
function packOrigin(pack) {
  const when = shortTime(pack.updatedAt), name = author => agentNames[author?.agent] || 'an agent';
  const brief = pack.brief ? pack.briefOrigin || pack.origin : null, edited = pack.origin;
  const by = brief && (brief.by !== edited?.by || (brief.by !== 'operator' && brief.agent !== edited?.agent))
    ? `${brief.by === 'operator' ? 'Brief written by you' : `Brief prepared by ${name(brief)}`} · ${edited?.by === 'operator' ? 'Glossary edited by you' : `Glossary prepared by ${name(edited)}`}`
    : edited?.by === 'operator' ? 'Edited by you' : `Prepared by ${name(edited)}`;
  return when ? `${by} · ${when}` : by;
}
function formatGlossary(glossary) { return glossary.map(entry => entry.weight && entry.weight !== glossaryLimits.defaultWeight ? `${entry.term} | ${entry.weight}` : entry.term).join('\n'); }
// One term per line, optionally "term | weight" (a full-width ｜ too). The
// server's rules: NFC, trimmed, weight 3 without a number, and terms that
// differ only in capital letters are the same term. Aliases and kinds an agent
// supplied stay with a term the operator kept; new terms are plain terms.
function parseGlossary(text, previous = []) {
  const known = new Map(previous.map(entry => [entry.term, entry])), entries = [], seen = new Map();
  for (const [index, raw] of text.split('\n').entries()) {
    const line = raw.normalize('NFC');
    if (!line.trim()) continue;
    const match = /^(.*?)\s*[|｜]\s*(\d+)\s*$/.exec(line), term = (match ? match[1] : line).trim(), weight = match ? Number(match[2]) : glossaryLimits.defaultWeight;
    if (!term || [...term].length > glossaryLimits.length || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(term)) throw new Error(`Glossary line ${index + 1}: a term is 1 to ${glossaryLimits.length} characters.`);
    if (!Number.isInteger(weight) || weight < 1 || weight > 5) throw new Error(`Glossary line ${index + 1}: importance is a number from 1 to 5.`);
    const folded = term.toLowerCase();
    if (seen.has(folded)) throw new Error(`Glossary lines ${seen.get(folded)} and ${index + 1} have the same term: ${known.has(term) ? term : entries.find(entry => entry.term.toLowerCase() === folded).term}.`);
    seen.set(folded, index + 1); entries.push({ term, aliases:known.get(term)?.aliases || [], kind:known.get(term)?.kind || 'term', weight });
  }
  if (entries.length > glossaryLimits.entries) throw new Error(`The glossary holds at most ${glossaryLimits.entries} terms.`);
  return entries;
}
function contextState() {
  if (!contextLoaded) return 'Loading meeting context…';
  const draft = glossaryDrafts.get(selected);
  if (!draft) return contextPack ? countLabel(contextPack.glossary.length, 'term') : '';
  return draft.base === (contextPack?.updatedAt ?? null) ? 'Unsaved changes' : 'Unsaved changes. The meeting context changed since you started editing; Save asks before replacing it.';
}
function renderContextPack(pack) {
  contextPack = pack;
  $('context-empty').hidden = !!pack; $('context-remove').hidden = !pack;
  $('context-origin').textContent = pack ? packOrigin(pack) : '';
  $('context-brief').textContent = pack?.brief || ''; $('context-brief').hidden = !pack?.brief;
  const sources = pack?.sources || [];
  $('context-sources').replaceChildren(...sources.map(source => {
    const item = document.createElement('li'), url = String(source.url || ''), title = String(source.title || url || 'Source');
    let node = document.createTextNode(url && url !== title ? `${title} (${url})` : title);
    if (/^https?:\/\//i.test(url)) { node = document.createElement('a'); node.href = url; node.target = '_blank'; node.rel = 'noopener noreferrer'; node.textContent = title; }
    const retrieved = shortTime(source.retrievedAt), note = document.createElement('small');
    item.append(node); if (retrieved) { note.textContent = ` · retrieved ${retrieved}`; item.append(note); }
    return item;
  }));
  $('context-sources').hidden = !sources.length;
  const text = glossaryDrafts.get(selected)?.text ?? (pack ? formatGlossary(pack.glossary) : '');
  if ($('context-glossary').value !== text) $('context-glossary').value = text;
  $('context-glossary').disabled = !contextLoaded || contextSaving === selected;
  $('context-state').textContent = contextState();
}
// Polling calls this too: an unchanged pack is not drawn again.
async function loadContextPack(id = selected, revision = meetingLoadRevision) {
  let pack = null;
  try { pack = packOf(await api(`/api/meetings/${id}/context-pack`)); }
  catch (error) {
    if (error.status !== 404) {
      // A damaged pack can still be replaced by typing a new glossary.
      if (selected === id && revision === meetingLoadRevision && !contextLoaded) { contextLoaded = true; renderContextPack(null); }
      throw error;
    }
  }
  if (selected !== id || revision !== meetingLoadRevision || contextSaving === id) return;
  if (contextLoaded && (pack?.updatedAt ?? null) === (contextPack?.updatedAt ?? null) && !pack === !contextPack) return;
  contextLoaded = true; renderContextPack(pack);
}
$('context-glossary').oninput = () => {
  if (!selected || !contextLoaded) return;
  glossaryDrafts.set(selected, { text:$('context-glossary').value, base:glossaryDrafts.get(selected)?.base ?? contextPack?.updatedAt ?? null });
  $('context-state').textContent = contextState();
};
async function contextAction(work) {
  const id = selected; contextSaving = id;
  $('context-save').disabled = $('context-remove').disabled = $('context-glossary').disabled = true;
  try { const pack = await work(id); if (selected === id && pack !== undefined) renderContextPack(pack); return selected === id && pack !== undefined; }
  finally { if (contextSaving === id) contextSaving = null; $('context-save').disabled = $('context-remove').disabled = false; $('context-glossary').disabled = !contextLoaded; if (selected === id) $('context-state').textContent = contextState(); }
}
// A confirmation the operator answers in the page; Cancel is the default.
function confirmAction({ heading, detail, accept }) {
  const dialog = $('confirm-dialog');
  return new Promise(resolve => {
    const finish = value => { dialog.oncancel = dialog.onclose = $('confirm-cancel').onclick = $('confirm-accept').onclick = null; if (dialog.open) dialog.close(); resolve(value); };
    $('confirm-heading').textContent = heading; $('confirm-detail').textContent = detail; $('confirm-accept').textContent = accept;
    $('confirm-cancel').onclick = () => finish(false); $('confirm-accept').onclick = () => finish(true);
    dialog.oncancel = event => { event.preventDefault(); finish(false); }; dialog.onclose = () => finish(false);
    dialog.showModal(); $('confirm-cancel').focus();
  });
}
// A save or delete names the pack it was shown (ifUpdatedAt). When the pack
// changed since, the server refuses with the current pack, the operator is
// asked about that pack, and a yes names it in turn: nothing is replaced
// that the operator has not seen. A save sends the glossary only, so the
// brief and its sources stay as the server has them.
async function guardedPackWrite(id, method, body, base, confirmChange) {
  for (;;) {
    try { return await api(`/api/meetings/${id}/context-pack`, { method, body:JSON.stringify({ ...body, ifUpdatedAt:base }) }); }
    catch (error) {
      if (error.status !== 409) throw error;
      const latest = packOf(error.data?.pack);
      if (!await confirmChange(latest)) return { cancelled:true, latest };
      base = latest?.updatedAt ?? null;
    }
  }
}
$('context-save').onclick = run(async () => {
  const id = selected, base = glossaryDrafts.get(id)?.base ?? contextPack?.updatedAt ?? null;
  const glossary = parseGlossary($('context-glossary').value, contextPack?.glossary);
  if (await contextAction(async () => {
    const result = await guardedPackWrite(id, 'PUT', { glossary }, base, latest => confirmAction({ heading:'Meeting context changed', accept:'Replace glossary',
      detail:latest ? `${packOrigin(latest)} after you started editing. Saving replaces its ${countLabel(latest.glossary.length, 'glossary term')} with yours and keeps its latest brief and source links.`
        : 'The meeting context was deleted after you started editing. Saving adds it again with your glossary only.' }));
    if (result.cancelled) return result.latest;
    glossaryDrafts.delete(id); return packOf(result);
  }) && !glossaryDrafts.has(id)) showMessage('Meeting context saved. Run Review & analyze again to apply the terms to the transcript.', 'info');
});
$('context-remove').onclick = run(async () => {
  const id = selected, pack = contextPack; if (!pack) return;
  const parts = [...(pack.brief ? [`the brief (${pack.brief.length.toLocaleString('en-US')} characters)`] : []), ...(pack.sources.length ? [countLabel(pack.sources.length, 'source link')] : []),
    countLabel(pack.glossary.length, 'glossary term'), ...(glossaryDrafts.has(id) ? ['your unsaved glossary changes'] : [])];
  const list = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : parts[0];
  if (!await confirmAction({ heading:'Delete meeting context?', detail:`This deletes ${list} from this meeting. It cannot be undone.`, accept:'Delete context' })) return;
  let removed = false;
  await contextAction(async () => {
    const result = await guardedPackWrite(id, 'DELETE', {}, pack.updatedAt ?? null, latest => !latest ? true
      : confirmAction({ heading:'Meeting context changed', detail:`${packOrigin(latest)} after you opened it. Delete it anyway?`, accept:'Delete context' }));
    if (result.cancelled) return result.latest;
    glossaryDrafts.delete(id); removed = true; return null;
  });
  if (removed && selected === id) showMessage('Meeting context removed.', 'info');
});
$('documents-import').onclick = run(async () => {
  const id = selected, files = [...$('document-files').files];
  if (!files.length) throw new Error('Choose documents to import first');
  $('documents-import').disabled = true; let count = 0;
  try {
    for (const file of files) {
      if (file.size < 1 || file.size > 100 * 1024 * 1024) throw new Error(`${file.name} is empty or exceeds 100 MB`);
      if (selected === id) $('document-state').textContent = `Copying ${file.name}…`;
      await api(`/api/meetings/${id}/documents`, { method:'POST', headers:{'Content-Type':'application/octet-stream','X-File-Name':encodeURIComponent(file.name)}, body:file }); count++;
    }
    if (selected === id) { $('document-state').textContent = `Local document copies saved: ${count}`; $('document-files').value = ''; await loadArtifacts(id); }
  } catch (error) { if (selected === id) $('document-state').textContent = `Imported ${count}; ${error.message}`; throw error; }
  finally { $('documents-import').disabled = false; }
});
$('export-cancel').onclick = run(async () => {
  const id = selected, jobId = $('export-cancel').dataset.job;
  if (!jobId) return;
  await post(`/api/meetings/${id}/export-cancel/${jobId}`); if (selected === id) await loadArtifacts(id);
});
$('export-media').onclick = run(async () => {
  const id = selected;
  await post(`/api/meetings/${id}/export-media`); if (selected === id) await loadArtifacts(id);
});
function fillProjects(element, emptyLabel) {
  updateOptions(element, [[emptyLabel, ''], ...localProjects.map(p => [p.name, p.id])]);
}
function renderProjectNavigation() {
  updateList('projects', localProjects.map(p => [p.id, p.name, p.meetingCount]), root => {
    root.replaceChildren();
    for (const p of localProjects) {
      const button = document.createElement('button'); button.dataset.focusKey = p.id;
      const name = document.createElement('strong'); name.textContent = p.name;
      const count = document.createElement('small'); count.textContent = `${countLabel(p.meetingCount, 'meeting')}`;
      button.append(name, count); button.onclick = run(() => openProject(p.id)); root.append(button);
    }
  }, 'project-new');
  updateNavigationCurrent();
  fillProjects($('setup-project'), 'No project'); fillProjects($('meeting-project'), 'No project');
}
function clearPlayback() { clearTimeout(notesTimer); pauseRawPlayback(); meetingLoadRevision++; selected = null; notesMeetingId = null; setMeetingLoading(false); current = null; resetPictures(); resetMeetingAudio(); }
async function openProject(id = null) {
  const revision = ++meetingLoadRevision;
  let committed = false;
  setMeetingLoading(true);
  try {
    if (notesDirty && notesMeetingId) await flushNotes();
    if (revision !== meetingLoadRevision) return;
    const data = id ? await api(`/api/projects/${id}`) : { project: { name: '', description: '' }, meetings: [] };
    if (revision !== meetingLoadRevision) return;
    // Commit identity and fields together. A failed B load must never leave
    // project A's fields attached to B's Save route.
    clearPlayback(); committed = true;
    projectViewId = id; lastProjectId = id; showView('project');
    $('project-save-state').textContent = ''; $('project-timeline').replaceChildren();
    $('heading').textContent = id ? data.project.name : 'Create project'; $('project-name').value = data.project.name; $('project-description').value = data.project.description;
    $('project-details').open = !id;
    renderProjectTimeline(data); renderProjectNavigation(); focusHeading(); window.scrollTo(0, 0); publishDesktopState();
  } finally {
    if (committed || revision === meetingLoadRevision) setMeetingLoading(false);
  }
}

function renderProjectTimeline(data) {
  $('project-stats').textContent = `${countLabel(data.meetings.length, 'meeting')} · ${seconds(data.durationSeconds)} total`;
  $('project-context-export').hidden = !projectViewId; $('project-context-export').href = `/api/projects/${projectViewId}/analysis-context`;
  updateList('project-timeline', [projectViewId, data.meetings.map(m => [m.id, m.title, m.createdAt, m.status, m.durationSeconds, m.notes])], root => {
    root.replaceChildren();
    if (!data.meetings.length) { root.textContent = 'Add meetings to this project to see their timeline here.'; return; }
    for (const m of [...data.meetings].reverse()) {
      const row = document.createElement('article'); row.className = 'project-meeting';
      const button = document.createElement('button'); button.dataset.focusKey = m.id; button.textContent = m.title; button.onclick = run(() => openMeeting(m.id));
      const info = document.createElement('p'); info.className = 'hint'; info.textContent = `${new Date(m.createdAt).toLocaleString('en-US')} · ${stateName(m.status)} · ${seconds(m.durationSeconds)}`;
      const notes = document.createElement('div'); notes.className = 'history-note'; notes.textContent = m.notes || 'No saved notes';
      row.append(button, info, notes); root.append(row);
    }
  }, 'heading');
}
$('project-new').onclick = run(() => openProject());
$('all-meetings').onclick = run(() => openLibrary());
$('meeting-search').oninput = renderLibrary;
$('empty-new').onclick = () => $('new').click();
$('project-quick').onclick = run(() => current?.projectId ? openProject(current.projectId) : selectMeetingTab('artifacts'));
$('playback-export-link').onclick = () => selectMeetingTab('artifacts');
const tabNames = ['notes','playback','artifacts'];
for (const name of tabNames) {
  $(`tab-${name}`).onclick = () => selectMeetingTab(name);
  $(`tab-${name}`).onkeydown = event => {
    let index = tabNames.indexOf(meetingTab);
    if (event.key === 'ArrowRight') index = (index + 1) % tabNames.length;
    else if (event.key === 'ArrowLeft') index = (index + tabNames.length - 1) % tabNames.length;
    else if (event.key === 'Home') index = 0;
    else if (event.key === 'End') index = tabNames.length - 1;
    else return;
    event.preventDefault(); selectMeetingTab(tabNames[index], true);
  };
}
$('project-form').onsubmit = event => { event.preventDefault(); run(async () => {
  const input = { name: $('project-name').value, description: $('project-description').value };
  const id = projectViewId, p = id ? await api(`/api/projects/${id}`, { method: 'PUT', body: JSON.stringify(input) }) : await post('/api/projects', input);
  if (view === 'project' && projectViewId === id) { projectViewId = p.id; lastProjectId = p.id; $('heading').textContent = p.name; $('project-save-state').textContent = 'Saved'; }
  await refresh();
})(); };
$('assign-project').onclick = run(async () => {
  const id = selected; await api(`/api/meetings/${id}/project`, { method: 'PUT', body: JSON.stringify({ projectId: $('meeting-project').value || null }) });
  showMessage('Project assignment saved.', 'info'); await refresh();
});
$('open-project').onclick = run(() => openProject(current.projectId));
$('auth-form').onsubmit = event => { event.preventDefault(); run(() => authenticate($('token').value))(); };
$('sources').onclick = run(loadSources);
$('permissions-refresh').onclick = run(() => checkPermissions());
$('permission-screen-request').onclick = run(() => checkPermissions({ screen:true }));
$('permission-microphone-request').onclick = run(() => updatePermissions({ microphone:$('mic').checked }));
for (const [id, permission] of [['permission-screen-settings','screen'], ['permission-microphone-settings','microphone']]) {
  $(id).onclick = run(() => openPermissionSettings(permission));
}
$('window').onchange = resetPreview;
$('capture-kind').onchange = renderCaptureTargets;
$('preview').onclick = run(async () => {
  resetPreview(); const revision = previewRequestRevision, target = selectedCaptureTarget();
  const data = await post('/api/preview', { target });
  const currentTarget = selectedCaptureTarget();
  if (revision !== previewRequestRevision || target.kind !== currentTarget.kind || target.id !== currentTarget.id || view !== 'setup') return;
  previewID = data.previewID; previewExpiresAt = Date.now() + previewLifetimeMs;
  setTimeout(() => { if (revision === previewRequestRevision) expirePreview(); }, previewLifetimeMs);
  $('preview-image').src = `data:image/jpeg;base64,${data.jpeg}`; $('preview-image').hidden = false; $('preview-placeholder').hidden = true;
  $('confirmed').disabled = false; $('confirmed').checked = false; setStart();
});
for (const id of ['confirmed','mic-device','system']) $(id).onchange = setStart;
$('mic').onchange = run(async () => { renderPermissions(); if ($('mic').checked) { await updatePermissions({ microphone:true }); await relistMicrophones(); } });
$('mic-include').onclick = run(async () => {
  $('mic').checked = true; await $('mic').onchange();
  if (!$('mic-device').value) $('mic-device').focus();
});
// Every setting sent with Start stays as sent until the start succeeds or fails.
const startControls = ['title','setup-project','upcoming','upcoming-dismiss','setup-agent-read','capture-kind','window','sources','preview','confirmed','mic','mic-device','mic-include','system','fps'];
$('start').onclick = run(async () => {
  if (startingRecording) return;
  if (previewExpiresAt && Date.now() >= previewExpiresAt) { expirePreview(); return; }
  $('start').disabled = true;
  if (noAudioSelected() && !await confirmPictureOnly()) { setStart(); return; }
  const frozen = startControls.map(id => [id, $(id).disabled]);
  startingRecording = true; for (const [id] of frozen) $(id).disabled = true; setStart();
  let refused = '';
  try {
    // The project on the form, including No project, is the final choice:
    // the server would otherwise give the meeting the prepared meeting's.
    const upcomingId = $('upcoming').value, agentRead = $('setup-agent-read').indeterminate ? undefined : $('setup-agent-read').checked;
    const m = await post('/api/record/start', { title:$('title').value, target:selectedCaptureTarget(), previewID, confirmed:$('confirmed').checked,
      microphone:$('mic').checked, microphoneID:$('mic-device').value, systemAudio:$('system').checked, fps:Number($('fps').value),
      projectId:$('setup-project').value || null, ...(agentRead === undefined ? {} : { agentRead }), ...(upcomingId ? { upcomingId } : {}) });
    const problems = [...(m.upcoming?.attached === false ? [`The prepared context could not be attached: ${m.upcoming.error || 'no reason given'}`] : []), ...(m.projectError ? [m.projectError] : [])];
    if (problems.length) showMessage(`Recording started. ${problems.map(text => /[.!?]$/.test(text) ? text : `${text}.`).join(' ')}`, 'recording');
    await openMeeting(m.id); await refresh();
  } catch (error) {
    // The server refuses a preview that expired or a target that is gone;
    // the same preview must not enable Start again.
    refused = /preview/i.test(error.message) ? 'preview' : /no longer available/i.test(error.message) ? 'target' : '';
    throw error;
  } finally {
    startingRecording = false; for (const [id, disabled] of frozen) $(id).disabled = disabled;
    if (refused === 'preview') expirePreview(); else if (refused === 'target') resetPreview(); else setStart();
  }
});
$('new').onclick = run(newMeeting);
$('settings-open').onclick = run(openSettings);
$('settings-close').onclick = closeSettings;
$('settings-dialog').oncancel = event => { event.preventDefault(); closeSettings(); };
$('settings-dialog').onclose = restoreSettingsFocus;
$('settings-permissions-refresh').onclick = run(refreshSettings);
for (const permission of ['screen','microphone']) {
  $(`settings-permission-${permission}-request`).onclick = run(() => settingsPermissionAction('settings-request-permission', permission));
  $(`settings-permission-${permission}-settings`).onclick = run(() => settingsPermissionAction('settings-open-permission', permission));
}
// The page's own buttons use the same queue and checks as the native ones.
$('stop').onclick = () => dispatchRecordingCommand({ action:'stop', payload:{ id:selected } });
$('pause').onclick = () => dispatchRecordingCommand({ action:current.manifest.status === 'paused' ? 'resume' : 'pause', payload:{ id:selected } });
$('mic-toggle').onclick = () => dispatchRecordingCommand({ action:'mic', payload:{ id:selected, enabled:!current.manifest.capture?.micEnabled } });
// A bookmark draft belongs to its meeting; a finished request clears only
// the text it sent, so words typed meanwhile stay.
const bookmarkDrafts = new Map();
$('bookmark-text').oninput = () => { if (current) bookmarkDrafts.set(current.manifest.id, $('bookmark-text').value); };
$('bookmark').onclick = run(async () => {
  const id = selected, text = $('bookmark-text').value;
  await post(`/api/meetings/${id}/bookmark`, { text });
  if (bookmarkDrafts.get(id) === text) bookmarkDrafts.delete(id);
  if (selected === id && $('bookmark-text').value === text) $('bookmark-text').value = '';
  await refresh();
});
const recoverMedia = body => run(async () => {
  const id = selected, result = await post(`/api/meetings/${id}/recover`, body), failed = result.filter(r => r.status === 'unrecoverable').length;
  showMessage(`Recovered ${countLabel(result.filter(r => r.status === 'recovered').length, 'unfinished segment')}${failed ? `; ${failed} could not be recovered` : ''}. The original files are kept.`, 'info'); await refresh();
  // Exports made before this Recover are now out of date.
  if (selected === id && artifactState) await loadArtifacts(id);
});
$('recover').onclick = recoverMedia({});
$('retry-recovery').onclick = recoverMedia({ retryUnrecoverable:true });
$('notes').oninput = () => { if (meetingLoading || meetingMutationInFlight || !notesMeetingId) return; sizeNotes(); notesDirty = true; notesRevision++; $('notes-state').textContent = 'Unsaved'; clearTimeout(notesTimer); notesTimer = setTimeout(() => saveNotes().catch(error => showMessage(error.message)), 900); publishDesktopState(); };
$('notes').onblur = () => { if (notesDirty) saveNotes().catch(error => showMessage(error.message)); };
$('message-dismiss').onclick = () => { dismissedPollingError = $('message').textContent; showMessage(''); };
$('save-notes').onclick = run(saveNotes); $('refresh-meetings').onclick = run(refresh);
$('timeline').onpointerdown = beginTimelineGesture;
$('timeline').oninput = previewTimelineGesture;
$('timeline').onchange = run(() => commitTimelineGesture());
$('timeline').onpointerup = run(() => commitTimelineGesture('release'));
$('timeline').onpointercancel = cancelTimelineGesture;
$('timeline').onblur = cancelTimelineGesture;
const timelineKeys = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown']);
$('timeline').onkeydown = event => {
  if (timelineKeys.has(event.key)) beginTimelineGesture();
  else if (event.key === 'Escape' && timelineGesture) { event.preventDefault(); cancelTimelineGesture(); }
};
$('timeline').onkeyup = event => { if (timelineKeys.has(event.key)) return run(() => commitTimelineGesture('release'))(); };
$('play-session').onclick = run(async () => { if (rawPlaying) pauseRawPlayback(); else await seek(rawPosition >= sessionDuration() ? 0 : rawPosition, true); });
// Retry always starts a fresh preparation, replacing one that is running.
async function retryMeetingPlayback() {
  if (!selected || !current) return;
  const id = selected, revision = meetingLoadRevision;
  if (meetingPlayback?.status === 'missing') return ensureMeetingPlayback(true);
  const state = await post(`/api/meetings/${id}/playback`, { retry:true });
  if (id !== selected || revision !== meetingLoadRevision) return;
  $('meeting-audio').dataset.clip = ''; applyPlaybackState(state);
}
async function cancelMeetingPlayback() {
  const id = selected, jobId = meetingPlayback?.jobId;
  if (!id || !jobId) return;
  await post(`/api/meetings/${id}/export-cancel/${jobId}`);
  if (id === selected) applyPlaybackState(await api(`/api/meetings/${id}/playback`));
}
$('playback-prepare').onclick = run(retryMeetingPlayback);
$('playback-cancel').onclick = run(cancelMeetingPlayback);
$('playback-volume').oninput = () => { $('meeting-audio').volume = Math.max(0, Math.min(1, Number($('playback-volume').value))); };
$('meeting-audio').onended = () => { if (meetingPlayback?.status === 'ready') { pauseRawPlayback(); rawPosition = sessionDuration(); renderSessionPosition(); updateSessionVideo(); } };
// The audio is the clock: while it waits for data the picture waits too, and
// both continue from the same position when the audio plays again.
$('meeting-audio').onwaiting = () => { if (!rawPlaying || !meetingAudioActive()) return; audioWaiting = true; $('playback-state').textContent = 'Buffering combined audio…'; updateSessionVideo(); };
$('meeting-audio').onplaying = () => { audioWaiting = false; if (!rawPlaying) pauseAudio(); else { renderPlaybackState(); updateSessionVideo(); } };
$('meeting-audio').ontimeupdate = () => { if (rawPlaying) { renderSessionPosition(); updateSessionVideo(); } };
// Only the front picture plays, and only while the meeting plays; a late play
// event from either element cannot resurrect a paused session.
for (const picture of pictures) {
  picture.element.onplay = () => { if (playbackGroup !== 'raw' || !rawPlaying || picture !== frontPicture()) picture.element.pause(); };
  picture.element.onended = run(updateSessionPlayback);
}
setInterval(() => { if (connected && selected) updateSessionPlayback().catch(reportPollingError); },150);
setInterval(() => { if (connected && !pendingDesktopCommands) refresh().catch(reportPollingError); },2500);
setInterval(() => { if (connected) pollExports().catch(reportPollingError); },2000);
setInterval(() => { if (connected && selected && meetingTab === 'playback' && meetingPlayback?.status === 'preparing') ensureMeetingPlayback(false).catch(reportPollingError); },1000);
window.addEventListener('compositionstart', () => { composingText = true; });
window.addEventListener('resize', () => { if (view === 'meeting' && meetingTab === 'notes') sizeNotes(); });
window.addEventListener('compositionend', () => { composingText = false; });
window.addEventListener('keydown', event => {
  if (composingText || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
  if (event.key === 'Escape' && $('settings-dialog').open) { event.preventDefault(); closeSettings(); return; }
  if (event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
    const action = { n:'new', f:'search', s:'save', ',':'settings' }[event.key.toLowerCase()];
    if (action) { event.preventDefault(); if (!event.repeat) void performDesktopAction(action); }
    return;
  }
  if (!event.metaKey && !event.ctrlKey && event.altKey && event.shiftKey && event.code === 'KeyM' && !$('settings-dialog').open) {
    if (nativeShell) {
      const active = desktopSnapshot().activeRecording;
      if (active?.microphoneSelected && ['recording','paused'].includes(active.status)) {
        event.preventDefault();
        if (!event.repeat) void dispatchDesktopAction('mic', { id:active.id, enabled:!active.micEnabled });
      }
    } else if (selected && !$('mic-toggle').hidden) { event.preventDefault(); if (!event.repeat) $('mic-toggle').click(); }
  }
});
Object.defineProperty(window, 'MeetingArchiveDesktop', { value:Object.freeze({ perform:performDesktopAction, prepareToClose, enableNativeShell, snapshot:desktopSnapshot, dispatch:dispatchDesktopAction }), writable:false, configurable:false });
window.addEventListener('beforeunload', event => { if (notesDirty || glossaryDrafts.size) { event.preventDefault(); event.returnValue = ''; } });
window.addEventListener('focus', () => { if (connected && (view === 'setup' || $('settings-dialog').open)) checkPermissions().catch(error => showMessage(error.message)); });
(async () => { const fragment = new URLSearchParams(location.hash.slice(1)); const token = fragment.get('token'); if (token) history.replaceState(null,'',location.pathname); try { if (token) await authenticate(token); else await refresh(); } catch (error) { $('auth').hidden = false; showMessage(error.message); } })();
