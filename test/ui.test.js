const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

class Element {
  constructor(id, ownerDocument) {
    Object.assign(this, { id, ownerDocument, value:'', checked:false, disabled:false, hidden:false, open:false, dataset:{}, style:{}, children:[], attrs:{}, paused:true, currentTime:0, scrollHeight:10, scrollTop:0, scrollLeft:0, playCount:0, parentNode:null, ownText:'' });
    const classes = new Set();
    this.classList = {
      add(...values) { for (const value of values) classes.add(value); },
      remove(...values) { for (const value of values) classes.delete(value); },
      contains(value) { return classes.has(value); },
      toggle(value, force) { const enabled = force === undefined ? !classes.has(value) : !!force; if (enabled) classes.add(value); else classes.delete(value); return enabled; }
    };
  }
  [Symbol.for('nodejs.util.inspect.custom')]() { return `Element#${this.id}${this.dataset.focusKey ? `[${this.dataset.focusKey}]` : ''}`; }
  get textContent() { return this.ownText + this.children.map(child => child.textContent || '').join(''); }
  set textContent(value) { this.replaceChildren(); this.ownText = String(value); }
  get isConnected() { return this === this.ownerDocument?.body || !!this.parentNode?.isConnected; }
  contains(node) { return node === this || this.children.some(child => child.contains?.(node)); }
  pause() { const playing = !this.paused; this.paused = true; if (playing) this.onpause?.(); }
  async play() { this.paused = false; this.playCount++; await this.onplay?.(); }
  load() { this.readyState = 4; this.onloadedmetadata?.(); this.onloadeddata?.(); }
  removeAttribute(key) { delete this.attrs[key]; }
  setAttribute(key, value) { this.attrs[key] = String(value); }
  getAttribute(key) { return this.attrs[key] ?? null; }
  replaceChildren(...children) {
    if (this.children.some(child => child.contains?.(this.ownerDocument?.activeElement))) this.ownerDocument.activeElement = this.ownerDocument.body;
    for (const child of this.children) child.parentNode = null;
    this.children = []; this.ownText = ''; this.append(...children);
  }
  append(...children) {
    for (const child of children) { if (child.parentNode) child.parentNode.children = child.parentNode.children.filter(node => node !== child); child.parentNode = this; child.ownerDocument = this.ownerDocument; this.children.push(child); }
  }
  focus() { if (!this.disabled && this.isConnected) this.ownerDocument.activeElement = this; }
  select() { this.selectionStart = 0; this.selectionEnd = this.value.length; }
  querySelectorAll(selector) {
    const result = [];
    for (const child of this.children) {
      if (selector === '[data-focus-key]' && child.dataset?.focusKey !== undefined) result.push(child);
      if (selector === 'input:checked' && child.checked) result.push(child);
      result.push(...(child.querySelectorAll?.(selector) || []));
    }
    return result;
  }
  closest(selector) { for (let node = this; node; node = node.parentNode) if (selector === '[hidden]' && node.hidden) return node; return null; }
  showModal() { this.open = true; this.ownerDocument.getElementById('settings-close').focus(); }
  close() { this.open = false; this.onclose?.(); }
  click() { return this.onclick?.(); }
}
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function meeting(id, notes = `Notes ${id}`, title = id) {
  return { notes, projectId:null, manifest:{ id, title, status:'recorded', createdAt:'2026-10-04T12:00:00Z', durationSeconds:5, bytes:0,
    selection:{ window:{ app:'Test', title:'Test' }, systemAudio:false }, preset:{ fps:15 }, capture:{}, timeline:{ originPTS:{ seconds:0 } },
    segments:[], recovered:[], gaps:[], interruptedTail:[], bookmarks:[] } };
}
function harness(handler = () => { throw new Error('Unexpected request'); }, { native = false, trash = () => [], playback = () => ({ status:'ready',path:'exports/prepared/recording.m4a' }), agentAccess = () => ({ read:true, updatedAt:null }), agentControl = () => ({ recording:true }), agentDefault = () => ({ read:true, updatedAt:null }), artifacts = () => ({ folder:'/test', documents:[], entries:[], exports:[], generatedContentAvailable:false }), contextPack = () => null, upcoming = () => [] } = {}) {
  const elements = new Map(), timers = new Map(), listeners = new Map(); let timerId = 0, clock = 0;
  const document = {};
  document.body = new Element('body', document); document.activeElement = document.body;
  const get = id => { if (!elements.has(id)) { const element = new Element(id, document); elements.set(id, element); document.body.append(element); } return elements.get(id); };
  Object.assign(document, { getElementById:get, querySelector:get, createElement:tag => new Element(tag, document), createTextNode:text => { const node = new Element('#text', document); node.textContent = text; return node; } });
  const window = { scrolls:[], scrollTo(x, y) { this.scrolls.push([x, y]); }, addEventListener(name, handler) { if (!listeners.has(name)) listeners.set(name, []); listeners.get(name).push(handler); } };
  const nativeMessages = [];
  if (native) window.webkit = { messageHandlers:{ meetingArchiveState:{ postMessage(value) { nativeMessages.push(JSON.parse(JSON.stringify(value))); } } } };
  const context = vm.createContext({
    document, window, console, URLSearchParams, Option:function(label, value) { const option = new Element('option', document); option.textContent = label; option.value = value; return option; },
    getComputedStyle:() => ({ minHeight:'0' }), setInterval() {}, performance:{ now:() => clock },
    setTimeout(fn) { timers.set(++timerId, fn); return timerId; }, clearTimeout(id) { timers.delete(id); },
    location:{ hash:'', pathname:'/' }, history:{ replaceState() {} },
    fetch:async (url, options = {}) => {
      let data;
      if (url === '/api/trash') data = trash();
      else if (url.endsWith('/artifacts')) data = await artifacts(url);
      else if (url.endsWith('/playback')) data = await playback(url, options);
      else if (url.endsWith('/agent-access') && !options.method) data = await agentAccess(url);
      else if (url === '/api/settings/agent-access-default' && !options.method) data = await agentDefault(url);
      else if (url === '/api/settings/agent-control' && !options.method) data = await agentControl(url);
      else if (url.endsWith('/context-pack') && !options.method) data = await contextPack(url);
      else if (url === '/api/upcoming') data = await upcoming();
      else data = await handler(url, options);
      // A fixture returns { httpStatus } to stand for an HTTP error response.
      if (data?.httpStatus) { const { httpStatus, ...body } = data; return { ok:false, status:httpStatus, json:async () => body }; }
      return { ok:true, json:async () => data };
    }
  });
  const source = fs.readFileSync(path.join(__dirname, '../web/recorder.js'), 'utf8');
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../mcp/recording-health.js'), 'utf8'), context); // Loaded first, as in recorder.html.
  // Run the actual controller and event handlers, excluding its network bootstrap.
  vm.runInContext(source.slice(0, source.lastIndexOf('(async () =>')), context);
  const run = code => vm.runInContext(code, context);
  return { get, run, timers, document, window, nativeMessages, advance(ms) { clock += ms; const audio = get('meeting-audio'); if (!audio.paused && !audio.stalled) audio.currentTime += ms/1000;
    // A playing picture with data advances at its own rate, like a decoder.
    for (const id of ['video','video-next']) { const video = get(id); if (!video.paused && !video.seeking && video.readyState >= 3) { const step = ms / 1000 * (video.playbackRate || 1); if (video.advanceTime) video.advanceTime(step); else video.currentTime += step; } } }, dispatch(name, event) { for (const handler of listeners.get(name) || []) handler(event); }, load(value) { context.fixture = value; run('selected = fixture.manifest.id; renderMeeting(fixture, true); setMeetingLoading(false);'); } };
}
const tick = () => new Promise(resolve => setImmediate(resolve));
// A saved meeting with a picture on its timeline: something to play and export.
function withPicture(value) {
  value.manifest.segments = [{ kind:'video', file:'video-000001.mp4', startPTS:{ seconds:0 }, endPTS:{ seconds:value.manifest.durationSeconds } }];
  return value;
}

test('playback has one combined audio element and no segment or source controls', () => {
  const html = fs.readFileSync(path.join(__dirname,'../web/recorder.html'),'utf8');
  assert.match(html, /id="meeting-audio"/);
  for (const id of ['segments','listen-system','listen-mic','standalone-audio','audio-source','audio-clip','merged-video','export-system','export-mic']) assert(!html.includes(`id="${id}"`), id);
  assert.match(html, /<video id="video"[^>]* muted/);
});

test('first playback preparation is deduplicated, visibly pending, and never autoplays on completion', async () => {
  const calls = []; let state = 'missing';
  const ui = harness(undefined,{playback:(url,options) => {
    calls.push(options.method || 'GET');
    if (options.method === 'POST') state = 'preparing';
    return {status:state,progress:.4,path:'exports/cache/recording.m4a'};
  }});
  // Without a picture there is nothing to play until the audio is ready.
  sessionPlaybackMeeting(ui, { videoRanges:[] });
  await Promise.all([ui.run('ensureMeetingPlayback(true)'),ui.run('ensureMeetingPlayback(true)')]);
  assert.deepEqual(calls,['GET','POST']); assert.equal(ui.get('play-session').disabled,true);
  assert.match(ui.get('playback-state').textContent,/Preparing combined audio/);
  state = 'ready'; await ui.run('ensureMeetingPlayback(false)');
  assert.equal(ui.get('play-session').disabled,false); assert.equal(ui.get('meeting-audio').playCount,0);
});

test('without a picture, playback polling preserves the disabled transport until audio preparation is ready', async () => {
  let state = 'preparing';
  const ui = harness(undefined, { playback: () => ({ status:state, path:'exports/cache/recording.m4a' }) });
  sessionPlaybackMeeting(ui, { videoRanges:[] });
  await ui.run('ensureMeetingPlayback(true)');
  for (let i = 0; i < 4; i++) {
    ui.advance(150); await ui.run('updateSessionPlayback()');
    assert.equal(ui.get('play-session').disabled, true, 'Timeline polling must not enable Play during preparation');
  }
  ui.run('renderMeeting(current, false)');
  assert.equal(ui.get('play-session').disabled, true, 'Manifest refresh must preserve the pending state');
  state = 'ready'; await ui.run('ensureMeetingPlayback(false)');
  await ui.run('updateSessionPlayback()');
  assert.equal(ui.get('play-session').disabled, false);
  assert.equal(ui.get('meeting-audio').playCount, 0, 'Preparation must not autoplay');
  ui.run("applyPlaybackState({status:'failed',error:'Audio unavailable'})");
  await ui.run('updateSessionPlayback()');
  assert.equal(ui.get('play-session').disabled, true, 'An audio failure must require an explicit preparation retry');
});

test('audio owns the clock during buffering and is never repeatedly sought by playback polling', async () => {
  const ui = harness(); sessionPlaybackMeeting(ui); await ui.run('seek(2,true)');
  const audio = ui.get('meeting-audio'); let at = 2, seeks = 0;
  Object.defineProperty(audio,'currentTime',{get:()=>at,set:value=>{seeks++;at=value;},configurable:true});
  audio.stalled = true;
  for (let i=0;i<20;i++) { ui.advance(150); await ui.run('updateSessionPlayback()'); }
  assert.equal(seeks,0); assert.equal(Number(ui.get('timeline').value),2);
  audio.stalled = false; ui.advance(500); const before=seeks; await ui.run('updateSessionPlayback()');
  assert.equal(seeks,before); assert.equal(Number(ui.get('timeline').value),2.5);
});

test('video decoding failure does not stop the continuous audio track', async () => {
  const ui = harness(); sessionPlaybackMeeting(ui); await ui.run('seek(1,true)');
  const audio=ui.get('meeting-audio'), url=audio.src, plays=audio.playCount;
  ui.get('video').onerror(); ui.advance(500); await ui.run('updateSessionPlayback()');
  assert.equal(audio.paused,false); assert.equal(audio.src,url); assert.equal(audio.playCount,plays);
  assert.equal(Number(ui.get('timeline').value),1.5); assert.equal(ui.get('video').hidden,true);
});

test('late audio metadata cannot restart or report a stale error after changing meetings', async () => {
  const ui=harness();sessionPlaybackMeeting(ui);ui.get('meeting-audio').load=()=>{};
  const playing=ui.run('seek(3,true)');await tick();const metadata=ui.get('meeting-audio').onloadedmetadata;
  ui.load(meeting('other'));metadata();await playing;
  assert.equal(ui.get('meeting-audio').playCount,0);assert.equal(ui.run('selected'),'other');
  assert.equal(ui.get('message').textContent,'');
});

test('pending meeting navigation flushes old notes to their owner and disables the editor', async () => {
  const saved = deferred(), loaded = deferred(), writes = [];
  const ui = harness((url, options) => {
    if (url.endsWith('/notes')) { writes.push({ url, notes:JSON.parse(options.body).notes }); return writes.length === 1 ? saved.promise : {}; }
    if (url === '/api/meetings/B') return loaded.promise;
    throw new Error(url);
  });
  ui.load(meeting('A')); ui.get('notes').value = 'Changed A'; ui.get('notes').oninput();
  const opening = ui.run("openMeeting('B')");
  assert.equal(ui.get('notes').disabled, true); assert.equal(ui.get('save-notes').disabled, true);
  assert.deepEqual(writes, [{ url:'/api/meetings/A/notes', notes:'Changed A' }]);
  saved.resolve({}); await tick();
  assert.equal(ui.run('selected'), 'A'); assert.equal(ui.get('notes').value, 'Changed A');
  await ui.run('saveNotes()'); assert.equal(writes.length, 1);
  loaded.resolve(meeting('B')); await opening;
  assert.equal(ui.run('selected'), 'B'); assert.equal(ui.get('notes').value, 'Notes B'); assert.equal(ui.get('notes').disabled, false);
  ui.get('notes').value = 'Changed B'; ui.get('notes').oninput(); await ui.get('save-notes').click();
  assert.deepEqual(writes[1], { url:'/api/meetings/B/notes', notes:'Changed B' });
});

test('failed meeting navigation leaves the previous editor usable with the same owner', async () => {
  const loaded = deferred(), writes = [];
  const ui = harness((url, options) => {
    if (url === '/api/meetings/B') return loaded.promise;
    writes.push({ url, notes:JSON.parse(options.body).notes }); return {};
  });
  ui.load(meeting('A')); const opening = ui.run("openMeeting('B')");
  loaded.reject(new Error('Unavailable')); await assert.rejects(opening, /Unavailable/);
  assert.equal(ui.run('selected'), 'A'); assert.equal(ui.get('notes').value, 'Notes A'); assert.equal(ui.get('notes').disabled, false);
  ui.get('notes').value = 'A after failed navigation'; ui.get('notes').oninput();
  await [...ui.timers.values()][0]();
  assert.deepEqual(writes, [{ url:'/api/meetings/A/notes', notes:'A after failed navigation' }]);
});

test('A to B to A navigation discards stale responses even when IDs match', async () => {
  const firstA = deferred(), b = deferred(), latestA = deferred(); let aCalls = 0;
  const ui = harness(url => url === '/api/meetings/A' ? (++aCalls === 1 ? firstA.promise : latestA.promise) : b.promise);
  ui.load(meeting('A', 'Initial'));
  const opening1 = ui.run("openMeeting('A')"), opening2 = ui.run("openMeeting('B')"), opening3 = ui.run("openMeeting('A')");
  latestA.resolve(meeting('A', 'Latest', 'Latest A')); await opening3;
  b.resolve(meeting('B')); await opening2; firstA.resolve(meeting('A', 'Stale', 'Stale A')); await opening1;
  assert.equal(ui.get('notes').value, 'Latest'); assert.equal(ui.get('heading').textContent, 'Latest A');
  assert.equal(ui.get('notes').disabled, false);
});

test('a stale periodic refresh cannot overwrite a newly loaded meeting with the same ID', async () => {
  const stale = deferred(); let aCalls = 0;
  const ui = harness(url => {
    if (url === '/api/status') return { active:[], freeBytes:100, nativeBuilt:true, archivePath:'/test' };
    if (url === '/api/meetings' || url === '/api/projects') return [];
    if (url === '/api/meetings/A') return ++aCalls === 1 ? stale.promise : meeting('A', 'Newest', 'Newest A');
    if (url === '/api/meetings/B') return meeting('B');
    throw new Error(url);
  });
  ui.load(meeting('A')); const refreshing = ui.run('refresh()'); await tick();
  await ui.run("openMeeting('B')"); await ui.run("openMeeting('A')");
  stale.resolve(meeting('A', 'Old', 'Old A')); await refreshing;
  assert.equal(ui.get('heading').textContent, 'Newest A'); assert.equal(ui.get('notes').value, 'Newest');
});

test('leaving the meeting view invalidates an outstanding meeting load', async () => {
  const loaded = deferred(), ui = harness(() => loaded.promise);
  ui.load(meeting('A')); const opening = ui.run("openMeeting('B')");
  ui.run("clearPlayback(); showView('home');"); loaded.resolve(meeting('B')); await opening;
  assert.equal(ui.run('selected'), null); assert.equal(ui.run('view'), 'home');
});

test('an unavailable archive is explained without replacing or saving the current notes', async () => {
  let requests = 0;
  const ui = harness(() => { requests++; throw new Error('Must not open unavailable archive'); });
  ui.load(meeting('A')); ui.get('notes').value = 'Unsaved A'; ui.get('notes').oninput();
  ui.run("meetingCatalog = [{ id:'broken', status:'unavailable', archiveError:{ message:'Invalid manifest' } }];");
  await ui.run("openMeeting('broken')");
  assert.equal(requests, 0); assert.equal(ui.run('selected'), 'A'); assert.equal(ui.get('notes').value, 'Unsaved A');
  assert.match(ui.get('message').textContent, /Invalid manifest/); assert.equal(ui.run('notesDirty'), true);
});

function sourceEvidenceMeeting(ui, { video = false, microphone = true, system = true } = {}) {
  const value = meeting('A'); value.manifest.durationSeconds = 30; value.manifest.timeline.originPTS.seconds = 100;
  value.manifest.segments = [
    ...(microphone ? [{ kind:'microphone', file:'microphone-000001.wav', startPTS:{ seconds:100 }, endPTS:{ seconds:130 }, sampleRate:1000 }] : []),
    ...(system ? [{ kind:'system', file:'system-000001.wav', startPTS:{ seconds:100 }, endPTS:{ seconds:130 }, sampleRate:1000 }] : []),
    ...(video ? [{ kind:'video', file:'video-000001.mp4', startPTS:{ seconds:100 }, endPTS:{ seconds:130 } }] : [])
  ];
  ui.load(value);
}

test('microphone evidence validates its source then positions combined playback without autoplay', async () => {
  const calls = [], ui = harness(url => { calls.push(url); return [{ pts:{ seconds:100 }, frames:30000, frameOffset:0 }]; });
  sourceEvidenceMeeting(ui, { video:true });
  await ui.run("jumpToSource({source:'microphone',startMs:7000})");
  assert.deepEqual(calls, ['/api/meetings/A/index/microphone-000001.wav']);
  assert.match(ui.get('meeting-audio').src, /recording.m4a/);
  assert.equal(ui.get('video').currentTime, 5); assert.equal(ui.get('video').paused, true);
  assert.equal(ui.get('meeting-audio').playCount, 0);
});

test('evidence validates original PTS but seeks the gap-preserving combined track', async () => {
  const ui = harness(() => [{ pts:{ seconds:100 }, frames:5000, frameOffset:0 }, { pts:{ seconds:110 }, frames:10000, frameOffset:5000 }]);
  sourceEvidenceMeeting(ui); await ui.run("jumpToSource({source:'microphone',startMs:12000})");
  assert.match(ui.get('meeting-audio').src, /recording.m4a/);

  assert.equal(ui.get('meeting-audio').currentTime, 10); // The prepared track retains the 5-second PTS gap.
  assert.equal(ui.get('meeting-audio').paused, true);
  assert.equal(Number(ui.get('timeline').value), 10);
});

test('evidence lead-in stops at an audio gap and refuses a missing source', async () => {
  const ui = harness(() => [{ pts:{ seconds:100 }, frames:5000, frameOffset:0 }, { pts:{ seconds:110 }, frames:10000, frameOffset:5000 }]);
  sourceEvidenceMeeting(ui); await ui.run("jumpToSource({source:'system',startMs:11000})");
  assert.equal(ui.get('meeting-audio').currentTime, 10); assert.equal(Number(ui.get('timeline').value), 10);
  await assert.rejects(ui.run("jumpToSource({source:'system',startMs:7000})"), /audio gap/);
  sourceEvidenceMeeting(ui, { microphone:false });
  await assert.rejects(ui.run("jumpToSource({source:'microphone',startMs:11000})"), /No saved microphone audio covers this time/);
  assert.equal(ui.get('meeting-audio').playCount, 0);
});

test('audio evidence uses the same combined track across a video gap', async () => {
  const ui = harness(() => [{ pts:{ seconds:100 }, frames:30000, frameOffset:0 }]);
  sourceEvidenceMeeting(ui, { video:true }); ui.run('current.manifest.segments.find(c=>c.kind===\'video\').endPTS.seconds=105;');
  await ui.run("jumpToSource({source:'system',startMs:12000})");
  assert.equal(ui.get('meeting-audio').currentTime, 10); assert.equal(ui.get('meeting-audio').hidden, false);
  assert.equal(ui.get('video').paused, true);
  await ui.run('updateSessionPlayback()');
  assert.equal(Number(ui.get('timeline').value), 10, 'A paused old video must not overwrite the standalone evidence time');
});

test('late audio evidence index cannot overwrite a newer jump or different meeting', async () => {
  const pending = deferred(), ui = harness(url => url.includes('microphone') ? pending.promise : [{ pts:{ seconds:100 }, frames:30000, frameOffset:0 }]);
  sourceEvidenceMeeting(ui); const old = ui.run("jumpToSource({source:'microphone',startMs:7000})");
  await ui.run("jumpToSource({source:'system',startMs:12000})");
  pending.resolve([{ pts:{ seconds:100 }, frames:30000, frameOffset:0 }]); await old;
  assert.match(ui.get('meeting-audio').dataset.clip, /recording.m4a/); assert.equal(ui.get('meeting-audio').currentTime, 10);
  const late = deferred(), other = harness(() => late.promise); sourceEvidenceMeeting(other);
  const jumping = other.run("jumpToSource({source:'microphone',startMs:7000})");
  other.load(meeting('B')); late.resolve([{ pts:{ seconds:100 }, frames:30000, frameOffset:0 }]); await jumping;
  assert.equal(other.get('meeting-audio').src, undefined);
});

test('failed evidence index can be retried and late failures do not disturb another meeting', async () => {
  let attempts = 0;
  const ui = harness(() => { if (++attempts === 1) throw new Error('Index unavailable'); return [{ pts:{ seconds:100 }, frames:30000, frameOffset:0 }]; });
  sourceEvidenceMeeting(ui);
  await assert.rejects(ui.run("jumpToSource({source:'microphone',startMs:7000})"), /Index unavailable/);
  await ui.run("jumpToSource({source:'microphone',startMs:7000})"); assert.equal(attempts, 2); assert.equal(ui.get('meeting-audio').currentTime, 5);
  const late = deferred(), other = harness(() => late.promise); sourceEvidenceMeeting(other);
  const jumping = other.run("jumpToSource({source:'microphone',startMs:7000})"); other.load(meeting('B'));
  late.reject(new Error('Stale A failure')); await jumping;
  assert.equal(other.get('message').textContent.includes('Stale A'), false);
});

test('selecting sources proactively requests screen permission without microphone access', async () => {
  const requests = [], ui = harness((url, options) => {
    if (url === '/api/permissions') return { screenRecording:'not-granted', microphone:'not-determined' };
    if (url === '/api/permissions/request') { requests.push(JSON.parse(options.body)); return { screenRecording:'granted', microphone:'not-determined' }; }
    if (url === '/api/sources') return { windows:[{ id:1, app:'Test', title:'Fixture' }], microphones:[{ id:'mic1', name:'Test microphone' }] };
    throw new Error(url);
  });
  await ui.get('sources').click();
  assert.deepEqual(requests, [{ screen:true, microphone:false }]);
  assert.equal(ui.get('window').children.length, 2); assert.equal(ui.get('permission-screen').textContent, 'Allowed');
  assert.equal(ui.get('mic').checked, false); assert.equal(ui.get('permission-microphone-request').hidden, true);
});

test('enabling microphone requests it and denied access keeps recording disabled until recheck', async () => {
  let microphone = 'not-determined'; const requests = [];
  const ui = harness((url, options) => {
    if (url === '/api/permissions') return { screenRecording:'granted', microphone };
    if (url === '/api/permissions/request') { requests.push(JSON.parse(options.body)); microphone = 'denied'; return { screenRecording:'granted', microphone }; }
    throw new Error(url);
  });
  ui.run("previewID='preview'; $('confirmed').checked=true; $('mic-device').value='mic1';");
  ui.get('mic').checked = true; await ui.get('mic').onchange();
  assert.deepEqual(requests, [{ screen:false, microphone:true }]);
  assert.equal(ui.get('start').disabled, true); assert.equal(ui.get('permission-microphone-settings').hidden, false);
  microphone = 'granted'; await ui.get('permissions-refresh').click();
  assert.equal(requests.length, 1); assert.equal(ui.get('start').disabled, false);
  assert.equal(ui.get('permission-microphone-settings').hidden, true);
});

test('permission dialogs serialize screen and later microphone requests', async () => {
  const grantedScreen = deferred(), requests = []; let state = { screenRecording:'not-granted', microphone:'not-determined' };
  const ui = harness(async (url, options) => {
    if (url === '/api/permissions') return state;
    const scope = JSON.parse(options.body); requests.push(scope);
    if (scope.screen) { await grantedScreen.promise; state = { ...state, screenRecording:'granted' }; }
    if (scope.microphone) state = { ...state, microphone:'granted' };
    return state;
  });
  const screen = ui.run('updatePermissions({screen:true})'); await tick();
  ui.get('mic').checked = true;
  const mic = ui.run('updatePermissions({microphone:true})'); await tick();
  assert.equal(requests.length, 1); assert.equal(ui.get('permissions-refresh').disabled, true);
  grantedScreen.resolve(); await Promise.all([screen, mic]);
  assert.deepEqual(requests, [{ screen:true, microphone:false }, { screen:false, microphone:true }]);
  assert.equal(ui.get('permissions-refresh').disabled, false);
});

