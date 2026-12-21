const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { Readable } = require('node:stream');
const { EventEmitter } = require('node:events');
const { ArchiveStore, atomicWrite } = require('../server/archive-store');
const { ProjectStore } = require('../server/project-store');
const { MeetingArtifacts } = require('../server/meeting-artifacts');
const { audioSpans, exportPlan, MediaExports, workerLive } = require('../server/media-export');
const { SessionManager } = require('../server/archive-session');
const { defaults } = require('../server/archive-config');
const { createRecorderServer } = require('../server/index');
// macOS can write a .DS_Store into a folder while it is being removed (seen with the temporary folder on an external
// volume), which fails the removal with ENOTEMPTY. Node retries the removal on ENOTEMPTY.
const removeTree = root => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'meeting-artifact-test-')); t.after(() => removeTree(root));
  const archives = new ArchiveStore(root), projects = new ProjectStore(root, archives);
  const m = archives.create({ window: { id: 1, app: 'Synthetic', title: 'Synthetic' }, microphone: false, systemAudio: true }, defaults.recording, '资料归档验证');
  m.status = 'failed'; archives.save(m); const artifacts = new MeetingArtifacts(archives, projects);
  return { root, archives, projects, artifacts, m };
}
function playbackFixture(t) {
  const f=fixture(t), raw=f.archives.raw(f.m.id);
  f.m.status='recorded';f.m.durationSeconds=10;f.m.timeline={originPTS:{seconds:0}};
  f.m.segments=['system','microphone'].map(kind=>{
    const file=kind+'-000001.wav', index=kind+'-000001.pts.jsonl';
    fs.writeFileSync(path.join(raw,file),'synthetic audio bytes');
    fs.writeFileSync(path.join(raw,index),JSON.stringify({pts:{seconds:0},frameOffset:0,frames:480000})+'\n');
    return {kind,file,index,sampleRate:48000,frames:480000,startPTS:{seconds:0},endPTS:{seconds:10}};
  });
  f.archives.save(f.m);f.archives.refresh=()=>f.m;
  const child=new EventEmitter();child.unref=()=>{};
  const exports=new MediaExports(f.archives,f.artifacts,{binary:'/bin/sleep',spawnWorker:()=>child});
  t.after(()=>child.removeAllListeners());return {...f,exports,child};
}
test('playback prepares one audio-only cache from every source and reuses a completed cache', t=>{
  const f=playbackFixture(t);assert.equal(f.exports.playback(f.m.id).status,'missing');
  const started=f.exports.playback(f.m.id,{create:true});assert.equal(started.status,'preparing');
  const dir=path.join(f.archives.dir(f.m.id),'exports',started.jobId);
  const plan=JSON.parse(fs.readFileSync(path.join(dir,'export-plan.json')));
  assert.equal(plan.video.length,0);assert.deepEqual(plan.audioSources.sort(),['microphone','system']);assert.equal(plan.mixedAudioGainPerSource,.5);
  fs.writeFileSync(path.join(dir,'recording.m4a'),'synthetic committed cache');
  const state=JSON.parse(fs.readFileSync(path.join(dir,'export-status.json')));
  state.status='ready';state.files=[{path:`exports/${started.jobId}/recording.m4a`}];fs.writeFileSync(path.join(dir,'export-status.json'),JSON.stringify(state));
  const ready=f.exports.playback(f.m.id,{create:true});assert.equal(ready.status,'ready');assert.equal(ready.jobId,started.jobId);
  fs.appendFileSync(path.join(f.archives.raw(f.m.id),'system-000001.pts.jsonl'),'\n');
  assert.equal(f.exports.playback(f.m.id).status,'missing','Changed source index invalidates the old mix');
});
test('new file times alone (a copied or restored data folder) neither mark an export out of date nor rebuild playback', t=>{
  const f=playbackFixture(t), root=f.archives.dir(f.m.id);
  const started=f.exports.playback(f.m.id,{create:true}), dir=path.join(root,'exports',started.jobId);
  fs.writeFileSync(path.join(dir,'recording.m4a'),'synthetic committed cache');
  const state=JSON.parse(fs.readFileSync(path.join(dir,'export-status.json')));
  state.status='ready';state.files=[{path:`exports/${started.jobId}/recording.m4a`}];fs.writeFileSync(path.join(dir,'export-status.json'),JSON.stringify(state));
  const job=f.exports.start(f.m.id,{}), jobDir=path.join(root,'exports',job.id);
  const exported=JSON.parse(fs.readFileSync(path.join(jobDir,'export-status.json')));exported.status='ready';fs.writeFileSync(path.join(jobDir,'export-status.json'),JSON.stringify(exported));
  const later=new Date(Date.now()+86400000);
  for(const file of fs.readdirSync(f.archives.raw(f.m.id))) fs.utimesSync(path.join(f.archives.raw(f.m.id),file),later,later);
  assert.equal(f.exports.jobs(f.m.id).find(j=>j.id===job.id).outOfDate,undefined,'the export is current: its media did not change');
  const again=f.exports.playback(f.m.id);assert.equal(again.status,'ready');assert.equal(again.jobId,started.jobId,'the prepared playback audio is reused');
});
test('an export made before a later Recover added media is marked out of date', t=>{
  const f=playbackFixture(t);
  const job=f.exports.start(f.m.id,{}), dir=path.join(f.archives.dir(f.m.id),'exports',job.id);
  const state=JSON.parse(fs.readFileSync(path.join(dir,'export-status.json')));state.status='ready';fs.writeFileSync(path.join(dir,'export-status.json'),JSON.stringify(state));
  assert.equal(f.exports.jobs(f.m.id)[0].outOfDate,undefined,'current while the media is unchanged');
  // Recover added picture the export did not include.
  fs.mkdirSync(path.join(f.archives.dir(f.m.id),'derived','recovery'),{recursive:true});
  fs.writeFileSync(path.join(f.archives.dir(f.m.id),'derived','recovery','video-000001-recovered.mp4'),'recovered picture');
  f.m.recovered=[{kind:'video',file:'video-000001-recovered.mp4',recovered:true,status:'recovered',startPTS:{seconds:0},endPTS:{seconds:10}}];
  assert.equal(f.exports.jobs(f.m.id)[0].outOfDate,true);
});
test('playback never adopts an arbitrary export and never renders during active recording',t=>{
  const f=playbackFixture(t),id=crypto.randomUUID(),dir=path.join(f.archives.dir(f.m.id),'exports',id);fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(path.join(dir,'recording.m4a'),'single-source legacy export');
  fs.writeFileSync(path.join(dir,'export-status.json'),JSON.stringify({id,createdAt:new Date().toISOString(),status:'ready',files:[{path:`exports/${id}/recording.m4a`}]}));
  assert.equal(f.exports.playback(f.m.id).status,'missing');
  f.m.status='recording';assert.deepEqual(f.exports.playback(f.m.id,{create:true}),{status:'recording'});
  f.m.status='recorded';f.m.segments=[];assert.deepEqual(f.exports.playback(f.m.id),{status:'no-media'},'nothing on the timeline is not "video-only"');
  f.m.segments=[{kind:'video',file:'video-000001.mp4',startPTS:{seconds:0},endPTS:{seconds:1}}];assert.deepEqual(f.exports.playback(f.m.id),{status:'video-only'});
});
test('meeting folder copies context documents with hashes; duplicate filenames do not overwrite', async t => {
  const { archives, projects, artifacts, m } = fixture(t), p = projects.create({ name: '合成项目' }); projects.assign(m.id, p.id);
  const input = Buffer.from('会议背景\n保持原样'), hash = crypto.createHash('sha256').update(input).digest('hex');
  const a = await artifacts.importDocument(m.id, '背景文档.md', Readable.from([input]), input.length);
  const b = await artifacts.importDocument(m.id, '背景文档.md', Readable.from([Buffer.from('下一版')]));
  assert.notEqual(a.path, b.path); assert.equal(a.sha256, hash); assert.deepEqual(fs.readFileSync(artifacts.file(m.id, a.path)), input);
  const inventory = artifacts.inventory(m.id); assert.equal(inventory.documents.length, 2);
  assert.equal(JSON.parse(fs.readFileSync(path.join(archives.dir(m.id), 'project.json'))).project.id, p.id);
  assert(fs.existsSync(path.join(archives.dir(m.id), 'outputs'))); assert(fs.existsSync(path.join(archives.dir(m.id), 'exports')));
  assert.equal(artifacts.documentPacket(m.id)[0].sourceRef.kind, 'document_background');
  const portable = JSON.parse(fs.readFileSync(path.join(archives.dir(m.id), 'artifacts.json'))); assert.equal(portable.folder, undefined);
  assert(portable.entries.every(e => !path.isAbsolute(e.path)));
});
test('oversize/interrupted document imports cannot leave a committed artifact; unsafe paths and symlinks blocked', async t => {
  const { archives, projects, m } = fixture(t), artifacts = new MeetingArtifacts(archives, projects, { maxDocumentBytes: 4 });
  await assert.rejects(artifacts.importDocument(m.id, 'big.txt', Readable.from([Buffer.from('12345')])), /size/);
  await assert.rejects(artifacts.importDocument(m.id, 'short.txt', Readable.from([Buffer.from('123')]), 4), /complete/);
  assert.equal(artifacts.documents(m.id).length, 0);
  assert.equal(fs.readdirSync(path.join(archives.dir(m.id), 'context/documents')).length, 0);
  await artifacts.importDocument(m.id, '../../unsafe.txt', Readable.from([Buffer.from('x')]));
  assert.equal(artifacts.documents(m.id).length, 1); assert.throws(() => artifacts.file(m.id, '../manifest.json'));
  fs.symlinkSync('/etc/passwd', path.join(archives.dir(m.id), 'outputs/private.txt'));
  fs.writeFileSync(path.join(archives.dir(m.id), 'outputs/test.partial.mp4'), 'partial');
  assert.throws(() => artifacts.file(m.id, 'outputs/private.txt'));
  assert.throws(() => artifacts.file(m.id, 'outputs/test.partial.mp4'));
});
test('audio export mapping preserves delay, within-file gaps and accumulated drift instead of sample-count time', () => {
  const s = { file: 'system-000001.wav', sampleRate: 1000, frames: 400 };
  const records = [
    { frameOffset: 0, frames: 100, pts: { seconds: 102 } }, { frameOffset: 100, frames: 100, pts: { seconds: 102.1005 } },
    { frameOffset: 200, frames: 100, pts: { seconds: 105 } }, { frameOffset: 300, frames: 100, pts: { seconds: 105.1 } }
  ];
  assert.deepEqual(audioSpans(s, records, 100), [{ startSeconds: 2, frameOffset: 0, frames: 200 }, { startSeconds: 5, frameOffset: 200, frames: 200 }]);
  assert.throws(() => audioSpans(s, [records[0]], 100), /complete/);
  assert.throws(() => audioSpans(s, [{ ...records[0], frameOffset: 1 }], 100), /not contiguous/);
});
test('new recording cancels a live export even when its historical manifest is damaged', async t => {
  const {root,archives,artifacts,m}=fixture(t);
  // A harmless named sleeper exercises the real worker PID/name check and SIGTERM.
  // It is a symbolic link, not a copy: macOS sometimes kills a freshly copied binary at
  // its first exec when the machine is busy, which made these tests fail under load.
  const binary=path.join(root,'archive-export');fs.symlinkSync('/bin/sleep',binary);
  const child=spawn(binary,['30'],{stdio:'ignore'});
  const exited=new Promise(resolve=>child.once('exit',resolve));
  t.after(async()=>{child.kill('SIGTERM');await exited;});
  await new Promise((resolve,reject)=>{child.once('spawn',resolve);child.once('error',reject);});
  const jobId=crypto.randomUUID(), jobDir=path.join(archives.dir(m.id),'exports',jobId);fs.mkdirSync(jobDir);
  const state={id:jobId,meetingId:m.id,pid:child.pid,status:'processing',createdAt:new Date().toISOString()};
  assert.equal(workerLive(state),true);
  atomicWrite(path.join(jobDir,'export-status.json'),JSON.stringify(state));
  fs.writeFileSync(path.join(archives.dir(m.id),'manifest.json'),'{broken');
  const exports=new MediaExports(archives,artifacts);
  assert.equal(exports.active().length,1);
  const sessions=new SessionManager(archives,defaults,'/does/not/exist');let sourcesCalled=false,preflightReached=false;
  sessions.permissions=async()=>({screenRecording:'granted',microphone:'granted'});
  sessions.sources=async()=>{sourcesCalled=true;return {windows:[{id:8}],microphones:[]};};
  sessions.previews.set('test-preview',{windowID:8,expires:Date.now()+10000});
  sessions.beforeStart=()=>{exports.cancelForRecording();preflightReached=true;throw new Error('fixture: before capture');};
  await assert.rejects(sessions.start({previewID:'test-preview',windowID:8,confirmed:true,microphone:false,systemAudio:false,fps:15}),/fixture: before capture/);
  assert.equal(sourcesCalled,true);assert.equal(preflightReached,true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(jobDir,'export-status.json'))).status,'interrupted');
  await exited;assert.equal(exports.active().length,0);
  assert.equal(fs.readFileSync(path.join(archives.dir(m.id),'manifest.json'),'utf8'),'{broken');
});
for (const terminal of ['ready', 'failed']) test(`export status polling preserves ${terminal} committed while checking the worker PID`, t => {
  const { archives, artifacts, m } = fixture(t), jobId = crypto.randomUUID();
  const jobDir = path.join(archives.dir(m.id), 'exports', jobId); fs.mkdirSync(jobDir);
  const file = path.join(jobDir, 'export-status.json');
  const state = { id: jobId, meetingId: m.id, pid: 2147483646, status: 'processing', createdAt: new Date().toISOString(), progress: 0.9 };
  const completed = { ...state, status: terminal, progress: 1,
    ...(terminal === 'ready' ? { files: ['meeting.mp4'], durationSeconds: 50.856667 } : { error: 'Synthetic export validation failed.' }) };
  atomicWrite(file, JSON.stringify(state));
  const originalKill = process.kill; let exits = 0;
  t.mock.method(process, 'kill', function(pid, signal) {
    if (pid !== state.pid || signal !== 0) return originalKill.call(process, pid, signal);
    // Simulate native atomic terminal commit + exit after polling read
    // processing but before its liveness check completed.
    exits++; atomicWrite(file, JSON.stringify(completed));
    throw Object.assign(new Error('Synthetic worker exited'), { code: 'ESRCH' });
  });
  const exports = new MediaExports(archives, artifacts);
  assert.deepEqual(exports.jobs(m.id), [completed]);
  assert.equal(exits, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), completed);
});
test('a dead export without a terminal commit is still marked interrupted', t => {
  const { archives, artifacts, m } = fixture(t), jobId = crypto.randomUUID();
  const jobDir = path.join(archives.dir(m.id), 'exports', jobId); fs.mkdirSync(jobDir);
  const file = path.join(jobDir, 'export-status.json');
  const state = { id: jobId, meetingId: m.id, pid: 2147483646, status: 'processing', createdAt: new Date().toISOString() };
  atomicWrite(file, JSON.stringify(state));
  const originalKill = process.kill;
  t.mock.method(process, 'kill', function(pid, signal) {
    if (pid !== state.pid || signal !== 0) return originalKill.call(process, pid, signal);
    throw Object.assign(new Error('Synthetic dead worker'), { code: 'ESRCH' });
  });
  const exports = new MediaExports(archives, artifacts);
  assert.equal(exports.jobs(m.id)[0].status, 'interrupted');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).status, 'interrupted');
});
test('export plan preserves session duration, source options and PTS; rejects missing timeline/index and active capture', t => {
  const { archives, m } = fixture(t), raw = archives.raw(m.id);
  atomicWrite(path.join(raw, 'timeline.json'), JSON.stringify({ originPTS: { seconds: 100 } }));
  fs.writeFileSync(path.join(raw, 'capture_events.jsonl'), JSON.stringify({ event: 'stopped', clean: true, endPTS: { seconds: 110 } }) + '\n');
  fs.writeFileSync(path.join(raw, 'video-000001.mp4'), 'synthetic-placeholder');
  atomicWrite(path.join(raw, 'video-000001.json'), JSON.stringify({ file: 'video-000001.mp4', kind: 'video', status: 'complete', startPTS: { seconds: 101 }, endPTS: { seconds: 102 } }));
  fs.writeFileSync(path.join(raw, 'system-000001.wav'), 'synthetic-placeholder');
  atomicWrite(path.join(raw, 'system-000001.json'), JSON.stringify({ file: 'system-000001.wav', kind: 'system', status: 'complete', startPTS: { seconds: 102 }, endPTS: { seconds: 104 }, sampleRate: 48000, frames: 96000, index: 'system-000001.pts.jsonl' }));
  fs.writeFileSync(path.join(raw, 'system-000001.pts.jsonl'), JSON.stringify({ frameOffset: 0, frames: 96000, pts: { seconds: 102 } }) + '\n');
  const plan = exportPlan(archives, m.id); assert.equal(plan.durationSeconds, 10); assert.equal(plan.video[0].startSeconds, 1);
  assert.equal(plan.audio[0].spans[0].startSeconds, 2); assert.deepEqual(plan.audioSources, ['system']);
  assert.equal(exportPlan(archives, m.id, { audioSources: [] }).audio.length, 0);
  fs.writeFileSync(path.join(raw, 'system-000001.pts.jsonl'), ''); assert.throws(() => exportPlan(archives, m.id), /PTS/);
  // A missing index is named in plain words, never as a raw file-system error.
  fs.rmSync(path.join(raw, 'system-000001.pts.jsonl'));
  assert.throws(() => exportPlan(archives, m.id), error => error.statusCode === 400 && /missing its PTS index: system-000001\.wav/.test(error.message) && !/ENOENT|lstat|\//.test(error.message));
  atomicWrite(path.join(raw, 'capture-status.json'), JSON.stringify({ pid: process.pid, state: 'recording', updatedAt: new Date().toISOString() }));
  assert.throws(() => exportPlan(archives, m.id), /Stop/);
});
test('inventory skips atomic-write temporaries and files that vanish between listing and stat', t => {
  const { archives, artifacts, m } = fixture(t), root = archives.dir(m.id);
  fs.writeFileSync(path.join(root, 'raw', 'capture-status.json.sb-1a2b3c4d-Xy12Zz'), '{}');
  const vanishing = path.join(root, 'raw', 'capture-diagnostics.json'); fs.writeFileSync(vanishing, '{}');
  fs.writeFileSync(path.join(root, 'outputs', 'kept.txt'), 'kept');
  const original = fs.statSync;
  t.mock.method(fs, 'statSync', function (file, ...args) {
    if (file === vanishing && fs.existsSync(vanishing)) fs.rmSync(vanishing); // a native rename in between
    return original.call(fs, file, ...args);
  });
  const paths = artifacts.inventory(m.id).entries.map(e => e.path);
  assert(paths.includes('outputs/kept.txt'));
  assert(!paths.some(p => p.includes('.sb-')));
  assert(!paths.includes('raw/capture-diagnostics.json'));
  assert.throws(() => artifacts.file(m.id, 'raw/capture-status.json.sb-1a2b3c4d-Xy12Zz'), { statusCode: 404 });
});
test('the recorder output log is not one of the meeting files', t => {
  const { archives, artifacts, m } = fixture(t);
  fs.writeFileSync(path.join(archives.dir(m.id), 'recorder-output.log'), '');
  assert(!artifacts.inventory(m.id).entries.some(e => e.path === 'recorder-output.log'));
  assert.throws(() => artifacts.file(m.id, 'recorder-output.log'), { statusCode: 404 });
});
test('downloading a zero-byte artifact returns an empty 200 response', async t => {
  const { root, archives, m } = fixture(t);
  fs.writeFileSync(path.join(archives.dir(m.id), 'outputs', 'empty.txt'), '');
  const runtime = createRecorderServer({ dataDir: root, store: archives, config: defaults, token: 'empty-test' });
  await new Promise(resolve => runtime.server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { runtime.server.close(resolve); runtime.server.closeAllConnections(); }));
  const response = await fetch(`http://127.0.0.1:${runtime.server.address().port}/api/meetings/${m.id}/artifact?path=outputs%2Fempty.txt`, { headers: { Authorization: 'Bearer empty-test' } });
  assert.equal(response.status, 200); assert.equal(response.headers.get('content-length'), '0');
  assert.equal((await response.arrayBuffer()).byteLength, 0);
});
test('HTTP artifact import/download and folder opening require auth; documents join analysis context', async t => {
  const { root, archives, m } = fixture(t); let opened;
  const runtime = createRecorderServer({ dataDir: root, store: archives, config: defaults, token: 'artifact-test', openFolder: async folder => { opened = folder; } });
  await new Promise(resolve => runtime.server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { runtime.server.close(resolve); runtime.server.closeAllConnections(); }));
  const base = `http://127.0.0.1:${runtime.server.address().port}/api/meetings/${m.id}`;
  const headers = { Authorization: 'Bearer artifact-test' }, input = Buffer.from('合成 context document');
  assert.equal((await fetch(`${base}/artifacts`)).status, 401);
  const upload = await fetch(`${base}/documents`, { method: 'POST', headers: { ...headers, 'X-File-Name': encodeURIComponent('背景.md'), 'Content-Type': 'application/octet-stream' }, body: input });
  assert.equal(upload.status, 201); const document = await upload.json();
  const response = await fetch(`${base}/artifact?path=${encodeURIComponent(document.path)}`, { headers });
  assert.equal(response.status, 200); assert.match(response.headers.get('content-disposition'), /attachment/);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), input);
  assert.equal((await (await fetch(`${base}/analysis-context`, { headers })).json()).documents[0].sha256, document.sha256);
  assert.equal((await fetch(`${base}/open-folder`, { method: 'POST', headers })).status, 200);
  assert.equal(opened, archives.dir(m.id));
  assert.equal((await fetch(`${base}/artifact?path=..%2Fmanifest.json`, { headers })).status, 404);
});
async function sleeper(t, root) {
  // A harmless sleeper named like the worker exercises the PID/name check,
  // its own process group and real signals. A copied system binary may exit
  // by SIGKILL on any signal, so tests assert that it stops, not how.
  const binary=path.join(root,'archive-export');fs.symlinkSync('/bin/sleep',binary);
  const child=spawn(binary,['30'],{stdio:'ignore',detached:true});
  const exited=new Promise(resolve=>child.once('exit',(code,signal)=>resolve(signal||code)));
  t.after(async()=>{try{process.kill(child.pid,'SIGKILL');}catch{}await exited;});
  await new Promise((resolve,reject)=>{child.once('spawn',resolve);child.once('error',reject);});
  return {child,exited};
}
function liveJob(archives,m,pid,extra={}) {
  const jobId=crypto.randomUUID(), jobDir=path.join(archives.dir(m.id),'exports',jobId);fs.mkdirSync(jobDir,{recursive:true});
  const state={id:jobId,meetingId:m.id,pid,status:'processing',progress:.037,createdAt:new Date(Date.now()-3600000).toISOString(),...extra};
  atomicWrite(path.join(jobDir,'export-status.json'),JSON.stringify(state));
  return {jobId,jobDir,read:()=>JSON.parse(fs.readFileSync(path.join(jobDir,'export-status.json')))};
}
test('a live export that stops advancing is terminated and marked stalled even while it rewrites its status', async t => {
  const {root,archives,artifacts,m}=fixture(t), worker=await sleeper(t,root);
  const now=Date.now(), job=liveJob(archives,m,worker.child.pid,{updatedAt:new Date(now).toISOString(),progressAt:new Date(now-11*60000).toISOString()});
  const exports=new MediaExports(archives,artifacts,{stallMs:10*60000,killGraceMs:50});
  const [state]=exports.jobs(m.id);
  assert.equal(state.status,'failed');assert.equal(state.reason,'stalled');assert.match(state.error,/progress/);
  assert.ok(await worker.exited,'The worker process is stopped');assert.equal(exports.active().length,0);
  await new Promise(resolve=>setTimeout(resolve,100));
  assert.equal(job.read().status,'failed','The stalled verdict survives a late worker write');
});
test('a slow export that still advances is left running', async t => {
  const {root,archives,artifacts,m}=fixture(t), worker=await sleeper(t,root);
  liveJob(archives,m,worker.child.pid,{progressAt:new Date(Date.now()-60000).toISOString()});
  const exports=new MediaExports(archives,artifacts,{stallMs:10*60000});
  assert.equal(exports.jobs(m.id)[0].status,'processing');assert.equal(exports.active().length,1);
});
test('cancel stops a running export, records it and is harmless to repeat', async t => {
  const {root,archives,artifacts,m}=fixture(t), worker=await sleeper(t,root);
  const job=liveJob(archives,m,worker.child.pid,{progressAt:new Date().toISOString()});
  const exports=new MediaExports(archives,artifacts,{killGraceMs:50});
  const cancelled=exports.cancel(m.id,job.jobId);
  assert.equal(cancelled.status,'cancelled');assert.ok(await worker.exited,'The worker process is stopped');
  assert.equal(exports.cancel(m.id,job.jobId).status,'cancelled');
  assert.throws(()=>exports.cancel(m.id,crypto.randomUUID()),/not found/);
});
test('HTTP cancel stops an export job and requires auth', async t => {
  const { root, archives, m } = fixture(t), worker = await sleeper(t, root);
  const job = liveJob(archives, m, worker.child.pid, { progressAt: new Date().toISOString() });
  const runtime = createRecorderServer({ dataDir: root, store: archives, config: defaults, token: 'cancel-test' });
  runtime.exports.killGraceMs = 50;
  await new Promise(resolve => runtime.server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { runtime.server.close(resolve); runtime.server.closeAllConnections(); }));
  const url = `http://127.0.0.1:${runtime.server.address().port}/api/meetings/${m.id}/export-cancel/${job.jobId}`;
  assert.equal((await fetch(url, { method: 'POST' })).status, 401);
  const response = await fetch(url, { method: 'POST', headers: { Authorization: 'Bearer cancel-test' } });
  assert.equal(response.status, 200); assert.equal((await response.json()).status, 'cancelled');
  assert.ok(await worker.exited); assert.equal(job.read().status, 'cancelled');
  await new Promise(resolve => setTimeout(resolve, 100));
});
function sleeperExports(t, f) {
  // Real processes named like the worker, so liveness checks behave as in use.
  const binary = path.join(f.root, 'archive-export'); fs.symlinkSync('/bin/sleep', binary);
  const children = [];
  t.after(() => { for (const child of children) { child.removeAllListeners('close'); try { process.kill(child.pid, 'SIGKILL'); } catch {} } });
  const exports = new MediaExports(f.archives, f.artifacts, { binary, killGraceMs: 50,
    spawnWorker: (file, args, options) => { const child = spawn(binary, ['30'], options); children.push(child); return child; } });
  return { exports, children };
}
test('retrying playback preparation replaces a running job with a new one', async t => {
  const f = playbackFixture(t), { exports } = sleeperExports(t, f), first = exports.playback(f.m.id, { create: true });
  assert.equal(exports.playback(f.m.id, { create: true }).jobId, first.jobId, 'Without retry the running job is reused');
  const retried = exports.playback(f.m.id, { create: true, retry: true });
  assert.equal(retried.status, 'preparing'); assert.notEqual(retried.jobId, first.jobId);
  assert.equal(exports.jobs(f.m.id).find(j => j.id === first.jobId).status, 'cancelled');
  await new Promise(resolve => setTimeout(resolve, 100));
});
function withAudio(archives, m) {
  const raw = archives.raw(m.id);
  m.status = 'recorded'; m.durationSeconds = 10; m.timeline = { originPTS: { seconds: 0 } };
  m.segments = ['system', 'microphone'].map(kind => {
    const file = kind + '-000001.wav', index = kind + '-000001.pts.jsonl';
    fs.writeFileSync(path.join(raw, file), 'synthetic audio bytes');
    fs.writeFileSync(path.join(raw, index), JSON.stringify({ pts: { seconds: 0 }, frameOffset: 0, frames: 480000 }) + '\n');
    return { kind, file, index, sampleRate: 48000, frames: 480000, startPTS: { seconds: 0 }, endPTS: { seconds: 10 } };
  });
  archives.save(m); return m;
}
function twoMeetings(t) {
  const f = fixture(t), a = withAudio(f.archives, f.m);
  const b = withAudio(f.archives, f.archives.create({ window: { id: 2, app: 'Synthetic', title: 'Second' }, microphone: false, systemAudio: true }, defaults.recording, 'Second'));
  f.archives.refresh = id => ({ [a.id]: a, [b.id]: b })[id];
  return { ...f, a, b, ...sleeperExports(t, f) };
}
test('a job for another meeting waits in a queue instead of being refused, then starts', async t => {
  const f = twoMeetings(t), { exports } = f;
  const first = exports.playback(f.a.id, { create: true });
  const second = exports.playback(f.b.id, { create: true });
  assert.equal(second.status, 'preparing', 'Meeting B is queued, not blocked');
  const exported = exports.start(f.b.id);
  assert.equal(exported.status, 'queued');
  const waiting = exports.jobs(f.b.id);
  assert.deepEqual(waiting.map(j => j.status).sort(), ['queued', 'queued'], 'Waiting jobs are not mistaken for interrupted ones');
  assert.equal(waiting.every(j => !j.pid), true, 'Only one worker runs at a time');
  assert.equal(exports.playback(f.b.id).queued, true);
  const running = exports.jobs(f.a.id).find(j => j.id === first.jobId), worker = f.children[0];
  worker.ref(); const exited = new Promise(resolve => worker.once('close', resolve));
  process.kill(running.pid, 'SIGKILL'); await exited;
  const started = exports.jobs(f.b.id).filter(j => j.pid);
  assert.equal(started.length, 1, 'The next job starts once the running one ends');
  assert.equal(started[0].id, second.jobId, 'Jobs start in the order they were requested');
});
test('a new recording pre-empts running and waiting jobs alike', async t => {
  const f = twoMeetings(t), { exports } = f;
  exports.playback(f.a.id, { create: true }); exports.playback(f.b.id, { create: true });
  exports.cancelForRecording();
  assert.deepEqual([...exports.jobs(f.a.id), ...exports.jobs(f.b.id)].map(j => j.status), ['interrupted', 'interrupted']);
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(f.children.length, 1, 'Nothing waiting starts after pre-emption');
});
function writeJob(archives, m, state, files) {
  const id = crypto.randomUUID(), dir = path.join(archives.dir(m.id), 'exports', id); fs.mkdirSync(dir, { recursive: true });
  for (const name of files) fs.writeFileSync(path.join(dir, name), 'synthetic');
  atomicWrite(path.join(dir, 'export-status.json'), JSON.stringify({ id, meetingId: m.id, createdAt: new Date().toISOString(), files: [], ...state }));
  return { id, dir, names: () => fs.readdirSync(dir).sort() };
}
test('failed, cancelled and interrupted jobs leave no partial or temporary output; finished exports stay', t => {
  const { archives, artifacts, m } = fixture(t), media = ['recording.partial.m4a', 'meeting.partial.mp4', 'black-placeholder.partial.mp4', 'recording.m4a', 'export-plan.json', 'worker.log'];
  const failed = writeJob(archives, m, { status: 'failed', reason: 'stalled' }, media);
  const cancelled = writeJob(archives, m, { status: 'cancelled' }, media);
  const dead = writeJob(archives, m, { status: 'processing', pid: 999999 }, media);
  const finished = writeJob(archives, m, { status: 'ready', files: [{ path: 'exports/x/meeting.mp4' }] }, ['meeting.mp4', 'recording.m4a', 'export-plan.json', 'export-report.json', 'worker.log']);
  const exports = new MediaExports(archives, artifacts);
  assert.equal(exports.jobs(m.id).find(j => j.id === dead.id).status, 'interrupted');
  for (const job of [failed, cancelled, dead]) assert.deepEqual(job.names(), ['export-status.json', 'worker.log']);
  assert.deepEqual(finished.names(), ['export-plan.json', 'export-report.json', 'export-status.json', 'meeting.mp4', 'recording.m4a', 'worker.log']);
  assert.equal(exports.jobs(m.id).length, 4, 'Pruning is idempotent and keeps each job record');
});
test('a superseded playback cache is removed once a newer one is ready; user exports are kept', t => {
  const f = playbackFixture(t), dir = id => path.join(f.archives.dir(f.m.id), 'exports', id);
  const ready = (job) => {
    fs.writeFileSync(path.join(dir(job.jobId), 'recording.m4a'), 'synthetic mix');
    const file = path.join(dir(job.jobId), 'export-status.json'), state = JSON.parse(fs.readFileSync(file));
    state.status = 'ready'; state.files = [{ path: `exports/${job.jobId}/recording.m4a` }]; fs.writeFileSync(file, JSON.stringify(state));
  };
  const old = f.exports.playback(f.m.id, { create: true }); f.child.emit('close', 0); ready(old);
  const user = writeJob(f.archives, f.m, { status: 'ready', files: [] }, ['recording.m4a']);
  fs.appendFileSync(path.join(f.archives.raw(f.m.id), 'system-000001.pts.jsonl'), '\n');
  const fresh = f.exports.playback(f.m.id, { create: true }); assert.notEqual(fresh.jobId, old.jobId);
  assert(fs.existsSync(dir(old.jobId)), 'The old cache stays until its replacement is ready');
  f.child.emit('close', 0); ready(fresh);
  assert.equal(f.exports.playback(f.m.id).status, 'ready');
  assert.equal(fs.existsSync(dir(old.jobId)), false);
  assert.deepEqual(user.names(), ['export-status.json', 'recording.m4a']);
});
// A plan built from synthetic sidecars only: the store's own inventory is not under test here.
function planArchive(t, segments, durationSeconds) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'meeting-plan-test-')); t.after(() => removeTree(root));
  const raw = path.join(root, 'raw'); fs.mkdirSync(raw); fs.writeFileSync(path.join(raw, 'system-000001.wav'), 'synthetic-placeholder');
  for (const s of segments) fs.writeFileSync(path.join(raw, s.index), s.records.map(r => JSON.stringify(r)).join('\n') + '\n');
  const manifest = { id: 'plan', status: 'recorded', timeline: { originPTS: { seconds: 100 } }, durationSeconds, gaps: [], interruptedTail: [],
    segments: segments.map(({ records, ...s }) => s) };
  return { refresh: () => manifest, status: () => null, dir: () => root };
}
const second = (i, start) => ({ file: 'system-000001.wav', kind: 'system', status: 'complete', sampleRate: 48000, frames: 48000, index: `system-${String(i).padStart(6, '0')}.pts.jsonl`,
  startPTS: { seconds: start }, endPTS: { seconds: start + 1 }, records: [{ frameOffset: 0, frames: 48000, pts: { seconds: start } }] });
test('a clean recording in many short segments is not "too fragmented"; real discontinuities still are', t => {
  // 20,001 one-second segments, each continuing the last: one unbroken run of audio.
  const clean = exportPlan(planArchive(t, Array.from({ length: 20001 }, (_, i) => second(i, 100 + i)), 20001), 'plan');
  assert.equal(clean.audio.length, 20001);
  // One segment whose 20,001 index records each start one second after the last ended: 20,001 separate runs.
  const broken = { ...second(0, 100), frames: 20001 * 48, endPTS: { seconds: 100 + 40002 }, records: Array.from({ length: 20001 }, (_, i) => ({ frameOffset: i * 48, frames: 48, pts: { seconds: 100 + 2 * i } })) };
  assert.throws(() => exportPlan(planArchive(t, [broken], 40002), 'plan'), /fragmented/);
});
test('a recording over 24 hours is refused with the real limit and its length', t => {
  assert.throws(() => exportPlan(planArchive(t, [second(0, 100)], 86401), 'plan'), error => error.statusCode === 400 && /24 h 0 min 1 s/.test(error.message) && /at most 24 hours/.test(error.message));
});
