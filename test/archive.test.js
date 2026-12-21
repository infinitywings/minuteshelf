const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { ArchiveStore, atomicWrite, recoverWav } = require('../server/archive-store');
const { createRecorderServer } = require('../server/index');
const { defaults, load } = require('../server/archive-config');
const { SessionManager } = require('../server/archive-session');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'meeting-test-'));
  t.after(() => fs.rmSync(root, { recursive:true, force:true }));
  const store = new ArchiveStore(root);
  const manifest = store.create({ window:{id:8,title:'Test',app:'Test'}, microphone:false, systemAudio:false }, defaults.recording, '测试会议');
  return { root, store, manifest };
}
function request(port, target, { method='GET', headers={}, body } = {}) {
  return new Promise((resolve,reject)=> {
    const req = http.request({ host:'127.0.0.1',port,path:target,method,headers },res=> {
      const chunks=[]; res.on('data',c=>chunks.push(c)); res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body:Buffer.concat(chunks)}));
    }); req.on('error',reject); if(body) req.write(JSON.stringify(body)); req.end();
  });
}
test('raw archives survive truncated event logs and interrupted native tails', t => {
  const {store,manifest:m} = fixture(t), raw=store.raw(m.id);
  fs.writeFileSync(path.join(raw,'video-000001.mp4'),'committed');
  atomicWrite(path.join(raw,'video-000001.json'),JSON.stringify({kind:'video',file:'video-000001.mp4',status:'complete',startPTS:{seconds:100},endPTS:{seconds:110}}));
  fs.writeFileSync(path.join(raw,'video-000002.partial.mp4'),'tail');
  fs.writeFileSync(path.join(raw,'capture_events.jsonl'),'\n{"event":"gap","reason":"test"}\n{"event":');
  m.status='recording'; store.save(m);
  const result=store.refresh(m.id);
  assert.equal(result.status,'partial'); assert.equal(result.segments.length,1);
  assert.deepEqual(result.interruptedTail,['video-000002.partial.mp4']);
  assert.equal(fs.readFileSync(path.join(raw,'video-000001.mp4'),'utf8'),'committed');
  assert.throws(()=>store.dir('../private')); assert.throws(()=>store.media(m.id,'../capture_events.jsonl'));
});
test('Node restart discovers the same independent native host', t=> {
  const {root,store,manifest:m}=fixture(t);
  atomicWrite(path.join(store.raw(m.id),'capture-status.json'),JSON.stringify({pid:process.pid,hostID:'fixture-host',state:'recording',updatedAt:new Date().toISOString()}));
  assert.equal(new ArchiveStore(root).active()[0].id,m.id);
  assert.equal(new ArchiveStore(root).active()[0].capture.hostID,'fixture-host');
});
test('refreshing an unchanged archive does not rewrite its manifest, and a new capture event is still saved', t => {
  const {store,manifest:m} = fixture(t), raw = store.raw(m.id), file = path.join(store.dir(m.id),'manifest.json');
  fs.writeFileSync(path.join(raw,'capture_events.jsonl'), JSON.stringify({event:'stopped',clean:true})+'\n');
  store.refresh(m.id);
  const before = fs.statSync(file).ino;
  for (let i=0;i<5;i++) store.refresh(m.id);
  assert.equal(fs.statSync(file).ino, before);
  fs.appendFileSync(path.join(raw,'capture_events.jsonl'), JSON.stringify({event:'bookmark',text:'New evidence',pts:{seconds:1}})+'\n');
  assert.equal(store.refresh(m.id).bookmarks.length, 1);
  assert.equal(store.manifest(m.id).bookmarks[0].text, 'New evidence');
});
test('a stopped native status does not keep a stale starting manifest active', t => {
  const { store, manifest:m } = fixture(t);
  atomicWrite(path.join(store.raw(m.id), 'capture-status.json'), JSON.stringify({ pid: process.pid, state: 'recorded', updatedAt: new Date().toISOString() }));
  assert.deepEqual(store.active(), []);
});
test('directory snapshots tolerate a native partial commit and atomic status rename', t => {
  const {store,manifest:m}=fixture(t), raw=store.raw(m.id);
  m.status='recording';store.save(m);
  fs.writeFileSync(path.join(raw,'capture_events.jsonl'),JSON.stringify({event:'stopped',clean:true})+'\n');
  const partial=path.join(raw,'video-000001.partial.mp4'), final=path.join(raw,'video-000001.mp4');
  const temporary=path.join(raw,'capture-status.json.tmp-fixture');
  fs.writeFileSync(partial,'committed video');fs.writeFileSync(temporary,'{"state":"recorded"}');
  const originalStat=fs.statSync;let commits=0;
  t.mock.method(fs,'statSync',function(file,...args) {
    if(file===partial && fs.existsSync(partial)) {
      fs.renameSync(partial,final);commits++;
      atomicWrite(path.join(raw,'video-000001.json'),JSON.stringify({kind:'video',file:'video-000001.mp4',status:'complete',startPTS:{seconds:100},endPTS:{seconds:101}}));
    }
    if(file===temporary && fs.existsSync(temporary)) { fs.renameSync(temporary,path.join(raw,'capture-status.json'));commits++; }
    return originalStat.call(fs,file,...args);
  });
  const during=store.refresh(m.id);
  assert.equal(commits,2);assert.equal(during.status,'recorded');assert.deepEqual(during.interruptedTail,[]);
  const after=store.refresh(m.id);assert.equal(after.segments.length,1);assert.equal(after.segments[0].bytes,15);
  assert.equal(fs.readFileSync(final,'utf8'),'committed video');
});
test('archive inventory does not hide unrelated filesystem errors', t => {
  const {store,manifest:m}=fixture(t), blocked=path.join(store.raw(m.id),'unreadable.bin');fs.writeFileSync(blocked,'x');
  const originalStat=fs.statSync;
  t.mock.method(fs,'statSync',function(file,...args) {
    if(file===blocked) throw Object.assign(new Error('test permission denial'),{code:'EACCES'});
    return originalStat.call(fs,file,...args);
  });
  assert.throws(()=>store.refresh(m.id),{code:'EACCES'});
  const [entry]=store.list();
  assert.equal(entry.status,'unavailable');assert.equal(entry.archiveError.code,'EACCES');assert.match(entry.archiveError.message,/test permission denial/);
});
test('one damaged meeting folder does not break the meeting list; missing notes read as empty', async t => {
  const {root,store,manifest:healthy}=fixture(t);
  const noRaw=store.create({window:{id:1,title:'x'}},defaults.recording,'No raw folder'), noNotes=store.create({window:{id:1,title:'x'}},defaults.recording,'No notes file');
  for (const m of [healthy,noRaw,noNotes]) { m.status='failed'; store.save(m); }
  fs.rmSync(store.raw(noRaw.id),{recursive:true}); fs.rmSync(path.join(store.dir(noNotes.id),'user_notes.md'));
  const runtime=createRecorderServer({dataDir:root,config:defaults,store,token:'damaged'});
  await new Promise(resolve=>runtime.server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>runtime.server.close(resolve)));
  const port=runtime.server.address().port, headers={Authorization:'Bearer damaged'};
  const response=await request(port,'/api/meetings',{headers}); assert.equal(response.status,200);
  const byId=Object.fromEntries(JSON.parse(response.body).map(m=>[m.id,m]));
  assert.equal(Object.keys(byId).length,3);
  assert.equal(byId[noRaw.id].status,'unavailable'); assert.equal(byId[noRaw.id].title,'Unavailable meeting'); assert.equal(byId[noRaw.id].archiveError.code,'ENOENT');
  assert.equal(byId[noNotes.id].title,'No notes file'); assert.equal(byId[noNotes.id].notesPreview,'');
  assert.equal(byId[healthy.id].title,'测试会议');
  const detail=await request(port,`/api/meetings/${noNotes.id}`,{headers}); assert.equal(detail.status,200); assert.equal(JSON.parse(detail.body).notes,'');
});
test('damaged historical manifest remains visible without blocking new recording preflight', async t => {
  const {store,manifest:m}=fixture(t), file=path.join(store.dir(m.id),'manifest.json');
  const original='{broken-manifest';fs.writeFileSync(file,original);
  const damaged=store.list()[0];assert.equal(damaged.status,'unavailable');assert.equal(damaged.archiveError.code,'MANIFEST_INVALID');
  assert.equal(store.active().length,0);assert.equal(fs.readFileSync(file,'utf8'),original);
  const sessions=new SessionManager(store,defaults,'/does/not/exist');let sourcesCalled=false;
  sessions.permissions=async()=>({screenRecording:'granted',microphone:'granted'});
  sessions.sources=async()=>{sourcesCalled=true;return {windows:[],microphones:[]};};
  sessions.previews.set('test-preview',{windowID:8,expires:Date.now()+10000});
  await assert.rejects(sessions.start({previewID:'test-preview',windowID:8,confirmed:true,microphone:false,systemAudio:false,fps:15}),/window is no longer available/);
  assert.equal(sourcesCalled,true);assert.equal(fs.readFileSync(file,'utf8'),original);
});
test('a live native host still blocks recording when its manifest is corrupt or missing', async t => {
  const {store,manifest:m}=fixture(t), file=path.join(store.dir(m.id),'manifest.json');
  atomicWrite(path.join(store.raw(m.id),'capture-status.json'),JSON.stringify({pid:process.pid,hostID:'live-corrupt-fixture',state:'recording',updatedAt:new Date().toISOString()}));
  const sessions=new SessionManager(store,defaults,'/does/not/exist');let sourcesCalled=false;
  sessions.sources=async()=>{sourcesCalled=true;return {windows:[],microphones:[]};};
  for(const remove of [false,true]) {
    if(remove) fs.unlinkSync(file);else fs.writeFileSync(file,'{broken');
    const active=store.active();assert.equal(active.length,1);assert.equal(active[0].id,m.id);assert.equal(active[0].capture.hostID,'live-corrupt-fixture');
    assert.equal(active[0].archiveError.code,remove?'MANIFEST_MISSING':'MANIFEST_INVALID');
    await assert.rejects(sessions.start({}),{statusCode:409});
  }
  assert.equal(sourcesCalled,false);
});
test('WAV crash repair preserves raw bytes and drops only incomplete sample frames', t=> {
  const {root}=fixture(t); const original=path.join(root,'input.wav'), recovered=path.join(root,'output.wav');
  const buffer=Buffer.alloc(44+401); buffer.write('RIFF',0);buffer.writeUInt32LE(0,4);buffer.write('WAVEfmt ',8);buffer.writeUInt32LE(16,16);
  buffer.writeUInt16LE(1,20);buffer.writeUInt16LE(2,22);buffer.writeUInt32LE(48000,24);buffer.writeUInt32LE(192000,28);buffer.writeUInt16LE(4,32);buffer.writeUInt16LE(16,34);buffer.write('data',36);buffer.writeUInt32LE(0,40);
  fs.writeFileSync(original,buffer); const digest=crypto.createHash('sha256').update(buffer).digest('hex');
  const result=recoverWav(original,recovered); assert.equal(result.frames,100);assert.equal(result.truncatedBytes,1);
  assert.equal(fs.readFileSync(recovered).readUInt32LE(40),400);
  assert.equal(crypto.createHash('sha256').update(fs.readFileSync(original)).digest('hex'),digest);
});
test('proposal/unsafe settings fail closed; recorder does not load AI/MCP', t=> {
  const {root}=fixture(t);
  for(const config of [{schemaVersion:'2-proposal'},{server:{host:'0.0.0.0'}},{processing:{enabled:true}},{mcp:{enabled:true}}]) {
    fs.writeFileSync(path.join(root,'recorder-config.json'),JSON.stringify(config)); assert.throws(()=>load(root));
  }
});
test('start requires a recent preview and explicit input decisions before native capture', async t=> {
  const {store}=fixture(t); const sessions=new SessionManager(store,defaults,'/does/not/exist');
  // Remove fixture from the active starting state before testing validation.
  const m=store.list()[0];m.status='failed';store.save(m);
  await assert.rejects(sessions.start({windowID:10}),/preview/);
});
test('HTTP blocks unauthenticated, hostile origins and hosts; media supports ranges',async t=> {
  const {root,store,manifest:m}=fixture(t),raw=store.raw(m.id);
  fs.writeFileSync(path.join(raw,'video-000001.mp4'),'0123456789');
  atomicWrite(path.join(raw,'video-000001.json'),JSON.stringify({kind:'video',file:'video-000001.mp4',status:'complete',startPTS:{seconds:100},endPTS:{seconds:110}}));
  const runtime=createRecorderServer({dataDir:root,config:defaults,store,token:'test-only-token'});
  await new Promise(resolve=>runtime.server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>runtime.server.close(resolve)));const port=runtime.server.address().port;
  assert.equal((await request(port,'/api/meetings')).status,401);
  assert.equal((await request(port,'/api/meetings',{headers:{Authorization:'Bearer test-only-token',Origin:'https://attacker.example'}})).status,403);
  assert.equal((await request(port,'/',{headers:{Host:`attacker.example:${port}`}})).status,403);
  const auth=await request(port,'/api/session',{method:'POST',body:{token:'test-only-token'}});assert.equal(auth.status,200);
  assert.match(auth.headers['set-cookie'][0],/HttpOnly; SameSite=Strict/);const cookie=auth.headers['set-cookie'][0].split(';')[0];
  assert.equal((await request(port,'/api/meetings',{headers:{Cookie:cookie}})).status,200);
  const range=await request(port,`/api/meetings/${m.id}/media/video-000001.mp4`,{headers:{Cookie:cookie,Range:'bytes=2-5'}});
  assert.equal(range.status,206);assert.equal(range.body.toString(),'2345');assert.equal(range.headers['content-range'],'bytes 2-5/10');
  assert.equal((await request(port,`/api/meetings/${m.id}/media/video-000001.mp4`,{headers:{Cookie:cookie,Range:'bytes=100-200'}})).status,416);
  assert.equal((await request(port,'/mcp',{headers:{Cookie:cookie}})).status,404);
});
function snapshot(directory) {
  const result = {};
  const walk = (folder, prefix = '') => { for (const item of fs.readdirSync(folder, { withFileTypes: true })) {
    const full = path.join(folder, item.name), stat = fs.lstatSync(full);
    if (item.isDirectory()) walk(full, prefix + item.name + '/'); else result[prefix + item.name] = `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
  } };
  walk(directory); return result;
}
test('serving a media segment or an artifact range never writes into the meeting folder', async t => {
  const { root, store, manifest: m } = fixture(t), raw = store.raw(m.id);
  fs.writeFileSync(path.join(raw, 'video-000001.mp4'), '0123456789');
  atomicWrite(path.join(raw, 'video-000001.json'), JSON.stringify({ kind: 'video', file: 'video-000001.mp4', status: 'complete', startPTS: { seconds: 100 }, endPTS: { seconds: 110 } }));
  fs.writeFileSync(path.join(raw, 'capture_events.jsonl'), JSON.stringify({ event: 'stopped', clean: true }) + '\n');
  fs.mkdirSync(path.join(store.dir(m.id), 'exports', 'run'), { recursive: true });
  fs.writeFileSync(path.join(store.dir(m.id), 'exports', 'run', 'meeting.mp4'), 'export bytes');
  const runtime = createRecorderServer({ dataDir: root, config: defaults, store, token: 'read-only' });
  await new Promise(resolve => runtime.server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => runtime.server.close(resolve)));
  const port = runtime.server.address().port, headers = { Authorization: 'Bearer read-only', Range: 'bytes=0-3' };
  store.refresh(m.id); runtime.artifacts.inventory(m.id);
  const before = snapshot(store.dir(m.id));
  const media = await request(port, `/api/meetings/${m.id}/media/video-000001.mp4`, { headers });
  const artifact = await request(port, `/api/meetings/${m.id}/artifact?path=${encodeURIComponent('exports/run/meeting.mp4')}&inline=1`, { headers });
  assert.equal(media.status, 206); assert.equal(media.body.toString(), '0123');
  assert.equal(artifact.status, 206); assert.equal(artifact.body.toString(), 'expo');
  assert.deepEqual(snapshot(store.dir(m.id)), before);
});
test('the meeting list reuses unchanged manifests and still shows new segments and live status', async t => {
  const { root, store, manifest: m } = fixture(t), raw = store.raw(m.id);
  const commit = n => {
    const name = `video-${String(n).padStart(6, '0')}`;
    fs.writeFileSync(path.join(raw, `${name}.mp4`), 'video');
    atomicWrite(path.join(raw, `${name}.json`), JSON.stringify({ kind: 'video', file: `${name}.mp4`, status: 'complete', startPTS: { seconds: 100 + n }, endPTS: { seconds: 101 + n } }));
  };
  for (let n = 1; n <= 5; n++) commit(n);
  atomicWrite(path.join(raw, 'timeline.json'), JSON.stringify({ originPTS: { seconds: 100 } }));
  const runtime = createRecorderServer({ dataDir: root, config: defaults, store, token: 'list' });
  await new Promise(resolve => runtime.server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => runtime.server.close(resolve)));
  const port = runtime.server.address().port, headers = { Authorization: 'Bearer list' };
  const list = async () => JSON.parse((await request(port, '/api/meetings', { headers })).body)[0];
  const original = fs.readFileSync; let sidecarReads = 0;
  t.mock.method(fs, 'readFileSync', function (file, ...args) {
    if (/(?:video|microphone|system)-\d{6}\.json$/.test(String(file))) sidecarReads++;
    return original.call(fs, file, ...args);
  });
  atomicWrite(path.join(raw, 'capture-status.json'), JSON.stringify({ state: 'recording', pid: process.pid, updatedAt: new Date().toISOString(), clockPTS: { seconds: 130 } }));
  let meeting = await list();
  assert.equal(meeting.status, 'recording'); assert.equal(meeting.durationSeconds, 30); assert.equal(meeting.segments.length, 5);
  assert.equal(sidecarReads, 5, 'one list request reads each sidecar once');
  atomicWrite(path.join(raw, 'capture-status.json'), JSON.stringify({ state: 'recording', pid: process.pid, updatedAt: new Date().toISOString(), clockPTS: { seconds: 131 } }));
  assert.equal((await list()).durationSeconds, 31, 'a live heartbeat is never served from a stale cache');
  fs.writeFileSync(path.join(raw, 'capture_events.jsonl'), JSON.stringify({ event: 'stopped', clean: true, endPTS: { seconds: 140 } }) + '\n');
  atomicWrite(path.join(raw, 'capture-status.json'), JSON.stringify({ state: 'recorded', pid: process.pid, updatedAt: new Date().toISOString() }));
  meeting = await list(); assert.equal(meeting.status, 'recorded'); assert.equal(meeting.durationSeconds, 40);
  await list(); sidecarReads = 0;
  for (let i = 0; i < 3; i++) assert.equal((await list()).segments.length, 5);
  assert.equal(sidecarReads, 0, 'an unchanged meeting is not rescanned');
  commit(6);
  assert.equal((await list()).segments.length, 6);
  assert.equal(JSON.parse((await request(port, `/api/meetings/${m.id}`, { headers })).body).manifest.segments.length, 6);
});
test('start runs whileStarting once the recorder is launched, before it reports recording, and passes agentRead to the new meeting', async t => {
  const {root,store,manifest:old}=fixture(t), binary=path.join(root,'fake-recorder'); old.status='failed'; store.save(old);
  // A recorder that reports "recording" after a moment, as archivecap does, and then waits to be stopped.
  fs.writeFileSync(binary,`#!/bin/sh\nsleep 0.3\nprintf '{"pid":%s,"state":"recording","updatedAt":"%s"}' $$ "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$3/capture-status.json"\nsleep 5\n`,{mode:0o755});
  const sessions=new SessionManager(store,defaults,binary), seen=[];
  sessions.permissions=async()=>({screenRecording:'granted',microphone:'granted'});
  sessions.sources=async()=>({windows:[{id:8,title:'Test',app:'Test'}],microphones:[]});
  sessions.previews.set('p',{windowID:8,expires:Date.now()+10000});
  store.beforeManifest=(directory,options)=>seen.push(['beforeManifest',options.agentRead]);
  const meeting=await sessions.start({previewID:'p',windowID:8,confirmed:true,microphone:false,systemAudio:false,fps:15,agentRead:false},
    {whileStarting:id=>seen.push(['whileStarting',id,store.status(id)?.state||null])});
  t.after(()=>{ try { process.kill(store.status(meeting.id).pid,'SIGTERM'); } catch {} });
  assert.deepEqual(seen,[['beforeManifest',false],['whileStarting',meeting.id,null]]);
  assert.equal(meeting.status==='recording'||store.status(meeting.id).state==='recording',true);
});
test('an audio segment lists the spans its samples cover: a gap inside the segment is not recorded time', t => {
  const {store,manifest:m}=fixture(t), raw=store.raw(m.id);
  atomicWrite(path.join(raw,'timeline.json'),JSON.stringify({originPTS:{seconds:100}}));
  // Ten seconds from first to last sample, with five seconds of system audio missing in the middle.
  atomicWrite(path.join(raw,'system-000001.json'),JSON.stringify({kind:'system',file:'system-000001.wav',index:'system-000001.pts.jsonl',status:'complete',startPTS:{seconds:100},endPTS:{seconds:110},sampleRate:48000,frames:240000}));
  fs.writeFileSync(path.join(raw,'system-000001.wav'),'audio');
  fs.writeFileSync(path.join(raw,'system-000001.pts.jsonl'),[{frameOffset:0,frames:48000,pts:{seconds:100}},{frameOffset:48000,frames:48000,pts:{seconds:101}},
    {frameOffset:96000,frames:96000,pts:{seconds:107}},{frameOffset:192000,frames:48000,pts:{seconds:109}}].map(r=>JSON.stringify(r)).join('\n')+'\n');
  m.status='recorded'; store.save(m);
  const segment=store.refresh(m.id).segments.find(s=>s.kind==='system');
  assert.deepEqual(segment.audioSpans,[[100,102],[107,110]],'two spans, five seconds apart');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(store.dir(m.id),'manifest.json'),'utf8')).segments[0].audioSpans,[[100,102],[107,110]],'kept in the manifest agents read');
  fs.writeFileSync(path.join(raw,'system-000001.pts.jsonl'),'');
  assert.equal(store.refresh(m.id).segments[0].audioSpans,undefined,'without a readable index the spans are unknown');
});
// A recorder that is killed leaves its last "recording" status behind. Its pid belongs to no process any more.
function killedRecorder(t) {
  const fx=fixture(t), {store,manifest:m}=fx, raw=store.raw(m.id), pid=require('node:child_process').spawnSync('/usr/bin/true').pid;
  m.status='recording'; store.save(m);
  atomicWrite(path.join(raw,'timeline.json'),JSON.stringify({originPTS:{seconds:100}}));
  atomicWrite(path.join(raw,'capture-status.json'),JSON.stringify({pid,state:'recording',updatedAt:new Date().toISOString(),clockPTS:{seconds:108}}));
  fs.writeFileSync(path.join(raw,'capture_events.jsonl'),'');
  // Eight seconds of microphone audio that never reached its sidecar: 100 frames of 16-bit mono.
  const wav=Buffer.alloc(44+200); wav.write('RIFF',0); wav.write('WAVEfmt ',8); wav.writeUInt32LE(16,16); wav.writeUInt16LE(1,20); wav.writeUInt16LE(1,22);
  wav.writeUInt32LE(48000,24); wav.writeUInt32LE(96000,28); wav.writeUInt16LE(2,32); wav.writeUInt16LE(16,34); wav.write('data',36);
  fs.writeFileSync(path.join(raw,'microphone-000001.partial.wav'),wav);
  atomicWrite(path.join(raw,'microphone-000001.json'),JSON.stringify({kind:'microphone',file:'microphone-000001.wav',status:'recording',sampleRate:48000,startPTS:{seconds:100}}));
  fs.writeFileSync(path.join(raw,'microphone-000001.pts.jsonl'),JSON.stringify({frameOffset:0,frames:100,pts:{seconds:100}})+'\n');
  return fx;
}
test('a recorder gone without a final status is marked as ended by the recorder, and its stale state is corrected', t => {
  const {store,manifest:m}=killedRecorder(t);
  const result=store.refresh(m.id);
  assert.equal(result.status,'needs-recovery','nothing is saved yet, but the unfinished media can be recovered');
  assert.equal(result.capture.endedBy,'recorder');
  assert.equal(result.capture.endDetail,'The recorder ended without saving its final status.');
  assert.equal(result.capture.state,'needs-recovery','the stale "recording" state is not shown as current');
  assert.deepEqual(result.interruptedTail,['microphone-000001.partial.wav']);
  assert.equal(store.manifest(m.id).capture.endedBy,'recorder','kept in the manifest the page and agents read');
});
test('after a successful Recover the recovered files leave interruptedTail and the meeting counts the recovered media', async t => {
  const {store,manifest:m}=killedRecorder(t), sessions=new SessionManager(store,defaults,'/does/not/exist');
  store.refresh(m.id);
  const results=await sessions.recover(m.id);
  assert.deepEqual(results.map(r=>r.status),['recovered']);
  const after=store.refresh(m.id);
  assert.deepEqual(after.interruptedTail,[],'Recover is no longer offered');
  assert.equal(after.status,'partial','recovered media is recorded media, not a failed recording');
  assert.equal(after.capture.state,'partial');
  assert.equal(after.capture.endedBy,'recorder');
});
// The killed recorder also left an unfinished MP4. The recorder binary does not exist, so inspecting it fails.
function mixedTails(t) {
  const fx=killedRecorder(t), raw=fx.store.raw(fx.manifest.id);
  fs.writeFileSync(path.join(raw,'video-000001.partial.mp4'),'unreadable');
  atomicWrite(path.join(raw,'video-000001.json'),JSON.stringify({kind:'video',file:'video-000001.mp4',status:'recording',startPTS:{seconds:100}}));
  return { ...fx, sessions:new SessionManager(fx.store,defaults,'/does/not/exist') };
}
test('Recover is cumulative: repeating it keeps what was recovered and does not retry a failed tail unless asked', async t => {
  const {store,manifest:m,sessions}=mixedTails(t), raw=store.raw(m.id);
  store.refresh(m.id);
  assert.deepEqual((await sessions.recover(m.id)).map(r=>[r.file,r.status]),[['microphone-000001-recovered.wav','recovered'],['video-000001.partial.mp4','unrecoverable']]);
  for (const attempt of ['second','third']) {
    await sessions.recover(m.id);
    const after=store.refresh(m.id);
    assert.deepEqual(after.recovered.map(r=>r.file),['microphone-000001-recovered.wav'],`${attempt} Recover keeps the recovered microphone`);
    assert.deepEqual(after.unrecoverable.map(u=>u.file),['video-000001.partial.mp4'],`${attempt} Recover leaves the failed video listed once`);
    assert.deepEqual(after.interruptedTail,[],'nothing is left to recover without asking again');
    assert.equal(after.status,'partial');
    assert.equal(after.capture.state,'partial','the capture shows the meeting status, not needs-recovery');
  }
  assert.match(store.refresh(m.id).unrecoverable[0].reason,/native helper/);
  assert.ok(fs.existsSync(path.join(raw,'video-000001.partial.mp4'))&&fs.existsSync(path.join(raw,'microphone-000001.partial.wav')),'originals are kept');
});
test('Recover retries an unrecoverable tail only when asked, and moves it to recovered when it succeeds', async t => {
  const {store,manifest:m,sessions}=mixedTails(t);
  store.refresh(m.id); await sessions.recover(m.id);
  let inspected=0; sessions.native=async args=>{ inspected++; assert.equal(args[0],'inspect'); return {playable:true,durationSeconds:4}; };
  assert.deepEqual(await sessions.recover(m.id),[],'a plain Recover does not touch the failed tail');
  assert.equal(inspected,0);
  assert.deepEqual((await sessions.recover(m.id,{retryUnrecoverable:true})).map(r=>[r.file,r.status]),[['video-000001-recovered.mp4','recovered']]);
  const after=store.refresh(m.id);
  assert.deepEqual(after.recovered.map(r=>r.file).sort(),['microphone-000001-recovered.wav','video-000001-recovered.mp4']);
  assert.deepEqual(after.unrecoverable,[]);
  assert.deepEqual(after.interruptedTail,[]);
});
test('a second Recover after every tail was recovered changes nothing', async t => {
  const {store,manifest:m}=killedRecorder(t), sessions=new SessionManager(store,defaults,'/does/not/exist');
  store.refresh(m.id); await sessions.recover(m.id);
  const first=store.refresh(m.id);
  assert.deepEqual(await sessions.recover(m.id),[]);
  const second=store.refresh(m.id);
  assert.deepEqual(second.recovered,first.recovered);
  assert.equal(second.status,'partial','not back to failed');
  assert.deepEqual(second.interruptedTail,[]);
});
test('recovered audio lists the spans its samples cover, as committed audio does', async t => {
  const {store,manifest:m}=killedRecorder(t), raw=store.raw(m.id), sessions=new SessionManager(store,defaults,'/does/not/exist');
  // 42 s and 30 s of samples at 100 Hz, one second apart in PTS; the recorder last reported at 172 s.
  atomicWrite(path.join(raw,'capture-status.json'),JSON.stringify({...store.status(m.id),clockPTS:{seconds:172}}));
  const frames=7200, wav=Buffer.alloc(44+frames*2); wav.write('RIFF',0); wav.write('WAVEfmt ',8); wav.writeUInt32LE(16,16); wav.writeUInt16LE(1,20); wav.writeUInt16LE(1,22);
  wav.writeUInt32LE(100,24); wav.writeUInt32LE(200,28); wav.writeUInt16LE(2,32); wav.writeUInt16LE(16,34); wav.write('data',36);
  fs.writeFileSync(path.join(raw,'microphone-000001.partial.wav'),wav);
  atomicWrite(path.join(raw,'microphone-000001.json'),JSON.stringify({kind:'microphone',file:'microphone-000001.wav',status:'recording',sampleRate:100,startPTS:{seconds:100}}));
  fs.writeFileSync(path.join(raw,'microphone-000001.pts.jsonl'),[{frameOffset:0,frames:4200,pts:{seconds:100}},{frameOffset:4200,frames:3000,pts:{seconds:143}}].map(r=>JSON.stringify(r)).join('\n')+'\n');
  store.refresh(m.id); await sessions.recover(m.id);
  const recovered=store.refresh(m.id).recovered[0];
  assert.deepEqual(recovered.audioSpans,[[100,142],[143,173]]);
  assert.equal(recovered.audioSpans.reduce((n,[a,b])=>n+b-a,0),72,'72 s of samples, not 73 s from first to last');
});
test('the recover route passes retryUnrecoverable', async t => {
  const {root,store,manifest:m}=killedRecorder(t), seen=[];
  const sessions={recover:async(id,options)=>{ seen.push([id,options]); return []; }};
  const runtime=createRecorderServer({dataDir:root,config:defaults,store,sessions,token:'token'});
  await new Promise(resolve=>runtime.server.listen(0,'127.0.0.1',resolve)); t.after(()=>new Promise(resolve=>runtime.server.close(resolve)));
  const response=await request(runtime.server.address().port,`/api/meetings/${m.id}/recover`,{method:'POST',headers:{Authorization:'Bearer token'},body:{retryUnrecoverable:true}});
  assert.equal(response.status,200,response.body.toString());
  assert.deepEqual(seen,[[m.id,{retryUnrecoverable:true}]]);
});
test('a recorder that exits during startup fails the start at once with what it said, and frees the start lock', async t => {
  const {root,store,manifest:old}=fixture(t); old.status='failed'; store.save(old);
  for (const [script,expected] of [
    // An argument the recorder rejects: it reports on stdout before it has an event log.
    [`#!/bin/sh\nprintf '{"detail":"Unknown option --bogus","event":"error"}\\n'\nexit 2\n`, /Unknown option --bogus/],
    // A crash with nothing written.
    [`#!/bin/sh\nexit 3\n`, /recorder stopped before recording started \(exit code 3\)/]]) {
    const binary=path.join(root,`exits-${crypto.randomUUID()}`); fs.writeFileSync(binary,script,{mode:0o755});
    const sessions=new SessionManager(store,defaults,binary);
    sessions.permissions=async()=>({screenRecording:'granted',microphone:'granted'});
    sessions.sources=async()=>({windows:[{id:8,title:'Test',app:'Test'}],microphones:[]});
    sessions.previews.set('p',{windowID:8,expires:Date.now()+10000});
    const started=Date.now();
    await assert.rejects(sessions.start({previewID:'p',windowID:8,confirmed:true,microphone:false,systemAudio:false,fps:15}),expected);
    assert.ok(Date.now()-started<5000,`failed after ${Date.now()-started} ms, not after the 30 s startup bound`);
    assert.equal(sessions.starting,false,'the start lock is free');
    const failed=store.list().find(m=>m.status==='failed'&&expected.test(m.startError||''));
    assert.ok(failed,'the meeting is marked failed with the reason');
  }
});
test('a recorder that never reports recording is stopped when the start times out', async t => {
  const {root,store,manifest:old}=fixture(t), binary=path.join(root,'silent'); old.status='failed'; store.save(old);
  fs.writeFileSync(binary,`#!/bin/sh\necho $$ > "$3/pid"\nexec sleep 30\n`,{mode:0o755});
  const sessions=new SessionManager(store,defaults,binary); sessions.startTimeoutMs=600;
  sessions.permissions=async()=>({screenRecording:'granted',microphone:'granted'});
  sessions.sources=async()=>({windows:[{id:8,title:'Test',app:'Test'}],microphones:[]});
  sessions.previews.set('p',{windowID:8,expires:Date.now()+10000});
  let pid; t.after(()=>{ try { process.kill(pid,'SIGKILL'); } catch {} });
  await assert.rejects(sessions.start({previewID:'p',windowID:8,confirmed:true,microphone:false,systemAudio:false,fps:15}),/Recording startup timed out/);
  const meeting=store.list().find(m=>m.status==='failed'&&/timed out/.test(m.startError||''));
  assert.ok(meeting,'the meeting is marked failed');
  pid=Number(fs.readFileSync(path.join(store.raw(meeting.id),'pid'),'utf8'));
  assert.throws(()=>process.kill(pid,0),{code:'ESRCH'},'the recorder is no longer running');
  assert.equal(sessions.starting,false);
});