test('denied screen access never enumerates windows and offers settings', async () => {
  const ui = harness(url => {
    if (url.startsWith('/api/permissions')) return { screenRecording:'not-granted', microphone:'denied' };
    throw new Error('Must not enumerate without permission');
  });
  await ui.get('sources').click();
  assert.equal(ui.get('start').disabled, true); assert.equal(ui.get('permission-screen-settings').hidden, false);
  assert.match(ui.get('permission-hint').textContent, /System Settings/);
});

test('unchecking microphone cancels its queued permission request', async () => {
  const grantedScreen = deferred(), requests = []; let state = { screenRecording:'not-granted', microphone:'not-determined' };
  const ui = harness(async (url, options) => {
    if (url === '/api/permissions') return state;
    requests.push(JSON.parse(options.body)); await grantedScreen.promise;
    return state = { ...state, screenRecording:'granted' };
  });
  const screen = ui.run('updatePermissions({screen:true})'); await tick();
  ui.get('mic').checked = true; const mic = ui.get('mic').onchange();
  ui.get('mic').checked = false; await ui.get('mic').onchange();
  grantedScreen.resolve(); await Promise.all([screen, mic]);
  assert.deepEqual(requests, [{ screen:true, microphone:false }]);
});

const statusFixture = { active:[], freeBytes:1e9, nativeBuilt:true, archivePath:'/local/Meeting Archive' };
function catalogMeeting(id) { return { id, title:`Meeting ${id}`, status:'recorded', createdAt:'2026-10-04T12:00:00Z', durationSeconds:5, notesPreview:`Note ${id}` }; }
function keyEvent(key, extra = {}) {
  return { key, code:key === ',' ? 'Comma' : `Key${key.toUpperCase()}`, metaKey:true, ctrlKey:false, altKey:false, shiftKey:false, defaultPrevented:false,
    preventDefault() { this.defaultPrevented = true; }, ...extra };
}

test('polling preserves meeting/library/project nodes and restores focused IDs after updates or deletion', async () => {
  let meetings = [catalogMeeting('A'), catalogMeeting('B')], projects = [{ id:'P', name:'Research', meetingCount:2 }];
  const ui = harness(url => url === '/api/status' ? statusFixture : url === '/api/meetings' ? meetings : url === '/api/projects' ? projects : Promise.reject(new Error(url)));
  await ui.run('refresh()');
  const meetingButton = ui.get('meetings').children[0], libraryButton = ui.get('library-list').children[0], projectButton = ui.get('projects').children[0];
  meetingButton.focus(); ui.get('meetings').scrollTop = 45;
  await ui.run('refresh()');
  assert.equal(ui.document.activeElement, meetingButton); assert.equal(ui.get('library-list').children[0], libraryButton); assert.equal(ui.get('projects').children[0], projectButton);
  meetings = [{ ...meetings[0], title:'Updated A' }, meetings[1]]; await ui.run('refresh()');
  assert.equal(ui.document.activeElement.dataset.focusKey, 'A'); assert.match(ui.document.activeElement.textContent, /Updated A/); assert.equal(ui.get('meetings').scrollTop, 45);
  meetings = [meetings[1]]; await ui.run('refresh()'); assert.equal(ui.document.activeElement.dataset.focusKey, 'B');
  meetings = []; await ui.run('refresh()'); assert.equal(ui.document.activeElement, ui.get('all-meetings'));
  ui.get('projects').children[0].focus(); projects = []; await ui.run('refresh()'); assert.equal(ui.document.activeElement, ui.get('project-new'));
});

test('library and project timeline retain logical focus and choose useful empty-list fallbacks', () => {
  const ui = harness(), a = catalogMeeting('A'), b = catalogMeeting('B');
  ui.run(`meetingCatalog = ${JSON.stringify([a, b])}; renderLibrary();`);
  const libraryA = ui.get('library-list').children[0]; libraryA.focus();
  ui.run('renderLibrary()'); assert.equal(ui.document.activeElement, libraryA);
  ui.run(`meetingCatalog = ${JSON.stringify([{ ...a, notesPreview:'Updated notes' }, b])}; renderLibrary();`);
  assert.equal(ui.document.activeElement.dataset.focusKey, 'A');
  ui.run('meetingCatalog = []; renderLibrary();'); assert.equal(ui.document.activeElement, ui.get('meeting-search'));
  const timeline = { meetings:[a, b], durationSeconds:10 };
  ui.run(`projectViewId='P'; renderProjectTimeline(${JSON.stringify(timeline)});`);
  const timelineB = ui.get('project-timeline').children[0].children[0]; timelineB.focus();
  ui.run(`renderProjectTimeline(${JSON.stringify(timeline)});`); assert.equal(ui.document.activeElement, timelineB);
  ui.run(`renderProjectTimeline(${JSON.stringify({ ...timeline, meetings:[a] })});`); assert.equal(ui.document.activeElement.dataset.focusKey, 'A');
  ui.run("renderProjectTimeline({meetings:[],durationSeconds:0});"); assert.equal(ui.document.activeElement, ui.get('heading'));
});

test('polling keeps select options and in-progress project selection intact', () => {
  const ui = harness();
  ui.run("localProjects=[{id:'P',name:'Project P',meetingCount:1}]; renderProjectNavigation();");
  const option = ui.get('meeting-project').children[1]; ui.get('meeting-project').value = 'P'; ui.get('meeting-project').focus();
  ui.run('renderProjectNavigation()');
  assert.equal(ui.get('meeting-project').children[1], option); assert.equal(ui.get('meeting-project').value, 'P'); assert.equal(ui.document.activeElement, ui.get('meeting-project'));
});

test('bookmark and segment polling retain focus and use stable controls when files disappear', () => {
  const ui = harness(), data = meeting('A');
  data.manifest.bookmarks = [{ id:'mark1', pts:{ seconds:1 }, text:'Important' }];
  data.manifest.segments = [{ kind:'video', file:'video.mp4', startPTS:{ seconds:0 }, endPTS:{ seconds:5 } }];
  ui.load(data); const mark = ui.get('bookmarks').children[0]; mark.focus(); ui.load(data); assert.equal(ui.document.activeElement, mark);
  assert.doesNotMatch(mark.textContent, /Added by/); data.bookmarkAgents = ['Codex']; ui.load(data); assert.match(ui.get('bookmarks').children[0].textContent, /Important · Added by Codex$/);
  data.manifest.bookmarks[0].text = 'Updated'; ui.load(data); assert.equal(ui.document.activeElement.dataset.focusKey, 'mark1');
  data.manifest.bookmarks = []; ui.load(data); assert.equal(ui.document.activeElement, ui.get('heading'), 'a saved meeting has no bookmark field to focus');
  const timeline = ui.get('timeline'); timeline.focus(); ui.load(data); assert.equal(ui.document.activeElement, timeline);
  assert.equal(ui.get('segments').children.length, 0);
});

test('export progress does not recreate links and removed exports return focus to export control', () => {
  const ui = harness(), job = { id:'export1', status:'ready', createdAt:'2026-10-04T12:00:00Z', files:[{ path:'exports/meeting.mp4' }] };
  ui.load(withPicture(meeting('A'))); ui.run("artifactState={entries:[{path:'exports/meeting.mp4'}],exports:[]};");
  ui.run(`renderExports(${JSON.stringify([job])});`);
  const link = ui.get('export-files').children[0]; link.focus();
  ui.run(`renderExports(${JSON.stringify([job, { id:'export2', status:'processing', progress:0.5 }])});`);
  assert.equal(ui.document.activeElement, link);
  ui.run('renderExports([]);'); assert.equal(ui.document.activeElement, ui.get('export-media'));
});

test('sidebar exposes current page and explicit navigation focuses the new heading', async () => {
  const ui = harness(url => {
    if (url === '/api/status') return statusFixture;
    if (url === '/api/meetings') return [catalogMeeting('A')];
    if (url === '/api/projects') return [{ id:'P', name:'Project P', meetingCount:1 }];
    if (url === '/api/meetings/A') return meeting('A');
    if (url === '/api/projects/P') return { project:{ name:'Project P', description:'' }, meetings:[], durationSeconds:0 };
    throw new Error(url);
  });
  await ui.run('refresh()'); assert.equal(ui.get('all-meetings').getAttribute('aria-current'), 'page');
  await ui.run("openMeeting('A')"); assert.equal(ui.get('meetings').children[0].getAttribute('aria-current'), 'page'); assert.equal(ui.get('all-meetings').getAttribute('aria-current'), null); assert.equal(ui.document.activeElement, ui.get('heading'));
  await ui.run("openProject('P')"); assert.equal(ui.get('projects').children[0].getAttribute('aria-current'), 'page'); assert.equal(ui.get('meetings').children[0].getAttribute('aria-current'), null);
});

test('switching panels from inside a panel moves focus to the destination tab', () => {
  const ui = harness(); ui.get('panel-notes').append(ui.get('bookmark')); ui.get('bookmark').focus();
  ui.run("selectMeetingTab('playback');"); assert.equal(ui.document.activeElement, ui.get('tab-playback'));
  assert.equal(ui.get('tab-playback').getAttribute('aria-selected'), 'true'); assert.equal(ui.get('panel-notes').hidden, true);
});

test('settings shortcut opens a modal using read-only checks and Escape restores focus', async () => {
  const requests = [], ui = harness((url, options) => {
    requests.push([url, options.method || 'GET']);
    if (url === '/api/status') return statusFixture;
    if (url === '/api/permissions') return { screenRecording:'granted', microphone:'not-determined' };
    throw new Error(url);
  });
  ui.get('settings-open').focus(); const shortcut = keyEvent(','); ui.dispatch('keydown', shortcut); await tick();
  assert.equal(shortcut.defaultPrevented, true); assert.equal(ui.get('settings-dialog').open, true); assert.equal(ui.document.activeElement, ui.get('settings-close'));
  assert.equal(ui.get('settings-archive-path').textContent, statusFixture.archivePath); assert.match(ui.get('settings-permission-status').textContent, /Not requested/);
  assert.deepEqual(requests, [['/api/status','GET'], ['/api/permissions','GET']]);
  const escape = keyEvent('Escape', { metaKey:false }); ui.dispatch('keydown', escape);
  assert.equal(escape.defaultPrevented, true); assert.equal(ui.get('settings-dialog').open, false); assert.equal(ui.document.activeElement, ui.get('settings-open'));
});

test('desktop commands save notes and search the library without starting recording', async () => {
  const requests = [], ui = harness((url, options) => {
    requests.push([url, options.method || 'GET', options.body]);
    if (url.endsWith('/notes')) return {};
    if (url === '/api/status') return statusFixture;
    if (url === '/api/meetings' || url === '/api/projects') return [];
    if (url === '/api/permissions') return { screenRecording:'granted', microphone:'denied' };
    if (url === '/api/sources') return { windows:[], microphones:[] };
    throw new Error(url);
  });
  ui.load(meeting('A')); ui.get('notes').value = 'Saved by shortcut'; ui.get('notes').oninput();
  const save = keyEvent('s'); ui.dispatch('keydown', save); await tick();
  assert.equal(save.defaultPrevented, true); assert.equal(ui.run('notesDirty'), false); assert.deepEqual(requests[0].slice(0,2), ['/api/meetings/A/notes','PUT']);
  const search = keyEvent('f'); ui.dispatch('keydown', search); await tick();
  assert.equal(search.defaultPrevented, true); assert.equal(ui.run('view'), 'home'); assert.equal(ui.document.activeElement, ui.get('meeting-search'));
  const create = keyEvent('n'); ui.dispatch('keydown', create); await tick();
  assert.equal(create.defaultPrevented, true); assert.equal(ui.run('view'), 'setup'); assert.equal(ui.document.activeElement, ui.get('title'));
  assert.equal(requests.some(([url]) => url === '/api/record/start'), false);
});

test('shortcuts preserve standard editing, IME composition and disallow arbitrary desktop actions', async () => {
  let requests = 0; const ui = harness(() => { requests++; throw new Error('Unexpected request'); });
  for (const event of [keyEvent('a'), keyEvent('c'), keyEvent('v'), keyEvent('z'), keyEvent('n', { isComposing:true }), keyEvent('f', { keyCode:229 }), keyEvent('n', { ctrlKey:true }), keyEvent('s', { altKey:true }), keyEvent('n', { defaultPrevented:true })]) {
    const before = event.defaultPrevented; ui.dispatch('keydown', event); assert.equal(event.defaultPrevented, before);
  }
  assert.equal(await ui.window.MeetingArchiveDesktop.perform('https://example.com'), false);
  assert.equal(await ui.window.MeetingArchiveDesktop.perform({ action:'new' }), false); assert.equal(requests, 0);
});

test('desktop close refuses on save failure and never sends capture commands', async () => {
  const requests = [], ui = harness((url, options) => { requests.push(url); throw new Error('Disk unavailable'); });
  ui.load(meeting('A')); ui.get('notes').value = 'Must remain'; ui.get('notes').oninput();
  assert.equal(await ui.window.MeetingArchiveDesktop.prepareToClose(), false);
  assert.equal(ui.run('notesDirty'), true); assert.equal(ui.get('notes').value, 'Must remain');
  assert.match(ui.get('message').textContent, /window is still open/); assert.deepEqual(requests, ['/api/meetings/A/notes']);
});

test('desktop close waits for edits made during save and concurrent close calls share the same work', async () => {
  const first = deferred(), second = deferred(), writes = [];
  const ui = harness((url, options) => { assert.match(url, /\/notes$/); writes.push(JSON.parse(options.body).notes); return writes.length === 1 ? first.promise : second.promise; });
  ui.load(meeting('A')); ui.get('notes').value = 'First'; ui.get('notes').oninput();
  const closing = ui.window.MeetingArchiveDesktop.prepareToClose(); assert.equal(ui.window.MeetingArchiveDesktop.prepareToClose(), closing); await tick();
  ui.get('notes').value = 'Latest'; ui.get('notes').oninput(); first.resolve({}); await tick();
  assert.deepEqual(writes, ['First','Latest']); assert.equal(ui.run('notesDirty'), true);
  second.resolve({}); assert.equal(await closing, true); assert.equal(ui.run('notesDirty'), false);
});

test('concurrent manual/automatic saves serialize a newer notes revision instead of duplicating writes', async () => {
  const first = deferred(), second = deferred(), writes = [];
  const ui = harness((url, options) => { writes.push(JSON.parse(options.body).notes); return writes.length === 1 ? first.promise : second.promise; });
  ui.load(meeting('A')); ui.get('notes').value = 'First'; ui.get('notes').oninput(); const initial = ui.run('saveNotes()');
  ui.get('notes').value = 'Next'; ui.get('notes').oninput(); const manual = ui.run('saveNotes()'), automatic = ui.run('saveNotes()');
  first.resolve({}); await tick(); assert.deepEqual(writes, ['First','Next']);
  second.resolve({}); await Promise.all([initial, manual, automatic]); assert.equal(ui.run('notesDirty'), false);
});

test('native desktop actions and close do not interrupt an active IME composition', async () => {
  let requests = 0; const ui = harness(() => { requests++; throw new Error('Must not request while composing'); });
  ui.dispatch('compositionstart', {});
  assert.equal(await ui.window.MeetingArchiveDesktop.perform('new'), false);
  assert.equal(await ui.window.MeetingArchiveDesktop.prepareToClose(), false);
  const shortcut = keyEvent(','); ui.dispatch('keydown', shortcut); assert.equal(shortcut.defaultPrevented, false); assert.equal(requests, 0);
  ui.dispatch('compositionend', {}); assert.equal(await ui.window.MeetingArchiveDesktop.prepareToClose(), true);
});

test('a filtered empty library updates its empty-result explanation when the catalog changes', () => {
  const ui = harness(); ui.get('meeting-search').value = 'Missing'; ui.run('renderLibrary()');
  assert.equal(ui.get('library-list').textContent, '');
  ui.run(`meetingCatalog=${JSON.stringify([catalogMeeting('A')])}; renderLibrary();`);
  assert.match(ui.get('library-list').textContent, /No matching meetings/); assert.equal(ui.get('library-empty').hidden, true);
});

test('English interface preserves Chinese meeting notes, titles, project names', async () => {
  const writes = [], ui = harness((url, options) => { writes.push({ url, body:JSON.parse(options.body) }); return {}; });
  const data = meeting('A', '预算讨论：α=0.81，参会人张三。', '项目周会 · 研究甲'); data.projectId = 'P';
  ui.run("localProjects=[{id:'P',name:'边缘安全研究'}];"); ui.load(data);
  assert.equal(ui.get('heading').textContent, '项目周会 · 研究甲'); assert.equal(ui.get('notes').value, '预算讨论：α=0.81，参会人张三。');
  assert.equal(ui.get('project-quick').textContent, '边缘安全研究'); assert.equal(ui.get('state').textContent, 'Saved');
  ui.get('notes').value = '下一步：核对负号、小数点和中文姓名。'; ui.get('notes').oninput(); await ui.run('saveNotes()');
  assert.deepEqual(writes, [{ url:'/api/meetings/A/notes', body:{ notes:'下一步：核对负号、小数点和中文姓名。' } }]);
});

test('native shell activates only with its WK handler and exposes detached metadata without note or document contents', async () => {
  const browser = harness();
  assert.equal(browser.window.MeetingArchiveDesktop.enableNativeShell(), false);
  assert.equal(browser.document.body.classList.contains('native-shell'), false);
  const ui = harness(() => { throw new Error('Snapshot must not request or change permissions'); }, { native:true });
  ui.load(meeting('A', 'PRIVATE FULL NOTES', '讨论 · 项目甲'));
  ui.run(`meetingCatalog=${JSON.stringify([catalogMeeting('A')])}; localProjects=[{id:'P',name:'项目甲',meetingCount:1}]; artifactState={documents:[{content:'PRIVATE DOCUMENT'}],exports:[]};`);
  assert.equal(ui.window.MeetingArchiveDesktop.enableNativeShell(), true);
  assert.equal(ui.document.body.classList.contains('native-shell'), true);
  assert.ok(ui.nativeMessages.length > 0);
  const snapshot = ui.window.MeetingArchiveDesktop.snapshot();
  assert.equal(snapshot.version, 1); assert.equal(snapshot.nativeShell, true);
  assert.equal(snapshot.projects[0].name, '项目甲'); assert.equal(snapshot.meetings[0].id, 'A');
  assert.doesNotMatch(JSON.stringify(snapshot), /PRIVATE FULL NOTES|PRIVATE DOCUMENT/);
  snapshot.meetings[0].title = 'Injected'; snapshot.projects.splice(0);
  const again = ui.window.MeetingArchiveDesktop.snapshot();
  assert.equal(again.meetings[0].title, 'Meeting A'); assert.equal(again.projects[0].name, '项目甲');
  assert.equal(ui.get('notes').value, 'PRIVATE FULL NOTES');
});

test('native dispatch rejects unknown actions, unexpected payload keys and unsafe IDs without requests', async () => {
  let requests = 0; const ui = harness(() => { requests++; throw new Error('No request allowed'); });
  ui.run('connected=true;');
  const invalid = [
    ['https://example.com', {}], [{ action:'new' }, {}], ['library', { id:'A' }], ['settings-refresh', { screen:true }],
    ['meeting', {}], ['meeting', { id:'../A' }], ['meeting', { id:'A/stop' }], ['meeting', { id:'A', extra:true }],
    ['project', { id:'' }], ['stop', { id:'A?other=B' }], ['mic', { id:'A' }], ['mic', { id:'A', enabled:'false' }],
    ['pause', { id:'A', enabled:false }], ['save', []], ['search', null],
    ['settings-request-permission', {}], ['settings-request-permission', { permission:'accessibility' }],
    ['settings-open-permission', { permission:'screen', url:'https://example.com' }],
    ['settings-open-permission', { permission:['microphone'] }]
  ];
  for (const [action, payload] of invalid) assert.equal(await ui.window.MeetingArchiveDesktop.dispatch(action, payload), false, JSON.stringify([action, payload]));
  assert.equal(requests, 0);
});

test('native meeting navigation serializes behind the original notes save without changing its owner', async () => {
  const saved = deferred(), loadedB = deferred(), loadedC = deferred(), requests = [];
  const ui = harness((url, options) => {
    requests.push([url, options.method || 'GET', options.body]);
    if (url === '/api/meetings/A/notes') return saved.promise;
    if (url === '/api/meetings/B') return loadedB.promise;
    if (url === '/api/meetings/C') return loadedC.promise;
    throw new Error(url);
  }, { native:true });
  ui.run('connected=true;'); ui.load(meeting('A')); ui.get('notes').value = 'Original owner A'; ui.get('notes').oninput();
  const openingB = ui.window.MeetingArchiveDesktop.dispatch('meeting', { id:'B' });
  const openingC = ui.window.MeetingArchiveDesktop.dispatch('meeting', { id:'C' });
  await tick();
  assert.deepEqual(requests, [['/api/meetings/A/notes','PUT',JSON.stringify({ notes:'Original owner A' })]]);
  assert.equal(ui.run('selected'), 'A');
  saved.resolve({}); await tick();
  assert.equal(requests.filter(([url]) => url === '/api/meetings/C').length, 0);
  loadedB.resolve(meeting('B')); assert.equal(await openingB, true); await tick();
  assert.equal(ui.run('selected'), 'B');
  loadedC.resolve(meeting('C')); assert.equal(await openingC, true);
  assert.equal(ui.run('selected'), 'C'); assert.equal(ui.get('notes').value, 'Notes C');
});

test('a failed native navigation preserves unsaved notes and does not poison the next command', async () => {
  let saves = 0; const requests = [];
  const ui = harness((url, options) => {
    requests.push(url);
    if (url.endsWith('/notes')) { assert.equal(JSON.parse(options.body).notes, 'Recoverable A'); if (++saves === 1) throw new Error('Disk temporarily unavailable'); return {}; }
    if (url === '/api/meetings/C') return meeting('C');
    throw new Error(url);
  });
  ui.run('connected=true;'); ui.load(meeting('A')); ui.get('notes').value = 'Recoverable A'; ui.get('notes').oninput();
  assert.equal(await ui.window.MeetingArchiveDesktop.dispatch('meeting', { id:'B' }), false);
  assert.equal(ui.run('selected'), 'A'); assert.equal(ui.run('notesDirty'), true); assert.equal(ui.get('notes').value, 'Recoverable A');
  assert.equal(requests.includes('/api/meetings/B'), false);
  assert.equal(await ui.window.MeetingArchiveDesktop.dispatch('meeting', { id:'C' }), true);
  assert.equal(ui.run('selected'), 'C'); assert.equal(saves, 2);
});

test('native queued navigation rechecks IME composition and quit locking before execution', async () => {
  for (const block of ['composition','inert']) {
    const saved = deferred(), requests = [];
    const ui = harness(url => { requests.push(url); if (url === '/api/meetings/A/notes') return saved.promise; throw new Error(url); });
    ui.run('connected=true;'); ui.load(meeting('A')); ui.get('notes').value = 'Saved first'; ui.get('notes').oninput();
    const saving = ui.window.MeetingArchiveDesktop.dispatch('save');
    const navigating = ui.window.MeetingArchiveDesktop.dispatch('meeting', { id:'B' });
    await tick();
    if (block === 'composition') ui.dispatch('compositionstart', {}); else ui.document.body.inert = true;
    saved.resolve({}); assert.equal(await saving, true); assert.equal(await navigating, false);
    assert.equal(ui.run('selected'), 'A'); assert.deepEqual(requests, ['/api/meetings/A/notes']);
  }
});

test('native keyboard save uses the same queue as sidebar navigation', async () => {
  const loaded = deferred(), ui = harness(url => { if (url === '/api/meetings/B') return loaded.promise; throw new Error(url); }, { native:true });
  ui.run('connected=true;'); ui.load(meeting('A')); ui.window.MeetingArchiveDesktop.enableNativeShell();
  const navigation = ui.window.MeetingArchiveDesktop.dispatch('meeting', { id:'B' }); await tick();
  let settled = false;
  const saving = ui.window.MeetingArchiveDesktop.perform('save').then(value => { settled = true; return value; });
  await tick(); assert.equal(settled, false);
  loaded.resolve(meeting('B')); assert.equal(await navigation, true); assert.equal(await saving, true);
  assert.equal(ui.run('selected'), 'B'); assert.equal(ui.get('notes').value, 'Notes B');
});

test('native close rechecks composition that begins while queued work is finishing', async () => {
  const saved = deferred(), ui = harness(url => { if (url === '/api/meetings/A/notes') return saved.promise; throw new Error(url); });
  ui.run('connected=true;'); ui.load(meeting('A')); ui.get('notes').value = 'First revision'; ui.get('notes').oninput();
  const saving = ui.window.MeetingArchiveDesktop.dispatch('save'); await tick();
  const closing = ui.window.MeetingArchiveDesktop.prepareToClose(); await tick();
  ui.dispatch('compositionstart', {}); saved.resolve({});
  assert.equal(await saving, true); assert.equal(await closing, false);
  assert.match(ui.get('message').textContent, /text input/);
  ui.dispatch('compositionend', {}); assert.equal(await ui.window.MeetingArchiveDesktop.prepareToClose(), true);
});

test('native settings refresh is read-only and leaves the meeting draft and selection intact', async () => {
  const requests = [], ui = harness((url, options) => {
    requests.push([url, options.method || 'GET']);
    if (url === '/api/status') return statusFixture;
    if (url === '/api/permissions') return { screenRecording:'not-granted', microphone:'not-determined' };
    throw new Error(url);
  }, { native:true });
  ui.run('connected=true;'); ui.load(meeting('A')); ui.get('notes').value = 'Still drafting'; ui.get('notes').oninput();
  assert.equal(await ui.window.MeetingArchiveDesktop.dispatch('settings-refresh'), true);
  assert.deepEqual(requests, [['/api/status','GET'], ['/api/permissions','GET']]);
  assert.equal(ui.run('selected'), 'A'); assert.equal(ui.run('notesDirty'), true); assert.equal(ui.get('notes').value, 'Still drafting');
  assert.equal(ui.get('settings-dialog').open, false);
  const snapshot = ui.window.MeetingArchiveDesktop.snapshot();
  assert.equal(snapshot.archivePath, statusFixture.archivePath); assert.equal(snapshot.settings.checking, false);
});

