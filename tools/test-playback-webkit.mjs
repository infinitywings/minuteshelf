// Exercise our actual HTML/controller in an owned WKWebView test host; no SCK.
// node tools/test-playback-webkit.mjs <archive> [output] [--native-shell] [--continuous-audio]
//   copies only the required real archive media and metadata to an isolated root.
// node tools/test-playback-webkit.mjs --synthetic [output] [--runs=N] [--check]
//   plays a generated meeting (8 ten-second segments with a gap and prepared
//   audio) and measures how smoothly the picture follows the audio clock.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const require=createRequire(import.meta.url), {createRecorderServer}=require('../server/index'), {ArchiveStore}=require('../server/archive-store');
const root=path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const positional=process.argv.slice(2).filter(value=>!value.startsWith('--'));
const synthetic=process.argv.includes('--synthetic');
const option=name=>process.argv.find(value=>value.startsWith(`--${name}=`))?.split('=')[1];
const archive=synthetic ? null : positional[0];
if(!synthetic && !archive) throw new Error('Supply an explicit Testing3 archive path, or --synthetic. A real archive is read without modification.');
const temporary=fs.mkdtempSync(path.join(root,'.build','meeting-webkit-playback-'));
const output=path.resolve(positional[synthetic ? 0 : 1] || fs.mkdtempSync(path.join(root,'.build','playback-report-')));
fs.mkdirSync(output,{recursive:true});
const binary=path.join(root,'.build','playback-webkit-tests');
const args=['swiftc','-parse-as-library','-swift-version','5','-target','arm64-apple-macos15.0','-module-cache-path',path.join(root,'.build/module-cache')];
if(fs.existsSync(path.join(root,'.build/swift-vfs.json'))) args.push('-vfsoverlay',path.join(root,'.build/swift-vfs.json'));
for(const name of ['MeetingArchiveShell','AnalysisPreferences','AnalysisCredentials','CodexConnection','ModelCatalog','ClaudeModelDiscovery','ClaudePublishedModels']) args.push(path.join(root,'native',name+'.swift'));
args.push(path.join(root,'test/PlaybackWebKit.swift'),'-o',binary);
execFileSync('/usr/bin/xcrun',args,{stdio:['ignore','pipe','pipe']});

