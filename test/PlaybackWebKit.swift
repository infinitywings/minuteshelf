// A local regression host for the actual recorder page. No capture, model,
// credential or permission APIs. The runner supplies an isolated loopback URL.
import AppKit
import AVFoundation
import WebKit

@MainActor final class PlaybackHost: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKScriptMessageHandler {
    var window: NSWindow!
    var web: WKWebView!
    var started = false
    var shell: MeetingArchiveShell?
    var measurements: [[String: Any]] = []
    let args = CommandLine.arguments
    func applicationDidFinishLaunching(_ notification: Notification) {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        config.mediaTypesRequiringUserActionForPlayback = []
        config.userContentController.add(self, name:"meetingArchiveState")
        web = WKWebView(frame: NSRect(x: 0, y: 0, width: 1120, height: 900), configuration: config)
        web.navigationDelegate = self
        window = NSWindow(contentRect: web.frame, styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.title = "MinuteShelf — isolated playback regression"
        if args.contains("--native-shell") {
            shell = MeetingArchiveShell(web:web, window:window)
            shell!.split.splitView.autosaveName = nil
            shell!.setInteractionEnabled(true)
        } else { window.contentView = web }
        window.center(); window.makeKeyAndOrderFront(nil)
        web.load(URLRequest(url: URL(string: args[1])!))
    }
    func script(_ source: String, _ arguments: [String: Any] = [:]) async throws -> Any? {
        try await web.callAsyncJavaScript(source, arguments: arguments, in: nil, contentWorld: .page)
    }
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard !started else { return }; started = true
        Task {
            do {
                let deadline = Date().addingTimeInterval(15)
                while try await script("return typeof connected !== 'undefined' && connected") as? Bool != true {
                    guard Date() < deadline else { throw NSError(domain: "PlaybackTest", code: 1) }
                    try await Task.sleep(nanoseconds: 100_000_000)
                }
                if shell != nil { try await script("return window.MeetingArchiveDesktop.enableNativeShell()") }
                try await script("await openMeeting(id); selectMeetingTab('playback'); return true", ["id": args[2]])
                let preparedDeadline = Date().addingTimeInterval(180)
                while try await script("return meetingPlayback?.status === 'video-only' || (meetingPlayback?.status === 'ready' && audioReady?.loaded)") as? Bool != true {
                    guard Date() < preparedDeadline else { throw NSError(domain:"PlaybackTest",code:3,userInfo:[NSLocalizedDescriptionKey:"Continuous audio preparation timed out"]) }
                    try await Task.sleep(nanoseconds:500_000_000)
                    let failure = try await script("return ['failed','interrupted','blocked'].includes(meetingPlayback?.status) ? JSON.stringify(meetingPlayback) : ''") as? String ?? ""
                    if !failure.isEmpty { throw NSError(domain:"PlaybackTest",code:4,userInfo:[NSLocalizedDescriptionKey:failure]) }
                }
                if args.contains("--continuous-audio") { try await continuousAudio(); finish(nil); return }
                if let option = args.first(where: { $0.hasPrefix("--smoothness=") }) { try await smoothness(String(option.dropFirst("--smoothness=".count))); finish(nil); return }
                try await script("window.__playbackEvents=[]; const v=document.getElementById('video'); for(const name of ['loadstart','loadedmetadata','loadeddata','canplay','seeked','waiting','stalled','error','emptied']) v.addEventListener(name,()=>{window.__playbackEvents.push({name,time:v.currentTime,readyState:v.readyState,networkState:v.networkState}); if(window.__playbackEvents.length>80) window.__playbackEvents.shift();}); return true")
                // Direct paused seeks before, inside, and after Testing3's gap;
                // then the same path while the meeting transport is playing.
                for (name, position, playing) in [("before-gap", 1.0, false), ("inside-gap", 30.0, false), ("after-gap-paused", 50.0, false), ("inside-gap-playing", 30.0, true), ("after-gap-playing", 50.0, true)] {
                    try await script("await seek(position, playing); const v=document.getElementById('video'); (v.hidden ? document.getElementById('video-gap') : v).scrollIntoView({block:'center'}); return true", ["position": position, "playing": playing])
                    try await Task.sleep(nanoseconds: 1_500_000_000)
                    var state = try await script("const v=document.getElementById('video'), r=v.getBoundingClientRect(); let pixels=null, pixelError=null; if(!v.hidden && v.videoWidth && v.readyState>=2) {try {const c=document.createElement('canvas'); c.width=32;c.height=32;const ctx=c.getContext('2d');ctx.drawImage(v,0,0,32,32);const data=ctx.getImageData(0,0,32,32).data;let sum=0; for(let i=0;i<data.length;i+=4) sum+=data[i]+data[i+1]+data[i+2]; pixels=sum/(32*32*3);}catch(e){pixelError=e.name;}} return {name,hidden:v.hidden,readyState:v.readyState,networkState:v.networkState,videoWidth:v.videoWidth,videoHeight:v.videoHeight,currentTime:v.currentTime,seeking:v.seeking,paused:v.paused,ended:v.ended,buffered:Array.from({length:v.buffered.length},(_,i)=>[v.buffered.start(i),v.buffered.end(i)]),seekable:Array.from({length:v.seekable.length},(_,i)=>[v.seekable.start(i),v.seekable.end(i)]),canvasMeanRGB:pixels,pixelError,rect:{x:r.x,y:r.y,width:r.width,height:r.height},events:window.__playbackEvents};", ["name": name]) as! [String: Any]
                    let snapshot = try await snapshot()
                    let image = NSBitmapImageRep(data: snapshot.tiffRepresentation!)!
                    let rect = state["rect"] as! [String: Any]
                    let x = (rect["x"] as! Double) + (rect["width"] as! Double) / 2
                    let y = (rect["y"] as! Double) + (rect["height"] as! Double) / 2
                    let px = max(0, min(image.pixelsWide-1, Int(x * Double(image.pixelsWide) / web.bounds.width)))
                    let py = max(0, min(image.pixelsHigh-1, Int(y * Double(image.pixelsHigh) / web.bounds.height)))
                    if let color = image.colorAt(x:px, y:py)?.usingColorSpace(.deviceRGB) { state["snapshotCenterRGB"] = [color.redComponent * 255, color.greenComponent * 255, color.blueComponent * 255] }
                    let url = URL(fileURLWithPath: args[3]).appendingPathComponent(name + ".png")
                    try image.representation(using:.png, properties:[:])!.write(to:url)
                    measurements.append(state)
                }
                try await script("pauseRawPlayback(); return true")
                finish(nil)
            } catch { finish(error) }
        }
    }
    func continuousAudio() async throws {
        // Observe decoded output before a zero-gain destination. This checks
        // actual WebKit audio without playing private meeting content aloud.
        let state = try await script("const a=document.getElementById('meeting-audio'); window.__ctx=new AudioContext(); window.__analyser=__ctx.createAnalyser();__analyser.fftSize=2048;const input=__ctx.createMediaElementSource(a), mute=__ctx.createGain();mute.gain.value=0;input.connect(__analyser);__analyser.connect(mute);mute.connect(__ctx.destination);window.__audioEvents=[];for(const name of ['loadstart','seeking','waiting','stalled','error']) a.addEventListener(name,()=>__audioEvents.push({name,time:a.currentTime}));await Promise.race([__ctx.resume(),new Promise(r=>setTimeout(r,1500))]);return __ctx.state;") as? String
        guard state == "running" else { throw NSError(domain:"PlaybackTest",code:5,userInfo:[NSLocalizedDescriptionKey:"Web Audio did not start"]) }
        for point in [1.0,1445.0,1475.0,1545.0,2436.0,4145.0] {
            try await script("await seek(point,true);return true",["point":point])
            try await Task.sleep(nanoseconds:650_000_000)
            measurements.append(try await audioMeasurement("seek", expected:point))
        }
        try await script("await seek(2430,true);return true")
        try await Task.sleep(nanoseconds:1_500_000_000)
        try await script("window.__audioEvents=[]; return true")
        for _ in 0..<120 {
            try await Task.sleep(nanoseconds:250_000_000)
            measurements.append(try await audioMeasurement("continuous", expected:0))
        }
        let rows=measurements.filter { $0["name"] as? String == "continuous" }
        let times=rows.compactMap { $0["audioTime"] as? Double }
        guard let first=times.first, let last=times.last, last-first>28 else { throw NSError(domain:"PlaybackTest",code:6,userInfo:[NSLocalizedDescriptionKey:"Audio clock did not advance continuously"]) }
        let seeks=try await script("return __audioEvents.filter(e=>e.name==='seeking'||e.name==='loadstart'||e.name==='error')") as? [[String:Any]] ?? []
        guard seeks.isEmpty else { throw NSError(domain:"PlaybackTest",code:7,userInfo:[NSLocalizedDescriptionKey:"Audio reloaded or sought during continuous playback"]) }
        let files=Set(rows.compactMap { $0["videoFile"] as? String })
        guard files.count>=3 else { throw NSError(domain:"PlaybackTest",code:8,userInfo:[NSLocalizedDescriptionKey:"Video boundaries were not exercised"]) }
        let rms=rows.compactMap { $0["audioRMS"] as? Double }
        guard rms.filter({$0>0.00001}).count>80 else { throw NSError(domain:"PlaybackTest",code:9,userInfo:[NSLocalizedDescriptionKey:"WebKit output was unexpectedly silent"]) }
        guard Set(rms).count>80 else { throw NSError(domain:"PlaybackTest",code:10,userInfo:[NSLocalizedDescriptionKey:"WebKit analyser returned stale audio samples"]) }
        try await script("pauseRawPlayback(); document.getElementById('video').scrollIntoView({block:'center'}); return true")
        let image=NSBitmapImageRep(data:try await snapshot().tiffRepresentation!)!
        try image.representation(using:.png,properties:[:])!.write(to:URL(fileURLWithPath:args[3]).appendingPathComponent("continuous-playback.png"))
    }
    // Plays a synthetic meeting end to end and records what was on screen.
    // The page code is never consulted: frames are identified by the frame
    // number encoded in their pixels, and media writes are counted on the
    // HTMLMediaElement prototype, so the same probe measures any player.
    func smoothness(_ configuration: String) async throws {
        let config = try JSONSerialization.jsonObject(with: Data(configuration.utf8)) as! [String: Any]
        let runs = config["runs"] as? Int ?? 1, duration = config["duration"] as! Double
        try await script(smoothnessProbe, ["config": config])
        for run in 0..<runs {
            try await script("__smooth.reset(); document.getElementById('video').scrollIntoView({block:'center'}); await seek(0,true); return true")
            let deadline = Date().addingTimeInterval(duration + 40)
            while try await script("return rawPlaying && document.getElementById('meeting-audio').currentTime < end", ["end": duration - 0.3]) as? Bool == true {
                guard Date() < deadline else { throw NSError(domain:"PlaybackTest",code:11,userInfo:[NSLocalizedDescriptionKey:"Synthetic playback did not reach its end"]) }
                try await Task.sleep(nanoseconds:250_000_000)
            }
            try await Task.sleep(nanoseconds:500_000_000)
            var result = try await script("pauseRawPlayback(); return __smooth.report()") as! [String: Any]
            result["name"] = "smoothness"; result["run"] = run
            measurements.append(result)
            let image = NSBitmapImageRep(data: try await snapshot().tiffRepresentation!)!
            try image.representation(using:.png, properties:[:])!.write(to: URL(fileURLWithPath: args[3]).appendingPathComponent("smoothness-\(run).png"))
        }
    }
    func audioMeasurement(_ name:String, expected:Double) async throws -> [String:Any] {
        try await script("const a=document.getElementById('meeting-audio'), v=document.getElementById('video'), samples=new Float32Array(__analyser.fftSize);__analyser.getFloatTimeDomainData(samples);return {name,expected,audioTime:a.currentTime,audioRMS:Math.sqrt(samples.reduce((s,x)=>s+x*x,0)/samples.length),paused:a.paused,seeking:a.seeking,audioURL:a.currentSrc,videoFile:frontPicture().clip?.file||'',videoMuted:v.muted,position:Number(document.getElementById('timeline').value),audioEvents:__audioEvents.slice(-8)}",["name":name,"expected":expected]) as! [String:Any]
    }
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        if let value = message.body as? [String:Any], let state = ArchiveShellSnapshot(value) { shell?.apply(state) }
    }
    func snapshot() async throws -> NSImage {
        try await withCheckedThrowingContinuation { continuation in
            web.takeSnapshot(with:nil) { image, error in
                if let image { continuation.resume(returning:image) }
                else { continuation.resume(throwing:error ?? NSError(domain:"PlaybackTest",code:2)) }
            }
        }
    }
    func finish(_ error: Error?) {
        let report: [String: Any] = ["webKit":true,"nativeShell":shell != nil,"actualCapture":false,"requestedPermissions":false,"measurements":measurements,"error":error?.localizedDescription ?? ""]
        if let data = try? JSONSerialization.data(withJSONObject:report,options:[.prettyPrinted,.sortedKeys]) { try? data.write(to:URL(fileURLWithPath:args[3]).appendingPathComponent("webkit-report.json")) }
        exit(error == nil ? 0 : 2)
    }
}
// The probe installs itself once; reset() starts a run and report() reduces
// it. A frame's number sits in 16 cells along the top edge (bits 0-13 are
// the frame number, bit 14 is always set and bit 15 never), so a frozen,
// stale or wrong picture is visible in the pixels themselves.
let smoothnessProbe = """
const proto = HTMLMediaElement.prototype, S = window.__smooth = { config };
const audio = () => document.getElementById('meeting-audio');
const position = () => audio().currentTime;
for (const name of ['currentTime','src','playbackRate']) {
  const d = Object.getOwnPropertyDescriptor(proto, name);
  Object.defineProperty(proto, name, { ...d, set(value) {
    if (this instanceof HTMLVideoElement && S.writes) S.writes.push({ name, value:String(value), at:position(), t:performance.now() });
    return d.set.call(this, value);
  } });
}
const setAttribute = Element.prototype.setAttribute;
Element.prototype.setAttribute = function(name, value) {
  if (this instanceof HTMLVideoElement && name === 'src' && S.writes) S.writes.push({ name:'src', value:String(value), at:position(), t:performance.now() });
  return setAttribute.call(this, name, value);
};
for (const name of ['seeking','waiting']) document.addEventListener(name, event => {
  if (S.events && (event.target instanceof HTMLVideoElement || event.target === audio())) S.events.push({ name, video:event.target instanceof HTMLVideoElement, at:position(), t:performance.now() });
}, true);
const canvas = document.createElement('canvas'); canvas.width = 64; canvas.height = 4;
const context = canvas.getContext('2d', { willReadFrequently:true });
const cell = config.cell;
function frameNumber(video) {
  try {
    context.drawImage(video, 0, 0, cell * 16, cell, 0, 0, 64, 4);
    const data = context.getImageData(0, 0, 64, 4).data; let value = 0;
    for (let bit = 0; bit < 16; bit++) {
      const i = (2 * 64 + bit * 4 + 2) * 4, on = data[i] + data[i + 1] + data[i + 2] > 384;
      if (bit < 14 && on) value |= 1 << bit;
      if ((bit === 14 && !on) || (bit === 15 && on)) return -1;
    }
    return value;
  } catch { return -2; }
}
// Shown means on top at the element's center, so a preloaded element
// underneath or a hidden one never counts as the picture.
function shown(video) {
  if (!video.isConnected || video.hidden) return false;
  const r = video.getBoundingClientRect();
  if (r.width < 2 || r.height < 2) return false;
  return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === video;
}
function watch(video) {
  if (video.__probe) return; video.__probe = { id:null };
  const arm = () => { if (video.__probe.id !== null) video.cancelVideoFrameCallback(video.__probe.id); video.__probe.id = video.requestVideoFrameCallback(callback); };
  const callback = (now, meta) => {
    video.__probe.id = null;
    // The pixels are read now, so the time is now too: what was on screen
    // when this frame's callback ran.
    if (S.frames) S.frames.push({ t:now, element:[...document.querySelectorAll('video')].indexOf(video), shown:shown(video), frame:frameNumber(video), mediaTime:meta.mediaTime, at:position(), audioPaused:audio().paused });
    arm();
  };
  video.addEventListener('loadstart', arm); arm();
}
setInterval(() => {
  for (const video of document.querySelectorAll('video')) watch(video);
  if (!S.samples) return;
  const gap = document.getElementById('video-gap');
  S.samples.push({ t:performance.now(), at:position(), audioPaused:audio().paused, video:[...document.querySelectorAll('video')].some(shown), placeholder:!gap.hidden && gap.getBoundingClientRect().height > 0 });
}, 40);
// The screen series: on every animation frame, the frame number of the video
// on top. A preloaded picture presented its first frame while underneath, so
// only this sampling sees it appear when it is swapped on top.
let lastScreen = null;
const screen = () => {
  requestAnimationFrame(screen);
  if (!S.frames) return;
  const videos = [...document.querySelectorAll('video')], top = videos.find(shown), frame = top ? frameNumber(top) : -3;
  const key = top ? frame + '/' + videos.indexOf(top) : 'none';
  if (key === lastScreen) return;
  lastScreen = key;
  S.frames.push({ t:performance.now(), screen:true, element:videos.indexOf(top), shown:!!top, frame, at:position(), audioPaused:audio().paused });
};
requestAnimationFrame(screen);
S.reset = () => { S.writes = []; S.events = []; S.frames = []; S.samples = []; lastScreen = null; };
S.report = () => {
  const interval = 1000 / config.fps, { boundaries, gap } = config, time = f => f.frame / config.fps;
  const shownFrames = [];
  const onScreen = S.frames.filter(f => f.screen && f.shown && f.frame >= 0);
  // A lone reading that its neighbours contradict is a compression-blurred
  // code cell, not a picture: the frames before and after it are adjacent.
  const misread = onScreen.filter((f, i) => i > 0 && i < onScreen.length - 1 && Math.abs(f.frame - onScreen[i - 1].frame) > 3
    && onScreen[i + 1].frame - onScreen[i - 1].frame >= 0 && onScreen[i + 1].frame - onScreen[i - 1].frame <= 3);
  for (const f of onScreen) if (!misread.includes(f) && (!shownFrames.length || shownFrames.at(-1).frame !== f.frame)) shownFrames.push(f);
  const intervals = shownFrames.slice(1).map((f, i) => f.t - shownFrames[i].t).filter(v => v < 1000).sort((a, b) => a - b);
  const quantile = q => intervals.length ? Math.round(intervals[Math.min(intervals.length - 1, Math.floor(q * intervals.length))]) : null;
  const near = (at, b) => at >= b - 3 && at <= b + 2;
  const perBoundary = boundaries.map(b => {
    const around = shownFrames.filter(f => time(f) >= b - 1 && time(f) < b + 1.5);
    let longest = 0;
    for (let i = 1; i < around.length; i++) longest = Math.max(longest, around[i].t - around[i - 1].t);
    const crossed = around.some(f => time(f) < b) && around.some(f => time(f) >= b);
    return { boundary:b, maxIntervalMs:Math.round(longest), stallMs:crossed ? Math.max(0, Math.round(longest - interval)) : null,
      currentTimeWrites:S.writes.filter(w => w.name === 'currentTime' && near(w.at, b)).length,
      srcWrites:S.writes.filter(w => w.name === 'src' && near(w.at, b)).length,
      videoSeeks:S.events.filter(e => e.name === 'seeking' && e.video && near(e.at, b)).length,
      trace:[...S.frames.filter(f => f.frame >= 0 && time(f) >= b - .4 && time(f) < b + .4).map(f => ({ t:Math.round(f.t), screen:!!f.screen, frame:f.frame, element:f.element, shown:f.shown, at:+f.at.toFixed(3) })),
        ...S.writes.filter(w => w.at >= b - .5 && w.at < b + .5).map(w => ({ t:Math.round(w.t), write:w.name, value:w.value.slice(-24), at:+w.at.toFixed(3) }))].sort((x, y) => x.t - y.t) };
  });
  const playing = shownFrames.filter(f => !f.audioPaused && f.at > 1);
  const offsets = playing.map(f => Math.abs(time(f) - f.at)).sort((a, b) => a - b);
  const inGap = S.samples.filter(s => s.at > gap[0] + 0.2 && s.at < gap[1] - 0.2);
  const exit = shownFrames.find(f => time(f) >= gap[1] && f.at > gap[0]), exitSample = S.samples.find(s => s.at >= gap[1]);
  const stalls = perBoundary.map(b => b.stallMs);
  return {
    perBoundary,
    maxBoundaryStallMs:stalls.includes(null) ? null : Math.max(...stalls),
    frameIntervalMs:{ p50:quantile(.5), p95:quantile(.95), max:quantile(1) },
    distinctFramesShown:shownFrames.length, framesExpected:Math.round((config.duration - gap[1] + gap[0]) * config.fps),
    currentTimeWrites:S.writes.filter(w => w.name === 'currentTime').length,
    srcWrites:S.writes.filter(w => w.name === 'src').length,
    playbackRateWrites:S.writes.filter(w => w.name === 'playbackRate').length,
    videoSeeks:S.events.filter(e => e.name === 'seeking' && e.video).length,
    videoWaiting:S.events.filter(e => e.name === 'waiting' && e.video).length,
    maxOffsetMs:offsets.length ? Math.round(1000 * offsets.at(-1)) : null,
    worstOffset:(f => f ? { at:+f.at.toFixed(3), frame:f.frame } : null)(playing.reduce((w, f) => !w || Math.abs(time(f) - f.at) > Math.abs(time(w) - w.at) ? f : w, null)),
    p95OffsetMs:offsets.length ? Math.round(1000 * offsets[Math.floor(.95 * (offsets.length - 1))]) : null,
    gap:{ samples:inGap.length, staleVideoSamples:inGap.filter(s => s.video).length, placeholderSamples:inGap.filter(s => s.placeholder).length,
      exitLatencyMs:exit && exitSample ? Math.round(exit.t - exitSample.t) : null },
    undecodableShownFrames:S.frames.filter(f => f.screen && f.shown && f.frame < 0).length, misreadFrames:misread.length,
    backwardJumps:shownFrames.filter((f, i) => i > 0 && f.at > .5 && f.element === shownFrames[i - 1].element && f.frame < shownFrames[i - 1].frame - 2).map(f => ({ at:+f.at.toFixed(3), frame:f.frame })),
    screen:S.frames.filter(f => f.screen).map(f => [Math.round(f.t), f.frame, +f.at.toFixed(3), f.element]),
    writes:S.writes.map(w => [Math.round(w.t), w.name, w.value.slice(-24), +w.at.toFixed(3)])
  };
};
return true;
"""
// Writes one synthetic segment the way capture does: H.264, fragmented MP4,
// a keyframe every 2 s, and a session that starts at the segment's PTS.
func generateVideo(_ arguments: [String]) throws {
    let url = URL(fileURLWithPath: arguments[0]), start = Double(arguments[1])!, firstFrame = Int(arguments[2])!
    let frames = Int(arguments[3])!, fps = Int32(arguments[4])!, width = Int(arguments[5])!, height = Int(arguments[6])!, cell = Int(arguments[7])!
    try? FileManager.default.removeItem(at: url)
    let writer = try AVAssetWriter(outputURL: url, fileType: .mp4)
    writer.movieFragmentInterval = CMTime(seconds: 5, preferredTimescale: 600)
    let input = AVAssetWriterInput(mediaType: .video, outputSettings: [AVVideoCodecKey: AVVideoCodecType.h264, AVVideoWidthKey: width, AVVideoHeightKey: height,
        AVVideoCompressionPropertiesKey: [AVVideoAverageBitRateKey: 6_000_000, AVVideoMaxKeyFrameIntervalKey: Int(fps) * 2, AVVideoAllowFrameReorderingKey: false]])
    input.expectsMediaDataInRealTime = false
    let adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input, sourcePixelBufferAttributes: [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
        kCVPixelBufferWidthKey as String: width, kCVPixelBufferHeightKey as String: height])
    writer.add(input)
    guard writer.startWriting() else { throw writer.error! }
    let origin = CMTime(seconds: start, preferredTimescale: 90000)
    writer.startSession(atSourceTime: origin)
    for index in 0..<frames {
        let number = firstFrame + index
        var buffer: CVPixelBuffer?
        CVPixelBufferPoolCreatePixelBuffer(nil, adaptor.pixelBufferPool!, &buffer)
        let pixels = buffer!
        CVPixelBufferLockBaseAddress(pixels, [])
        let context = CGContext(data: CVPixelBufferGetBaseAddress(pixels), width: width, height: height, bitsPerComponent: 8, bytesPerRow: CVPixelBufferGetBytesPerRow(pixels),
            space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue)!
        let hue = CGFloat(number / (Int(fps) * 10) % 6) / 6, sweep = Int(fps) * 10
        context.setFillColor(NSColor(calibratedHue: hue, saturation: 0.35, brightness: 0.45, alpha: 1).cgColor)
        context.fill(CGRect(x: 0, y: 0, width: width, height: height))
        context.setFillColor(CGColor(gray: 0.95, alpha: 1))
        context.fill(CGRect(x: CGFloat(number % sweep) * CGFloat(width - 120) / CGFloat(sweep - 1), y: CGFloat(height) * 0.3, width: 120, height: CGFloat(height) * 0.2))
        for bit in 0..<16 {
            let on = bit == 14 || (bit < 14 && number & (1 << bit) != 0)
            context.setFillColor(CGColor(gray: on ? 1 : 0, alpha: 1))
            context.fill(CGRect(x: bit * cell, y: height - cell, width: cell, height: cell))
        }
        NSGraphicsContext.saveGraphicsState(); NSGraphicsContext.current = NSGraphicsContext(cgContext: context, flipped: false)
        (String(format: "%.2f s  frame %d", Double(number) / Double(fps), number) as NSString).draw(at: NSPoint(x: 60, y: CGFloat(height) * 0.6),
            withAttributes: [.font: NSFont.boldSystemFont(ofSize: CGFloat(height) / 10), .foregroundColor: NSColor.white])
        NSGraphicsContext.restoreGraphicsState()
        CVPixelBufferUnlockBaseAddress(pixels, [])
        while !input.isReadyForMoreMediaData { Thread.sleep(forTimeInterval: 0.002) }
        guard adaptor.append(pixels, withPresentationTime: CMTimeAdd(origin, CMTime(value: Int64(index), timescale: fps))) else { throw writer.error! }
    }
    writer.endSession(atSourceTime: CMTimeAdd(origin, CMTime(value: Int64(frames), timescale: fps)))
    input.markAsFinished()
    let finished = DispatchSemaphore(value: 0)
    writer.finishWriting { finished.signal() }
    finished.wait()
    guard writer.status == .completed else { throw writer.error! }
}
@main struct Main {
    @MainActor static func main() {
        let args = CommandLine.arguments
        if args.count > 1 && args[1] == "--generate-video" {
            do { try generateVideo(Array(args.dropFirst(2))); exit(0) }
            catch { FileHandle.standardError.write(Data("\(error)\n".utf8)); exit(1) }
        }
        let app=NSApplication.shared, host=PlaybackHost(); app.setActivationPolicy(.regular); app.delegate=host; app.run()
    }
}