test('native Settings requests only its explicit permission independently of capture selection', async () => {
  for (const permission of ['screen','microphone']) {
    const requests = [], ui = harness((url, options) => {
      requests.push([url, options.method || 'GET', options.body && JSON.parse(options.body)]);
      if (url === '/api/permissions') return { screenRecording:'not-granted', microphone:'not-determined' };
      if (url === '/api/permissions/request') return { screenRecording:permission === 'screen' ? 'granted' : 'not-granted', microphone:permission === 'microphone' ? 'granted' : 'not-determined' };
      throw new Error(url);
    }, { native:true });
    ui.run('connected=true;'); ui.load(meeting('A'));
    ui.get('notes').value = 'Unfinished draft'; ui.get('notes').oninput();
    assert.equal(ui.get('mic').checked, false);
    assert.equal(await ui.window.MeetingArchiveDesktop.dispatch('settings-request-permission', { permission }), true);
    assert.deepEqual(requests, [
      ['/api/permissions','GET',undefined],
      ['/api/permissions/request','POST',{ screen:permission === 'screen', microphone:permission === 'microphone' }]
    ]);
    assert.equal(ui.get('mic').checked, false); assert.equal(ui.run('selected'), 'A');
    assert.equal(ui.get('notes').value, 'Unfinished draft'); assert.equal(ui.run('notesDirty'), true);
    assert.equal(ui.window.MeetingArchiveDesktop.snapshot().settings.checking, false);
  }
});

test('native Settings blocks duplicate actions and refresh while a permission page is opening', async () => {
  const opened = deferred(), requests = [], ui = harness((url, options) => {
    requests.push([url, options.method || 'GET', options.body && JSON.parse(options.body)]);
    if (url === '/api/permissions/settings') return opened.promise;
    if (url === '/api/permissions') return { screenRecording:'not-granted', microphone:'denied' };
    throw new Error(url);
  }, { native:true });
  ui.run('connected=true;'); ui.window.MeetingArchiveDesktop.enableNativeShell();
  const opening = ui.window.MeetingArchiveDesktop.dispatch('settings-open-permission', { permission:'microphone' });
  assert.equal(await ui.window.MeetingArchiveDesktop.dispatch('settings-open-permission', { permission:'microphone' }), false);
  await tick();
  assert.equal(ui.window.MeetingArchiveDesktop.snapshot().settings.checking, true);
  assert.equal(ui.get('settings-permission-screen-request').disabled, true);
  assert.equal(ui.get('settings-permission-microphone-settings').disabled, true);
  assert.equal(await ui.window.MeetingArchiveDesktop.dispatch('settings-request-permission', { permission:'screen' }), false);
  assert.equal(await ui.window.MeetingArchiveDesktop.dispatch('settings-refresh'), false);
  assert.deepEqual(requests, [['/api/permissions/settings','POST',{ permission:'microphone' }]]);
  opened.resolve({ opened:true }); assert.equal(await opening, true);
  assert.deepEqual(requests[1], ['/api/permissions','GET',undefined]);
  assert.equal(ui.window.MeetingArchiveDesktop.snapshot().settings.checking, false);
  assert.equal(ui.get('settings-permission-microphone-request').disabled, true);
  assert.equal(ui.get('settings-permission-microphone-settings').disabled, false);
});

test('permission command failures appear in native Settings and a retry clears them', async () => {
  let fail = true;
  const ui = harness(url => {
    if (url === '/api/permissions/settings') { if (fail) throw new Error('macOS could not open the privacy page'); return { opened:true }; }
    if (url === '/api/permissions') return { screenRecording:'granted', microphone:'not-determined' };
    throw new Error(url);
  });
  ui.run('connected=true;');
  assert.equal(await ui.window.MeetingArchiveDesktop.dispatch('settings-open-permission', { permission:'screen' }), false);
  assert.match(ui.window.MeetingArchiveDesktop.snapshot().settings.error, /Could not open System Settings: macOS could not open/);
  assert.equal(ui.window.MeetingArchiveDesktop.snapshot().settings.checking, false);
  fail = false;
  assert.equal(await ui.window.MeetingArchiveDesktop.dispatch('settings-open-permission', { permission:'screen' }), true);
  assert.equal(ui.window.MeetingArchiveDesktop.snapshot().settings.error, null);
  assert.equal(ui.window.MeetingArchiveDesktop.snapshot().settings.permissions.screenCapture, 'granted');
});

test('browser Settings provides explicit mic access and checks permission without prompting on return', async () => {
  const requests = [], ui = harness((url, options) => {
    requests.push([url, options.method || 'GET', options.body && JSON.parse(options.body)]);
    if (url === '/api/permissions') return { screenRecording:'not-granted', microphone:'not-determined' };
    if (url === '/api/permissions/request') return { screenRecording:'not-granted', microphone:'granted' };
    throw new Error(url);
  });
  ui.run('connected=true;'); ui.get('settings-dialog').showModal();
  await ui.get('settings-permission-microphone-request').click();
  assert.deepEqual(requests.at(-1), ['/api/permissions/request','POST',{ screen:false, microphone:true }]);
  assert.equal(ui.get('mic').checked, false);
  assert.equal(ui.get('settings-permission-microphone-request').disabled, true);
  ui.dispatch('focus', {}); await tick();
  assert.deepEqual(requests.at(-1), ['/api/permissions','GET',undefined]);
  assert.equal(requests.filter(([url]) => url === '/api/permissions/request').length, 1);
});

function liveRecording(id, status = 'recording', microphone = true) {
  const value = meeting(id).manifest;
  return { ...value, status, selection:{ ...value.selection, microphone }, capture:{ micAuthorized:microphone, micEnabled:microphone } };
}

test('native capture commands reject stale IDs, wrong states and unauthorized microphone without mutations', async () => {
  for (const [action, payload, active] of [
    ['stop', { id:'A' }, [liveRecording('B')]],
    ['pause', { id:'A' }, [liveRecording('A','paused')]],
    ['resume', { id:'A' }, [liveRecording('A','recording')]],
    ['stop', { id:'A' }, [liveRecording('A','finalizing')]],
    ['mic', { id:'A', enabled:true }, [liveRecording('A','recording',false)]]
  ]) {
    const requests = [], ui = harness((url, options) => {
      requests.push([url, options.method || 'GET']);
      if (url === '/api/status') return { ...statusFixture, active };
      if (url.startsWith('/api/meetings/')) return { ...meeting('A'), manifest:active[0] };
      throw new Error(url);
    });
    ui.run('connected=true;'); ui.load({ ...meeting('A'), manifest:liveRecording('A') });
    assert.equal(await ui.window.MeetingArchiveDesktop.dispatch(action, payload), false, `${action}: ${active[0].id}/${active[0].status}`);
    assert.equal(requests.some(([, method]) => method !== 'GET'), false);
  }
});

test('native recording commands keep their explicit target when another meeting is selected', async () => {
  for (const [action, payload] of [['pause',{ id:'A' }], ['mic',{ id:'A', enabled:false }]]) {
    const requests = [], active = liveRecording('A');
    const ui = harness((url, options) => {
      requests.push([url, options.method || 'GET', options.body]);
      if (url === '/api/status') return { ...statusFixture, active:[active] };
      if (url === '/api/meetings') return [catalogMeeting('A'),catalogMeeting('B')];
      if (url === '/api/projects') return [];
      if (url === '/api/meetings/B') return meeting('B');
      if (url === '/api/meetings/A') return { ...meeting('A'), manifest:active };
      if (url === `/api/meetings/A/${action}` && options.method === 'POST') return {};
      throw new Error(url);
    });
    ui.run('connected=true;'); ui.load(meeting('B'));
    assert.equal(await ui.window.MeetingArchiveDesktop.dispatch(action, payload), true);
    const mutations = requests.filter(([, method]) => method !== 'GET');
    assert.equal(mutations.length, 1); assert.equal(mutations[0][0], `/api/meetings/A/${action}`);
    if (action === 'mic') assert.deepEqual(JSON.parse(mutations[0][2]), { enabled:false });
    assert.equal(ui.run('selected'), 'B');
  }
});

test('native microphone shortcut targets the active recording while an older meeting is open', async () => {
  const requests = [], active = liveRecording('A');
  const ui = harness((url, options) => {
    requests.push([url, options.method || 'GET', options.body]);
    if (url === '/api/status') return { ...statusFixture, active:[active] };
    if (url === '/api/meetings') return [catalogMeeting('A'),catalogMeeting('B')];
    if (url === '/api/projects') return [];
    if (url === '/api/meetings/B') return meeting('B');
    if (url === '/api/meetings/A/mic' && options.method === 'POST') return {};
    throw new Error(url);
  }, { native:true });
  ui.run(`connected=true; desktopStatus=${JSON.stringify({ ...statusFixture, active:[active] })};`);
  ui.load(meeting('B')); ui.window.MeetingArchiveDesktop.enableNativeShell();
  assert.equal(ui.get('mic-toggle').hidden, true);
  const shortcut = keyEvent('m', { metaKey:false, altKey:true, shiftKey:true }); ui.dispatch('keydown', shortcut); await tick();
  assert.equal(shortcut.defaultPrevented, true);
  const mutations = requests.filter(([, method]) => method !== 'GET');
  assert.deepEqual(mutations, [['/api/meetings/A/mic','POST',JSON.stringify({ enabled:false })]]);
  assert.equal(requests[0][0], '/api/status'); assert.equal(ui.run('selected'), 'B');
});

// Stop, Pause and the microphone must work whatever else the window is doing:
// typing with an input method, a quit or close lock, or a slow navigation or
// permission request ahead of them. Only the keyboard shortcut waits for a
// composition to finish.
function recordingControlHarness(blockers = {}) {
  const requests = [], active = liveRecording('A');
  const ui = harness((url, options) => {
    requests.push([url, options.method || 'GET']);
    if (blockers[url]) return blockers[url].promise;
    if (url === '/api/status') return { ...statusFixture, active:[active] };
    if (url === '/api/meetings') return [catalogMeeting('A'), catalogMeeting('B'), catalogMeeting('C')];
    if (url === '/api/projects') return [];
    if (url === '/api/meetings/A') return { ...meeting('A'), manifest:active };
    if (url === '/api/meetings/B') return meeting('B');
    if (url === '/api/permissions') return { screenRecording:'not-granted', microphone:'granted' };
    if (/^\/api\/meetings\/A\/(stop|pause|resume|mic)$/.test(url) && options.method === 'POST') return {};
    throw new Error(url);
  }, { native:true });
  ui.run(`connected=true; desktopStatus=${JSON.stringify({ ...statusFixture, active:[active] })};`);
  ui.load(meeting('B')); ui.window.MeetingArchiveDesktop.enableNativeShell();
  const mutations = () => requests.filter(([, method]) => method === 'POST').map(([url]) => url);
  return { ui, requests, mutations };
}

test('native recording commands work during an input-method composition, and the shortcut does not', async () => {
  const { ui, mutations } = recordingControlHarness();
  ui.dispatch('compositionstart', {});
  const shortcut = keyEvent('m', { metaKey:false, altKey:true, shiftKey:true }); ui.dispatch('keydown', shortcut); await tick();
  assert.equal(shortcut.defaultPrevented, false); assert.deepEqual(mutations(), [], 'the shortcut must not fire into a composition');
  for (const [action, payload] of [['mic', { id:'A', enabled:false }], ['pause', { id:'A' }], ['stop', { id:'A' }]]) {
    assert.equal(await ui.window.MeetingArchiveDesktop.dispatch(action, payload), true, action);
  }
  assert.deepEqual(mutations(), ['/api/meetings/A/mic', '/api/meetings/A/pause', '/api/meetings/A/stop']);
});

test('native recording commands work while the window is locked for quit or close', async () => {
  const { ui, mutations } = recordingControlHarness();
  ui.document.body.inert = true;
  assert.equal(await ui.window.MeetingArchiveDesktop.dispatch('stop', { id:'A' }), true);
  ui.document.body.inert = false; ui.run('closeTask = new Promise(() => {});');
  assert.equal(await ui.window.MeetingArchiveDesktop.dispatch('mic', { id:'A', enabled:false }), true);
  assert.deepEqual(mutations(), ['/api/meetings/A/stop', '/api/meetings/A/mic']);
});

test('native Stop does not wait behind a meeting load or a permission request', async () => {
  for (const blocked of ['/api/meetings/C', '/api/permissions/request']) {
    const pending = deferred(), { ui, mutations } = recordingControlHarness({ [blocked]:pending });
    const waiting = blocked === '/api/meetings/C' ? ui.window.MeetingArchiveDesktop.dispatch('meeting', { id:'C' })
      : ui.window.MeetingArchiveDesktop.dispatch('settings-request-permission', { permission:'screen' });
    await tick();
    assert.equal(await ui.window.MeetingArchiveDesktop.dispatch('stop', { id:'A' }), true, blocked);
    assert.deepEqual(mutations().filter(url => url.endsWith('/stop')), ['/api/meetings/A/stop'], `${blocked} must not delay Stop`);
    pending.resolve(blocked === '/api/meetings/C' ? meeting('C') : { screenRecording:'granted', microphone:'granted' }); await waiting;
  }
});

test('failed native project navigation retains the prior form and saves only to its original project', async () => {
  const writes = [], ui = harness((url, options) => {
    if (url === '/api/projects/A' && options.method === 'PUT') { const body = JSON.parse(options.body); writes.push({ url, body }); return { id:'A', ...body }; }
    if (url === '/api/projects/A') return { project:{ id:'A', name:'Project A', description:'Original A' }, meetings:[], durationSeconds:0 };
    if (url === '/api/projects/B') throw new Error('Project B unavailable');
    if (url === '/api/status') return statusFixture;
    if (url === '/api/projects') return [{ id:'A', name:'Project A', meetingCount:0 }];
    if (url === '/api/meetings') return [];
    throw new Error(url);
  });
  ui.run('connected=true;');
  assert.equal(await ui.window.MeetingArchiveDesktop.dispatch('project', { id:'A' }), true);
  ui.get('project-name').value = 'Edited project A'; ui.get('project-description').value = 'Unsaved draft for A';
  assert.equal(await ui.window.MeetingArchiveDesktop.dispatch('project', { id:'B' }), false);
  assert.equal(ui.run('projectViewId'), 'A'); assert.equal(ui.run('view'), 'project');
  assert.equal(ui.get('heading').textContent, 'Project A'); assert.equal(ui.get('project-name').value, 'Edited project A');
  assert.equal(ui.get('project-description').value, 'Unsaved draft for A');
  ui.get('project-form').onsubmit({ preventDefault() {} }); await tick();
  assert.deepEqual(writes, [{ url:'/api/projects/A', body:{ name:'Edited project A', description:'Unsaved draft for A' } }]);
});

test('late project response cannot replace a newer meeting navigation', async () => {
  const loaded = deferred(), ui = harness(url => {
    if (url === '/api/projects/P') return loaded.promise;
    if (url === '/api/meetings/B') return meeting('B');
    throw new Error(url);
  });
  ui.load(meeting('A')); const opening = ui.run("openProject('P')"); await tick();
  await ui.run("openMeeting('B')");
  loaded.resolve({ project:{ id:'P', name:'Late project P', description:'' }, meetings:[], durationSeconds:0 }); await opening;
  assert.equal(ui.run('view'), 'meeting'); assert.equal(ui.run('selected'), 'B');
  assert.equal(ui.get('heading').textContent, 'B'); assert.equal(ui.get('notes').value, 'Notes B');
});

test('native library and search navigation leave focus ownership with the native toolbar', async () => {
  for (const action of ['library','search']) {
    const ui = harness(url => {
      if (url === '/api/status') return statusFixture;
      if (url === '/api/meetings') return [catalogMeeting('A')];
      if (url === '/api/projects') return [];
      throw new Error(url);
    }, { native:true });
    ui.run('connected=true;'); ui.load(meeting('A')); ui.window.MeetingArchiveDesktop.enableNativeShell();
    ui.document.body.focus();
    const focused = [];
    for (const id of ['heading','meeting-search']) {
      const element = ui.get(id), originalFocus = element.focus.bind(element);
      element.focus = () => { focused.push(id); originalFocus(); };
    }
    assert.equal(await ui.window.MeetingArchiveDesktop.dispatch(action), true);
    assert.equal(ui.run('view'), 'home'); assert.equal(ui.run('selected'), null);
    assert.deepEqual(focused, [], `${action} must not focus controls inside the hidden Web library`);
    assert.equal(ui.document.activeElement, ui.document.body);
  }
});

test('recording setup explains the missing microphone and keeps multiple inputs an explicit choice', async () => {
  const microphones = [{ id:'builtin', name:'MacBook Microphone' }, { id:'headset', name:'Headset Microphone' }];
  const ui = harness(url => {
    if (url === '/api/permissions') return { screenRecording:'granted', microphone:'granted' };
    if (url === '/api/sources') return { windows:[{ id:7, app:'Meeting', title:'Call' }], microphones };
    throw new Error(url);
  });
  await ui.get('sources').click();
  assert.equal(ui.get('mic-device').value, '', 'Do not select an arbitrary microphone when several are available');
  ui.run("previewID='preview'; $('confirmed').checked=true; $('mic').checked=true; setStart();");
  assert.equal(ui.get('start').disabled, true);
  assert.match(ui.get('start-status').textContent, /Choose a microphone/);
  ui.get('mic-device').value = 'headset'; ui.get('mic-device').onchange();
  assert.equal(ui.get('start').disabled, false); assert.equal(ui.get('start-status').textContent, 'Ready to record.');
  ui.get('mic-device').value = ''; ui.get('mic-device').onchange();
  assert.equal(ui.get('start').disabled, true);
  ui.get('mic').checked = false; await ui.get('mic').onchange();
  assert.equal(ui.get('start').disabled, false, 'A disabled microphone does not require a selected device');
});

test('recording setup updates its next step for permission checks, preview resets and confirmation', () => {
  const ui = harness();
  ui.run('setStart()'); assert.match(ui.get('start-status').textContent, /Check recording permissions/);
  ui.run("permissionState={screenRecording:'not-granted',microphone:'granted'}; setStart();");
  assert.equal(ui.get('start').disabled, true); assert.match(ui.get('start-status').textContent, /Allow Screen/);
  ui.run("permissionState.screenRecording='granted'; setStart();");
  assert.match(ui.get('start-status').textContent, /Choose a window/);
  ui.get('window').value = '7'; ui.run('setStart()'); assert.match(ui.get('start-status').textContent, /Preview the selected window/);
  ui.run("previewID='preview'; setStart();"); assert.match(ui.get('start-status').textContent, /Confirm that the preview/);
  ui.get('confirmed').checked = true; ui.get('confirmed').onchange();
  assert.equal(ui.get('start').disabled, false);
  ui.run('permissionTask=Promise.resolve(); setStart();');
  assert.equal(ui.get('start').disabled, true); assert.match(ui.get('start-status').textContent, /Checking permissions/);
  ui.run('permissionTask=null; resetPreview();');
  assert.equal(ui.get('start').disabled, true); assert.match(ui.get('start-status').textContent, /Preview the selected window/);
  assert.equal(ui.get('confirmed').checked, false);
});

test('changing window to entire display resets consent and discards a late window preview with the same ID', async () => {
  const pending = deferred(), requests = [], ui = harness((url, options) => {
    if (url === '/api/permissions') return { screenRecording:'granted', microphone:'granted' };
    if (url === '/api/sources') return { windows:[{ id:7, app:'Meeting', title:'Call' }], displays:[{ id:7, name:'Test display', widthPixels:1920, heightPixels:1080 }], microphones:[] };
    if (url === '/api/preview') { requests.push(JSON.parse(options.body)); return requests.length === 1 ? pending.promise : { previewID:'display-preview', jpeg:'fixture' }; }
    throw new Error(url);
  });
  ui.run("view='setup';"); await ui.get('sources').click();
  ui.get('window').value = '7'; const windowPreview = ui.get('preview').click();
  await tick(); assert.equal(requests[0].target.kind, 'window');
  ui.get('capture-kind').value = 'display'; ui.get('capture-kind').onchange();
  assert.equal(ui.get('window').value, ''); assert.equal(ui.get('confirmed').checked, false);
  assert.equal(ui.get('confirmed').disabled, true); assert.equal(ui.get('start').disabled, true);
  assert.match(ui.get('confirmed-label').textContent, /entire display.*notifications/);
  ui.get('window').value = '7'; pending.resolve({ previewID:'window-preview', jpeg:'old' }); await windowPreview;
  assert.equal(ui.run('previewID'), null); assert.equal(ui.get('preview-image').hidden, true);
  await ui.get('preview').click(); assert.equal(requests[1].target.kind, 'display');
  assert.equal(ui.get('confirmed').disabled, false); assert.equal(ui.get('start').disabled, true);
  ui.get('confirmed').checked = true; ui.get('confirmed').onchange();
  assert.equal(ui.get('start').disabled, false);
  ui.get('capture-kind').value = 'window'; ui.get('capture-kind').onchange();
  assert.equal(ui.run('previewID'), null); assert.equal(ui.get('confirmed').disabled, true);
});

test('a video-only display archive labels its source and never claims audio is recording or playing', () => {
  const ui = harness(), value = meeting('display');
  value.manifest.selection = { target:{ kind:'display', id:7 }, display:{ id:7, name:'Test display' }, microphone:false, systemAudio:false };
  value.manifest.status = 'recording'; value.manifest.capture = { videoAvailable:false, micEnabled:false };
  ui.load(value);
  ui.run('desktopStatus={active:[current.manifest]};');
  assert.match(ui.get('target').textContent, /Entire display.*Test display/);
  assert.match(ui.get('capture-warning').textContent, /No audio source is recording/);
  assert.match(ui.window.MeetingArchiveDesktop.snapshot().activeRecording.warning, /No audio source is recording/);
  assert.match(ui.get('video-gap').textContent, /No audio was saved/);
  assert.doesNotMatch(ui.get('write-health').textContent, /audio continues/i);
});

function savedMeeting({ duration = 4546, video = [[0, 267]], microphone = [[0, 4546]], system = [[0, 4546]], gaps = [] } = {}) {
  const value = meeting('coverage'); value.manifest.durationSeconds = duration; value.manifest.timeline.originPTS.seconds = 100;
  value.manifest.selection = { window:{ app:'zoom.us', title:'Zoom Meeting' }, microphone:true, systemAudio:true };
  const span = kind => ([start, end], index) => ({ kind, file:`${kind}-${index}`, startPTS:{ seconds:100 + start }, endPTS:{ seconds:100 + end } });
  value.manifest.segments = [...video.map(span('video')), ...microphone.map(span('microphone')), ...system.map(span('system'))];
  // The service's meeting timeline for these segments (server/archive-timeline.js).
  value.manifest.recordedSpans = { video, microphone, system };
  value.manifest.gaps = gaps;
  return value;
}

test('an export made before media was recovered says it is out of date', () => {
  const ui = harness(); ui.load(meeting('saved'));
  const job = { id:'job-1', status:'ready', createdAt:'2026-10-04T12:00:00Z', outOfDate:true, files:[{ path:'exports/job-1/recording.mp4' }] };
  ui.run(`artifactState = { entries:[{ path:'exports/job-1/recording.mp4' }], exports:[] }; renderExports(${JSON.stringify([job])})`);
  assert.equal(ui.get('export-state').textContent, 'Saved · Out of date: media was recovered after this export. Export again to include it.');
  assert.match(ui.get('export-files').textContent, /Picture and combined audio \(MP4\) · .* · out of date/);
});

test('a saved meeting summarizes picture and audio coverage and names low coverage instead of a generic banner', () => {
  const ui = harness(); ui.load(savedMeeting({ video:[[0, 200], [150, 267]] }));
  assert.equal(ui.get('coverage').hidden, false);
  assert.equal(ui.get('coverage').textContent, 'Picture 4:27 of 75:46 · Microphone 75:46 · System audio 75:46');
  assert.equal(ui.get('capture-warning').hidden, false);
  assert.match(ui.get('capture-warning').textContent, /Picture was recorded for 4:27 of 75:46 \(6%\)/);
  assert.doesNotMatch(ui.get('capture-warning').textContent, /Recording gaps detected/);
});

test('audio coverage below 95% is named; brief gaps under one second do not raise the banner', () => {
  const low = harness(); low.load(savedMeeting({ video:[[0, 4546]], microphone:[[0, 1000], [2000, 4546]] }));
  assert.match(low.get('capture-warning').textContent, /Microphone was recorded for 59:06 of 75:46 \(78%\)/);
  assert.doesNotMatch(low.get('capture-warning').textContent, /Picture was recorded/);
  const brief = harness();
  brief.load(savedMeeting({ video:[[0, 2000], [2000.4, 4546]], gaps:[{ event:'gap', source:'video', reason:'frame-unavailable', pts:{ seconds:2100 } },
    { event:'frame-state', usable:false, pts:{ seconds:2100 } }, { event:'gap-end', source:'video', pts:{ seconds:2100.4 } }] }));
  assert.equal(brief.get('capture-warning').hidden, true, 'a 0.4 s picture gap is not a recording problem');
  assert.equal(brief.get('coverage').textContent, 'Picture 75:46 of 75:46 · Microphone 75:46 · System audio 75:46');
  const longer = harness(); longer.load(savedMeeting({ video:[[0, 2000], [2030, 4546]] }));
  assert.equal(longer.get('capture-warning').hidden, false, 'a 30 s gap above 95% coverage still shows the gaps banner');
  assert.match(longer.get('capture-warning').textContent, /Recording gaps detected/);
});