// The synthetic layout: a contiguous run, a 10 s gap with gap events, then
// another run. Six boundaries join adjacent segments; the gap has two edges.
const layout={ fps:15, width:2560, height:1440, cell:96, origin:1000, starts:[0,10,20,30,50,60,70,80], segmentSeconds:10, gap:[40,50], duration:90 };
layout.boundaries=layout.starts.filter(start=>layout.starts.includes(start-layout.segmentSeconds));
function wav(file, rate, frames) {
  const data=Buffer.alloc(frames*2);
  for(let i=0;i<frames;i++) data.writeInt16LE(Math.round(Math.sin(2*Math.PI*440*i/rate)*0.2*32767),i*2);
  const header=Buffer.alloc(44);
  header.write('RIFF',0); header.writeUInt32LE(36+data.length,4); header.write('WAVEfmt ',8); header.writeUInt32LE(16,16);
  header.writeUInt16LE(1,20); header.writeUInt16LE(1,22); header.writeUInt32LE(rate,24); header.writeUInt32LE(rate*2,28);
  header.writeUInt16LE(2,32); header.writeUInt16LE(16,34); header.write('data',36); header.writeUInt32LE(data.length,40);
  fs.writeFileSync(file,Buffer.concat([header,data]));
}
function syntheticMeeting() {
  const store=new ArchiveStore(temporary);
  const m=store.create({ kind:'window', window:{ id:1, app:'Synthetic', title:'Synthetic frame counter' }, microphone:false, systemAudio:true }, { fps:layout.fps, maxLongEdgePixels:layout.width, bitrate:6000000, segmentSeconds:layout.segmentSeconds }, 'Synthetic playback smoothness');
  const raw=store.raw(m.id), pts=seconds=>({ seconds:layout.origin+seconds }), save=(name,value)=>fs.writeFileSync(path.join(raw,name),JSON.stringify(value));
  layout.starts.forEach((start,index)=>{
    const file=`video-${String(index+1).padStart(6,'0')}.mp4`, frames=layout.segmentSeconds*layout.fps;
    execFileSync(binary,['--generate-video',path.join(raw,file),String(layout.origin+start),String(start*layout.fps),String(frames),String(layout.fps),String(layout.width),String(layout.height),String(layout.cell)]);
    save(file.replace('.mp4','.json'),{ kind:'video', file, status:'complete', frames, startPTS:pts(start), endPTS:pts(start+layout.segmentSeconds), syntheticOnly:true });
  });
  const rate=48000, frames=rate*layout.duration;
  wav(path.join(raw,'system-000001.wav'),rate,frames);
  fs.writeFileSync(path.join(raw,'system-000001.pts.jsonl'),Array.from({length:layout.duration},(_,second)=>JSON.stringify({ pts:pts(second), frameOffset:second*rate, frames:rate })).join('\n')+'\n');
  save('system-000001.json',{ kind:'system', file:'system-000001.wav', status:'complete', frames, sampleRate:rate, channels:1, startPTS:pts(0), endPTS:pts(layout.duration), index:'system-000001.pts.jsonl' });
  save('timeline.json',{ clock:'SCK-presentation-time', originPTS:pts(0), originPolicy:'earliest-valid-media-PTS', syntheticOnly:true });
  fs.writeFileSync(path.join(raw,'capture_events.jsonl'),[{ event:'started', syntheticOnly:true },
    { event:'gap', source:'video', reason:'frame-unavailable', pts:pts(layout.gap[0]) }, { event:'gap-end', source:'video', reason:'frame-available', pts:pts(layout.gap[1]) },
    { event:'stopped', clean:true, endPTS:pts(layout.duration) }].map(value=>JSON.stringify(value)).join('\n')+'\n');
  store.refresh(m.id);
  return m.id;
}
let id, before;
const hashes=directory=>Object.fromEntries(fs.readdirSync(path.join(directory,'raw')).filter(name=>fs.statSync(path.join(directory,'raw',name)).isFile()).map(name=>[name,crypto.createHash('sha256').update(fs.readFileSync(path.join(directory,'raw',name))).digest('hex')]));
if(synthetic) id=syntheticMeeting();
else {
  const manifest=JSON.parse(fs.readFileSync(path.join(archive,'manifest.json'))); id=manifest.id;
  const copy=path.join(temporary,'meetings',id); fs.mkdirSync(copy,{recursive:true});
  before=hashes(archive);
  fs.copyFileSync(path.join(archive,'manifest.json'),path.join(copy,'manifest.json'));
  fs.cpSync(path.join(archive,'raw'),path.join(copy,'raw'),{recursive:true});
  fs.writeFileSync(path.join(copy,'user_notes.md'),'');
  for(const dir of ['context/documents','outputs','exports']) fs.mkdirSync(path.join(copy,dir),{recursive:true});
}
const copy=path.join(temporary,'meetings',id);
const token=crypto.randomUUID();
const runtime=createRecorderServer({dataDir:temporary,token});
// --media-latency=ms delays each media request, like a slow disk or a busy
// server; the archive itself is unchanged.
const latency=Number(option('media-latency')||0);
if(latency>0) {
  const handlers=runtime.server.listeners('request'); runtime.server.removeAllListeners('request');
  runtime.server.on('request',(request,response)=>{
    const forward=()=>{ for(const handler of handlers) handler.call(runtime.server,request,response); };
    if(/\/media\//.test(request.url)) setTimeout(forward,latency); else forward();
  });
}
await new Promise(resolve=>runtime.server.listen(0,'127.0.0.1',resolve));
let failed=true;
try {
  const flags=synthetic ? [`--smoothness=${JSON.stringify({ ...layout, runs:Number(option('runs')||1) })}`] : ['--native-shell','--continuous-audio'].filter(flag=>process.argv.includes(flag));
  await new Promise((resolve,reject)=>{
    const child=spawn(binary,[`http://127.0.0.1:${runtime.server.address().port}/#token=${token}`,id,output,...flags],{stdio:['ignore','pipe','pipe']});
    let errors='';child.stderr.on('data',data=>errors=(errors+data).slice(-3000));child.stdout.resume();
    const timeout=setTimeout(()=>child.kill('SIGTERM'),600000);
    child.on('error',error=>{clearTimeout(timeout);reject(error)});
    child.on('close',code=>{clearTimeout(timeout);code===0?resolve():reject(new Error(`WebKit test exited ${code}: ${errors}`))});
  });
  const report=JSON.parse(fs.readFileSync(path.join(output,'webkit-report.json')));
  if(synthetic) {
    report.syntheticOnly=true; report.layout=layout; report.mediaLatencyMs=latency;
    const runs=report.measurements.filter(m=>m.name==='smoothness');
    const summary=runs.map(r=>({ run:r.run, maxBoundaryStallMs:r.maxBoundaryStallMs, stallMsPerBoundary:r.perBoundary.map(b=>b.stallMs),
      currentTimeWrites:r.currentTimeWrites, currentTimeWritesNearBoundaries:r.perBoundary.map(b=>b.currentTimeWrites), srcWrites:r.srcWrites, playbackRateWrites:r.playbackRateWrites,
      videoSeeks:r.videoSeeks, maxOffsetMs:r.maxOffsetMs, p95OffsetMs:r.p95OffsetMs, frameIntervalMs:r.frameIntervalMs,
      distinctFramesShown:r.distinctFramesShown, framesExpected:r.framesExpected, gap:r.gap, undecodableShownFrames:r.undecodableShownFrames, misreadFrames:r.misreadFrames, backwardJumps:r.backwardJumps }));
    fs.writeFileSync(path.join(output,'webkit-report.json'),JSON.stringify(report,null,2));
    console.log(JSON.stringify({ output, summary },null,2));
    if(process.argv.includes('--check')) for(const r of runs) {
      const limit=1000/layout.fps;
      if(!(r.maxBoundaryStallMs<=limit)) throw new Error(`Run ${r.run}: a segment boundary froze the picture for ${r.maxBoundaryStallMs} ms (limit ${Math.round(limit)} ms).`);
      const repeated=r.perBoundary.filter(b=>b.videoSeeks>1);
      if(repeated.length) throw new Error(`Run ${r.run}: repeated seeks at boundaries ${repeated.map(b=>b.boundary).join(', ')}.`);
      if(r.gap.staleVideoSamples || r.gap.placeholderSamples<r.gap.samples) throw new Error(`Run ${r.run}: the gap did not show the placeholder throughout.`);
    }
  } else {
    const after=hashes(archive);
    report.rawInputsUnchanged=JSON.stringify(before)===JSON.stringify(after);report.isolatedDataPath=temporary;
    if(process.argv.includes('--continuous-audio')) {
      const ready=runtime.exports.playback(id);
      if(ready.status!=='ready') throw new Error('Prepared audio cache was not committed.');
      fs.copyFileSync(path.join(copy,ready.path),path.join(output,'prepared-playback.m4a'));
    }
    fs.writeFileSync(path.join(output,'webkit-report.json'),JSON.stringify(report,null,2));
    console.log(JSON.stringify({output,rawInputsUnchanged:report.rawInputsUnchanged,measurementCount:report.measurements.length},null,2));
  }
  failed=false;
} finally {
  runtime.exports.cancelForRecording(); await new Promise(resolve=>runtime.server.close(resolve));
  const report=path.join(output,'webkit-report.json');
  if(synthetic ? !failed : fs.existsSync(report) && JSON.parse(fs.readFileSync(report)).rawInputsUnchanged) fs.rmSync(temporary,{recursive:true,force:true});
}