// A recorder killed with both audio sources unfinished, 100 samples a second from PTS 100. Each source's index lists
// one entry per second of samples; `records` keeps the first n entries of a source's index.
function wavBytes(frames, rate = 100) {
  const wav = Buffer.alloc(44 + frames * 2); wav.write('RIFF', 0); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24); wav.writeUInt32LE(rate * 2, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36);
  wav.writeUInt32LE(0, 40); wav.writeUInt32LE(0, 4); // An unfinished WAV has not written its sizes yet.
  return wav;
}
function crashedTwoSources(t, { seconds = 4, clock = 102, records = {} } = {}) {
  const fx = killedRecorder(t), { store, manifest: m } = fx, raw = store.raw(m.id);
  atomicWrite(path.join(raw, 'capture-status.json'), JSON.stringify({ ...store.status(m.id), clockPTS: { seconds: clock } }));
  for (const kind of ['microphone', 'system']) {
    fs.writeFileSync(path.join(raw, `${kind}-000001.partial.wav`), wavBytes(seconds * 100));
    atomicWrite(path.join(raw, `${kind}-000001.json`), JSON.stringify({ kind, file: `${kind}-000001.wav`, status: 'recording', sampleRate: 100, startPTS: { seconds: 100 } }));
    const index = Array.from({ length: seconds }, (_, i) => ({ frameOffset: i * 100, frames: 100, pts: { seconds: 100 + i } })).slice(0, records[kind] ?? seconds);
    fs.writeFileSync(path.join(raw, `${kind}-000001.pts.jsonl`), index.map(r => JSON.stringify(r) + '\n').join(''));
  }
  m.selection = { ...m.selection, microphone: true, systemAudio: true }; m.status = 'recording'; store.save(m);
  return { ...fx, sessions: new SessionManager(store, defaults, '/does/not/exist') };
}
test('a recovered WAV whose timing index lacks its last entries is used up to what the index covers', async t => {
  const { store, manifest: m, sessions } = crashedTwoSources(t, { records: { microphone: 3 } });
  store.refresh(m.id);
  assert.deepEqual((await sessions.recover(m.id)).map(r => [r.file, r.status]), [['microphone-000001-recovered.wav', 'recovered'], ['system-000001-recovered.wav', 'recovered']]);
  const after = store.refresh(m.id), microphone = after.recovered.find(r => r.kind === 'microphone');
  assert.deepEqual(microphone.audioSpans, [[100, 103]], 'the three indexed seconds, not the fourth');
  const { exportPlan } = require('../server/media-export');
  const plan = exportPlan(store, m.id);
  assert.deepEqual(plan.audio.map(a => [a.source, a.spans.reduce((n, s) => n + s.frames, 0)]), [['microphone', 300], ['system', 400]], 'both sources export');
  assert.ok(fs.statSync(path.join(store.raw(m.id), 'microphone-000001.partial.wav')).size === 44 + 800, 'the original is unchanged');
});
test('a recovered WAV whose timing index covers none of it is unrecoverable with a plain reason, and the other source still exports', async t => {
  const { store, manifest: m, sessions } = crashedTwoSources(t, { records: { microphone: 0 } });
  store.refresh(m.id);
  const results = await sessions.recover(m.id);
  assert.deepEqual(results.map(r => [r.file, r.status]), [['microphone-000001.partial.wav', 'unrecoverable'], ['system-000001-recovered.wav', 'recovered']]);
  const after = store.refresh(m.id);
  assert.deepEqual(after.recovered.map(r => r.kind), ['system']);
  assert.match(after.unrecoverable[0].reason, /^Its timing index covers none of its audio/);
  const plan = require('../server/media-export').exportPlan(store, m.id);
  assert.deepEqual(plan.audio.map(a => a.source), ['system']);
});
test('after Recover the meeting lasts until the last recovered sample, and playback, export and the page use that length', async t => {
  // The recorder's last heartbeat said 2 s; the unfinished files hold 2.53 s of placed samples.
  const { store, manifest: m, sessions } = crashedTwoSources(t, { seconds: 3, clock: 102, records: { microphone: 3, system: 3 } });
  const raw = store.raw(m.id);
  fs.writeFileSync(path.join(raw, 'system-000001.pts.jsonl'), [{ frameOffset: 0, frames: 100, pts: { seconds: 100 } }, { frameOffset: 100, frames: 100, pts: { seconds: 101 } },
    { frameOffset: 200, frames: 53, pts: { seconds: 102 } }].map(r => JSON.stringify(r) + '\n').join(''));
  store.refresh(m.id);
  assert.equal(store.refresh(m.id).durationSeconds, 2, 'before Recover: the heartbeat');
  await sessions.recover(m.id);
  const after = store.refresh(m.id);
  assert.equal(after.durationSeconds, 3, 'the microphone placed 3 s of samples');
  const plan = require('../server/media-export').exportPlan(store, m.id);
  assert.equal(plan.durationSeconds, after.durationSeconds, 'export and playback preparation make audio of the meeting length the page checks');
  assert.equal(store.manifest(m.id).durationSeconds, 3, 'saved for agents');
});
test('Recover saves the refreshed meeting, so agents reading the manifest see its new status and length at once', async t => {
  const { store, manifest: m, sessions } = crashedTwoSources(t, { seconds: 4, clock: 102 });
  store.refresh(m.id);
  assert.equal(store.manifest(m.id).status, 'needs-recovery', 'a meeting with only unfinished media needs recovery, as the app lists it');
  await sessions.recover(m.id);
  const disk = store.manifest(m.id); // No refresh: what the MCP server reads.
  assert.equal(disk.status, 'partial');
  assert.equal(disk.durationSeconds, 4);
  assert.deepEqual(disk.interruptedTail, []);
  assert.deepEqual(disk.recordedSpans, { microphone: [[0, 4]], system: [[0, 4]] });
});
test('the meeting timeline merges overlapping spans of one source before they count as recorded time', t => {
  const { store, manifest: m } = fixture(t), raw = store.raw(m.id);
  atomicWrite(path.join(raw, 'timeline.json'), JSON.stringify({ originPTS: { seconds: 100 } }));
  for (const [n, start] of [[1, 100], [2, 101]]) {
    atomicWrite(path.join(raw, `system-00000${n}.json`), JSON.stringify({ kind: 'system', file: `system-00000${n}.wav`, index: `system-00000${n}.pts.jsonl`, status: 'complete',
      startPTS: { seconds: start }, endPTS: { seconds: start + 2 }, sampleRate: 100, frames: 200 }));
    fs.writeFileSync(path.join(raw, `system-00000${n}.wav`), 'audio');
    fs.writeFileSync(path.join(raw, `system-00000${n}.pts.jsonl`), JSON.stringify({ frameOffset: 0, frames: 200, pts: { seconds: start } }) + '\n');
  }
  fs.writeFileSync(path.join(raw, 'capture_events.jsonl'), JSON.stringify({ event: 'stopped', clean: true, endPTS: { seconds: 103 } }) + '\n');
  const after = store.refresh(m.id);
  assert.equal(after.durationSeconds, 3);
  assert.deepEqual(after.recordedSpans, { system: [[0, 3]] }, 'three seconds, not four');
});
test('an unfinished file that holds no media is not a tail: Recover is not offered and it is never listed as unrecoverable', async t => {
  const { store, manifest: m, sessions } = crashedTwoSources(t), raw = store.raw(m.id);
  fs.writeFileSync(path.join(raw, 'system-000002.partial.wav'), wavBytes(0)); // A header and no samples.
  fs.writeFileSync(path.join(raw, 'video-000002.partial.mp4'), ''); // No bytes.
  // A header and no fragments: the boxes a writer puts first.
  const box = (type, payload = Buffer.alloc(0)) => { const head = Buffer.alloc(8); head.writeUInt32BE(8 + payload.length); head.write(type, 4); return Buffer.concat([head, payload]); };
  fs.writeFileSync(path.join(raw, 'video-000003.partial.mp4'), Buffer.concat([box('ftyp', Buffer.from('isom0000')), box('moov', Buffer.alloc(32))]));
  const before = store.refresh(m.id);
  assert.deepEqual(before.interruptedTail, ['microphone-000001.partial.wav', 'system-000001.partial.wav']);
  await sessions.recover(m.id);
  await sessions.recover(m.id, { retryUnrecoverable: true });
  const after = store.refresh(m.id);
  assert.deepEqual(after.unrecoverable, [], 'no retry is offered for a file with nothing in it');
  assert.equal(after.status, 'partial');
  // An earlier version listed them: they are no longer shown.
  const saved = store.manifest(m.id); saved.unrecoverable = [{ file: 'system-000002.partial.wav', reason: 'No complete audio samples to recover' }]; store.save(saved);
  assert.deepEqual(store.refresh(m.id).unrecoverable, []);
});
test('an unfinished file that cannot be recovered says why in a plain sentence', async t => {
  const { store, manifest: m, sessions } = crashedTwoSources(t), raw = store.raw(m.id);
  fs.writeFileSync(path.join(raw, 'microphone-000001.partial.wav'), Buffer.from('this is not a WAV recording at all, only some bytes'));
  fs.writeFileSync(path.join(raw, 'video-000001.partial.mp4'), 'unreadable media bytes');
  atomicWrite(path.join(raw, 'video-000001.json'), JSON.stringify({ kind: 'video', file: 'video-000001.mp4', status: 'recording', startPTS: { seconds: 100 } }));
  sessions.binary = process.execPath; // Present: the helper runs and says something only a developer reads.
  sessions.native = async () => { throw new Error('Cannot Open'); };
  store.refresh(m.id);
  const reasons = Object.fromEntries((await sessions.recover(m.id)).filter(r => r.status === 'unrecoverable').map(r => [r.file, r.error]));
  assert.equal(reasons['microphone-000001.partial.wav'], 'The file is not a WAV recording that MinuteShelf can read.');
  assert.equal(reasons['video-000001.partial.mp4'], 'MinuteShelf could not read any picture from this unfinished video file.');
  assert.deepEqual(store.refresh(m.id).unrecoverable.map(u => u.reason), Object.values(reasons));
});
// Recovered media count only when the rest of the app can use them: the meeting with them must still plan for
// playback, export and analysis. Otherwise the file is unrecoverable with a reason, and everything else keeps working.
function placeTail(raw, kind, n, { start = 100, seconds = 4, records } = {}) {
  const base = `${kind}-00000${n}`;
  fs.writeFileSync(path.join(raw, `${base}.partial.wav`), wavBytes(seconds * 100));
  atomicWrite(path.join(raw, `${base}.json`), JSON.stringify({ kind, file: `${base}.wav`, status: 'recording', sampleRate: 100, startPTS: { seconds: start } }));
  const index = records || Array.from({ length: seconds }, (_, i) => ({ frameOffset: i * 100, frames: 100, pts: { seconds: start + i } }));
  fs.writeFileSync(path.join(raw, `${base}.pts.jsonl`), index.map(r => JSON.stringify(r) + '\n').join(''));
}
async function recoverAndPlan(store, sessions, id, options) {
  const results = Object.fromEntries((await sessions.recover(id, options)).map(r => [r.file, [r.status, r.error]]));
  const after = store.refresh(id), plan = require('../server/media-export').exportPlan(store, id);
  return { results, after, reasons: Object.fromEntries((after.unrecoverable || []).map(u => [u.file, u.reason])), plan };
}
test('recovered audio timed before the recording started is unrecoverable, and the other source still plays and exports', async t => {
  const { store, manifest: m, sessions } = crashedTwoSources(t);
  placeTail(store.raw(m.id), 'microphone', 1, { start: 99 });
  store.refresh(m.id);
  const { results, after, reasons, plan } = await recoverAndPlan(store, sessions, m.id);
  assert.equal(results['microphone-000001.partial.wav']?.[0], 'unrecoverable', 'Recover does not report it as recovered');
  assert.match(reasons['microphone-000001.partial.wav'], /before the recording started/);
  assert.deepEqual(after.recovered.map(r => r.file), ['system-000001-recovered.wav']);
  assert.deepEqual(plan.audio.map(a => a.source), ['system'], 'playback, export and analysis plan the rest');
  assert.deepEqual(after.recordedSpans, { system: [[0, 4]] });
});
test('a recovered picture timed before the recording started is unrecoverable, and audio still plays', async t => {
  const { store, manifest: m, sessions } = crashedTwoSources(t), raw = store.raw(m.id);
  const box = (type, payload) => { const head = Buffer.alloc(8); head.writeUInt32BE(8 + payload.length); head.write(type, 4); return Buffer.concat([head, payload]); };
  fs.writeFileSync(path.join(raw, 'video-000001.partial.mp4'), Buffer.concat([box('ftyp', Buffer.from('isom0000')), box('mdat', Buffer.alloc(64, 1))]));
  atomicWrite(path.join(raw, 'video-000001.json'), JSON.stringify({ kind: 'video', file: 'video-000001.mp4', status: 'recording', startPTS: { seconds: 99 } }));
  sessions.binary = process.execPath; sessions.native = async () => ({ playable: true, durationSeconds: 3 });
  store.refresh(m.id);
  const { results, after, reasons, plan } = await recoverAndPlan(store, sessions, m.id);
  assert.equal(results['video-000001.partial.mp4']?.[0], 'unrecoverable');
  assert.match(reasons['video-000001.partial.mp4'], /before the recording started/);
  assert.deepEqual(plan.video, []);
  assert.deepEqual(after.recovered.map(r => r.kind).sort(), ['microphone', 'system']);
});
test('recovered audio that overlaps another recovered file of its source is unrecoverable and names that file', async t => {
  const { store, manifest: m, sessions } = crashedTwoSources(t);
  placeTail(store.raw(m.id), 'system', 2, { start: 102 });
  store.refresh(m.id);
  const { results, after, reasons, plan } = await recoverAndPlan(store, sessions, m.id);
  assert.equal(results['system-000002.partial.wav']?.[0], 'unrecoverable');
  assert.match(reasons['system-000002.partial.wav'], /overlaps system-000001-recovered\.wav/);
  assert.deepEqual(after.recovered.map(r => r.file).sort(), ['microphone-000001-recovered.wav', 'system-000001-recovered.wav']);
  assert.deepEqual(plan.audio.map(a => a.path).sort(), ['derived/recovery/microphone-000001-recovered.wav', 'derived/recovery/system-000001-recovered.wav']);
});
test('recovered audio that overlaps a saved segment of its source is unrecoverable and names that segment', async t => {
  const { store, manifest: m, sessions } = crashedTwoSources(t), raw = store.raw(m.id);
  atomicWrite(path.join(raw, 'system-000003.json'), JSON.stringify({ kind: 'system', file: 'system-000003.wav', index: 'system-000003.pts.jsonl', status: 'complete',
    startPTS: { seconds: 101 }, endPTS: { seconds: 103 }, sampleRate: 100, frames: 200 }));
  fs.writeFileSync(path.join(raw, 'system-000003.wav'), 'audio');
  fs.writeFileSync(path.join(raw, 'system-000003.pts.jsonl'), JSON.stringify({ frameOffset: 0, frames: 200, pts: { seconds: 101 } }) + '\n');
  store.refresh(m.id);
  const { reasons, plan } = await recoverAndPlan(store, sessions, m.id);
  assert.match(reasons['system-000001.partial.wav'], /overlaps system-000003\.wav/);
  assert.deepEqual(plan.audio.map(a => a.path).sort(), ['derived/recovery/microphone-000001-recovered.wav', 'raw/system-000003.wav']);
});
test('a recovered WAV whose timing index does not start at its first sample or has a hole is unrecoverable', async t => {
  for (const [label, records] of [['starts late', [{ frameOffset: 50, frames: 100, pts: { seconds: 100 } }]],
    ['has a hole', [{ frameOffset: 0, frames: 200, pts: { seconds: 100 } }, { frameOffset: 190, frames: 200, pts: { seconds: 102 } }]]]) {
    const { store, manifest: m, sessions } = crashedTwoSources(t);
    placeTail(store.raw(m.id), 'microphone', 1, { records });
    store.refresh(m.id);
    const { results, reasons, plan } = await recoverAndPlan(store, sessions, m.id);
    assert.equal(results['microphone-000001.partial.wav']?.[0], 'unrecoverable', label);
    assert.match(reasons['microphone-000001.partial.wav'], /timing index/, label);
    assert.deepEqual(plan.audio.map(a => a.source), ['system'], label);
  }
});
test('a recovered WAV without its description file is unrecoverable with a reason that says so', async t => {
  const { store, manifest: m, sessions } = crashedTwoSources(t);
  fs.rmSync(path.join(store.raw(m.id), 'microphone-000001.json'));
  store.refresh(m.id);
  const { results, reasons, plan } = await recoverAndPlan(store, sessions, m.id);
  assert.equal(results['microphone-000001.partial.wav']?.[0], 'unrecoverable');
  assert.match(reasons['microphone-000001.partial.wav'], /microphone-000001\.json/);
  assert.deepEqual(plan.audio.map(a => a.source), ['system']);
});
test('a meeting an earlier build recovered into an unplayable state is repaired when it is read, and retry recovers the fixed file', async t => {
  const { store, manifest: m, sessions } = crashedTwoSources(t), raw = store.raw(m.id);
  store.refresh(m.id); await sessions.recover(m.id);
  // What an earlier build accepted: an index placing the microphone before the origin.
  const early = Array.from({ length: 4 }, (_, i) => ({ frameOffset: i * 100, frames: 100, pts: { seconds: 99 + i } }));
  fs.writeFileSync(path.join(raw, 'microphone-000001.pts.jsonl'), early.map(r => JSON.stringify(r) + '\n').join(''));
  const after = store.refresh(m.id);
  assert.deepEqual(after.recovered.map(r => r.file), ['system-000001-recovered.wav']);
  assert.deepEqual(after.unrecoverable.map(u => u.file), ['microphone-000001.partial.wav']);
  assert.deepEqual(after.interruptedTail, [], 'listed as unrecoverable, with Try recovery again, not as a new tail');
  assert.deepEqual(require('../server/media-export').exportPlan(store, m.id).audio.map(a => a.source), ['system']);
  placeTail(raw, 'microphone', 1);
  const retried = await recoverAndPlan(store, sessions, m.id, { retryUnrecoverable: true });
  assert.deepEqual(retried.after.unrecoverable, []);
  assert.deepEqual(retried.plan.audio.map(a => a.source).sort(), ['microphone', 'system']);
});
test('recovered audio placed far after the recorder last reported does not stretch the meeting', async t => {
  const { store, manifest: m, sessions } = crashedTwoSources(t); // Last heartbeat at 102 s.
  placeTail(store.raw(m.id), 'system', 2, { start: 3700 });
  store.refresh(m.id);
  const { results, after, reasons, plan } = await recoverAndPlan(store, sessions, m.id);
  assert.equal(results['system-000002.partial.wav']?.[0], 'unrecoverable');
  assert.match(reasons['system-000002.partial.wav'], /after the recorder last reported/);
  assert.equal(after.durationSeconds, 4, 'the meeting ends with the media that fit, not an hour later');
  assert.equal(plan.durationSeconds, 4);
  // Within a minute of the last report: kept, as samples written before the recorder ended are.
  const near = crashedTwoSources(t);
  placeTail(near.store.raw(near.manifest.id), 'system', 2, { start: 150 });
  near.store.refresh(near.manifest.id);
  assert.equal((await recoverAndPlan(near.store, near.sessions, near.manifest.id)).after.unrecoverable.length, 0);
});
test('a recovered file that would make the recording longer than 24 hours is unrecoverable when no recorder report bounds it', async t => {
  const { store, manifest: m, sessions } = crashedTwoSources(t), raw = store.raw(m.id);
  atomicWrite(path.join(raw, 'capture-status.json'), JSON.stringify({ ...store.status(m.id), clockPTS: undefined }));
  placeTail(raw, 'system', 2, { start: 100 + 25 * 3600 });
  store.refresh(m.id);
  const { reasons, after, plan } = await recoverAndPlan(store, sessions, m.id);
  assert.match(reasons['system-000002.partial.wav'], /longer than 24 hours/);
  assert.equal(after.durationSeconds, 4);
  assert.deepEqual(plan.audio.map(a => a.source).sort(), ['microphone', 'system']);
});
test('a Stop that saved nothing with unfinished media waiting needs recovery, and one that recovered nothing is not partially saved', async t => {
  const { store, manifest: m, sessions } = crashedTwoSources(t), raw = store.raw(m.id);
  // The recorder's watchdog ended the recording: a stopped event that is not clean, and no segment saved.
  atomicWrite(path.join(raw, 'capture-status.json'), JSON.stringify({ ...store.status(m.id), state: 'needs-recovery' }));
  fs.writeFileSync(path.join(raw, 'capture_events.jsonl'), JSON.stringify({ event: 'stopped', clean: false, endPTS: { seconds: 102 } }) + '\n');
  assert.equal(store.refresh(m.id).status, 'needs-recovery', 'as a killed recorder\'s meeting is');
  for (const kind of ['microphone', 'system']) fs.writeFileSync(path.join(raw, `${kind}-000001.partial.wav`), Buffer.from('not a WAV recording, only some bytes'));
  await sessions.recover(m.id);
  const after = store.refresh(m.id);
  assert.deepEqual(after.recovered, []);
  assert.equal(after.status, 'failed', 'nothing was saved: not "Partially saved"');
  const { MediaExports } = require('../server/media-export');
  assert.deepEqual(new MediaExports(store, {}).playback(m.id), { status: 'no-media' }, 'not "video-only" without a picture');
});
test('a recorder that saved "needs-recovery" itself shows the meeting status once nothing is left to recover', async t => {
  // The recorder's watchdog stopped it: it wrote its own final status and a stopped event that asks for recovery.
  const { store, manifest: m, sessions } = crashedTwoSources(t), raw = store.raw(m.id);
  atomicWrite(path.join(raw, 'capture-status.json'), JSON.stringify({ ...store.status(m.id), state: 'needs-recovery', detail: 'The media queue stopped.' }));
  fs.writeFileSync(path.join(raw, 'capture_events.jsonl'), JSON.stringify({ event: 'stopped', clean: false, needsRecovery: true, endPTS: { seconds: 102 } }) + '\n');
  assert.equal(store.refresh(m.id).capture.state, 'needs-recovery');
  await sessions.recover(m.id);
  const after = store.refresh(m.id);
  assert.deepEqual(after.interruptedTail, []);
  assert.equal(after.capture.state, after.status, 'not needs-recovery: the native list and menu stop asking for it');
  assert.equal(after.capture.detail, 'The media queue stopped.', 'what the recorder said is kept');
});