test('audio coverage counts the spans of the meeting timeline, not the first and last time of a segment', () => {
  const ui = harness(), value = savedMeeting({ duration:600, video:[[0, 600]], microphone:[[0, 600]], system:[[0, 600]] });
  // The microphone segment lost 60 s inside it.
  value.manifest.recordedSpans.microphone = [[0, 200], [260, 600]];
  ui.load(value);
  assert.equal(ui.get('coverage').textContent, 'Picture 10:00 of 10:00 · Microphone 9:00 · System audio 10:00');
  assert.match(ui.get('capture-warning').textContent, /Microphone was recorded for 9:00 of 10:00 \(90%\)/);
});

test('coverage is not shown while recording', () => {
  const ui = harness(), value = savedMeeting(); value.manifest.status = 'recording'; value.manifest.capture = { videoAvailable:true };
  ui.load(value);
  assert.equal(ui.get('coverage').hidden, true);
});

// The picture a viewer sees: the video element that is neither hidden nor
// marked aria-hidden. Which of the two elements it is does not matter.
function shownVideo(ui) {
  const shown = ['video','video-next'].map(id => ui.get(id)).filter(v => !v.hidden && v.getAttribute('aria-hidden') !== 'true');
  assert(shown.length <= 1, 'at most one picture is shown'); return shown[0] || null;
}
async function playTo(ui, seconds) {
  while (ui.get('meeting-audio').currentTime + .1 < seconds) { ui.advance(100); await ui.run('updateSessionPlayback()'); }
}
function deferLoad(element) { let loads = 0; element.load = () => { loads++; }; return () => loads; }
function finishLoad(element) { element.readyState = 4; element.onloadedmetadata(); element.onloadeddata?.(); }
function sessionPlaybackMeeting(ui, { videoRanges = [[0, 2], [2, 4], [10, 12]], duration = 50.856 } = {}) {
  const value = meeting('session'); value.manifest.durationSeconds = duration; value.manifest.timeline.originPTS.seconds = 100;
  value.manifest.segments = [
    { kind:'system', file:'system.wav', sampleRate:1000, startPTS:{ seconds:100 }, endPTS:{ seconds:100 + duration } },
    ...videoRanges.map(([start, end], index) => ({ kind:'video', file:`video-${index}.mp4`, startPTS:{ seconds:100 + start }, endPTS:{ seconds:100 + end } }))
  ];
  ui.get('video').duration = 2; ui.load(value); return value;
}
const fullSessionAudio = [{ pts:{ seconds:100 }, frames:50856, frameOffset:0 }];

// Counts assignments to an element's currentTime, the way a seek is issued.
function countSeeks(element) {
  let value = element.currentTime; const seeks = [];
  Object.defineProperty(element, 'currentTime', { get:() => value, set:next => { seeks.push(next); value = next; }, configurable:true });
  element.advanceTime = step => { value += step; };
  return seeks;
}
async function playingOneClip(ui) {
  sessionPlaybackMeeting(ui, { videoRanges:[[0, 30]] }); ui.get('video').duration = 30;
  await ui.get('play-session').click(); ui.advance(150); await ui.run('updateSessionPlayback()');
  return ui.get('video');
}

test('a picture that is still seeking or buffering is never sought again', async () => {
  const ui = harness(() => fullSessionAudio), video = await playingOneClip(ui), seeks = countSeeks(video);
  // A slow start: the picture is far behind and its seek has not finished.
  ui.advance(2000); video.currentTime = 0; seeks.length = 0; await ui.run('updateSessionPlayback()');
  assert.equal(seeks.length, 1, 'a large offset is corrected by one seek');
  video.seeking = true;
  for (let i = 0; i < 10; i++) { ui.advance(150); await ui.run('updateSessionPlayback()'); }
  assert.equal(seeks.length, 1, 'no new seek while one is pending');
  video.seeking = false; video.readyState = 2;
  for (let i = 0; i < 5; i++) { ui.advance(150); await ui.run('updateSessionPlayback()'); }
  assert.equal(seeks.length, 1, 'no seek while the picture has too little data to play');
});

test('small picture drift is steered with the playback rate, large drift with one seek', async () => {
  const ui = harness(() => fullSessionAudio), video = await playingOneClip(ui), seeks = countSeeks(video);
  const audio = ui.get('meeting-audio');
  video.currentTime = audio.currentTime - .2; seeks.length = 0;
  await ui.run('updateSessionPlayback()');
  assert.equal(seeks.length, 0, 'a 0.2 s lag is not a seek');
  assert.ok(video.playbackRate > 1, 'a lagging picture speeds up');
  for (let i = 0; i < 40; i++) { ui.advance(150); await ui.run('updateSessionPlayback()'); }
  assert.ok(Math.abs(video.currentTime - audio.currentTime) < .05, 'the picture converges on the audio clock');
  assert.equal(video.playbackRate, 1); assert.equal(seeks.length, 0);
  video.currentTime = audio.currentTime - .06; await ui.run('updateSessionPlayback()');
  assert.equal(video.playbackRate, 1, 'an offset under 0.1 s leaves the rate alone');
  video.currentTime = audio.currentTime + .2; seeks.length = 0; await ui.run('updateSessionPlayback()');
  assert.ok(video.playbackRate < 1, 'a leading picture slows down');
  video.currentTime = audio.currentTime + 3; seeks.length = 0; await ui.run('updateSessionPlayback()');
  assert.equal(seeks.length, 1); assert.equal(video.playbackRate, 1);
  ui.run('pauseRawPlayback()'); assert.equal(video.playbackRate, 1);
});

test('while the audio waits for data the picture pauses, and both resume together', async () => {
  const ui = harness(() => fullSessionAudio), video = await playingOneClip(ui), audio = ui.get('meeting-audio');
  const seeks = countSeeks(video);
  audio.stalled = true; audio.onwaiting();
  assert.equal(video.paused, true, 'the picture stops with the audio clock');
  assert.match(ui.get('playback-state').textContent, /Buffering combined audio/);
  for (let i = 0; i < 10; i++) { ui.advance(150); await ui.run('updateSessionPlayback()'); }
  assert.equal(video.paused, true, 'polling does not restart the picture while audio waits');
  assert.equal(seeks.length, 0, 'the picture is not pulled back while audio waits');
  assert.equal(ui.run('rawPlaying'), true); assert.equal(ui.get('play-session').textContent, 'Pause');
  audio.stalled = false; audio.onplaying();
  assert.equal(video.paused, false, 'the picture resumes with the audio');
  assert.doesNotMatch(ui.get('playback-state').textContent, /Buffering/);
  ui.advance(1000); await ui.run('updateSessionPlayback()');
  assert.ok(Math.abs(video.currentTime - audio.currentTime) < .05); assert.equal(seeks.length, 0);
  // Pausing while audio waits leaves nothing to resume on a late playing event.
  audio.onwaiting(); ui.run('pauseRawPlayback()'); audio.onplaying();
  assert.equal(video.paused, true); assert.equal(audio.paused, true);
});

test('the next segment loads ahead and is swapped in on the boundary without emptying the picture', async () => {
  const ui = harness(() => fullSessionAudio); sessionPlaybackMeeting(ui);
  await ui.get('play-session').click(); await playTo(ui, 1.5);
  const first = shownVideo(ui), next = ui.get('video-next');
  assert.equal(first.src, '/api/meetings/session/media/video-0.mp4');
  assert.equal(next.src, '/api/meetings/session/media/video-1.mp4', 'the next segment is loading before its start');
  assert.equal(next.currentTime, 0); assert.equal(next.paused, true);
  await playTo(ui, 1.95);
  // The swap is timed to the boundary rather than left to the next poll.
  const timers = [...ui.timers.values()]; ui.advance(120); await timers.at(-1)();
  assert.equal(shownVideo(ui), next); assert.equal(next.paused, false);
  assert.equal(first.paused, true); assert.equal(first.src, '/api/meetings/session/media/video-0.mp4', 'the outgoing picture was never emptied');
  assert.equal(ui.get('video-gap').hidden, true);
});

test('a manifest refresh during playback reloads neither picture', async () => {
  const ui = harness(() => fullSessionAudio), shown = ui.get('video'), next = ui.get('video-next');
  const shownLoads = deferLoad(shown), nextLoads = deferLoad(next); sessionPlaybackMeeting(ui);
  finishLoad(shown); await ui.get('play-session').click(); await playTo(ui, 1.5);
  assert.equal(shownLoads(), 1); assert.equal(nextLoads(), 1);
  // The periodic refresh returns equal clips as new objects.
  ui.run('renderMeeting(JSON.parse(JSON.stringify(current)), false)'); await playTo(ui, 1.8);
  assert.equal(shownLoads(), 1); assert.equal(nextLoads(), 1, 'the preloaded segment is kept');
  finishLoad(next); await playTo(ui, 2.2);
  assert.equal(shownVideo(ui), next); assert.equal(shownLoads(), 1); assert.equal(nextLoads(), 1);
});

test('the old picture stays until the next one has a decoded frame', async () => {
  const ui = harness(() => fullSessionAudio), next = ui.get('video-next'), loads = deferLoad(next); sessionPlaybackMeeting(ui);
  await ui.get('play-session').click(); await playTo(ui, 2.3);
  assert.equal(loads(), 1);
  assert.equal(shownVideo(ui), ui.get('video'), 'no blank picture while the next segment loads');
  assert.equal(ui.get('video-gap').hidden, true);
  finishLoad(next);
  assert.equal(shownVideo(ui), next); assert.ok(Math.abs(next.currentTime - (ui.get('meeting-audio').currentTime - 2)) < .01, 'it starts where the clock is');
  assert.equal(loads(), 1);
});

test('a gap shows the placeholder, never a stale picture, and the segment after it is ready on time', async () => {
  const ui = harness(() => fullSessionAudio); sessionPlaybackMeeting(ui, { videoRanges:[[0, 2], [4, 6]] });
  await ui.get('play-session').click(); await playTo(ui, 3);
  assert.equal(shownVideo(ui), null); assert.equal(ui.get('video').hidden, true); assert.equal(ui.get('video-next').hidden, true);
  assert.equal(ui.get('video-gap').hidden, false); assert.match(ui.get('video-gap').textContent, /next saved picture starts at 00:04/);
  assert.equal(ui.get('video-next').src, '/api/meetings/session/media/video-1.mp4', 'loaded behind the placeholder');
  await playTo(ui, 4.1);
  assert.equal(shownVideo(ui).src, '/api/meetings/session/media/video-1.mp4'); assert.equal(ui.get('video-gap').hidden, true);
  assert.equal(shownVideo(ui).paused, false);
});

test('a seek while the next segment preloads reuses it and waits for its pending seek', async () => {
  const ui = harness(() => fullSessionAudio), next = ui.get('video-next'), loads = deferLoad(next); sessionPlaybackMeeting(ui);
  await ui.get('play-session').click(); await playTo(ui, 1.5);
  await ui.run('seek(3.2, false)');
  finishLoad(next);
  assert.equal(loads(), 1, 'the preloaded element is not reloaded');
  assert.equal(shownVideo(ui), next); assert.ok(Math.abs(next.currentTime - 1.2) < .01);
  const seeks = countSeeks(next); next.seeking = true;
  await ui.run('seek(3.8, false)'); await ui.run('updateSessionPlayback()');
  assert.equal(seeks.length, 0, 'no new seek while one is pending');
  next.seeking = false; next.onseeked();
  assert.equal(seeks.length, 1); assert.ok(Math.abs(next.currentTime - 1.8) < .01);
  assert.equal(next.paused, true); assert.equal(ui.get('video').paused, true);
});

test('pause and resume move only the shown picture, and seeks work from the end and from a gap', async () => {
  const ui = harness(() => fullSessionAudio); sessionPlaybackMeeting(ui);
  await ui.get('play-session').click(); await playTo(ui, 1.5);
  await ui.get('play-session').click();
  assert.equal(ui.get('video').paused, true); assert.equal(ui.get('video-next').paused, true);
  await ui.get('play-session').click(); await playTo(ui, 1.7);
  assert.equal(shownVideo(ui).paused, false); assert.equal(ui.get('video-next').playCount, 0, 'the preloading picture never plays');
  ui.advance(60000); await ui.run('updateSessionPlayback()');
  assert.equal(ui.get('play-session').textContent, 'Replay'); assert.equal(shownVideo(ui), null);
  await ui.run('seek(1, false)');
  assert.equal(shownVideo(ui).src, '/api/meetings/session/media/video-0.mp4'); assert.ok(Math.abs(shownVideo(ui).currentTime - 1) < .01);
  await ui.run('seek(6, false)'); assert.equal(shownVideo(ui), null); assert.equal(ui.get('video-gap').hidden, false);
  await ui.run('seek(11, true)');
  assert.equal(shownVideo(ui).src, '/api/meetings/session/media/video-2.mp4'); assert.ok(Math.abs(shownVideo(ui).currentTime - 1) < .01);
  assert.equal(shownVideo(ui).paused, false);
});

test('switching meetings while the next segment preloads discards it', async () => {
  const ui = harness(() => fullSessionAudio), next = ui.get('video-next'); deferLoad(next); sessionPlaybackMeeting(ui);
  await ui.get('play-session').click(); await playTo(ui, 1.5);
  const metadata = next.onloadedmetadata;
  ui.load(meeting('other'));
  assert.equal(next.getAttribute('src'), null); assert.equal(next.hidden, true);
  next.readyState = 4; next.currentTime = 0; metadata();
  assert.equal(next.currentTime, 0); assert.equal(next.playCount, 0); assert.equal(next.hidden, true);
  assert.equal(shownVideo(ui), null);
});

test('playback polling derives the segment list once per manifest, not on every tick', async () => {
  const ui = harness(() => fullSessionAudio), value = sessionPlaybackMeeting(ui);
  await ui.get('play-session').click();
  // Count every traversal of the manifest's segment lists from here on.
  let reads = 0;
  ui.run('current.manifest').segments = new Proxy(value.manifest.segments, { get(target, key) { if (key === Symbol.iterator || key === 'length') reads++; return Reflect.get(target, key); } });
  for (let i = 0; i < 20; i++) { ui.advance(150); await ui.run('updateSessionPlayback()'); }
  assert.equal(reads, 0, 'a tick must reuse the list derived for this manifest');
  assert.ok(Math.abs(Number(ui.get('timeline').value) - 3) < 1e-9);
  ui.run('renderMeeting(JSON.parse(JSON.stringify(current)), false)');
  ui.advance(150); await ui.run('updateSessionPlayback()');
  assert.ok(Math.abs(Number(ui.get('timeline').value) - 3.15) < 1e-9, 'a refreshed manifest is derived again and playback continues');
});

test('meeting playback shows full duration and traverses video fragments without restarting its clock', async () => {
  const ui = harness(() => fullSessionAudio); sessionPlaybackMeeting(ui);
  assert.equal(ui.get('playback-duration').textContent, '00:50'); assert.equal(ui.get('timeline').max, 50.856);
  assert.equal(ui.get('video').duration, 2); assert.equal(ui.get('video').playCount, 0);
  await ui.get('play-session').click(); ui.advance(2500); await ui.run('updateSessionPlayback()');
  assert.equal(shownVideo(ui).src, '/api/meetings/session/media/video-1.mp4');
  assert.equal(shownVideo(ui).currentTime, .5); assert.equal(Number(ui.get('timeline').value), 2.5);
  assert.equal(ui.get('meeting-audio').currentTime, 2.5); assert.equal(ui.get('play-session').textContent, 'Pause');
});

test('middle and trailing video gaps preserve session time and audio instead of skipping or freezing a picture', async () => {
  const ui = harness(() => fullSessionAudio); sessionPlaybackMeeting(ui);
  await ui.get('play-session').click(); ui.advance(6000); await ui.run('updateSessionPlayback()');
  assert.equal(ui.get('video').hidden, true); assert.equal(ui.get('video-gap').hidden, false);
  assert.match(ui.get('video-gap').textContent, /next saved picture starts at 00:10/);
  assert.equal(Number(ui.get('timeline').value), 6); assert.equal(ui.get('meeting-audio').currentTime, 6); assert.equal(ui.get('meeting-audio').paused, false);
  ui.advance(4500); await ui.run('updateSessionPlayback()');
  assert.equal(ui.get('video').hidden, false); assert.equal(ui.get('video').currentTime, .5); assert.equal(Number(ui.get('timeline').value), 10.5);
  ui.advance(34500); await ui.run('updateSessionPlayback()');
  assert.equal(ui.get('video').hidden, true); assert.equal(ui.get('meeting-audio').currentTime, 45); assert.equal(Number(ui.get('timeline').value), 45);
  ui.advance(10000); await ui.run('updateSessionPlayback()');
  assert.equal(Number(ui.get('timeline').value), 50.856); assert.equal(ui.get('meeting-audio').paused, true); assert.equal(ui.get('play-session').textContent, 'Replay');
});

test('audio-only session supports play, pause, resume and seeking inside video gaps', async () => {
  const ui = harness(() => fullSessionAudio); sessionPlaybackMeeting(ui, { videoRanges:[] });
  await ui.get('play-session').click(); ui.advance(5000); await ui.run('updateSessionPlayback()');
  await ui.get('play-session').click(); ui.advance(10000); await ui.run('updateSessionPlayback()');
  assert.equal(Number(ui.get('timeline').value), 5); assert.equal(ui.get('meeting-audio').paused, true);
  ui.get('timeline').value = 20; await ui.get('timeline').onchange(); assert.equal(Number(ui.get('timeline').value), 20); assert.equal(ui.get('meeting-audio').paused, true);
  await ui.get('play-session').click(); ui.advance(1000); await ui.run('updateSessionPlayback()');
  assert.equal(Number(ui.get('timeline').value), 21); assert.equal(ui.get('meeting-audio').currentTime, 21); assert.equal(ui.get('video').hidden, true);
  ui.run("selectMeetingTab('notes')"); ui.advance(5000); await ui.run('updateSessionPlayback()');
  assert.equal(Number(ui.get('timeline').value), 21); assert.equal(ui.get('meeting-audio').paused, true);
});

test('late playback preparation cannot rewind a newer seek or resume after pause', async () => {
  const pending = deferred(), ui = harness(undefined, { playback:() => pending.promise }); sessionPlaybackMeeting(ui, { videoRanges:[] });
  const starting = ui.get('play-session').click(); ui.advance(1000);
  const seeking = ui.run('seek(20, true)'); pending.resolve({status:'ready',path:'exports/prepared/recording.m4a'}); await Promise.all([starting, seeking]);
  assert.equal(ui.get('meeting-audio').currentTime, 20); assert.equal(Number(ui.get('timeline').value), 20);
  const late = deferred(), other = harness(undefined, {playback:() => late.promise}); sessionPlaybackMeeting(other, { videoRanges:[] });
  const waiting = other.get('play-session').click(); other.run('pauseRawPlayback()'); late.resolve({status:'ready',path:'exports/prepared/recording.m4a'}); await waiting;
  assert.equal(other.get('meeting-audio').playCount, 0); assert.equal(other.get('play-session').textContent, 'Play');
});

test('late video metadata cannot autoplay after pause or replace a different meeting', async () => {
  const ui = harness(() => fullSessionAudio); ui.get('video').load = () => {};
  sessionPlaybackMeeting(ui); await ui.get('play-session').click();
  const metadata = ui.get('video').onloadedmetadata; ui.run('pauseRawPlayback()'); metadata();
  assert.equal(ui.get('video').playCount, 0); assert.equal(ui.run('rawPlaying'), false);
  ui.load(meeting('other')); ui.get('video').currentTime = 0; metadata();
  assert.equal(ui.get('video').currentTime, 0); assert.equal(ui.get('video').playCount, 0);
});

test('paused seek and delayed audio metadata use the latest session position', async () => {
  const ui = harness(() => fullSessionAudio); ui.get('video').load = () => {};
  sessionPlaybackMeeting(ui); const metadata = ui.get('video').onloadedmetadata;
  await ui.run('seek(1.2, false)'); metadata();
  assert.ok(Math.abs(ui.get('video').currentTime - 1.2) < .00001); assert.equal(ui.get('video').paused, true);
  ui.run('resetMeetingAudio()'); ui.get('meeting-audio').load = () => {}; const starting = ui.get('play-session').click(); await tick();
  const audioMetadata = ui.get('meeting-audio').onloadedmetadata; ui.advance(4000); audioMetadata(); await starting;
  assert.ok(Math.abs(ui.get('meeting-audio').currentTime - 1.2) < .00001);
});

test('range drag survives playback polling and manifest refresh before committing once', async () => {
  const ui = harness(() => fullSessionAudio), value = sessionPlaybackMeeting(ui);
  await ui.run('seek(4.7, false)');
  const range = ui.get('timeline'); range.onpointerdown(); range.value = 30; range.oninput();
  ui.advance(500); await ui.run('updateSessionPlayback()');
  ui.run(`renderMeeting(${JSON.stringify(value)}, false)`);
  assert.equal(Number(range.value), 30); assert.equal(ui.get('position').textContent, '00:30');
  assert.equal(ui.run('rawPosition'), 4.7, 'preview must not seek before commit');
  await range.onpointerup();
  const revision = ui.run('playbackRevision'); await range.onchange();
  assert.equal(ui.run('playbackRevision'), revision, 'pointerup and change must not seek twice');
  assert.equal(ui.run('rawPosition'), 30); assert.equal(ui.run('rawPlaying'), false);
  ui.advance(1000); await ui.run('updateSessionPlayback()'); assert.equal(Number(range.value), 30);
});

test('canceling a playing range drag preserves the advancing session and ignores its late change', async () => {
  const ui = harness(() => fullSessionAudio); sessionPlaybackMeeting(ui);
  await ui.get('play-session').click(); ui.advance(5000); await ui.run('updateSessionPlayback()');
  const range = ui.get('timeline'); range.onpointerdown(); range.value = 30; range.oninput();
  ui.advance(2000); await ui.run('updateSessionPlayback()');
  assert.equal(Number(range.value), 30); assert.equal(ui.get('meeting-audio').currentTime, 7);
  range.onpointercancel(); await range.onchange();
  assert.equal(Number(range.value), 7); assert.equal(ui.run('rawPlaying'), true);
  ui.advance(1000); await ui.run('updateSessionPlayback()'); assert.equal(Number(range.value), 8);
});

test('keyboard and accessibility range input retain their value until change or key release', async () => {
  const ui = harness(() => fullSessionAudio); sessionPlaybackMeeting(ui);
  const range = ui.get('timeline'); range.onkeydown({ key:'End' }); range.value = 40; range.oninput();
  await ui.run('updateSessionPlayback()'); assert.equal(Number(range.value), 40);
  await range.onkeyup({ key:'End' }); await range.onchange();
  assert.equal(ui.run('rawPosition'), 40);
  range.value = 12; range.oninput(); await ui.run('updateSessionPlayback()'); await range.onchange();
  assert.equal(ui.run('rawPosition'), 12, 'accessibility input need not start with pointerdown');
  range.onkeydown({ key:'ArrowRight' }); range.value = 13; range.oninput();
  let prevented = false; range.onkeydown({ key:'Escape', preventDefault() { prevented = true; } }); await range.onchange();
  assert.equal(prevented, true); assert.equal(ui.run('rawPosition'), 12);
});

test('an unfinished seek gesture cannot seek another meeting or restart playback after navigation', async () => {
  const ui = harness(() => fullSessionAudio); sessionPlaybackMeeting(ui);
  const range = ui.get('timeline'); range.onpointerdown(); range.value = 30; range.oninput();
  const other = meeting('other'); other.manifest.durationSeconds = 45; ui.load(other);
  const revision = ui.run('playbackRevision'); await range.onpointerup(); await range.onchange();
  assert.equal(ui.run('playbackRevision'), revision); assert.equal(ui.run('rawPosition'), 0); assert.equal(ui.run('rawPlaying'), false);
  range.onpointerdown(); range.value = 10; range.oninput(); await range.onchange();
  assert.equal(ui.run('rawPosition'), 10, 'the new meeting accepts a fresh gesture');
});

test('a delayed raw-video play event cannot resurrect a paused session or its source audio', async () => {
  const ui = harness(() => fullSessionAudio); sessionPlaybackMeeting(ui);
  await ui.get('play-session').click(); ui.advance(2500); await ui.run('updateSessionPlayback()');
  await ui.get('play-session').click();
  const pausedAt = Number(ui.get('timeline').value), audioPlays = ui.get('meeting-audio').playCount;
  // WebKit can deliver the queued play event after the controller's pause.
  ui.get('video').paused = false; await ui.get('video').onplay();
  ui.advance(5000); await ui.run('updateSessionPlayback()');
  assert.equal(ui.run('rawPlaying'), false); assert.equal(ui.get('video').paused, true);
  assert.equal(ui.get('meeting-audio').paused, true); assert.equal(ui.get('meeting-audio').playCount, audioPlays);
  assert.equal(Number(ui.get('timeline').value), pausedAt); assert.equal(ui.get('play-session').textContent, 'Play');
  // The audio timer must also obey session state before the media event arrives.
  ui.get('video').paused = false; await ui.run('updateSessionPlayback()');
  assert.equal(ui.get('meeting-audio').playCount, audioPlays); assert.equal(ui.run('rawPlaying'), false);
});

test('video load failure stops once and requires an explicit retry', async () => {
  const ui = harness(() => fullSessionAudio); let loads = 0; ui.get('video').load = () => { loads++; };
  sessionPlaybackMeeting(ui); ui.get('video').onerror(); const before = loads;
  await ui.run('updateSessionPlayback()'); await ui.run('updateSessionPlayback()');
  assert.equal(loads, before); assert.match(ui.get('video-gap').textContent, /Press Play to retry/);
  await ui.get('play-session').click(); assert.equal(loads, before + 1);
});

test('session Play resumes the audio-only evidence time shown on the meeting timeline', async () => {
  const ui = harness(() => [{ pts:{ seconds:100 }, frames:5000, frameOffset:0 }, { pts:{ seconds:110 }, frames:10000, frameOffset:5000 }]);
  sourceEvidenceMeeting(ui); await ui.run("jumpToSource({source:'microphone',startMs:12000})");
  await ui.get('play-session').click();
  assert.equal(Number(ui.get('timeline').value), 10); assert.equal(ui.get('meeting-audio').currentTime, 10);
  assert.equal(ui.get('meeting-audio').paused, false);
});

test('rejected session audio play pauses with an actionable error and clears only after a successful retry', async () => {
  const ui = harness(() => fullSessionAudio); sessionPlaybackMeeting(ui, { videoRanges:[] });
  const audio = ui.get('meeting-audio'), originalPlay = audio.play.bind(audio); let attempts = 0;
  audio.play = () => ++attempts === 1 ? Promise.reject(new Error('User gesture required')) : originalPlay();
  await ui.get('play-session').click(); await tick();
  assert.equal(ui.run('rawPlaying'), false); assert.equal(ui.get('play-session').textContent, 'Play');
  assert.match(ui.get('message').textContent, /Combined audio could not start: User gesture required.*Press Play to retry/);
  await ui.get('play-session').click(); await tick();
  assert.equal(ui.run('rawPlaying'), true); assert.equal(audio.paused, false); assert.equal(ui.get('message-bar').hidden, true);
});

test('a stale rejected audio play cannot pause or show an error in a newer meeting', async () => {
  const pending = deferred(), ui = harness(() => fullSessionAudio); sessionPlaybackMeeting(ui, { videoRanges:[] });
  ui.get('meeting-audio').play = () => pending.promise; const starting = ui.get('play-session').click(); await tick();
  const newer = meeting('newer'); newer.manifest.durationSeconds = 30; ui.load(withPicture(newer)); await ui.get('play-session').click();
  pending.reject(new Error('Old blocked audio')); await starting; await tick();
  assert.equal(ui.run('rawPlaying'), true); assert.equal(ui.get('message').textContent.includes('Old blocked audio'), false);
});


test('native context actions retain right-click target, save edits, refresh titles and restore deleted meetings', async () => {
  const records = { A:meeting('A'), B:meeting('B') }, removed = {}, calls = [];
  const ui = harness((url, options) => {
    calls.push([url, options.method || 'GET']);
    if (url === '/api/status') return { active:[], freeBytes:1e9, archivePath:'/test', nativeBuilt:true };
    if (url === '/api/projects') return [];
    if (url === '/api/meetings') return Object.values(records).map(m => m.manifest);
    if (url.endsWith('/notes')) { records.A.notes = JSON.parse(options.body).notes; return {}; }
    if (url === '/api/meetings/B/rename') { records.B.manifest.title = JSON.parse(options.body).title; return {}; }
    if (url === '/api/meetings/A/trash') { removed.A = records.A; delete records.A; return {}; }
    if (url === '/api/trash/A/restore') { records.A = removed.A; delete removed.A; return {}; }
    if (url.startsWith('/api/meetings/')) return records[url.split('/').at(-1)];
    throw new Error(url);
  }, { native:true, trash:() => Object.values(removed).map(m => ({ id:m.manifest.id, title:m.manifest.title })) });
  ui.window.MeetingArchiveDesktop.enableNativeShell(); ui.run('connected=true;'); ui.load(records.A);
  ui.get('notes').value = 'Keep these edits'; ui.get('notes').oninput();
  assert.equal(await ui.window.MeetingArchiveDesktop.dispatch('meeting-rename', { id:'B', title:'项目 Beta' }), true);
  assert.equal(ui.run('selected'), 'A'); assert.equal(records.B.manifest.title, '项目 Beta');
  assert(calls.findIndex(([u]) => u.endsWith('/notes')) < calls.findIndex(([u]) => u.endsWith('/rename')));
  assert.equal(ui.window.MeetingArchiveDesktop.snapshot().meetings.find(m => m.id === 'B').title, '项目 Beta');
  assert.equal(await ui.window.MeetingArchiveDesktop.dispatch('meeting-trash', { id:'A' }), true);
  assert.equal(ui.run('selected'), null); assert.equal(ui.run('view'), 'home');
  assert.equal(ui.window.MeetingArchiveDesktop.snapshot().deletedMeetings[0].id, 'A');
  assert.equal(removed.A.notes, 'Keep these edits');
  assert.equal(await ui.window.MeetingArchiveDesktop.dispatch('meeting-restore', { id:'A' }), true);
  assert.equal(ui.run('selected'), 'A'); assert.equal(ui.get('notes').value, 'Keep these edits');
  assert.equal(ui.window.MeetingArchiveDesktop.snapshot().deletedMeetings.length, 0);
});
test('native delete aborts when notes cannot be saved and rename validates before sending', async () => {
  const calls = [];
  const ui = harness(url => { calls.push(url); throw new Error('Save unavailable'); });
  ui.run('connected=true;'); ui.load(meeting('A')); ui.get('notes').value = 'unsaved'; ui.get('notes').oninput();
  assert.equal(await ui.window.MeetingArchiveDesktop.dispatch('meeting-trash', { id:'A' }), false);
  assert.deepEqual(calls, ['/api/meetings/A/notes']); assert.equal(ui.run('selected'), 'A');
  for (const title of ['', '   ', 'bad\nname', 'x'.repeat(301)]) {
    assert.equal(await ui.window.MeetingArchiveDesktop.dispatch('meeting-rename', { id:'B', title }), false);
  }
  assert.equal(calls.length, 1); assert.equal(ui.run('notesDirty'), true);
  assert.equal(ui.get('notes').disabled, false); assert.equal(ui.run('meetingMutationInFlight'), false);
});

test('native deletion locks notes through the save and trash request so late typing cannot be lost', async () => {
  const saving = deferred(), deleting = deferred(), record = meeting('A'); let savedText, deleteCalls = 0;
  const ui = harness((url, options) => {
    if (url === '/api/meetings/A/notes') { savedText = JSON.parse(options.body).notes; return saving.promise; }
    if (url === '/api/meetings/A/trash') { deleteCalls++; return deleting.promise; }
    if (url === '/api/status') return statusFixture;
    if (url === '/api/meetings' || url === '/api/projects') return [];
    throw new Error(url);
  }, { native:true });
  ui.window.MeetingArchiveDesktop.enableNativeShell(); ui.run('connected=true;'); ui.load(record);
  ui.get('notes').value = 'The edits to preserve'; ui.get('notes').oninput();
  const deletion = ui.window.MeetingArchiveDesktop.dispatch('meeting-trash', { id:'A' }); await tick();
  assert.equal(ui.get('notes').disabled, true); assert.equal(ui.get('save-notes').disabled, true); assert.equal(deleteCalls, 0);
  saving.resolve({}); await tick();
  assert.equal(deleteCalls, 1); assert.equal(ui.get('notes').disabled, true); assert.equal(ui.run('notesDirty'), false);
  // A disabled textarea cannot accept this keystroke. Exercise the input
  // handler as well, because an already queued DOM input must not dirty it.
  if (!ui.get('notes').disabled) ui.get('notes').value = 'Typed too late';
  ui.get('notes').oninput(); assert.equal(ui.run('notesDirty'), false);
  assert.equal(ui.get('notes').value, 'The edits to preserve');
  deleting.resolve({}); assert.equal(await deletion, true);
  assert.equal(savedText, 'The edits to preserve'); assert.equal(ui.run('notesDirty'), false);
  assert.equal(ui.run('notesMeetingId'), null); assert.equal(ui.run('meetingMutationInFlight'), false);
  assert.equal(ui.get('notes').disabled, true);
});

test('failed native mutation unlocks the same notes editor without discarding its saved contents', async () => {
  const deleting = deferred(), ui = harness(url => {
    if (url === '/api/meetings/A/trash') return deleting.promise;
    throw new Error(url);
  }, { native:true });
  ui.run('connected=true;'); ui.load(meeting('A', 'Keep this content'));
  const deletion = ui.window.MeetingArchiveDesktop.dispatch('meeting-trash', { id:'A' }); await tick();
  assert.equal(ui.get('notes').disabled, true); deleting.reject(new Error('Recording still active'));
  assert.equal(await deletion, false); assert.equal(ui.run('selected'), 'A');
  assert.equal(ui.get('notes').value, 'Keep this content'); assert.equal(ui.get('notes').disabled, false);
  ui.get('notes').value += ' — next edit'; ui.get('notes').oninput(); assert.equal(ui.run('notesDirty'), true);
});

test('native restoration keeps notes locked until the restored meeting has loaded', async () => {
  const restoring = deferred(), loading = deferred(); let restored = false;
  const ui = harness(url => {
    if (url === '/api/trash/A/restore') return restoring.promise;
    if (url === '/api/status') return statusFixture;
    if (url === '/api/projects') return [];
    if (url === '/api/meetings') return [meeting('B').manifest, ...(restored ? [meeting('A').manifest] : [])];
    if (url === '/api/meetings/B') return meeting('B');
    if (url === '/api/meetings/A') return loading.promise;
    throw new Error(url);
  }, { native:true });
  ui.run('connected=true;'); ui.load(meeting('B'));
  const restoration = ui.window.MeetingArchiveDesktop.dispatch('meeting-restore', { id:'A' }); await tick();
  assert.equal(ui.get('notes').disabled, true); restored = true; restoring.resolve({}); await tick();
  assert.equal(ui.get('notes').disabled, true); assert.equal(ui.run('selected'), 'B');
  loading.resolve(meeting('A', 'Restored notes')); assert.equal(await restoration, true);
  assert.equal(ui.run('selected'), 'A'); assert.equal(ui.get('notes').value, 'Restored notes'); assert.equal(ui.get('notes').disabled, false);
});

test('a delayed detail refresh cannot overwrite a successful rename of the selected meeting', async () => {
  const stale = deferred(); let title = 'Old title', detailCalls = 0;
  const ui = harness((url, options) => {
    if (url === '/api/status') return statusFixture;
    if (url === '/api/projects') return [];
    if (url === '/api/meetings') return [meeting('A', 'Saved notes', title).manifest];
    if (url === '/api/meetings/A') return ++detailCalls === 1 ? stale.promise : meeting('A', 'Saved notes', title);
    if (url === '/api/meetings/A/rename') { title = JSON.parse(options.body).title; return {}; }
    throw new Error(url);
  }, { native:true });
  ui.run('connected=true;'); ui.load(meeting('A', 'Saved notes', title));
  const refresh = ui.run('refresh()'); await tick(); assert.equal(detailCalls, 1);
  assert.equal(await ui.window.MeetingArchiveDesktop.dispatch('meeting-rename', { id:'A', title:'New title' }), true);
  assert.equal(ui.get('heading').textContent, 'New title');
  stale.resolve(meeting('A', 'Saved notes', 'Old title')); await refresh;
  assert.equal(ui.get('heading').textContent, 'New title'); assert.equal(ui.run('current.manifest.title'), 'New title');
});

test('a delayed project refresh cannot put a deleted meeting back into its project timeline', async () => {
  const stale = deferred(), original = { ...meeting('A').manifest, notes:'Project discussion' }; let deleted = false, detailCalls = 0;
  const ui = harness(url => {
    if (url === '/api/status') return statusFixture;
    if (url === '/api/projects') return [{ id:'P', name:'Project', meetingCount:deleted ? 0 : 1 }];
    if (url === '/api/meetings') return deleted ? [] : [original];
    if (url === '/api/projects/P') return ++detailCalls === 1 ? stale.promise : { meetings:[], durationSeconds:0 };
    if (url === '/api/meetings/A/trash') { deleted = true; return {}; }
    throw new Error(url);
  }, { native:true });
  ui.run("connected=true; view='project'; projectViewId='P';");
  const refresh = ui.run('refresh()'); await tick(); assert.equal(detailCalls, 1);
  assert.equal(await ui.window.MeetingArchiveDesktop.dispatch('meeting-trash', { id:'A' }), true);
  assert.match(ui.get('project-stats').textContent, /^0 meetings/);
  stale.resolve({ meetings:[original], durationSeconds:5 }); await refresh;
  assert.match(ui.get('project-stats').textContent, /^0 meetings/); assert.equal(ui.get('project-timeline').children.length, 0);
});

test('live audio meters report per-source liveness instead of a stale level', () => {
  const ui = harness(), value = meeting('audio');
  value.manifest.status = 'recording';
  value.manifest.selection = { ...value.manifest.selection, microphone:true, systemAudio:true };
  value.manifest.capture = { videoAvailable:true, micEnabled:true, micAuthorized:true, levels:{ microphone:0, system:0.3 },
    audioSources:{ microphone:{ state:'restarting', level:0, lastWriteAgeSeconds:4 }, system:{ state:'live', level:0.3, lastWriteAgeSeconds:0.02 } } };
  value.manifest.gaps = [
    { event:'gap', source:'microphone', reason:'stream-stopped', pts:{ seconds:1 } },
    { event:'gap-end', source:'microphone', reason:'stream-restarted', pts:{ seconds:2 } },
    { event:'gap-end', source:'video', reason:'frame-available', pts:{ seconds:3 } }
  ];
  ui.load(value);
  assert.equal(ui.get('level-mic').textContent, 'Microphone reconnecting');
  assert.equal(ui.get('level-system').textContent, 'System audio 0.30');
  value.manifest.capture.audioSources.microphone = { state:'stalled', level:0, lastWriteAgeSeconds:6.4 };
  value.manifest.capture.audioSources.system = { state:'unavailable', level:0, lastWriteAgeSeconds:12 };
  ui.load(value);
  assert.equal(ui.get('level-mic').textContent, 'Microphone no audio for 6 s');
  assert.equal(ui.get('level-system').textContent, 'System audio unavailable');
  const rows = ui.get('gaps').children.map(row => row.textContent);
  assert.match(rows[1], /Audio restored/);
  assert.match(rows[2], /Picture restored/);
});

test('while meeting audio prepares or fails, the picture plays without audio and Retry and Cancel are offered', async () => {
  const requests = []; let state = { status:'preparing', jobId:'job-1', progress:.037 };
  const ui = harness((url, options) => { requests.push([options.method || 'GET', url, options.body]); return { status:'cancelled' }; }, { playback:(url, options) => {
    requests.push([options.method || 'GET', url, options.body]);
    if (options.method === 'POST') state = { status:'preparing', jobId:'job-2', progress:0 };
    return state;
  } });
  sessionPlaybackMeeting(ui);
  await ui.run('ensureMeetingPlayback(true)');
  assert.equal(ui.get('play-session').disabled, false, 'The picture is playable while audio prepares');
  assert.equal(ui.get('playback-prepare').hidden, false); assert.equal(ui.get('playback-prepare').textContent, 'Retry preparation');
  assert.equal(ui.get('playback-cancel').hidden, false);
  assert.match(ui.get('playback-state').textContent, /4%.*picture without audio/);
  await ui.get('play-session').click(); ui.advance(2500); await ui.run('updateSessionPlayback()');
  assert.equal(Number(ui.get('timeline').value), 2.5, 'The session clock runs without audio');
  assert.equal(shownVideo(ui).src, '/api/meetings/session/media/video-1.mp4'); assert(shownVideo(ui).playCount > 0);
  assert.equal(ui.get('meeting-audio').playCount, 0);
  ui.run('pauseRawPlayback()');
  requests.length = 0; await ui.get('playback-cancel').click();
  assert.deepEqual(requests[0].slice(0, 2), ['POST', '/api/meetings/session/export-cancel/job-1']);
  requests.length = 0; await ui.get('playback-prepare').click();
  assert.deepEqual(requests[0], ['POST', '/api/meetings/session/playback', JSON.stringify({ retry:true })]);
  ui.run("applyPlaybackState({status:'failed',error:'Stopped after 5 minutes without progress.'})");
  assert.equal(ui.get('play-session').disabled, false); assert.equal(ui.get('playback-prepare').hidden, false);
  assert.equal(ui.get('playback-cancel').hidden, true);
  state = { status:'failed', error:'Stopped after 5 minutes without progress.' }; requests.length = 0;
  await ui.get('play-session').click();
  assert(!requests.some(([method]) => method === 'POST'), 'Play never restarts a failed preparation; Retry does');
  assert.equal(ui.get('meeting-audio').playCount, 0);
});

test('audio that becomes ready during picture-only playback takes over from the same position', async () => {
  let state = { status:'preparing', jobId:'job-1', progress:.5 };
  const ui = harness(undefined, { playback:() => state }); sessionPlaybackMeeting(ui);
  await ui.run('ensureMeetingPlayback(true)');
  await ui.get('play-session').click(); ui.advance(3000); await ui.run('updateSessionPlayback()');
  state = { status:'ready', path:'exports/cache/recording.m4a' }; await ui.run('ensureMeetingPlayback(false)');
  assert.equal(ui.run('rawPlaying'), false, 'Preparation finishing never autoplays audio');
  assert.equal(ui.get('meeting-audio').playCount, 0);
  await ui.get('play-session').click();
  assert.equal(ui.get('meeting-audio').currentTime, 3); assert.equal(ui.get('meeting-audio').playCount, 1);
});

test('a running export offers Cancel', async () => {
  const requests = [];
  const ui = harness((url, options) => { requests.push([options.method || 'GET', url]); return {}; });
  ui.load(meeting('m1'));
  ui.run(`artifactState = { entries:[], exports:[] }; renderExports([{ id:'job-9', status:'processing', progress:.2, createdAt:'2026-10-04T12:00:00Z' }])`);
  assert.equal(ui.get('export-cancel').hidden, false);
  await ui.get('export-cancel').click();
  assert.deepEqual(requests[0], ['POST', '/api/meetings/m1/export-cancel/job-9']);
  ui.run(`renderExports([{ id:'job-9', status:'cancelled', createdAt:'2026-10-04T12:00:00Z' }])`);
  assert.equal(ui.get('export-cancel').hidden, true); assert.match(ui.get('export-state').textContent, /cancelled/);
});

test('a preparation waiting behind another job says so and can still be cancelled', async () => {
  const ui = harness(undefined, { playback:() => ({ status:'preparing', queued:true, jobId:'job-3', progress:0 }) });
  sessionPlaybackMeeting(ui); await ui.run('ensureMeetingPlayback(true)');
  assert.match(ui.get('playback-state').textContent, /Waiting for another export or playback preparation to finish/);
  assert.equal(ui.get('playback-cancel').hidden, false); assert.equal(ui.get('play-session').disabled, false);
  ui.run(`artifactState = { entries:[], exports:[] }; renderExports([{ id:'job-4', status:'queued', createdAt:'2026-10-04T12:00:00Z' }])`);
  assert.match(ui.get('export-state').textContent, /Waiting for another job to finish/);
});

function liveMeeting({ microphone = true, systemAudio = true, micEnabled = true, videoAvailable = true, sources = {} } = {}) {
  const value = meeting('live'); value.manifest.status = 'recording';
  value.manifest.selection = { ...value.manifest.selection, microphone, systemAudio };
  value.manifest.capture = { videoAvailable, micEnabled, micAuthorized:microphone,
    audioSources:{ microphone:{ state:'live', lastWriteAgeSeconds:0 }, system:{ state:'live', lastWriteAgeSeconds:0 }, ...sources } };
  return value;
}
function recordingHealthOf(value) {
  const ui = harness(); ui.load(value); ui.run('desktopStatus={active:[current.manifest]};');
  return { warning:ui.window.MeetingArchiveDesktop.snapshot().activeRecording.warning, line:ui.get('capture-warning') };
}

test('a stalled, reconnecting or unavailable audio source is a visible recording warning that names the source', () => {
  const stalled = recordingHealthOf(liveMeeting({ sources:{ system:{ state:'stalled', lastWriteAgeSeconds:42.7 } } }));
  assert.equal(stalled.warning, 'System audio: no audio for 42 s');
  assert.equal(stalled.line.hidden, false); assert.equal(stalled.line.textContent, stalled.warning);
  const both = recordingHealthOf(liveMeeting({ sources:{ microphone:{ state:'restarting', lastWriteAgeSeconds:3 }, system:{ state:'unavailable', lastWriteAgeSeconds:9 } } }));
  assert.equal(both.warning, 'Microphone: reconnecting · System audio: unavailable');
  const picture = recordingHealthOf(liveMeeting({ videoAvailable:false, sources:{ microphone:{ state:'stalled', lastWriteAgeSeconds:12 } } }));
  assert.equal(picture.warning, 'Picture missing · Microphone: no audio for 12 s');
  assert.equal(picture.line.textContent, picture.warning);
});

test('healthy, paused and deliberately off sources are not recording warnings', () => {
  const healthy = recordingHealthOf(liveMeeting());
  assert.equal(healthy.warning, ''); assert.equal(healthy.line.hidden, true);
  const off = recordingHealthOf(liveMeeting({ micEnabled:false, systemAudio:false, sources:{ microphone:{ state:'off' }, system:{ state:'stalled', lastWriteAgeSeconds:30 } } }));
  assert.equal(off.warning, '', 'a microphone turned off and system audio not selected are choices, not faults');
  assert.equal(recordingHealthOf(liveMeeting({ sources:{ system:{ state:'waiting' } } })).warning, '');
  const paused = liveMeeting({ sources:{ microphone:{ state:'paused' }, system:{ state:'paused' } } }); paused.manifest.status = 'paused';
  assert.equal(recordingHealthOf(paused).warning, '');
});

// The shared recording-health contract: the recorder's media snapshot older
// than 5 s confirms nothing; a source waiting, stalled, reconnecting or
// unavailable for 10 s (recording time) is a failure; a recorder that does
// not report stateSeconds keeps the earlier per-state rule.
test('a stale media snapshot confirms nothing about the picture or any audio source', () => {
  for (const status of ['recording', 'paused']) {
    const value = liveMeeting(); value.manifest.status = status;
    value.manifest.capture.mediaQueueAgeSeconds = 7.4;
    value.manifest.capture.lastWrittenPTS = { video:{ seconds:9 } }; value.manifest.capture.clockPTS = { seconds:10 };
    const { warning, line } = recordingHealthOf(value);
    assert.equal(warning, 'Cannot confirm that the meeting is still being recorded: no update from the recorder for 7 s', status);
    assert.equal(line.hidden, false); assert.equal(line.textContent, warning);
    const ui = harness(); ui.load(value);
    for (const id of ['level-mic', 'level-system']) assert.match(ui.get(id).textContent, /not confirmed$/, `${status} ${id}`);
    assert.doesNotMatch(ui.get('write-health').textContent, /Last picture write|paused/i);
  }
  const fresh = liveMeeting(); fresh.manifest.capture.mediaQueueAgeSeconds = 4.9;
  assert.equal(recordingHealthOf(fresh).warning, '');
});

test('a source waiting, stalled or reconnecting for 10 s of recording time is a failure, shorter is not', () => {
  const warn = sources => recordingHealthOf(liveMeeting({ sources })).warning;
  assert.equal(warn({ microphone:{ state:'waiting', stateSeconds:12.6 } }), 'Microphone: no audio for 12 s');
  assert.equal(warn({ microphone:{ state:'waiting', stateSeconds:9.9 } }), '');
  assert.equal(warn({ system:{ state:'stalled', stateSeconds:4, lastWriteAgeSeconds:5.5 } }), '', 'a short stall is not yet a failure');
  assert.equal(warn({ system:{ state:'stalled', stateSeconds:10, lastWriteAgeSeconds:11.5 } }), 'System audio: no audio for 11 s');
  assert.equal(warn({ microphone:{ state:'restarting', stateSeconds:2 }, system:{ state:'unavailable', stateSeconds:30 } }), 'System audio: unavailable');
  assert.equal(warn({ microphone:{ state:'waiting' } }), '', 'without stateSeconds the duration is unknown');
  assert.equal(warn({ microphone:{ state:'off', stateSeconds:300 } }), '', 'a source in the off state is never a failure');
  const ui = harness(); ui.load(liveMeeting({ sources:{ microphone:{ state:'waiting', stateSeconds:12.6 } } }));
  assert.equal(ui.get('level-mic').textContent, 'Microphone no audio for 12 s');
});

// The testers' sequence: a source reconnecting for a long time, then
// unavailable from 0 s. stateSeconds restarts at each change; troubleSeconds
// counts the whole time the source has not delivered audio.
test('a source in trouble for 10 s across state changes stays a failure', () => {
  const warn = sources => recordingHealthOf(liveMeeting({ sources })).warning;
  assert.equal(warn({ system:{ state:'restarting', stateSeconds:4, troubleSeconds:4 } }), '');
  assert.equal(warn({ system:{ state:'restarting', stateSeconds:119, troubleSeconds:119 } }), 'System audio: reconnecting');
  for (const stateSeconds of [0, 3, 9]) {
    const sources = { system:{ state:'unavailable', stateSeconds, troubleSeconds:119 + stateSeconds } };
    assert.equal(warn(sources), 'System audio: unavailable', `unavailable for ${stateSeconds} s after reconnecting`);
    const ui = harness(); ui.load(liveMeeting({ sources }));
    assert.equal(ui.get('level-system').textContent, 'System audio unavailable');
  }
  assert.equal(warn({ microphone:{ state:'restarting', stateSeconds:7, troubleSeconds:7 + 6 } }), 'Microphone: reconnecting', 'waiting 6 s, then reconnecting 7 s');
  assert.equal(warn({ microphone:{ state:'waiting', stateSeconds:1, troubleSeconds:12.4 } }), 'Microphone: no audio for 12 s');
  assert.equal(warn({ system:{ state:'unavailable', stateSeconds:30, troubleSeconds:0 } }), '', 'troubleSeconds decides when the recorder reports it');
});

// Fable S3-6: a recorder from before troubleSeconds, still running during an
// update, reports only stateSeconds, which restarts at each change. The page
// carries the earlier trouble states' time for that recording.
test('without troubleSeconds, the page keeps a source in trouble a failure across state changes', () => {
  const ui = harness(), value = liveMeeting(); ui.run('desktopStatus={active:[]};');
  const poll = (system, clock) => {
    value.manifest.capture = { ...value.manifest.capture, clockPTS:{ seconds:clock }, audioSources:{ microphone:{ state:'live' }, system } };
    ui.run('desktopStatus.active=[fixture.manifest]; renderMeeting(fixture, false)');
    return { line:ui.get('capture-warning').hidden ? '' : ui.get('capture-warning').textContent, snapshot:ui.window.MeetingArchiveDesktop.snapshot().activeRecording.warning };
  };
  ui.load(value);
  assert.deepEqual(poll({ state:'restarting', stateSeconds:119 }, 1119), { line:'System audio: reconnecting', snapshot:'System audio: reconnecting' });
  for (const [stateSeconds, clock] of [[0, 1120], [3, 1123], [9, 1129]])
    assert.deepEqual(poll({ state:'unavailable', stateSeconds }, clock), { line:'System audio: unavailable', snapshot:'System audio: unavailable' }, `unavailable for ${stateSeconds} s after reconnecting`);
  assert.equal(poll({ state:'live' }, 1130).snapshot, '');
  assert.equal(poll({ state:'unavailable', stateSeconds:8 }, 1138).snapshot, '', 'live audio ends the run');
  assert.equal(poll({ state:'unavailable', stateSeconds:2 }, 1132).snapshot, '', 'an older status neither ends nor extends the run');
  assert.equal(poll({ state:'unavailable', stateSeconds:9 }, 1139).snapshot, '');
  assert.equal(poll({ state:'waiting', stateSeconds:6 }, 1145).snapshot, 'System audio: no audio for 15 s', 'unavailable 9 s, then waiting 6 s');
  assert.equal(poll({ state:'restarting', stateSeconds:1 }, 1146).snapshot, 'System audio: reconnecting');
  const other = liveMeeting(); other.manifest.id = 'other';
  other.manifest.capture.audioSources.system = { state:'unavailable', stateSeconds:3 };
  assert.equal(recordingHealthOf(other).warning, '', 'another recording starts its own count');
});

test('time paused by the operator or with the microphone turned off is not missing coverage', () => {
  const pts = seconds => ({ seconds:100 + seconds });
  const paused = harness();
  paused.load(savedMeeting({ duration:600, video:[[0, 240], [360, 600]], microphone:[[0, 240], [360, 600]], system:[[0, 240], [360, 600]],
    gaps:[{ event:'pause', pts:pts(240) }, { event:'resume', pts:pts(360) }] }));
  assert.equal(paused.get('capture-warning').hidden, true, 'a deliberate pause is not a recording problem');
  assert.equal(paused.get('coverage').textContent, 'Picture 8:00 of 10:00 · Microphone 8:00 · System audio 8:00 · Paused by you for 2:00');
  const micOff = harness();
  micOff.load(savedMeeting({ duration:600, video:[[0, 600]], microphone:[[0, 300]], system:[[0, 600]],
    gaps:[{ event:'mic', enabled:false, pts:pts(300) }] }));
  assert.equal(micOff.get('capture-warning').hidden, true, 'a microphone turned off is not a recording problem');
  assert.match(micOff.get('coverage').textContent, /· Microphone off by you for 5:00$/);
  const lost = harness();
  lost.load(savedMeeting({ duration:600, video:[[0, 240], [360, 450], [510, 600]], microphone:[[0, 240], [360, 600]], system:[[0, 240], [360, 600]],
    gaps:[{ event:'pause', pts:pts(240) }, { event:'resume', pts:pts(360) }] }));
  assert.equal(lost.get('capture-warning').hidden, false);
  assert.match(lost.get('capture-warning').textContent, /^Picture was recorded for 7:00 of 8:00 \(88%\)/, 'compared with the time not paused');
});

test('an unrelated notice cannot replace a recording message; dismissing it can', async () => {
  const ui = harness(), bar = ui.get('message-bar');
  ui.run("showMessage('Stop could not be confirmed.', 'recording')");
  assert.equal(ui.get('message').getAttribute('role'), 'alert'); assert.equal(bar.classList.contains('info'), false);
  ui.run("showMessage('Meeting renamed.', 'info'); showMessage('Could not load files.'); reportPollingError(new Error('HTTP 500'))");
  assert.equal(ui.get('message').textContent, 'Stop could not be confirmed.');
  assert.equal(ui.window.MeetingArchiveDesktop.snapshot().messageKind, 'recording');
  ui.run("showMessage('Pause could not be confirmed.', 'recording')");
  assert.equal(ui.get('message').textContent, 'Pause could not be confirmed.', 'a newer recording message replaces an older one');
  ui.get('message-dismiss').click(); assert.equal(bar.hidden, true);
  ui.run("showMessage('Meeting renamed.', 'info')"); assert.equal(ui.get('message').textContent, 'Meeting renamed.');
  const { ui:native } = recordingControlHarness({ '/api/meetings/A/stop':{ get promise() { return Promise.reject(new Error('Recorder did not answer')); } } });
  assert.equal(await native.window.MeetingArchiveDesktop.dispatch('stop', { id:'A' }), false);
  assert.equal(native.window.MeetingArchiveDesktop.snapshot().messageKind, 'recording');
  for (const id of ['stop', 'pause', 'mic-toggle']) {
    const web = harness(() => { throw new Error('Recorder did not answer'); }); web.load(liveMeeting()); web.run("selected='live'; connected=true;");
    await web.get(id).click();
    assert.equal(web.window.MeetingArchiveDesktop.snapshot().messageKind, 'recording', id);
  }
});

// Stop answers at once, cannot be sent twice, says plainly when it could not
// be confirmed, and a recording that ends needing attention is announced.
function liveStopHarness(stop, { catalog = () => [{ ...catalogMeeting('live'), status:'recording' }], active = () => [liveMeeting().manifest], refreshFails = false } = {}) {
  const requests = [];
  const ui = harness((url, options) => {
    requests.push([url, options.method || 'GET']);
    if (url === '/api/status') return { ...statusFixture, active:active() };
    if (url === '/api/meetings') return catalog();
    if (url === '/api/projects') { if (refreshFails) throw new Error('Project index damaged'); return []; }
    if (url === '/api/meetings/live') return liveMeeting();
    if (url === '/api/meetings/live/stop' && options.method === 'POST') return stop();
    throw new Error(url);
  });
  ui.run('connected=true;'); ui.load(liveMeeting());
  return { ui, stops:() => requests.filter(([url, method]) => url.endsWith('/stop') && method === 'POST').length };
}

test('web Stop says Stop requested at once, disables the recording buttons and is sent once', async () => {
  const pending = deferred(), { ui, stops } = liveStopHarness(() => pending.promise);
  const stopping = ui.get('stop').click(); await tick(); await tick();
  assert.equal(ui.get('state').textContent, 'Stop requested…');
  for (const id of ['stop', 'pause', 'mic-toggle']) assert.equal(ui.get(id).disabled, true, id);
  ui.run('desktopStatus = { active:[current.manifest] };');
  assert.equal(ui.window.MeetingArchiveDesktop.snapshot().activeRecording.pendingCommand, 'stop');
  const again = ui.get('stop').click(); await tick();
  assert.equal(stops(), 1, 'a second click while Stop is in flight sends nothing');
  assert.equal(again, stopping, 'it shares the Stop already in flight');
  pending.resolve({}); await stopping;
  assert.equal(ui.get('stop').disabled, false); assert.equal(ui.window.MeetingArchiveDesktop.snapshot().activeRecording.pendingCommand, null);
});

test('a Stop that is not confirmed says so and where to look', async () => {
  const { ui } = liveStopHarness(() => { throw new Error('The recording command has not been confirmed. Check the menu bar status.'); });
  await ui.get('stop').click();
  assert.match(ui.get('message').textContent, /^Stop could not be confirmed\. Check the MinuteShelf item in the menu bar\./);
  assert.equal(ui.window.MeetingArchiveDesktop.snapshot().messageKind, 'recording');
  assert.equal(ui.get('state').textContent, 'Recording');
});

test('a recording command that succeeded is reported as done even if the refresh after it fails', async () => {
  const { ui } = liveStopHarness(() => ({}), { refreshFails:true });
  ui.run('selected = null;');
  assert.equal(await ui.run("dispatchRecordingCommand({ action:'stop', payload:{ id:'live' } })"), true);
});

test('a recording that ends with unfinished or missing media is announced until dismissed', async () => {
  let status = 'recording', live = true;
  const { ui } = liveStopHarness(() => ({}), { catalog:() => [{ ...catalogMeeting('live'), title:'Group meeting', status }], active:() => live ? [liveMeeting().manifest] : [] });
  ui.run('selected = null; view = "home";');
  await ui.run('refresh()'); assert.equal(ui.get('message').textContent, '');
  live = false; status = 'partial'; await ui.run('refresh()');
  assert.match(ui.get('message').textContent, /^“Group meeting” ended with unfinished or missing media\. Open it to see what was saved/);
  assert.equal(ui.window.MeetingArchiveDesktop.snapshot().messageKind, 'recording');
  await ui.run('refresh()'); ui.run("showMessage('Meeting renamed.', 'info')");
  assert.match(ui.get('message').textContent, /^“Group meeting” ended/, 'it stays until dismissed');
  const clean = liveStopHarness(() => ({}), { catalog:() => [{ ...catalogMeeting('live'), status:live ? 'recording' : 'recorded' }], active:() => live ? [liveMeeting().manifest] : [] });
  live = true; clean.ui.run('selected = null; view = "home";'); await clean.ui.run('refresh()');
  live = false; await clean.ui.run('refresh()');
  assert.equal(clean.ui.get('message').textContent, '', 'a cleanly saved recording needs no announcement');
});

function readyToRecord(starts) {
  const ui = harness((url, options) => { if (url === '/api/record/start') { starts.push(JSON.parse(options.body)); throw new Error('stop after start'); } throw new Error(url); });
  ui.run("permissionState={screenRecording:'granted',microphone:'granted'}; previewID='preview'; $('window').value='7'; $('confirmed').checked=true; setStart();");
  return ui;
}

test('system audio is recorded by default', () => {
  const html = fs.readFileSync(path.join(__dirname, '../web/recorder.html'), 'utf8');
  assert.match(html, /<input id="system" type="checkbox" checked>/);
  assert.doesNotMatch(html, /<input id="mic" type="checkbox" checked>/, 'the microphone stays an explicit choice');
});

test('with both audio sources off, the start status says so and Start asks before recording picture only', async () => {
  const starts = [], ui = readyToRecord(starts);
  ui.get('system').checked = true; ui.get('system').onchange();
  assert.equal(ui.get('start-status').textContent, 'Ready to record. Your microphone will not be recorded.');
  ui.get('system').checked = false; ui.get('system').onchange();
  assert.equal(ui.get('start').disabled, false, 'picture-only recording is still allowed');
  assert.equal(ui.get('start-status').textContent, 'No audio will be recorded. Turn on system audio or the microphone.');
  const cancelled = ui.get('start').click(); await tick();
  assert.equal(ui.get('no-audio-dialog').open, true); assert.equal(ui.document.activeElement, ui.get('no-audio-cancel'));
  assert.equal(starts.length, 0);
  await ui.get('no-audio-cancel').click(); await cancelled;
  assert.equal(ui.get('no-audio-dialog').open, false); assert.equal(starts.length, 0);
  const escaped = ui.get('start').click(); await tick();
  ui.get('no-audio-dialog').oncancel({ preventDefault() {} }); await escaped;
  assert.equal(starts.length, 0, 'Escape cancels');
  const confirmed = ui.get('start').click(); await tick();
  await ui.get('no-audio-confirm').click(); await confirmed;
  assert.equal(starts.length, 1); assert.equal(starts[0].systemAudio, false); assert.equal(starts[0].microphone, false);
});

// Starting with the microphone off loses the operator's side of the
// conversation. Say so before Start, and make including it one step.
function microphoneSetupHarness({ screen = 'granted', microphones = [[{ id:'builtin', name:'MacBook Microphone' }, { id:'headset', name:'Headset Microphone' }]] } = {}) {
  let screenState = screen; const lists = [...microphones], requests = [];
  const ui = harness((url, options) => {
    requests.push(url);
    if (url === '/api/permissions') return { screenRecording:screenState, microphone:'granted' };
    if (url === '/api/permissions/request') return { screenRecording:screenState, microphone:'granted' };
    if (url === '/api/sources') return { windows:[{ id:7, app:'Meeting', title:'Call' }], displays:[], microphones:lists.length > 1 ? lists.shift() : lists[0] };
    if (url === '/api/status') return statusFixture;
    if (url === '/api/meetings' || url === '/api/projects') return [];
    throw new Error(url);
  });
  ui.run("view='setup'; connected=true; $('system').checked=true;");
  return { ui, requests, grantScreen:() => { screenState = 'granted'; } };
}

test('with the microphone off, the start status says it will not be recorded and offers to include it', async () => {
  const { ui } = microphoneSetupHarness();
  await ui.get('sources').click();
  assert.match(ui.get('start-status').textContent, /^Choose a window and preview it before starting\. Your microphone will not be recorded\.$/);
  ui.run("previewID='preview'; $('window').value='7'; $('confirmed').checked=true; setStart();");
  assert.equal(ui.get('start').disabled, false);
  assert.equal(ui.get('start-status').textContent, 'Ready to record. Your microphone will not be recorded.');
  assert.equal(ui.get('mic-include').hidden, false);
  assert.match(fs.readFileSync(path.join(__dirname, '../web/recorder.html'), 'utf8'), /<button id="mic-include"[^>]*>Include my microphone<\/button>/);
  await ui.get('mic-include').click();
  assert.equal(ui.get('mic').checked, true); assert.equal(ui.get('mic-include').hidden, true);
  assert.equal(ui.get('start').disabled, true, 'two microphones: the operator chooses one');
  assert.match(ui.get('start-status').textContent, /^Choose a microphone/);
  assert.equal(ui.document.activeElement, ui.get('mic-device'));
  ui.get('mic-device').value = 'headset'; ui.get('mic-device').onchange();
  assert.equal(ui.get('start-status').textContent, 'Ready to record.');
});

test('screen access granted in System Settings lists windows and microphones without Refresh list', async () => {
  for (const recheck of ['permissions-refresh', 'focus']) {
    const { ui, grantScreen } = microphoneSetupHarness({ screen:'not-granted' });
    await ui.run('loadSources()');
    assert.ok(ui.get('window').children.length <= 1, 'nothing is listed before access');
    grantScreen();
    if (recheck === 'focus') { ui.dispatch('focus', {}); await tick(); await tick(); } else await ui.get(recheck).click();
    assert.equal(ui.get('window').children.length, 2, recheck); assert.equal(ui.get('mic-device').children.length, 3, recheck);
  }
});

test('an empty microphone list says so and is listed again when the microphone is turned on', async () => {
  const { ui } = microphoneSetupHarness({ microphones:[[], [{ id:'builtin', name:'MacBook Microphone' }]] });
  await ui.get('sources').click();
  assert.deepEqual(ui.get('mic-device').children.map(option => option.textContent), ['No microphone found']);
  ui.get('mic').checked = true; await ui.get('mic').onchange();
  assert.equal(ui.get('mic-device').value, 'builtin', 'the one microphone found is chosen without a manual refresh');
});

test('New meeting starts with system audio on, even after a meeting recorded without it', async () => {
  const { ui } = microphoneSetupHarness();
  ui.get('system').checked = false;
  await ui.run('newMeeting()');
  assert.equal(ui.get('system').checked, true);
});

// A preview the server will refuse must not leave Start enabled, and a start
// in flight must not let the visible settings drift from the ones sent.
function previewHarness(start) {
  const starts = [];
  const ui = harness((url, options) => {
    if (url === '/api/permissions') return { screenRecording:'granted', microphone:'granted' };
    if (url === '/api/sources') return { windows:[{ id:7, app:'Meeting', title:'Call' }], displays:[], microphones:[{ id:'builtin', name:'MacBook Microphone' }] };
    if (url === '/api/preview') return { previewID:`preview-${starts.length}`, jpeg:'fixture' };
    if (url === '/api/record/start') { starts.push(JSON.parse(options.body)); return start(); }
    throw new Error(url);
  });
  ui.run("view='setup'; connected=true; $('system').checked=true;");
  return { ui, starts, async preview() { await ui.get('sources').click(); ui.get('window').value = '7'; await ui.get('preview').click(); ui.get('confirmed').checked = true; ui.get('confirmed').onchange(); } };
}

test('a preview expires before the server refuses it, and Start says to preview again', async () => {
  const { ui, preview } = previewHarness(() => ({}));
  await preview();
  assert.equal(ui.get('start').disabled, false);
  for (const fire of [...ui.timers.values()]) fire();
  assert.equal(ui.get('start').disabled, true); assert.equal(ui.get('confirmed').checked, false);
  assert.match(ui.get('start-status').textContent, /^The preview expired\. Preview the selected window again\./);
  await preview(); assert.equal(ui.get('start').disabled, false, 'a fresh preview can be confirmed again');
  ui.run('Date.now = () => 8.64e15;');
  await ui.get('start').click();
  assert.equal(ui.get('start').disabled, true, 'a preview past its time is not sent even if its timer has not run');
  assert.match(ui.get('start-status').textContent, /^The preview expired/);
});

test('when the server refuses an expired preview, Start is not enabled again with the same preview', async () => {
  const { ui, starts, preview } = previewHarness(() => { throw new Error('Review and confirm a fresh preview of the selected window or display before recording.'); });
  await preview();
  await ui.get('start').click();
  assert.equal(starts.length, 1);
  assert.equal(ui.get('start').disabled, true); assert.equal(ui.run('previewID'), null);
  assert.match(ui.get('start-status').textContent, /^The preview expired\. Preview the selected window again\./);
});

test('while a start is in flight, Start and the capture settings stay disabled', async () => {
  const pending = deferred(), { ui, starts, preview } = previewHarness(() => pending.promise);
  await preview();
  const starting = ui.get('start').click(); await tick();
  assert.equal(starts.length, 1); assert.equal(ui.get('start').disabled, true);
  assert.equal(ui.get('start-status').textContent, 'Starting recording…');
  for (const id of ['mic', 'system', 'mic-device', 'confirmed', 'window', 'capture-kind', 'preview', 'sources', 'fps', 'mic-include']) assert.equal(ui.get(id).disabled, true, id);
  ui.get('confirmed').onchange(); ui.get('system').onchange();
  assert.equal(ui.get('start').disabled, true, 'a settings change event cannot re-enable Start');
  assert.equal(ui.get('start-status').textContent, 'Starting recording…');
  pending.reject(new Error('The recorder could not start.')); await starting;
  assert.equal(ui.get('system').disabled, false); assert.equal(ui.get('confirmed').disabled, false);
  assert.equal(ui.get('start').disabled, false, 'a failure unrelated to the preview leaves it usable');
});

test('Start with an audio source on records without a confirmation', async () => {
  const starts = [], ui = readyToRecord(starts);
  ui.get('system').checked = true; ui.run('setStart()');
  await ui.get('start').click();
  assert.equal(ui.get('no-audio-dialog').open, false); assert.equal(starts.length, 1); assert.equal(starts[0].systemAudio, true);
});

test('web text uses the shared names for audio, picture, the microphone control and export', () => {
  const html = fs.readFileSync(path.join(__dirname, '../web/recorder.html'), 'utf8'), js = fs.readFileSync(path.join(__dirname, '../web/recorder.js'), 'utf8');
  for (const source of [html, js]) assert.doesNotMatch(source, /[Mm]eeting audio|All system audio|merged export|Video unavailable|Stop recording microphone/);
  assert.match(html, /Record system audio<\/label>/);
  assert.match(html, /<button id="export-media">Export recording<\/button>/);
  const ui = harness(), value = liveMeeting();
  ui.load(value);
  assert.equal(ui.get('mic-toggle').textContent, 'Stop Recording Microphone');
  assert.equal(ui.get('mic-toggle').getAttribute('aria-label'), null, 'the visible title is the accessible name');
  value.manifest.capture.micEnabled = false; ui.load(value);
  assert.equal(ui.get('mic-toggle').textContent, 'Record Microphone');
  ui.load(withPicture(meeting('saved'))); ui.run(`artifactState = { entries:[], exports:[] }; renderExports([])`);
  assert.equal(ui.get('export-state').textContent, 'No export yet');
});

test('Playback never describes a combined audio track for a meeting without audio', () => {
  const silent = harness(); silent.load(withPicture(meeting('silent')));
  assert.equal(silent.get('playback-state').textContent, 'No audio was recorded for this meeting.');
  assert.equal(silent.get('playback-audio-note').hidden, true);
  const audible = harness(); sessionPlaybackMeeting(audible);
  assert.equal(audible.get('playback-audio-note').hidden, false);
});

function navigationHarness() {
  const ui = harness(url => {
    if (url === '/api/status') return statusFixture;
    if (url === '/api/meetings') return [{ ...catalogMeeting('A'), projectId:'P' }, catalogMeeting('B')];
    if (url === '/api/projects') return [{ id:'P', name:'Project P', meetingCount:1 }];
    if (url === '/api/meetings/A') return { ...meeting('A'), projectId:'P' };
    if (url === '/api/meetings/B') return meeting('B');
    if (url === '/api/projects/P') return { project:{ name:'Project P', description:'' }, meetings:[], durationSeconds:0 };
    if (url.startsWith('/api/permissions')) return { screenRecording:'not-granted', microphone:'granted' };
    throw new Error(url);
  });
  const highlighted = () => [...ui.get('projects').children, ...ui.get('meetings').children, ui.get('all-meetings')]
    .filter(node => node.classList.contains('selected')).map(node => node.dataset.focusKey || node.id);
  return { ui, highlighted };
}

test('opening a meeting, a project or New meeting scrolls to the top; a refresh does not', async () => {
  const { ui } = navigationHarness(); await ui.run('refresh()');
  await ui.run("openMeeting('A')"); assert.deepEqual(ui.window.scrolls, [[0, 0]]);
  await ui.run('refresh()'); assert.equal(ui.window.scrolls.length, 1, 'polling keeps the reading position');
  await ui.run("openMeeting('B')"); assert.equal(ui.window.scrolls.length, 2);
  await ui.run("openProject('P')"); assert.equal(ui.window.scrolls.length, 3);
  await ui.run('newMeeting()'); assert.equal(ui.window.scrolls.length, 4);
});

test('the sidebar highlights only the current meeting or project, and Recent is never filtered by project', async () => {
  const { ui, highlighted } = navigationHarness(); await ui.run('refresh()');
  assert.deepEqual(highlighted(), ['all-meetings']);
  await ui.run("openProject('P')"); assert.deepEqual(highlighted(), ['P']);
  assert.deepEqual(ui.get('meetings').children.map(node => node.dataset.focusKey), ['A', 'B'], 'Recent lists every meeting in project view');
  await ui.run("openMeeting('A')"); assert.deepEqual(highlighted(), ['A']);
  await ui.run('refresh()'); assert.deepEqual(highlighted(), ['A']);
  await ui.run("openProject('P')"); await ui.run('newMeeting()');
  assert.deepEqual(highlighted(), []); assert.equal(ui.get('setup-project').value, 'P', 'New meeting from a project still suggests it');
  ui.get('setup-project').value = ''; await ui.run('refresh()');
  assert.deepEqual(ui.get('meetings').children.map(node => node.dataset.focusKey), ['A', 'B']);
});

test('info messages clear themselves, errors stay until dismissed, and both keep the desktop snapshot', () => {
  const ui = harness(), bar = ui.get('message-bar');
  ui.run("showMessage('Meeting renamed.', 'info')");
  assert.equal(bar.hidden, false); assert.equal(ui.get('message').textContent, 'Meeting renamed.');
  assert.equal(bar.classList.contains('info'), true); assert.equal(ui.get('message').getAttribute('role'), 'status');
  assert.equal(ui.window.MeetingArchiveDesktop.snapshot().message, 'Meeting renamed.');
  for (const fire of [...ui.timers.values()]) fire();
  assert.equal(bar.hidden, true); assert.equal(ui.window.MeetingArchiveDesktop.snapshot().message, '');
  ui.run("showMessage('Saved.', 'info'); showMessage('Disk is full.')");
  for (const fire of [...ui.timers.values()]) fire();
  assert.equal(bar.hidden, false, 'an older info timer cannot clear a newer error');
  assert.equal(bar.classList.contains('info'), false); assert.equal(ui.get('message').getAttribute('role'), 'alert');
  assert.equal(ui.window.MeetingArchiveDesktop.snapshot().message, 'Disk is full.'); assert.equal(ui.window.MeetingArchiveDesktop.snapshot().messageKind, 'error');
  ui.get('message-dismiss').click();
  assert.equal(bar.hidden, true); assert.equal(ui.window.MeetingArchiveDesktop.snapshot().message, '');
});

test('a repeating polling error is announced once and stays dismissed while it repeats', async () => {
  let failing = true;
  const ui = harness(url => {
    if (failing) throw new Error('Lost contact');
    if (url === '/api/status') return statusFixture;
    if (url === '/api/meetings' || url === '/api/projects') return [];
    throw new Error(url);
  });
  const message = ui.get('message'); let writes = 0, value = '';
  Object.defineProperty(message, 'textContent', { get:() => value, set:next => { writes++; value = String(next); }, configurable:true });
  for (let i = 0; i < 3; i++) await ui.run('refresh().catch(reportPollingError)');
  assert.equal(value, 'Lost contact'); assert.equal(writes, 1, 'the live region is not rewritten for the same error');
  ui.get('message-dismiss').click();
  await ui.run('refresh().catch(reportPollingError)');
  assert.equal(ui.get('message-bar').hidden, true, 'a dismissed polling error does not come back while it repeats');
  failing = false; await ui.run('refresh().catch(reportPollingError)');
  failing = true; await ui.run('refresh().catch(reportPollingError)');
  assert.equal(ui.get('message-bar').hidden, false, 'a new failure after recovery is shown again');
});

test('the Files tab shows each meeting\'s agent access and saves a change with an info message', async () => {
  const saves = [];
  const ui = harness((url, options) => {
    if (url === '/api/meetings/A') return meeting('A');
    if (url === '/api/meetings/A/agent-access' && options.method === 'PUT') { saves.push(JSON.parse(options.body)); return { read:saves.at(-1).read, updatedAt:'2026-12-05T12:00:00Z' }; }
    throw new Error(url);
  }, { agentAccess:url => ({ read:url !== '/api/meetings/A/agent-access', updatedAt:null }) });
  await ui.run("openMeeting('A')");
  const box = ui.get('agent-access');
  assert.equal(box.checked, false); assert.equal(box.disabled, false);
  box.checked = true; await box.onchange();
  assert.deepEqual(saves, [{ read:true }]);
  assert.equal(box.checked, true); assert.equal(box.disabled, false);
  assert.equal(ui.get('message').textContent, 'Claude Code and Codex can read this meeting through MinuteShelf.');
  assert.equal(ui.get('message-bar').dataset.kind, 'info');
  box.checked = false; await box.onchange();
  assert.deepEqual(saves.at(-1), { read:false });
  assert.equal(ui.get('message').textContent, 'Claude Code and Codex can no longer read this meeting through MinuteShelf.');
});

test('a refused agent access change restores the switch and shows the reason', async () => {
  const ui = harness((url, options) => {
    if (url === '/api/meetings/A') return meeting('A');
    if (options.method === 'PUT') throw new Error('Restore this meeting from Recently Deleted before changing agent access.');
    throw new Error(url);
  });
  await ui.run("openMeeting('A')");
  const box = ui.get('agent-access');
  assert.equal(box.checked, true);
  box.checked = false; await box.onchange();
  assert.equal(box.checked, true); assert.equal(box.disabled, false);
  assert.match(ui.get('message').textContent, /Recently Deleted/);
  assert.equal(ui.get('message-bar').dataset.kind, 'error');
});

test('the agent access switch states what it does not control', () => {
  const html = fs.readFileSync(path.join(__dirname, '../web/recorder.html'), 'utf8');
  const card = /<section class="card agent-access-card">[\s\S]*?<\/section>/.exec(html)?.[0] || '';
  assert.match(card, /<input id="agent-access" type="checkbox" checked disabled> Claude Code and Codex can read this meeting through MinuteShelf<\/label>/);
  assert.match(card, /It cannot stop an agent you allow to read files on this Mac from opening the meeting folder directly\./);
});

const agentPack = () => ({ schemaVersion:1, glossary:[{ term:'SINDy', aliases:['sindy','cindy'], kind:'term', weight:5 }, { term:'Kubernetes', aliases:[], kind:'term', weight:3 }],
  brief:'Purpose: review the model.\n<img src=x onerror="alert(1)">', sources:[{ title:'Agenda', url:'https://example.com/agenda', retrievedAt:'2026-12-05T10:00:00Z' }, { title:'Local note', url:'javascript:alert(1)', retrievedAt:'2026-12-05T10:00:00Z' }],
  origin:{ by:'agent', agent:'claude-code', proposalId:'p1', upcomingId:null }, updatedAt:'2026-12-05T10:05:00Z' });

test('the Files tab shows an agent context pack as text, links only web sources, and saves an edited glossary', async () => {
  const puts = [], deletes = [];
  const ui = harness((url, options) => {
    if (url === '/api/meetings/A') return meeting('A');
    if (url === '/api/meetings/A/context-pack' && options.method === 'PUT') { const body = JSON.parse(options.body); puts.push(body);
      return { pack:{ ...agentPack(), glossary:body.glossary, origin:{ by:'operator', agent:null, proposalId:null, upcomingId:null }, updatedAt:'2026-12-16T13:00:00Z', briefOrigin:{ by:'agent', agent:'claude-code', updatedAt:'2026-12-05T10:05:00Z' } } }; }
    if (url === '/api/meetings/A/context-pack' && options.method === 'DELETE') { deletes.push([url, JSON.parse(options.body)]); return { deleted:true }; }
    throw new Error(url);
  }, { contextPack:agentPack });
  await ui.run("openMeeting('A')");
  assert.match(ui.get('context-origin').textContent, /^Prepared by Claude Code · /);
  assert.equal(ui.get('context-brief').textContent, agentPack().brief, 'the brief is text, never markup');
  assert.equal(ui.get('context-brief').children.length, 0);
  const [web, local] = ui.get('context-sources').children.map(item => item.children[0]);
  assert.equal(web.href, 'https://example.com/agenda'); assert.equal(web.target, '_blank'); assert.equal(web.rel, 'noopener noreferrer');
  assert.equal(local.href, undefined, 'a non-web source is shown as text'); assert.match(local.textContent, /javascript:alert/);
  assert.equal(ui.get('context-glossary').value, 'SINDy | 5\nKubernetes');
  assert.equal(ui.get('context-empty').hidden, true); assert.equal(ui.get('context-remove').hidden, false);

  ui.get('context-glossary').value = 'SINDy | 4\nKubernetes\n\nNSF';
  await ui.get('context-save').click();
  assert.deepEqual(puts, [{ glossary:[{ term:'SINDy', aliases:['sindy','cindy'], kind:'term', weight:4 }, { term:'Kubernetes', aliases:[], kind:'term', weight:3 },
    { term:'NSF', aliases:[], kind:'term', weight:3 }], ifUpdatedAt:'2026-12-05T10:05:00Z' }], 'a glossary edit sends no brief, so the server keeps the brief and its sources');
  assert.match(ui.get('context-origin').textContent, /^Brief prepared by Claude Code · Glossary edited by you · /);
  assert.equal(ui.get('message').textContent, 'Meeting context saved. Run Review & analyze again to apply the terms to the transcript.');
  assert.equal(ui.get('message-bar').dataset.kind, 'info');

  const removing = ui.get('context-remove').click(); await tick(); ui.get('confirm-accept').onclick(); await removing;
  assert.deepEqual(deletes, [['/api/meetings/A/context-pack', { ifUpdatedAt:'2026-12-16T13:00:00Z' }]]);
  assert.equal(ui.get('context-empty').hidden, false); assert.equal(ui.get('context-remove').hidden, true);
  assert.equal(ui.get('context-glossary').value, ''); assert.equal(ui.get('message').textContent, 'Meeting context removed.');
});

test('a meeting without context explains the glossary, and an invalid term is refused before saving', async () => {
  const puts = [];
  const ui = harness((url, options) => {
    if (url === '/api/meetings/A') return meeting('A');
    if (options.method === 'PUT') { puts.push(url); return agentPack(); }
    throw new Error(url);
  }, { contextPack:() => ({ httpStatus:404, error:'No context pack' }) });
  await ui.run("openMeeting('A')");
  assert.equal(ui.get('message').textContent, '', 'a missing pack is not an error');
  assert.equal(ui.get('context-empty').hidden, false); assert.equal(ui.get('context-remove').hidden, true);
  const html = fs.readFileSync(path.join(__dirname, '../web/recorder.html'), 'utf8');
  assert.match(/<p id="context-empty"[^>]*>([^<]*)/.exec(html)[1], /^An agent can prepare this through MinuteShelf, or you can type terms here\. To apply changed terms to an existing transcript, run Review &amp; analyze again\.$/);
  ui.get('context-glossary').value = 'Kubernetes\n' + 'x'.repeat(49);
  await ui.get('context-save').click();
  assert.equal(puts.length, 0); assert.match(ui.get('message').textContent, /Glossary line 2/);
  ui.get('context-glossary').value = 'Kubernetes | 9';
  await ui.get('context-save').click();
  assert.equal(puts.length, 0); assert.match(ui.get('message').textContent, /importance is a number from 1 to 5/);
});

function upcomingHarness(starts, upcoming, dismissals = []) {
  const ui = harness((url, options) => {
    if (url === '/api/record/start') { starts.push(JSON.parse(options.body)); throw new Error('stop after start'); }
    if (url.startsWith('/api/upcoming/') && url.endsWith('/dismiss')) { dismissals.push(url); return { state:'dismissed' }; }
    throw new Error(url);
  }, { upcoming });
  ui.run("localProjects = [{ id:'P', name:'Project P', meetingCount:0 }]; fillProjects($('setup-project'), 'No project'); view = 'setup';");
  ui.run("permissionState={screenRecording:'granted',microphone:'granted'}; previewID='preview'; $('window').value='7'; $('confirmed').checked=true; $('system').checked=true; setStart();");
  return ui;
}

test('New meeting offers open prepared meetings, previews the one chosen and sends it when recording starts', async () => {
  const starts = [], dismissals = [];
  const ui = upcomingHarness(starts, () => [
    { id:'u1', title:'Group meeting', startsAt:'2026-12-06T15:00:00Z', projectId:'P', participants:[], state:'open', pack:agentPack() },
    { id:'u2', title:'Already recorded', startsAt:null, projectId:null, participants:[], state:'used', pack:null },
    { id:'u3', title:'Planning', startsAt:null, projectId:null, participants:[], state:'open', pack:null }], dismissals);
  await ui.run('loadUpcoming()');
  assert.equal(ui.get('upcoming-row').hidden, false);
  assert.deepEqual(ui.get('upcoming').children.map(option => option.value), ['', 'u1', 'u3'], 'only open prepared meetings are offered');
  assert.match(ui.get('upcoming').children[1].textContent, /^Group meeting · .+ · 2 terms$/);
  assert.equal(ui.get('upcoming').value, ''); assert.equal(ui.get('upcoming-preview').hidden, true);

  ui.get('upcoming').value = 'u1'; ui.get('upcoming').onchange();
  assert.equal(ui.get('title').value, 'Group meeting'); assert.equal(ui.get('setup-project').value, 'P');
  assert.match(ui.get('upcoming-preview').textContent, /^2 terms · Prepared by Claude Code/);
  assert.match(ui.get('upcoming-preview').textContent, /Purpose: review the model\./);
  await ui.get('start').click();
  assert.equal(starts.at(-1).upcomingId, 'u1');

  ui.get('upcoming').value = ''; ui.get('upcoming').onchange();
  assert.equal(ui.get('upcoming-preview').hidden, true); assert.equal(ui.get('title').value, 'Group meeting', 'None detaches without clearing the form');
  await ui.get('start').click();
  assert.equal('upcomingId' in starts.at(-1), false);

  ui.get('upcoming').value = 'u3'; ui.get('upcoming').onchange();
  assert.match(ui.get('upcoming-preview').textContent, /No context attached/);
  await ui.get('upcoming-dismiss').click();
  assert.deepEqual(dismissals, ['/api/upcoming/u3/dismiss']);
  assert.deepEqual(ui.get('upcoming').children.map(option => option.value), ['', 'u1']); assert.equal(ui.get('upcoming').value, '');
  assert.equal(ui.get('message').textContent, 'Prepared meeting dismissed.');
});

test('when prepared meetings cannot be listed, New meeting works as before', async () => {
  const starts = [];
  const ui = upcomingHarness(starts, () => { throw new Error('Not found'); });
  await ui.run('loadUpcoming()');
  assert.equal(ui.get('upcoming-row').hidden, true); assert.equal(ui.get('message').textContent, '');
  await ui.get('start').click();
  assert.equal(starts.length, 1); assert.equal('upcomingId' in starts[0], false);
});

// The project chosen on the form is the one the meeting gets, and a
// prepared context that could not be attached is reported.
function preparedStartHarness(upcomingResult, response = {}) {
  const assignments = [], starts = [];
  const ui = harness((url, options) => {
    if (url === '/api/record/start') { starts.push(JSON.parse(options.body)); return { ...meeting('M').manifest, upcoming:upcomingResult, ...response }; }
    if (url === '/api/meetings/M/project' && options.method === 'PUT') { assignments.push(JSON.parse(options.body).projectId); return {}; }
    if (url === '/api/meetings/M') return meeting('M');
    if (url === '/api/status') return statusFixture;
    if (url === '/api/meetings') return [catalogMeeting('M')];
    if (url === '/api/projects') return [{ id:'P', name:'Project P', meetingCount:0 }];
    throw new Error(url);
  }, { upcoming:() => [
    { id:'u1', title:'Group meeting', startsAt:null, projectId:'P', participants:[], state:'open', pack:agentPack() },
    { id:'u2', title:'Planning', startsAt:null, projectId:null, participants:[], state:'open', pack:null }] });
  ui.run("localProjects = [{ id:'P', name:'Project P', meetingCount:0 }]; fillProjects($('setup-project'), 'No project'); view = 'setup'; connected = true;");
  ui.run("permissionState={screenRecording:'granted',microphone:'granted'}; previewID='preview'; previewExpiresAt=Date.now()+60000; $('window').value='7'; $('confirmed').checked=true; $('system').checked=true; setStart();");
  return { ui, assignments, starts };
}

test('No project chosen after picking a prepared meeting with a project is sent as no project', async () => {
  const { ui, assignments, starts } = preparedStartHarness({ id:'u1', attached:true, contextPack:true });
  await ui.run('loadUpcoming()');
  ui.get('upcoming').value = 'u1'; ui.get('upcoming').onchange();
  assert.equal(ui.get('setup-project').value, 'P');
  ui.get('setup-project').value = '';
  await ui.get('start').click();
  assert.equal(starts[0].projectId, null, 'the form, not the prepared meeting, decides the project, in the start request itself');
  assert.deepEqual(assignments, [], 'no second request assigns the project after the recording started');
  ui.run("view = 'setup'; previewID = 'preview'; previewExpiresAt = Date.now() + 60000; $('upcoming').value = ''; $('setup-project').value = 'P'; setStart();");
  await ui.get('start').click();
  assert.equal(starts[1].projectId, 'P');
});

test('a project the server could not assign is reported after the recording starts', async () => {
  const { ui } = preparedStartHarness(undefined, { projectId:null, projectError:'The project could not be assigned: Project not found.' });
  ui.get('setup-project').value = 'P';
  await ui.get('start').click();
  assert.equal(ui.get('message').textContent, 'Recording started. The project could not be assigned: Project not found.');
  assert.equal(ui.run('selected'), 'M');
});

test('switching to a prepared meeting without a project clears the project filled in from the previous one', async () => {
  const { ui } = preparedStartHarness({ id:'u2', attached:true, contextPack:false });
  await ui.run('loadUpcoming()');
  ui.get('upcoming').value = 'u1'; ui.get('upcoming').onchange();
  ui.get('upcoming').value = 'u2'; ui.get('upcoming').onchange();
  assert.equal(ui.get('setup-project').value, ''); assert.equal(ui.get('title').value, 'Planning');
  ui.get('title').value = 'My own title'; ui.get('setup-project').value = 'P';
  ui.get('upcoming').value = 'u1'; ui.get('upcoming').onchange();
  assert.equal(ui.get('title').value, 'My own title', 'a value the operator typed is kept');
});

test('a prepared context that could not be attached is reported after the recording starts', async () => {
  const { ui } = preparedStartHarness({ id:'u1', attached:false, error:'The context pack is damaged.' });
  await ui.run('loadUpcoming()');
  ui.get('upcoming').value = 'u1'; ui.get('upcoming').onchange();
  await ui.get('start').click();
  assert.equal(ui.get('message').textContent, 'Recording started. The prepared context could not be attached: The context pack is damaged.');
  assert.equal(ui.window.MeetingArchiveDesktop.snapshot().messageKind, 'recording');
  assert.equal(ui.run('selected'), 'M', 'the recording itself is not affected');
});

// A meeting is readable or not from the moment it exists, so New meeting asks
// for this recording before Start; the data folder's default for new meetings
// stays on the Files card and only sets where the switch starts.
test('New meeting has a switch for this recording, started from the default and sent with Start; Files keeps the default', async () => {
  const { ui, starts } = preparedStartHarness(undefined);
  ui.run("view = 'setup';");
  const html = fs.readFileSync(path.join(__dirname, '../web/recorder.html'), 'utf8');
  const setup = /<section id="setup"[\s\S]*?<section id="project-view"/.exec(html)[0], card = /<section class="card agent-access-card">[\s\S]*?<\/section>/.exec(html)[0];
  assert.match(setup, /<input id="setup-agent-read" type="checkbox"[^>]*> Claude Code and Codex can read this meeting through MinuteShelf<\/label>/);
  assert.doesNotMatch(setup, /setup-agent-default|New meetings can be read/, 'the data-folder default is not on the New meeting form');
  assert.match(card, /<input id="agent-access-default" type="checkbox"[^>]*> New meetings can be read by Claude Code and Codex through MinuteShelf<\/label>/);
  ui.run("accessDefault = { read:false, updatedAt:null }; accessDefaultError = ''; setupAgentRead = null; renderAccessDefault();");
  const box = ui.get('setup-agent-read');
  assert.equal(box.checked, false, 'the switch starts from the default'); assert.equal(box.disabled, false);
  await ui.get('start').click();
  assert.equal(starts[0].agentRead, false);
  ui.run("view = 'setup'; previewID = 'preview'; previewExpiresAt = Date.now() + 60000; setStart();");
  box.checked = true; box.onchange?.();
  ui.run("accessDefault = { read:false, updatedAt:'2026-12-16T12:00:00Z' }; renderAccessDefault();");
  assert.equal(box.checked, true, 'a default read later does not undo the operator\'s choice');
  await ui.get('start').click();
  assert.equal(starts[1].agentRead, true);
  assert.doesNotMatch(ui.get('message').textContent, /agent-access-default/, 'choosing for one recording sends nothing to the default');
});

test('with the default unknown, the switch is unknown and Start leaves the choice to the data folder', async () => {
  const { ui, starts } = preparedStartHarness(undefined);
  ui.run("view = 'setup'; accessDefault = null; accessDefaultError = 'Disk error'; setupAgentRead = null; renderAccessDefault();");
  const box = ui.get('setup-agent-read');
  assert.equal(box.indeterminate, true); assert.equal(box.checked, false, 'unknown is never shown as on');
  assert.match(ui.get('setup-agent-read-state').textContent, /Could not check the default for new meetings: Disk error/);
  await ui.get('start').click();
  assert.equal('agentRead' in starts[0], false);
});

test('the default for new meetings is changed on the Files card', async () => {
  const saves = [];
  const ui = harness((url, options) => {
    if (url === '/api/settings/agent-access-default' && options.method === 'PUT') { saves.push(JSON.parse(options.body)); return { read:saves.at(-1).read, updatedAt:'2026-12-16T12:00:00Z' }; }
    throw new Error(url);
  });
  await ui.run('loadAccessDefault()');
  const box = ui.get('agent-access-default');
  assert.equal(box.checked, true); box.checked = false; await box.onchange();
  assert.deepEqual(saves, [{ read:false }]);
  assert.match(ui.get('message').textContent, /New meetings will not be readable by Claude Code and Codex/);
});

test('agents\' recording control is one switch for the data folder, unknown until the server answers', async () => {
  const html = fs.readFileSync(path.join(__dirname, '../web/recorder.html'), 'utf8'), saves = [];
  assert.match(/<section class="card agent-access-card">[\s\S]*?<\/section>/.exec(html)[0], /<input id="agent-control" type="checkbox" disabled> Claude Code and Codex can start and stop recordings<\/label>/);
  assert.ok(html.indexOf('/recording-health.js') < html.indexOf('/recorder.js'), 'the shared rules load before the page that uses them');
  const answers = [{ httpStatus:500, error:'Disk error' }, { recording:true }];
  const ui = harness((url, options) => { if (url === '/api/settings/agent-control' && options.method === 'PUT') { saves.push(JSON.parse(options.body)); return saves.at(-1); } throw new Error(url); }, { agentControl:() => answers.shift() });
  const box = ui.get('agent-control');
  await ui.run('loadAgentControl()');
  assert.equal(box.indeterminate, true); assert.equal(box.checked, false); assert.equal(box.disabled, true); assert.match(ui.get('agent-control-state').textContent, /Disk error/);
  await ui.run('loadAgentControl()'); assert.equal(box.checked, true); assert.equal(box.disabled, false);
  box.checked = false; await box.onchange();
  assert.deepEqual(saves, [{ recording:false }]); assert.equal(box.checked, false); assert.match(ui.get('message').textContent, /can no longer start or stop recordings/);
});

test('a meeting says which agent started and stopped it, and an agent\'s Stop is not an unexpected end', () => {
  const ui = harness(), value = meeting('A'); value.startedBy = 'Claude Code'; value.stoppedBy = 'Codex'; value.manifest.capture = { endedBy:'agent', endedByAgent:'codex' };
  ui.load(value);
  assert.match(ui.get('target').textContent, / · Started by Claude Code · Stopped by Codex$/); assert.equal(ui.get('ended-notice').hidden, true);
  ui.load(meeting('B')); assert.doesNotMatch(ui.get('target').textContent, /by/);
});

test('agent access loads on its own: a failed file list does not hide it, and it is unknown until confirmed', async () => {
  const access = deferred();
  const ui = harness(url => { if (url === '/api/meetings/A' || url === '/api/meetings/B') return meeting(url.slice(-1)); throw new Error(url); },
    { artifacts:() => ({ httpStatus:500, error:'Document provenance metadata is damaged.' }), agentAccess:url => url.endsWith('/B/agent-access') ? access.promise : { read:false, updatedAt:null } });
  await ui.run("openMeeting('A')");
  const box = ui.get('agent-access');
  assert.equal(box.checked, false); assert.equal(box.disabled, false, 'access works although the file list failed');
  const opening = ui.run("openMeeting('B')"); await tick(); await tick();
  assert.equal(box.indeterminate, true); assert.equal(box.disabled, true); assert.equal(box.checked, false, 'never the previous meeting\'s value');
  assert.match(ui.get('agent-access-state').textContent, /Checking agent access/);
  access.resolve({ read:true, updatedAt:null }); await opening; await tick();
  assert.equal(box.indeterminate, false); assert.equal(box.checked, true); assert.equal(box.disabled, false);
  assert.equal(ui.get('agent-access-state').textContent, '');
});

test('an agent access read that fails offers Retry, and the switch stays unknown', async () => {
  let fail = true;
  const ui = harness(url => { if (url === '/api/meetings/A') return meeting('A'); throw new Error(url); },
    { agentAccess:() => fail ? { httpStatus:500, error:'Disk error' } : { read:false, updatedAt:null } });
  await ui.run("openMeeting('A')"); await tick();
  const box = ui.get('agent-access');
  assert.equal(box.indeterminate, true); assert.equal(box.disabled, true);
  assert.match(ui.get('agent-access-state').textContent, /Access unknown: Disk error/); assert.equal(ui.get('agent-access-retry').hidden, false);
  fail = false; await ui.get('agent-access-retry').onclick(); await tick();
  assert.equal(box.indeterminate, false); assert.equal(box.checked, false); assert.equal(box.disabled, false); assert.equal(ui.get('agent-access-retry').hidden, true);
});

test('a slow access read that started before a change cannot undo the saved change', async () => {
  let slow = null;
  const ui = harness((url, options) => {
    if (url === '/api/meetings/A') return meeting('A');
    if (url === '/api/meetings/A/agent-access' && options.method === 'PUT') return { read:JSON.parse(options.body).read, updatedAt:'2026-12-16T12:00:00Z' };
    throw new Error(url);
  }, { agentAccess:() => slow ? slow.promise : { read:true, updatedAt:null } });
  await ui.run("openMeeting('A')"); await tick();
  const box = ui.get('agent-access'); assert.equal(box.checked, true);
  slow = deferred(); const refreshing = ui.run('loadArtifacts()'); await tick();
  box.checked = false; await box.onchange();
  assert.equal(box.checked, false);
  slow.resolve({ read:true, updatedAt:null }); await refreshing; await tick();
  assert.equal(box.checked, false, 'the older read is discarded');
});

// The glossary editor keeps the operator's draft and never silently replaces
// context that changed underneath it.
function contextHarness(initial = agentPack()) {
  const server = { pack:initial, puts:[], attempts:[], deletes:0, loading:null };
  const ui = harness((url, options) => {
    if (url === '/api/meetings/A' || url === '/api/meetings/B') return meeting(url.slice(-1));
    if (url === '/api/status') return statusFixture;
    if (url === '/api/meetings') return [catalogMeeting('A'), catalogMeeting('B')];
    if (url === '/api/projects') return [];
    if (url.endsWith('/context-pack') && options.method) {
      const body = options.body ? JSON.parse(options.body) : {}; server.attempts.push([options.method, body]);
      if ('ifUpdatedAt' in body && body.ifUpdatedAt !== (server.pack?.updatedAt ?? null)) return { httpStatus:409, error:'The context pack changed since you opened it. Review the current pack, then edit it again.', pack:server.pack };
      if (options.method === 'DELETE') { server.deletes++; server.pack = null; return { deleted:true }; }
      server.puts.push(body); const { ifUpdatedAt, ...content } = body;
      server.pack = { ...server.pack, ...content, origin:{ by:'operator', agent:null, proposalId:null, upcomingId:null }, updatedAt:'2026-12-16T13:00:00Z' }; return { pack:server.pack };
    }
    throw new Error(url);
  }, { contextPack:url => url.includes('/A/') ? (server.loading ? server.loading.promise : { pack:server.pack }) : { pack:null } });
  const type = text => { ui.get('context-glossary').value = text; ui.get('context-glossary').oninput(); };
  return { ui, server, type };
}

test('the glossary is not editable until the meeting context has loaded', async () => {
  const { ui, server } = contextHarness(); server.loading = deferred();
  const opening = ui.run("openMeeting('A')"); await tick(); await tick();
  assert.equal(ui.get('context-glossary').disabled, true); assert.match(ui.get('context-state').textContent, /Loading meeting context/);
  server.loading.resolve({ pack:agentPack() }); await opening; await tick();
  assert.equal(ui.get('context-glossary').disabled, false); assert.equal(ui.get('context-glossary').value, 'SINDy | 5\nKubernetes');
});

test('an unsaved glossary survives polling and a visit to another meeting', async () => {
  const { ui, server, type } = contextHarness();
  await ui.run("openMeeting('A')"); await tick();
  type('SINDy | 5\nKubernetes\nNSF');
  assert.equal(ui.get('context-state').textContent, 'Unsaved changes');
  server.pack = { ...agentPack(), brief:'A newer brief from Codex.', origin:{ by:'agent', agent:'codex', proposalId:'p2', upcomingId:null }, updatedAt:'2026-12-16T12:30:00Z' };
  await ui.run('refresh()'); await tick();
  assert.equal(ui.get('context-glossary').value, 'SINDy | 5\nKubernetes\nNSF', 'polling keeps the draft');
  assert.equal(ui.get('context-brief').textContent, 'A newer brief from Codex.', 'the newer brief is shown');
  assert.match(ui.get('context-state').textContent, /changed since you started editing/);
  await ui.run("openMeeting('B')"); await tick(); assert.equal(ui.get('context-glossary').value, '');
  await ui.run("openMeeting('A')"); await tick();
  assert.equal(ui.get('context-glossary').value, 'SINDy | 5\nKubernetes\nNSF', 'the draft comes back with its meeting');
});

test('saving over context that changed underneath asks first and keeps the newer brief', async () => {
  const { ui, server, type } = contextHarness();
  await ui.run("openMeeting('A')"); await tick();
  type('SINDy | 5\nKubernetes\nNSF');
  server.pack = { ...agentPack(), brief:'A newer brief from Codex.', glossary:[{ term:'Codex term', aliases:[], kind:'term', weight:3 }], origin:{ by:'agent', agent:'codex', proposalId:'p2', upcomingId:null }, updatedAt:'2026-12-16T12:30:00Z' };
  const saving = ui.get('context-save').click(); await tick(); await tick();
  assert.deepEqual(server.attempts.map(([method, body]) => [method, body.ifUpdatedAt]), [['PUT', '2026-12-05T10:05:00Z']], 'the save names the pack it edits; the server refuses it');
  assert.equal(ui.get('confirm-dialog').open, true);
  assert.match(ui.get('confirm-detail').textContent, /^Prepared by Codex · .+ after you started editing\. Saving replaces its 1 glossary term with yours and keeps its latest brief and source links\.$/);
  ui.get('confirm-cancel').onclick(); await saving;
  assert.equal(server.puts.length, 0); assert.equal(ui.get('context-glossary').value, 'SINDy | 5\nKubernetes\nNSF');
  assert.equal(ui.get('context-brief').textContent, 'A newer brief from Codex.', 'the pack the server returned is shown');
  const again = ui.get('context-save').click(); await tick(); await tick();
  ui.get('confirm-accept').onclick(); await again;
  assert.equal(server.puts.length, 1); assert.equal('brief' in server.puts[0], false, 'only the glossary is sent');
  assert.equal(server.puts[0].ifUpdatedAt, '2026-12-16T12:30:00Z', 'the replacement names the pack the operator was shown');
  assert.equal(server.pack.brief, 'A newer brief from Codex.');
  assert.deepEqual(server.puts[0].glossary.map(entry => entry.term), ['SINDy', 'Kubernetes', 'NSF']);
  assert.equal(ui.get('context-state').textContent, '3 terms');
});

test('a pack that changes again while the operator decides is asked about again, never overwritten', async () => {
  const { ui, server, type } = contextHarness();
  await ui.run("openMeeting('A')"); await tick();
  type('SINDy');
  server.pack = { ...agentPack(), origin:{ by:'agent', agent:'codex', proposalId:'p2', upcomingId:null }, updatedAt:'2026-12-16T12:30:00Z' };
  const saving = ui.get('context-save').click(); await tick(); await tick();
  server.pack = { ...agentPack(), origin:{ by:'agent', agent:'codex', proposalId:'p3', upcomingId:null }, updatedAt:'2026-12-16T12:45:00Z' };
  ui.get('confirm-accept').onclick(); await tick(); await tick();
  assert.equal(server.puts.length, 0); assert.equal(ui.get('confirm-dialog').open, true, 'the newer change is shown before anything is replaced');
  ui.get('confirm-accept').onclick(); await saving;
  assert.equal(server.puts.length, 1); assert.equal(server.puts[0].ifUpdatedAt, '2026-12-16T12:45:00Z');
});

test('deleting a pack that changed since it was shown asks again with the current pack', async () => {
  const { ui, server } = contextHarness();
  await ui.run("openMeeting('A')"); await tick();
  server.pack = { ...agentPack(), brief:'Rewritten by Codex.', origin:{ by:'agent', agent:'codex', proposalId:'p2', upcomingId:null }, updatedAt:'2026-12-16T12:30:00Z' };
  const deleting = ui.get('context-remove').click(); await tick();
  ui.get('confirm-accept').onclick(); await tick(); await tick();
  assert.deepEqual(server.attempts, [['DELETE', { ifUpdatedAt:'2026-12-05T10:05:00Z' }]]); assert.equal(server.deletes, 0);
  assert.equal(ui.get('confirm-heading').textContent, 'Meeting context changed');
  assert.match(ui.get('confirm-detail').textContent, /^Prepared by Codex · .+ after you opened it\. Delete it anyway\?$/);
  ui.get('confirm-accept').onclick(); await deleting;
  assert.equal(server.deletes, 1); assert.deepEqual(server.attempts.at(-1), ['DELETE', { ifUpdatedAt:'2026-12-16T12:30:00Z' }]);
  assert.equal(ui.get('message').textContent, 'Meeting context removed.');
});

test('the context line names who wrote the brief apart from who last edited the glossary', async () => {
  const { ui, server } = contextHarness({ ...agentPack(), origin:{ by:'operator', agent:null, proposalId:null, upcomingId:null }, briefOrigin:{ by:'agent', agent:'codex', updatedAt:'2026-12-05T10:00:00Z' } });
  await ui.run("openMeeting('A')"); await tick();
  assert.match(ui.get('context-origin').textContent, /^Brief prepared by Codex · Glossary edited by you · Dec 5, /);
  server.pack = { ...agentPack(), briefOrigin:null, updatedAt:'2026-12-06T10:00:00Z' };
  await ui.run('refresh()'); await tick();
  assert.match(ui.get('context-origin').textContent, /^Prepared by Claude Code · Dec 6, /, 'a pack from before briefOrigin: its author wrote the brief');
  server.pack = { ...agentPack(), brief:'', origin:{ by:'operator', agent:null, proposalId:null, upcomingId:null }, briefOrigin:null, updatedAt:'2026-12-07T10:00:00Z' };
  await ui.run('refresh()'); await tick();
  assert.match(ui.get('context-origin').textContent, /^Edited by you · Dec 7, /);
});

test('deleting the meeting context asks first and names what will be lost', async () => {
  const { ui, server } = contextHarness();
  await ui.run("openMeeting('A')"); await tick();
  assert.equal(ui.get('context-remove').textContent || /id="context-remove"[^>]*>([^<]*)/.exec(fs.readFileSync(path.join(__dirname, '../web/recorder.html'), 'utf8'))[1], 'Delete meeting context…');
  let deleting = ui.get('context-remove').click(); await tick();
  assert.equal(ui.get('confirm-dialog').open, true); assert.equal(ui.get('confirm-heading').textContent, 'Delete meeting context?');
  assert.equal(ui.get('confirm-detail').textContent, `This deletes the brief (${agentPack().brief.length} characters), 2 source links and 2 glossary terms from this meeting. It cannot be undone.`);
  ui.get('confirm-cancel').onclick(); await deleting; assert.equal(server.deletes, 0);
  deleting = ui.get('context-remove').click(); await tick(); ui.get('confirm-accept').onclick(); await deleting;
  assert.equal(server.deletes, 1); assert.equal(ui.get('message').textContent, 'Meeting context removed.');
});

test('glossary lines follow the server rules: weight 3 without a number, one term per spelling, full-width separator', async () => {
  const { ui, server, type } = contextHarness();
  await ui.run("openMeeting('A')"); await tick();
  type('IoT\nSINDy\niot');
  await ui.get('context-save').click();
  assert.equal(server.puts.length, 0); assert.equal(ui.get('message').textContent, 'Glossary lines 1 and 3 have the same term: IoT.');
  type('SINDy\nScreenCaptureKit｜4\nCafé');
  await ui.get('context-save').click();
  assert.deepEqual(server.puts.at(-1).glossary.map(entry => [entry.term, entry.weight]), [['SINDy', 3], ['ScreenCaptureKit', 4], ['Café', 3]], 'removing | 5 gives importance 3, as the hint says');
  const html = fs.readFileSync(path.join(__dirname, '../web/recorder.html'), 'utf8');
  const card = /<section class="card context-card"[\s\S]*?<\/section>/.exec(html)[0];
  assert.match(card, /English speech/); assert.match(card, /Chinese/); assert.match(card, /3 if there is no number/); assert.match(card, /capital letters/);
  assert.match(card, /sounds like an ordinary word or a name that will also be spoken/, 'the glossary can turn Cindy into SINDy');
});

// A recording the operator did not stop says why on its meeting page until
// dismissed, and low storage during a recording is in its health line.
test('a recording that ended without Stop shows why on its page until dismissed', () => {
  const ui = harness(), value = withPicture(meeting('A'));
  value.manifest.capture = { endedBy:'recorder', endDetail:'Less than 100 MB free; recording stopped to finalize existing media' };
  ui.load(value);
  assert.equal(ui.get('ended-notice').hidden, false);
  assert.equal(ui.get('ended-text').textContent, 'This recording stopped without you stopping it. Less than 100 MB free; recording stopped to finalize existing media. What was recorded until then is saved.');
  ui.get('ended-dismiss').onclick();
  assert.equal(ui.get('ended-notice').hidden, true);
  ui.run('renderMeeting(fixture, false)'); assert.equal(ui.get('ended-notice').hidden, true, 'a poll does not bring it back');
  const signal = meeting('B'); signal.manifest.capture = { endedBy:'signal' }; signal.manifest.interruptedTail = ['video-3.mp4.partial']; ui.load(signal);
  assert.equal(ui.get('ended-text').textContent, 'This recording stopped without you stopping it. macOS asked the recorder to quit. Unfinished media was kept: use Recover unfinished media.');
  const stopped = meeting('C'); stopped.manifest.capture = { endedBy:'operator' }; ui.load(stopped);
  assert.equal(ui.get('ended-notice').hidden, true);
  ui.load(value); assert.equal(ui.get('ended-notice').hidden, true, 'dismissed stays dismissed');
});

// The testers killed the recorder: the service marks the capture ended by the
// recorder. Recovery empties interruptedTail; recovered media is saved media.
test('a recorder that crashed says so, and a recovered meeting is not shown as failed', () => {
  const ui = harness(undefined, { native:true }), value = meeting('K');
  value.manifest.status = 'needs-recovery'; // As the service computes it.
  value.manifest.capture = { state:'recording', endedBy:'recorder', endDetail:'The recorder ended without saving its final status.' };
  value.manifest.interruptedTail = ['microphone-000001.partial.wav', 'system-000001.partial.wav', 'video-000001.partial.mp4'];
  ui.load(value);
  assert.equal(ui.get('ended-notice').hidden, false);
  assert.equal(ui.get('ended-text').textContent, 'This recording stopped without you stopping it. The recorder ended without saving its final status. Unfinished media was kept: use Recover unfinished media.');
  assert.equal(ui.get('recover').hidden, false);
  // Killed before its first segment: nothing is saved yet, but the unfinished
  // media can be recovered, so the meeting needs recovery, not failed.
  assert.equal(ui.get('state').textContent, 'Needs recovery');
  ui.run('meetingCatalog = [fixture.manifest]; renderLibrary()');
  assert.match(ui.get('library-list').textContent, /Needs recovery/);
  assert.doesNotMatch(ui.get('library-list').textContent, /Recording failed/);
  assert.equal(ui.window.MeetingArchiveDesktop.snapshot().meetings[0].status, 'needs-recovery', 'the native list shows the same');
  // Each read returns a new manifest, as the service does.
  value.manifest = { ...value.manifest, interruptedTail:[], status:'partial',
    recovered:[{ kind:'system', file:'system-000001-recovered.wav', recovered:true, startPTS:{ seconds:0 }, endPTS:{ seconds:3 } }] };
  ui.run('meetingCatalog = [fixture.manifest]; renderMeeting(fixture, false)');
  assert.equal(ui.get('recover').hidden, true);
  assert.equal(ui.get('state').textContent, 'Partially saved · Gaps detected');
  assert.equal(ui.window.MeetingArchiveDesktop.snapshot().meetings[0].status, 'partial', 'the native list shows the same');
  assert.equal(ui.get('ended-text').textContent, 'This recording stopped without you stopping it. The recorder ended without saving its final status. What was recorded until then is saved.');
});

// A meeting whose recorder ended before anything usable was saved has a length (the recorder's last report) but no
// media: it offers neither Play nor Export, and says plainly that nothing playable was saved.
test('a meeting with no playable media offers neither Play nor Export and says nothing playable was saved', async () => {
  const ui = harness(undefined, { playback:() => { throw new Error('No playback request for a meeting without media'); } }), value = meeting('E');
  value.manifest.status = 'failed'; value.manifest.durationSeconds = 8;
  value.manifest.capture = { state:'failed', endedBy:'recorder', endDetail:'The recorder ended without saving its final status.' };
  value.manifest.unrecoverable = [{ file:'microphone-000001.partial.wav', reason:'The file is not a WAV recording that MinuteShelf can read.' }];
  ui.load(value);
  await ui.run("openMeeting('E')").catch(() => {}); await tick();
  assert.equal(ui.run('canPlayMeeting()'), false);
  assert.equal(ui.get('play-session').disabled, true, 'Play does not run a clock through nothing');
  assert.equal(ui.get('playback-state').textContent, 'Nothing playable was saved for this meeting.');
  assert.doesNotMatch(ui.get('playback-state').textContent, /audio/i, 'not "video-only" or "No audio" without a picture');
  ui.run('artifactState = { entries:[], exports:[] }; renderExports([])');
  assert.equal(ui.get('export-media').disabled, true, 'nothing to export');
  assert.match(ui.get('export-state').textContent, /Nothing playable was saved/);
  assert.equal(ui.get('ended-text').textContent, 'This recording stopped without you stopping it. The recorder ended without saving its final status. Some unfinished media could not be recovered; the original unfinished files are kept in the meeting folder. Nothing playable was saved.');
  value.manifest.unrecoverable = []; ui.load(value);
  assert.doesNotMatch(ui.get('ended-text').textContent, /What was recorded until then is saved/);
  assert.match(ui.get('ended-text').textContent, /Nothing playable was saved\.$/);
  // A Recover that saves a picture: the next read of the meeting offers Play at once, without reopening it.
  ui.run(`fixture = { ...fixture, manifest:{ ...fixture.manifest, status:'partial', recovered:[{ kind:'video', file:'video-000001-recovered.mp4', recovered:true, startPTS:{ seconds:0 }, endPTS:{ seconds:8 } }] } }; renderMeeting(fixture, false)`);
  assert.equal(ui.get('playback-state').textContent, 'No audio was recorded for this meeting.');
  assert.equal(ui.get('play-session').disabled, false);
  ui.run('artifactState = { entries:[], exports:[] }; renderExports([])'); assert.equal(ui.get('export-media').disabled, false);
  // One that saves audio: Playback no longer says nothing was saved.
  ui.load(value);
  ui.run(`fixture = { ...fixture, manifest:{ ...fixture.manifest, status:'partial', recovered:[{ kind:'system', file:'system-000001-recovered.wav', recovered:true, startPTS:{ seconds:0 }, endPTS:{ seconds:8 } }] } }; renderMeeting(fixture, false)`);
  assert.doesNotMatch(ui.get('playback-state').textContent, /Nothing playable/);
});
// The testers' crash left two WAVs that recovered and an MP4 that did not.
// The service moves a tail that failed to manifest.unrecoverable; Recover is
// for what is still unfinished, and only an explicit Try again retries the rest.
test('Recover is offered only while unfinished media is left, and media that could not be recovered has its own Try again', async () => {
  const posts = [];
  const ui = harness((url, options) => {
    if (url === '/api/meetings/K/recover') { posts.push(JSON.parse(options.body)); return [{ file:'video-000001.partial.mp4', status:'unrecoverable', error:'The unfinished MP4 contains no playable fragments.' }]; }
    if (url === '/api/status') return { active:[], freeBytes:100e9, nativeBuilt:true, archivePath:'/test' };
    if (url === '/api/meetings' || url === '/api/projects') return [];
    if (url === '/api/meetings/K') return value;
    throw new Error(url);
  }), value = meeting('K');
  value.manifest.status = 'partial';
  value.manifest.capture = { state:'partial', endedBy:'recorder', endDetail:'The recorder ended without saving its final status.' };
  value.manifest.recovered = [{ kind:'system', file:'system-000001-recovered.wav', recovered:true, startPTS:{ seconds:0 }, endPTS:{ seconds:3 } }];
  value.manifest.unrecoverable = [{ file:'video-000001.partial.mp4', reason:'The unfinished MP4 contains no playable fragments.' }];
  ui.load(value);
  assert.equal(ui.get('recover').hidden, true, 'nothing recoverable is left');
  assert.equal(ui.get('retry-recovery').hidden, false);
  assert.equal(ui.get('ended-text').textContent, 'This recording stopped without you stopping it. The recorder ended without saving its final status. Some unfinished media could not be recovered; the original unfinished files are kept in the meeting folder.');
  assert.deepEqual(ui.get('gaps').children.map(row => row.textContent), ['video-000001.partial.mp4 could not be recovered; the original unfinished file is kept in the meeting folder. The unfinished MP4 contains no playable fragments.']);
  assert.equal(ui.get('capture-warning').hidden, false);
  await ui.get('retry-recovery').click();
  assert.deepEqual(posts, [{ retryUnrecoverable:true }]);
  assert.equal(ui.get('message').textContent, 'Recovered 0 unfinished segments; 1 could not be recovered. The original files are kept.');
  value.manifest.interruptedTail = ['microphone-000002.partial.wav'];
  ui.run('renderMeeting(fixture, false)');
  assert.equal(ui.get('recover').hidden, false);
  assert.equal(ui.get('ended-text').textContent, 'This recording stopped without you stopping it. The recorder ended without saving its final status. Unfinished media was kept: use Recover unfinished media.');
  await ui.get('recover').click();
  assert.deepEqual(posts[1], {}, 'Recover alone never retries what could not be recovered');
  value.manifest.unrecoverable = []; value.manifest.interruptedTail = [];
  ui.run('renderMeeting(fixture, false)');
  assert.equal(ui.get('retry-recovery').hidden, true);
});

test('a prepared context that failed to attach is shown on the meeting page until dismissed', () => {
  const ui = harness(), value = meeting('A');
  value.upcomingAttachment = { upcomingId:'u-1', attached:false, error:'The context pack is damaged.', at:'2026-12-16T12:00:00Z' };
  ui.load(value);
  assert.equal(ui.get('attachment-notice').hidden, false);
  assert.equal(ui.get('attachment-text').textContent, 'The prepared meeting\'s context could not be attached when this recording started: The context pack is damaged. Its glossary and brief are not in this meeting; add terms under Meeting context on the Files tab.');
  ui.get('attachment-dismiss').onclick();
  assert.equal(ui.get('attachment-notice').hidden, true);
  ui.run('renderMeeting(fixture, false)'); assert.equal(ui.get('attachment-notice').hidden, true, 'a poll does not bring it back');
  const unmarked = meeting('B'); unmarked.upcomingAttachment = { upcomingId:'u-2', attached:true, contextPack:true, error:'The prepared meeting could not be marked as recorded: Disk full', at:'2026-12-16T12:00:00Z' };
  ui.load(unmarked);
  assert.equal(ui.get('attachment-text').textContent, 'The prepared context was attached. The prepared meeting could not be marked as recorded: Disk full. It may still be offered under Prepared meeting; dismiss it there.');
  const attached = meeting('C'); attached.upcomingAttachment = { upcomingId:'u-3', attached:true, contextPack:true, at:'2026-12-16T12:00:00Z' };
  ui.load(attached); assert.equal(ui.get('attachment-notice').hidden, true);
  ui.load(meeting('D')); assert.equal(ui.get('attachment-notice').hidden, true, 'no attachment, no notice');
  ui.load(value); assert.equal(ui.get('attachment-notice').hidden, true, 'dismissed stays dismissed');
});

test('low storage during a recording is in the health line, also when paused', () => {
  const ui = harness(), value = meeting('A');
  value.manifest.status = 'recording'; value.manifest.selection = { window:{ app:'Test', title:'Test' }, microphone:false, systemAudio:true };
  value.manifest.capture = { videoAvailable:true, freeBytes:1.5e9, audioSources:{ system:{ state:'live' } } };
  ui.load(value);
  assert.equal(ui.get('capture-warning').hidden, false);
  assert.equal(ui.get('capture-warning').textContent, 'Low storage: 1.5 GB free. Recording stops on its own when less than 100 MB is free.');
  value.manifest.status = 'paused'; ui.load(value);
  assert.match(ui.get('capture-warning').textContent, /^Low storage: 1\.5 GB free/);
  value.manifest.status = 'recording'; value.manifest.capture.freeBytes = 5e9; ui.load(value);
  assert.equal(ui.get('capture-warning').hidden, true);
});

// ui 34: a bookmark draft belongs to its meeting.
test('bookmark text can be typed only for a running recording and stays with its meeting', async () => {
  const sent = deferred(), posts = [];
  const ui = harness((url, options) => { if (url.endsWith('/bookmark')) { posts.push([url, JSON.parse(options.body).text]); return sent.promise; } throw new Error(url); });
  const live = id => { const value = meeting(id); value.manifest.status = 'recording'; value.manifest.selection = { window:{ app:'Test', title:'Test' }, microphone:false, systemAudio:true }; value.manifest.capture = { videoAvailable:true }; return value; };
  ui.load(meeting('S')); assert.equal(ui.get('bookmark-text').disabled, true, 'a saved meeting takes no bookmark text');
  ui.load(live('A')); assert.equal(ui.get('bookmark-text').disabled, false);
  ui.get('bookmark-text').value = 'Revisit the budget'; ui.get('bookmark-text').oninput();
  ui.load(meeting('S')); assert.equal(ui.get('bookmark-text').value, '', 'the draft does not follow to another meeting');
  ui.load(live('A')); assert.equal(ui.get('bookmark-text').value, 'Revisit the budget');
  const adding = ui.get('bookmark').onclick(); await tick();
  ui.get('bookmark-text').value = 'A second thought'; ui.get('bookmark-text').oninput();
  sent.resolve({}); await adding.catch(() => {});
  assert.deepEqual(posts, [['/api/meetings/A/bookmark', 'Revisit the budget']]);
  assert.equal(ui.get('bookmark-text').value, 'A second thought', 'a finished request clears only the text it sent');
});

// ui 51: Files never shows another meeting's export state.
test('Files resets export state for each meeting and explains an export blocked by another recording', async () => {
  const ui = harness(url => { if (url === '/api/meetings/A' || url === '/api/meetings/B') return meeting(url.slice(-1)); throw new Error(url); }, {
    artifacts:url => url.includes('/A/') ? { folder:'/a', documents:[], entries:[{ path:'exports/a.mp4' }], generatedContentAvailable:false,
      exports:[{ id:'e1', status:'processing', progress:0.5, createdAt:'2026-12-16T10:00:00Z', files:[] }] } : { httpStatus:500, error:'Disk error' } });
  await ui.run("openMeeting('A')"); await tick();
  assert.match(ui.get('export-state').textContent, /^Exporting/); assert.equal(ui.get('export-cancel').hidden, false);
  await ui.run("openMeeting('B')"); await tick();
  assert.doesNotMatch(ui.get('export-state').textContent, /Exporting/);
  assert.equal(ui.get('export-state').textContent, 'Files could not be loaded. Use Refresh files to try again.');
  assert.equal(ui.get('export-cancel').hidden, true); assert.equal(ui.get('export-cancel').dataset.job, '');
  assert.equal(ui.get('export-media').disabled, true);
  ui.run("desktopStatus = { active:[{ id:'R', status:'recording' }] }; renderExports([])");
  assert.equal(ui.get('export-media').disabled, true);
  assert.equal(ui.get('export-state').textContent, 'Export is available after the active recording is saved.');
});

// ui 39: the gap message sits on the dark media surface in every appearance.
test('the video gap text is readable on the media surface in light, dark and increased contrast', () => {
  const css = fs.readFileSync(path.join(__dirname, '../web/recorder.css'), 'utf8');
  const color = /\.video-gap \{[^}]*?[^-]color: var\((--[a-z-]+)\)/.exec(css)[1];
  const values = name => [...css.matchAll(new RegExp(`${name}: (#[0-9a-f]{6});`, 'g'))].map(m => m[1]);
  const luminance = hex => { const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(c => c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  const contrast = (a, b) => { const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  for (const text of values(color)) for (const surface of values('--media-surface')) assert.ok(contrast(text, surface) >= 7, `${text} on ${surface} is ${contrast(text, surface).toFixed(2)}:1`);
});

// ui 72: internal ids and developer caveats stay out of the page's own text.
test('the page words recording events, files and errors for the operator, not in internal terms', async () => {
  const html = fs.readFileSync(path.join(__dirname, '../web/recorder.html'), 'utf8');
  const js = ['recorder.js', 'analysis.js'].map(name => fs.readFileSync(path.join(__dirname, '../web', name), 'utf8')).join('\n');
  for (const phrase of [/Restart the local service/, /Uncommitted tail/, /tail file/, /Long-session reliability/, /No sample offset was invented/, /Other sources were not substituted/,
    /Download manifest/, /text, startMs, endMs/, /HTTP \$\{/, /The recorder helper is missing/, /Originals preserved/])
    assert.doesNotMatch(html + js, phrase);
  const ui = harness(), value = meeting('A');
  value.manifest.gaps = [{ event:'gap', source:'microphone', reason:'callback-silence', detail:'callback-silence', pts:{ seconds:1 } },
    { event:'warning', reason:'commit-backlog', pts:{ seconds:2 } }, { event:'gap', source:'video', reason:'some-new-code', pts:{ seconds:3 } }];
  value.manifest.interruptedTail = ['video-3.mp4.partial']; value.manifest.status = 'mystery-state';
  ui.load(value);
  const rows = ui.get('gaps').children.map(row => row.textContent);
  assert.match(rows[0], /^00:01 · Media gap · Microphone · The source stopped sending audio$/);
  assert.match(rows[1], /^00:02 · Warning · Saving fell behind$/);
  assert.match(rows[2], /^00:03 · Media gap · Picture$/, 'an unknown code is left out, not shown raw');
  assert.equal(rows[3], 'Unfinished recording segment: video-3.mp4.partial. Recovery keeps the original file.');
  assert.equal(ui.get('state').textContent, 'Status unavailable');
  ui.load(meeting('B')); assert.equal(ui.get('gaps').textContent, 'No recording issues were reported.');
});

