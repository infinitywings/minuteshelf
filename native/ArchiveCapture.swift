// Recorder: explicitly confirmed window or display, H.264 segments, PCM WAV
// sources and original SCK presentation timestamps. No inference in this process.
import AppKit
import AVFoundation
import CoreMedia
import CoreGraphics
import Foundation
import ScreenCaptureKit
import VideoToolbox

var eventFile: FileHandle?
let eventLock = NSLock()
func emit(_ value: [String: Any]) {
    eventLock.lock(); defer { eventLock.unlock() }
    if let data = try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys]) {
        if let file = eventFile { try? file.write(contentsOf: data + Data([10])) }
        else { FileHandle.standardOutput.write(data + Data([10])) }
    }
}
func failure(_ message: String) -> NSError {
    NSError(domain: "ArchiveCapture", code: 1, userInfo: [NSLocalizedDescriptionKey: message])
}
func ptsObject(_ time: CMTime) -> [String: Any] {
    ["value": time.value, "timescale": time.timescale, "seconds": CMTimeGetSeconds(time)]
}
func frameStatusName(_ status: Int?) -> String {
    switch status {
    case SCFrameStatus.complete.rawValue: return "complete"
    case SCFrameStatus.idle.rawValue: return "idle"
    case SCFrameStatus.blank.rawValue: return "blank"
    case SCFrameStatus.suspended.rawValue: return "suspended"
    case SCFrameStatus.started.rawValue: return "started"
    case SCFrameStatus.stopped.rawValue: return "stopped"
    default: return "waiting"
    }
}
func atomicJSON(_ object: [String: Any], at url: URL) throws {
    try JSONSerialization.data(withJSONObject: object, options: [.prettyPrinted, .sortedKeys]).write(to: url, options: .atomic)
}
func syncFile(_ url: URL) throws {
    let handle = try FileHandle(forWritingTo: url)
    try handle.synchronize(); try handle.close()
}

// Copy scalar metadata before crossing the media queue; do not retain an SCK
// object or any other window's pixels/titles in diagnostic snapshots.
struct CaptureTargetObservation: Sendable {
    let windowID: UInt32
    var displayID: UInt32 = 0
    let observedHostSeconds: Double
    let exists: Bool
    let isOnScreen: Bool?
    let frame: [String: Double]?
    let sameApplicationWindowIDs: [UInt32]
    let sameApplicationWindowCount: Int
    var json: [String: Any] {
        var result: [String: Any] = ["windowID": windowID,
            "observedAtHostPTS": ptsObject(CMTime(seconds: observedHostSeconds, preferredTimescale: 1_000_000_000)),
            "exists": exists, "sameApplicationWindowIDs": sameApplicationWindowIDs,
            "sameApplicationWindowCount": sameApplicationWindowCount]
        result["captureKind"] = displayID > 0 ? "display" : "window"
        if displayID > 0 { result["displayID"] = displayID }
        if let isOnScreen = isOnScreen { result["isOnScreen"] = isOnScreen }
        if let frame = frame { result["frame"] = frame }
        return result
    }
}

// These checks do not capture media or open a system prompt. Accessibility is
// not used by the explicit-window ScreenCaptureKit recorder.
func capturePermissions() -> [String: String] {
    let microphone: String
    switch AVCaptureDevice.authorizationStatus(for: .audio) {
    case .authorized: microphone = "granted"
    case .notDetermined: microphone = "not-determined"
    case .denied: microphone = "denied"
    case .restricted: microphone = "restricted"
    @unknown default: microphone = "restricted"
    }
    return ["screenRecording": CGPreflightScreenCaptureAccess() ? "granted" : "not-granted",
            "microphone": microphone, "systemAudio": "uses-screen-recording", "accessibility": "not-required"]
}
@MainActor func requestCapturePermissions(screen: Bool, microphone: Bool) async -> [String: String] {
    if screen && !CGPreflightScreenCaptureAccess() { _ = CGRequestScreenCaptureAccess() }
    if microphone && AVCaptureDevice.authorizationStatus(for: .audio) == .notDetermined {
        _ = await AVCaptureDevice.requestAccess(for: .audio)
    }
    return capturePermissions()
}
func requireScreenPermission() throws {
    guard CGPreflightScreenCaptureAccess() else {
        throw failure("Screen recording access is not available to this app. Use Grant screen recording, then enable MinuteShelf (or its launching app in development) in System Settings > Privacy & Security > Screen & System Audio Recording. After an update, macOS may still show Meeting Archive and require renewed consent. Restart if macOS asks, then check access again in MinuteShelf.")
    }
}

struct Options {
    var command = "list"
    var directory = ""
    var file = ""
    var windowID: UInt32 = 0
    var displayID: UInt32 = 0
    var captureKind: String { displayID > 0 ? "display" : "window" }
    var targetName: String { "selected " + captureKind }
    var microphoneID: String?
    var microphone = false
    var systemAudio = false
    var requestScreen = false
    var permission = ""
    var fixtureScenario = "normal"
    var fps = 15
    var maxEdge = 2560
    var bitrate = 6_000_000
    var segmentSeconds = 10.0
    init(_ args: [String]) throws {
        if args.count > 1 { command = args[1] }
        var i = 2
        while i < args.count {
            let key = args[i]
            if key == "--mic" { microphone = true; i += 1; continue }
            if key == "--system-audio" { systemAudio = true; i += 1; continue }
            if key == "--screen" { requestScreen = true; i += 1; continue }
            guard i + 1 < args.count else { throw failure("Missing value for \(key)") }
            let v = args[i + 1]
            switch key {
            case "--dir": directory = v
            case "--file": file = v
            case "--window", "--display":
                guard let id = UInt32(v), id > 0 else { throw failure("Invalid capture target ID") }
                guard windowID == 0, displayID == 0 else { throw failure("Choose exactly one window or display") }
                if key == "--window" { windowID = id } else { displayID = id }
            case "--mic-device": microphoneID = v
            case "--fps": fps = Int(v) ?? 0
            case "--max-edge": maxEdge = Int(v) ?? 0
            case "--bitrate": bitrate = Int(v) ?? 0
            case "--segment-seconds": segmentSeconds = Double(v) ?? 0
            case "--permission": permission = v
            case "--fixture-scenario": fixtureScenario = v
            default: throw failure("Unknown option \(key)")
            }
            i += 2
        }
        guard [15, 30].contains(fps), (320...2560).contains(maxEdge),
              (1_000_000...30_000_000).contains(bitrate), (5...60).contains(segmentSeconds)
        else { throw failure("Invalid recording parameters") }
        if command == "request-permissions" && !requestScreen && !microphone { throw failure("Select --screen and/or --mic to request permission") }
        if command == "open-settings" && !["screen", "microphone"].contains(permission) { throw failure("Use --permission screen or --permission microphone") }
        if ["record", "preview"].contains(command) && windowID == 0 && displayID == 0 { throw failure("An explicit window or display is required") }
        if fixtureScenario != "normal" && (command != "fixture" || !["clock-reorder", "frame-gaps", "frame-health", "capture-diagnostics", "zero-pts-stop",
            "video-stream-error", "video-target-gone", "audio-stream-error", "audio-stream-lost", "commit-backlog", "callback-silence", "media-queue-hang", "microphone-silent", "low-disk"].contains(fixtureScenario)) { throw failure("Invalid synthetic fixture scenario") }
    }
}

func captureFilter(_ content: SCShareableContent, _ options: Options) throws -> SCContentFilter {
    if options.displayID > 0 {
        guard let display = content.displays.first(where: { $0.displayID == options.displayID }) else { throw failure("Selected display is unavailable; select it again") }
        // This branch is reachable only after explicit display selection. Never
        // substitute a display when a window disappears or suspends.
        return SCContentFilter(display: display, excludingWindows: [])
    }
    guard let window = content.windows.first(where: { $0.windowID == options.windowID }) else { throw failure("Selected window is unavailable; select it again") }
    return SCContentFilter(desktopIndependentWindow: window)
}

// Stream lifecycle, separate from frame availability on a live stream. A
// stopped stream is reconnected to the same target with bounded backoff.
enum StreamLink: Equatable { case live, reconnecting(attempt: Int), lost }
// The video stream targets the selected window or display; one audio stream
// carries both the microphone and system audio.
enum StreamKind: String { case video, audio }

// Completed segments are independent files. A crash can leave the current
// .partial file; it never overwrites any completed segment.
final class VideoSegment {
    let writer: AVAssetWriter
    let input: AVAssetWriterInput
    let adaptor: AVAssetWriterInputPixelBufferAdaptor
    let start: CMTime
    var end: CMTime
    let base: String
    let directory: URL
    var frames = 0
    init(directory: URL, sequence: Int, start: CMTime, width: Int, height: Int, options: Options) throws {
        self.directory = directory
        self.start = start
        end = start
        base = String(format: "video-%06d", sequence)
        writer = try AVAssetWriter(outputURL: directory.appendingPathComponent(base + ".partial.mp4"), fileType: .mp4)
        writer.movieFragmentInterval = CMTime(seconds: 5, preferredTimescale: 600)
        let settings: [String: Any] = [
            AVVideoCodecKey: AVVideoCodecType.h264, AVVideoWidthKey: width, AVVideoHeightKey: height,
            AVVideoEncoderSpecificationKey: [kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder as String: true],
            AVVideoCompressionPropertiesKey: [AVVideoAverageBitRateKey: options.bitrate,
                AVVideoMaxKeyFrameIntervalKey: options.fps * 2, AVVideoAllowFrameReorderingKey: false]
        ]
        input = AVAssetWriterInput(mediaType: .video, outputSettings: settings)
        input.expectsMediaDataInRealTime = true
        adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input, sourcePixelBufferAttributes: nil)
        guard writer.canAdd(input) else { throw failure("Cannot create hardware H.264 input") }
        writer.add(input)
        guard writer.startWriting() else { throw writer.error ?? failure("Cannot start video writer") }
        writer.startSession(atSourceTime: start)
        try atomicJSON(["kind": "video", "file": base + ".partial.mp4", "status": "writing", "startPTS": ptsObject(start)],
                       at: directory.appendingPathComponent(base + ".json"))
    }
    func append(_ pixels: CVPixelBuffer, at time: CMTime) throws -> Bool {
        guard input.isReadyForMoreMediaData else { return false }
        guard adaptor.append(pixels, withPresentationTime: time) else { throw writer.error ?? failure("Video append failed") }
        frames += 1
        end = time
        return true
    }
    func finish(at time: CMTime, completion: @escaping (Error?) -> Void) {
        end = CMTimeMaximum(end, time)
        writer.endSession(atSourceTime: end)
        input.markAsFinished()
        writer.finishWriting {
            do {
                guard self.writer.status == .completed else { throw self.writer.error ?? failure("Video finalization failed") }
                let name = self.base + ".mp4"
                try syncFile(self.directory.appendingPathComponent(self.base + ".partial.mp4"))
                try FileManager.default.moveItem(at: self.directory.appendingPathComponent(self.base + ".partial.mp4"),
                                                to: self.directory.appendingPathComponent(name))
                try atomicJSON(["kind": "video", "file": name, "status": "complete", "frames": self.frames,
                    "startPTS": ptsObject(self.start), "endPTS": ptsObject(self.end)],
                    at: self.directory.appendingPathComponent(self.base + ".json"))
                emit(["event": "segment", "kind": "video", "file": name, "startPTS": ptsObject(self.start), "endPTS": ptsObject(self.end)])
                completion(nil)
            } catch { completion(error) }
        }
    }
}

// WAV headers are refreshed on close. PCM is converted to 16-bit at the source
// rate/channel count, never gated for silence/echo. Per-buffer offsets and PTS
// preserve device discontinuities instead of pretending sample count is time.
final class AudioSegment {
    let directory: URL
    let base: String
    let source: String
    let start: CMTime
    let format: AVAudioFormat
    var file: AVAudioFile?
    let index: FileHandle
    var frames: Int64 = 0
    var end: CMTime
    init(directory: URL, source: String, sequence: Int, start: CMTime, format: AVAudioFormat) throws {
        self.directory = directory; self.source = source; self.start = start; self.format = format; end = start
        base = String(format: "%@-%06d", source, sequence)
        let settings: [String: Any] = [AVFormatIDKey: kAudioFormatLinearPCM, AVSampleRateKey: format.sampleRate,
            AVNumberOfChannelsKey: format.channelCount, AVLinearPCMBitDepthKey: 16,
            AVLinearPCMIsFloatKey: false, AVLinearPCMIsBigEndianKey: false]
        file = try AVAudioFile(forWriting: directory.appendingPathComponent(base + ".partial.wav"), settings: settings,
                               commonFormat: format.commonFormat, interleaved: format.isInterleaved)
        let indexURL = directory.appendingPathComponent(base + ".pts.jsonl")
        FileManager.default.createFile(atPath: indexURL.path, contents: nil)
        index = try FileHandle(forWritingTo: indexURL)
        try atomicJSON(["kind": source, "file": base + ".partial.wav", "status": "writing", "startPTS": ptsObject(start),
                        "sampleRate": format.sampleRate, "channels": format.channelCount, "index": base + ".pts.jsonl"], at: directory.appendingPathComponent(base + ".json"))
    }
    func append(_ buffer: AVAudioPCMBuffer, pts: CMTime, duration: CMTime) throws {
        try file?.write(from: buffer)
        var record: [String: Any] = ["pts": ptsObject(pts), "frameOffset": frames, "frames": buffer.frameLength]
        if duration.isValid { record["duration"] = ptsObject(duration) }
        try index.write(contentsOf: JSONSerialization.data(withJSONObject: record) + Data([10]))
        frames += Int64(buffer.frameLength)
        end = CMTimeAdd(pts, CMTime(seconds: Double(buffer.frameLength) / format.sampleRate, preferredTimescale: 1_000_000_000))
    }
    func finish() throws {
        file = nil
        try syncFile(directory.appendingPathComponent(base + ".partial.wav"))
        try index.synchronize(); try index.close()
        let name = base + ".wav"
        try FileManager.default.moveItem(at: directory.appendingPathComponent(base + ".partial.wav"), to: directory.appendingPathComponent(name))
        try atomicJSON(["kind": source, "file": name, "status": "complete", "frames": frames,
            "sampleRate": format.sampleRate, "channels": format.channelCount,
            "startPTS": ptsObject(start), "endPTS": ptsObject(end), "index": base + ".pts.jsonl"],
            at: directory.appendingPathComponent(base + ".json"))
        emit(["event": "segment", "kind": source, "file": name, "startPTS": ptsObject(start), "endPTS": ptsObject(end)])
    }
}

// Mutable media state is confined to queue; UI work is dispatched to main.
final class ArchiveCapture: NSObject, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
    let options: Options
    let directory: URL
    let queue = DispatchQueue(label: "meeting.archive.media")
    let controlQueue = DispatchQueue(label: "meeting.archive.control")
    // Guards the fields below, to endDetail, shared by the media and control queues.
    let controlLock = NSLock()
    var latestStatus: [String: Any] = [:]
    var statusRefreshedAt: CMTime?
    var pictureLostAt: CMTime?
    var statusRequested = false
    var stopWatchdogArmed = false
    var finalStatusWritten = false
    // Why the recording ended, for its final status: who asked it to stop
    // ("operator", "agent" or "signal"; nil when the recorder ended it), the
    // agent's name when one did, and the first
    // error that ended it. Guarded by controlLock.
    var stopRequestedBy: String?
    var stopAgentName: String?
    var endDetail: String?
    var commandsInFlight: Set<String> = [] // controlQueue only
    var stopTimeout: Double { fixtureMode ? 5 : 15 }
    let finishing = DispatchGroup()
    var videoStream: SCStream?
    var audioStream: SCStream?
    // Nil when no audio source was selected.
    var audioLink: StreamLink?
    var audioGapStart: [String: CMTime] = [:]
    var lastWrittenHost: [String: CMTime] = [:]
    var video: VideoSegment?
    var audio: [String: AudioSegment] = [:]
    var counts: [String: Int] = [:]
    var origin: CMTime?
    var timelineObservedAt: String?
    var lastPTS: CMTime?
    var lastPixels: CVPixelBuffer?
    var width = 0
    var height = 0
    var micEnabled: Bool
    var stopping = false
    var frameState: Int?
    var videoGapStart: CMTime?
    var hasError = false
    var controlBuffer = Data()
    var signalSources: [DispatchSourceSignal] = []
    var monitor: DispatchSourceTimer?
    var heartbeat: DispatchSourceTimer?
    var paused = false
    var lastWrittenPTS: [String: CMTime] = [:]
    var level: [String: Double] = [:]
    var controls: RecorderControls?
    var fixtureTimer: DispatchSourceTimer?
    var fixtureMode = false
    // Test-only: whether the synthetic streams are delivering samples, and
    // how many synthetic restarts were requested.
    var fixtureVideoFlowing = true
    var fixtureAudioFlowing = true
    var fixtureRestartAttempts: [StreamKind: Int] = [:]
    // Test-only: video segment commits wait until this time.
    var fixtureCommitHold: DispatchTime?
    // Seconds before each attempt to restart a stopped stream (about two
    // minutes in total). Fixtures run the same schedule twenty times faster.
    static let restartDelays: [Double] = [1, 2, 4, 8, 15, 30, 30, 30]
    var pendingVideos = 0
    // Earlier segments are still committing; video frames are dropped as a gap.
    var videoBacklogged = false
    // ScreenCaptureKit sends idle callbacks at about the frame rate even for
    // static content. With a segment open and no callback for this long, the
    // source has gone silent (for example a window moved off screen).
    static let callbackSilenceSeconds = 1.0
    var videoSilent = false
    var silenceTimer: DispatchSourceTimer?
    var frameDuration: CMTime { CMTime(value: 1, timescale: CMTimeScale(options.fps)) }
    // Stream liveness must remain separate from current frame availability:
    // suspended/blank callbacks may recover on the same stream.
    var videoLink = StreamLink.live
    var videoAvailable: Bool { videoLink != .lost }
    var hasUsableVideo: Bool { videoAvailable && videoGapStart == nil && lastPixels != nil }
    var videoState: String {
        if !hasStarted { return "starting" }
        if paused { return "paused" }
        if !videoAvailable { return "unavailable" }
        if case .reconnecting = videoLink { return "reconnecting" }
        if videoBacklogged { return "commit-backlog" }
        if videoSilent { return "no-callbacks" }
        if hasUsableVideo { return frameStatusName(frameState) }
        return frameState == SCFrameStatus.idle.rawValue ? "waiting-for-frame" : frameStatusName(frameState)
    }
    var videoWarning: String {
        guard hasStarted, !paused, !hasUsableVideo else { return "" }
        let detail: String
        switch videoState {
        case "suspended": detail = "Video updates from the \(options.targetName) are suspended. Check the recording source; the capture scope has not changed."
        case "blank": detail = "The \(options.targetName) is not providing a picture. Check the recording source."
        case "reconnecting": detail = "The capture stream for the \(options.targetName) stopped. Reconnecting to the same \(options.captureKind); the capture scope has not changed."
        case "commit-backlog": detail = "Video is paused while earlier video segments finish saving."
        case "no-callbacks": detail = "The \(options.targetName) has stopped sending video, which happens when it is hidden, minimized or moved off screen. Keep it visible; the capture scope has not changed."
        case "unavailable", "stopped": detail = "The \(options.targetName) is unavailable."
        default: detail = "Waiting for a new video frame from the \(options.targetName)."
        }
        return detail + ((options.systemAudio || (options.microphone && micEnabled)) ? " Enabled audio sources are handled separately; check their status." : " No audio source is recording.")
    }
    var hasStarted = false
    var warnedLowDisk = false
    var monitorInFlight = false
    // Metadata only, bounded counters. Observe before admission checks so a
    // silent callback stream differs from samples rejected by this recorder.
    let diagnosticStart = CMClockGetTime(CMClockGetHostTimeClock())
    var lastDiagnosticWrite: CMTime?
    var diagnosticWriteFailed = false
    var received: [String: Int] = ["video": 0, "system": 0, "microphone": 0]
    var receivedVideoStatus: [String: Int] = ["complete": 0, "idle": 0, "blank": 0, "suspended": 0,
        "started": 0, "stopped": 0, "missing": 0, "unknown": 0]
    var droppedVideo: [String: Int] = ["paused": 0, "invalidSample": 0, "invalidPTS": 0,
        "videoUnavailable": 0, "missingPixels": 0, "encoderBackpressure": 0, "commitBacklog": 0]
    var videoFramesWritten = 0
    var lastReceivedHostPTS: [String: CMTime] = [:]
    var lastReceivedMediaPTS: [String: CMTime] = [:]
    var targetProcessID: pid_t?
    var targetProbe: [String: Any] = [:]
    let hostID = UUID().uuidString
    init(_ options: Options) {
        self.options = options; directory = URL(fileURLWithPath: options.directory)
        micEnabled = options.microphone
        super.init()
    }
    func configuration(for filter: SCContentFilter) -> SCStreamConfiguration {
        let config = SCStreamConfiguration()
        let scale = Double(filter.pointPixelScale)
        let sourceW = filter.contentRect.width * scale
        let sourceH = filter.contentRect.height * scale
        let ratio = min(1, Double(options.maxEdge) / max(sourceW, sourceH))
        queue.sync {
            width = max(2, Int(sourceW * ratio) / 2 * 2)
            height = max(2, Int(sourceH * ratio) / 2 * 2)
        }
        config.width = width; config.height = height
        config.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(options.fps))
        config.pixelFormat = kCVPixelFormatType_32BGRA
        config.showsCursor = true
        config.ignoreShadowsSingleWindow = true
        config.captureResolution = .best
        config.queueDepth = 5
        return config
    }
    func start() async throws {
        guard options.windowID > 0 || options.displayID > 0, !options.directory.isEmpty else { throw failure("An explicit window or display and archive directory are required") }
        try FileManager.default.createDirectory(at: directory.appendingPathComponent("control/inbox"), withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        try FileManager.default.createDirectory(at: directory.appendingPathComponent("control/results"), withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        installControls()
        let permissions = await requestCapturePermissions(screen: true, microphone: options.microphone)
        try requireScreenPermission()
        if options.microphone && permissions["microphone"] != "granted" {
            throw failure("Microphone permission is required for the selected microphone source. Use Grant microphone or enable it in System Settings > Privacy & Security > Microphone, then retry recording. You can also start with microphone saving disabled.")
        }
        let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: false)
        _ = try captureFilter(content, options)
        queue.sync {
            targetProcessID = content.windows.first(where: { $0.windowID == options.windowID })?.owningApplication?.processID
            targetProbe = targetObservation(content).json
        }
        if options.microphone {
            if let id = options.microphoneID, !microphones().contains(where: { $0.uniqueID == id }) { throw failure("Selected microphone is unavailable") }
        }
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: directory.appendingPathComponent("control/inbox"), withIntermediateDirectories: true,
                                                attributes: [.posixPermissions: 0o700])
        try FileManager.default.createDirectory(at: directory.appendingPathComponent("control/results"), withIntermediateDirectories: true,
                                                attributes: [.posixPermissions: 0o700])
        if options.systemAudio || options.microphone {
            try await openAudioStream()
            queue.sync { audioLink = .live }
        }
        try await openVideoStream()
        queue.sync { hasStarted = true }
        emit(["event": "started", "captureKind": options.captureKind, "windowID": options.windowID, "displayID": options.displayID, "width": width, "height": height,
              "fps": options.fps, "micEnabled": micEnabled, "systemAudio": options.systemAudio,
              "encoding": "hardware-required-h264", "audioScope": "all-system"])
        monitor = DispatchSource.makeTimerSource(queue: queue)
        monitor?.schedule(deadline: .now() + 3, repeating: 3)
        monitor?.setEventHandler { [weak self] in
            guard let self = self, !self.stopping, self.videoAvailable, !self.monitorInFlight else { return }
            self.monitorInFlight = true
            Task {
                do {
                    let observation = try await self.probeTarget()
                    self.queue.async {
                        // While reconnecting, the reconnect attempts decide.
                        if !observation.exists && self.videoLink == .live {
                            self.loseVideo(self.options.displayID > 0 ? "Selected display disconnected; no target replacement" : "Selected window closed; no target replacement")
                        }
                    }
                } catch {
                    let error = error as NSError
                    self.queue.async {
                        self.targetProbe = ["captureKind": self.options.captureKind, "windowID": self.options.windowID, "displayID": self.options.displayID,
                            "observedAtHostPTS": ptsObject(CMClockGetTime(CMClockGetHostTimeClock())),
                            "error": ["domain": error.domain, "code": error.code]]
                    }
                    emit(["event": "warning", "detail": "Cannot verify \(self.options.targetName): \(error.localizedDescription)"])
                }
                self.queue.async { self.monitorInFlight = false }
            }
        }
        monitor?.resume()
        startSilenceTimer()
    }
    func startSilenceTimer() {
        let timer = DispatchSource.makeTimerSource(queue: queue)
        silenceTimer = timer
        timer.schedule(deadline: .now() + 0.25, repeating: 0.25)
        timer.setEventHandler { [weak self] in self?.checkCallbackSilence() }
        timer.resume()
    }
    // Finish the open segment one frame after its last frame instead of
    // freezing that frame over an interval with no callbacks.
    func checkCallbackSilence() {
        guard !stopping, !paused, let segment = video, let last = lastReceivedHostPTS["video"],
              CMTimeGetSeconds(CMTimeSubtract(CMClockGetTime(CMClockGetHostTimeClock()), last)) >= Self.callbackSilenceSeconds else { return }
        let end = CMTimeAdd(segment.end, frameDuration)
        videoSilent = true
        if videoGapStart == nil { videoGapStart = end }
        emit(["event": "gap", "source": "video", "reason": "callback-silence", "detail": videoWarning,
              "lastCallbackHostPTS": ptsObject(last), "pts": ptsObject(end)])
        finishVideo(segment, at: end); video = nil
        lastPixels = nil
    }
    // A segment closed at a host time ends no later than one frame after its
    // last frame: a stale frame is never stretched to that time.
    func closeVideo(at time: CMTime) {
        guard let segment = video else { return }
        finishVideo(segment, at: CMTimeMinimum(time, CMTimeAdd(segment.end, frameDuration))); video = nil
    }
    func probeTarget() async throws -> CaptureTargetObservation {
        if fixtureMode {
            // Test-only: a synthetic target that exists unless the scenario removes it.
            return CaptureTargetObservation(windowID: options.windowID, displayID: options.displayID,
                observedHostSeconds: CMTimeGetSeconds(CMClockGetTime(CMClockGetHostTimeClock())),
                exists: options.fixtureScenario != "video-target-gone", isOnScreen: nil, frame: nil,
                sameApplicationWindowIDs: [], sameApplicationWindowCount: 0)
        }
        let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: false)
        let observation = targetObservation(content)
        queue.async { self.targetProbe = observation.json }
        return observation
    }
    // Test-only: a synthetic stream restart. Scenarios fail the first or every attempt.
    func openFixtureStream(_ kind: StreamKind) throws {
        try queue.sync {
            fixtureRestartAttempts[kind, default: 0] += 1
            let scenario = options.fixtureScenario
            if scenario == "audio-stream-lost" && kind == .audio { throw failure("Synthetic stream start failure") }
            if (scenario == "video-stream-error" && kind == .video) || (scenario == "audio-stream-error" && kind == .audio),
               fixtureRestartAttempts[kind] == 1 { throw failure("Synthetic stream start failure") }
            if kind == .video { fixtureVideoFlowing = true } else { fixtureAudioFlowing = true }
        }
    }
    // Opens a video stream for the selected window or display ID. captureFilter
    // never substitutes another window or a display.
    func openVideoStream() async throws {
        if fixtureMode { return try openFixtureStream(.video) }
        let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: false)
        let filter = try captureFilter(content, options)
        let stream = SCStream(filter: filter, configuration: configuration(for: filter), delegate: self)
        try stream.addStreamOutput(self, type: .screen, sampleHandlerQueue: queue)
        queue.sync { videoStream = stream }
        do { try await stream.startCapture() }
        catch {
            queue.sync { if videoStream === stream { videoStream = nil } }
            throw error
        }
    }
    // System audio is all-system, so the display only anchors the stream: the
    // main display unless a display was explicitly selected.
    func openAudioStream() async throws {
        if fixtureMode { return try openFixtureStream(.audio) }
        let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: false)
        let displayID = options.displayID > 0 ? options.displayID : CGMainDisplayID()
        guard let display = content.displays.first(where: { $0.displayID == displayID }) else { throw failure("No display is available for system audio") }
        let ac = SCStreamConfiguration()
        ac.width = 2; ac.height = 2; ac.minimumFrameInterval = CMTime(seconds: 1, preferredTimescale: 600)
        ac.capturesAudio = options.systemAudio; ac.excludesCurrentProcessAudio = true; ac.sampleRate = 48000; ac.channelCount = 2
        ac.captureMicrophone = options.microphone; ac.microphoneCaptureDeviceID = options.microphoneID
        // This stream saves only audio. No desktop frames are registered or saved.
        let stream = SCStream(filter: SCContentFilter(display: display, excludingWindows: []), configuration: ac, delegate: self)
        if options.systemAudio { try stream.addStreamOutput(self, type: .audio, sampleHandlerQueue: queue) }
        if options.microphone { try stream.addStreamOutput(self, type: .microphone, sampleHandlerQueue: queue) }
        queue.sync { audioStream = stream }
        do { try await stream.startCapture() }
        catch {
            queue.sync { if audioStream === stream { audioStream = nil } }
            throw error
        }
    }
    func targetObservation(_ content: SCShareableContent) -> CaptureTargetObservation {
        if options.displayID > 0 {
            let display = content.displays.first { $0.displayID == options.displayID }
            return CaptureTargetObservation(windowID: 0, displayID: options.displayID,
                observedHostSeconds: CMTimeGetSeconds(CMClockGetTime(CMClockGetHostTimeClock())), exists: display != nil,
                isOnScreen: nil, frame: display.map { ["x": $0.frame.minX, "y": $0.frame.minY,
                    "width": $0.frame.width, "height": $0.frame.height] },
                sameApplicationWindowIDs: [], sameApplicationWindowCount: 0)
        }
        let window = content.windows.first { $0.windowID == options.windowID }
        let sameAppIDs = content.windows.filter {
            targetProcessID != nil && $0.owningApplication?.processID == targetProcessID
        }.map { $0.windowID }.sorted()
        return CaptureTargetObservation(windowID: options.windowID,
            observedHostSeconds: CMTimeGetSeconds(CMClockGetTime(CMClockGetHostTimeClock())), exists: window != nil,
            isOnScreen: window?.isOnScreen, frame: window.map { ["x": $0.frame.minX, "y": $0.frame.minY,
                "width": $0.frame.width, "height": $0.frame.height] },
            sameApplicationWindowIDs: Array(sameAppIDs.prefix(50)), sameApplicationWindowCount: sameAppIDs.count)
    }
    func diagnosticSnapshot(reason: String) -> [String: Any] {
        let now = CMClockGetTime(CMClockGetHostTimeClock())
        return ["event": "capture-diagnostic", "schemaVersion": 1, "reason": reason,
            "pts": ptsObject(now), "elapsedHostSeconds": CMTimeGetSeconds(CMTimeSubtract(now, diagnosticStart)),
            "captureKind": options.captureKind, "windowID": options.windowID, "displayID": options.displayID,
            "videoState": videoState, "paused": paused, "fixture": fixtureMode,
            "counters": ["received": received, "videoStatus": receivedVideoStatus,
                "dropped": droppedVideo, "videoFramesWritten": videoFramesWritten],
            "lastReceivedHostPTS": lastReceivedHostPTS.mapValues { ptsObject($0) },
            "lastReceivedMediaPTS": lastReceivedMediaPTS.mapValues { ptsObject($0) },
            "lastWrittenPTS": lastWrittenPTS.mapValues { ptsObject($0) }, "targetProbe": targetProbe]
    }
    func persistDiagnostics(reason: String) {
        let now = CMClockGetTime(CMClockGetHostTimeClock())
        if reason == "periodic", let last = lastDiagnosticWrite,
           CMTimeGetSeconds(CMTimeSubtract(now, last)) < 3 { return }
        lastDiagnosticWrite = now
        let snapshot = diagnosticSnapshot(reason: reason)
        emit(snapshot)
        do {
            try atomicJSON(snapshot, at: directory.appendingPathComponent("capture-diagnostics.json"))
            diagnosticWriteFailed = false
        } catch {
            // Optional diagnostics must never stop otherwise healthy capture.
            if !diagnosticWriteFailed { emit(["event": "warning", "detail": "Cannot save capture diagnostic snapshot"] ) }
            diagnosticWriteFailed = true
        }
    }
    // Heartbeat, control commands and signals run on controlQueue, so they
    // still run, and Stop still ends the process, while the media queue is
    // blocked (for example by a writer that never finishes).
    func installControls() {
        // Private, atomic file IPC remains available if the Node parent exits.
        heartbeat = DispatchSource.makeTimerSource(queue: controlQueue)
        heartbeat?.schedule(deadline: .now(), repeating: 1)
        heartbeat?.setEventHandler { [weak self] in
            guard let self = self else { return }
            self.controlLock.lock()
            let request = !self.statusRequested
            self.statusRequested = true
            self.controlLock.unlock()
            if request {
                let refreshed = DispatchSemaphore(value: 0)
                self.queue.async {
                    self.refreshStatus()
                    self.controlLock.lock(); self.statusRequested = false; self.controlLock.unlock()
                    refreshed.signal()
                }
                _ = refreshed.wait(timeout: .now() + 0.5)
            }
            do {
                try self.writeStatusFile()
                try self.processInbox()
            } catch {
                let detail = "Control/status persistence failed: \(error.localizedDescription)"
                self.armStopWatchdog(); self.queue.async { self.abort(detail) }
            }
        }
        heartbeat?.resume()
        for sig in [SIGINT, SIGTERM] {
            signal(sig, SIG_IGN)
            let source = DispatchSource.makeSignalSource(signal: sig, queue: controlQueue)
            source.setEventHandler { [weak self] in self?.requestStop(by: "signal") }
            source.resume(); signalSources.append(source)
        }
    }
    // Control queue. Stop is answered here; other commands change media state
    // and are answered from the media queue once applied.
    func processInbox() throws {
        let inbox = directory.appendingPathComponent("control/inbox")
        for url in try FileManager.default.contentsOfDirectory(at: inbox, includingPropertiesForKeys: nil).sorted(by: { $0.lastPathComponent < $1.lastPathComponent }) {
            let name = url.lastPathComponent
            guard url.pathExtension == "json", !commandsInFlight.contains(name) else { continue }
            let object = try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any] ?? [:]
            let result = directory.appendingPathComponent("control/results/" + name)
            if object["command"] as? String == "stop" {
                // An agent's stop names the agent; anything else is the operator's.
                let by = object["by"] as? [String: Any]
                if by?["kind"] as? String == "agent", let name = by?["name"] as? String, !name.isEmpty { requestStop(by: "agent", name: String(name.prefix(100))) }
                else { requestStop() }
                try atomicJSON(["ok": true], at: result)
                try FileManager.default.removeItem(at: url)
                continue
            }
            commandsInFlight.insert(name)
            queue.async {
                var reply: [String: Any] = ["ok": true]
                do { try self.control(object) }
                catch { reply = ["ok": false, "error": error.localizedDescription] }
                self.refreshStatus()
                do {
                    try self.writeStatusFile()
                    try atomicJSON(reply, at: result)
                    try FileManager.default.removeItem(at: url)
                } catch { self.abort("Control/status persistence failed: \(error.localizedDescription)") }
                self.controlQueue.async { self.commandsInFlight.remove(name) }
            }
        }
    }
    func requestStop(by requester: String = "operator", name: String? = nil) {
        controlLock.lock(); if stopRequestedBy == nil && !stopping { stopRequestedBy = requester; stopAgentName = name }; controlLock.unlock()
        armStopWatchdog(); queue.async { self.stop() }
    }
    // Any queue, under controlLock: how the recording ended, for its final status.
    func endFields() -> [String: Any] {
        var fields: [String: Any] = ["endedBy": stopRequestedBy ?? "recorder"]
        if let endDetail = endDetail { fields["endDetail"] = endDetail }
        if let stopAgentName = stopAgentName { fields["endedByAgent"] = stopAgentName }
        return fields
    }
    // Any queue. Once armed, the recorder exits within stopTimeout even if
    // stopCapture or a segment's finishWriting never completes.
    func armStopWatchdog() {
        controlLock.lock(); let armed = stopWatchdogArmed; stopWatchdogArmed = true; controlLock.unlock()
        guard !armed else { return }
        let timeout = stopTimeout
        controlQueue.asyncAfter(deadline: .now() + timeout) { self.stopTimedOut(after: timeout) }
    }
    // Leaves every .partial file in place for the server's recovery path.
    func stopTimedOut(after timeout: Double) {
        controlLock.lock()
        guard !finalStatusWritten else { controlLock.unlock(); return }
        finalStatusWritten = true
        let end = CMClockGetTime(CMClockGetHostTimeClock())
        let detail = "Stop and save did not finish within \(Int(timeout)) seconds. Unfinished media was kept for recovery."
        emit(["event": "error", "reason": "stop-timeout", "detail": detail])
        emit(["event": "stopped", "clean": false, "needsRecovery": true, "endPTS": ptsObject(end)])
        var status: [String: Any] = ["state": "needs-recovery", "pid": getpid(), "hostID": hostID, "detail": detail,
            "updatedAt": ISO8601DateFormatter().string(from: Date()), "endPTS": ptsObject(end)].merging(endFields()) { $1 }
        if let diagnostics = latestStatus["diagnostics"] { status["diagnostics"] = diagnostics }
        try? atomicJSON(status, at: directory.appendingPathComponent("capture-status.json"))
        controlLock.unlock()
        try? eventFile?.synchronize()
        _exit(1)
    }
    func startFixture() throws {
        // Explicit test mode uses fabricated pixels and sine waves only.
        // It never calls ScreenCaptureKit, EventKit or microphone permissions.
        fixtureMode = true; hasStarted = true; width = 640; height = 360
        if options.microphone || options.systemAudio { audioLink = .live }
        if options.fixtureScenario == "commit-backlog" { fixtureCommitHold = .now() + 4 }
        try FileManager.default.createDirectory(at: directory.appendingPathComponent("control/inbox"), withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        try FileManager.default.createDirectory(at: directory.appendingPathComponent("control/results"), withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        installControls()
        emit(["event": "started", "fixture": true, "width": width, "height": height])
        startSilenceTimer()
        let timer = DispatchSource.makeTimerSource(queue: queue)
        fixtureTimer = timer
        timer.schedule(deadline: .now(), repeating: 1.0 / Double(options.fps))
        let fixtureStart = CMClockGetTime(CMClockGetHostTimeClock())
        var previousTick: Int64 = -1
        var sentZeroPTSStop = false
        var sentStreamError = false
        timer.setEventHandler {
            guard !self.stopping, !self.paused else { return }
            // A synthetic sample clock, rather than callback arrival time.
            // Dispatch jitter must not fabricate overlapping audio samples.
            let arrival = CMClockGetTime(CMClockGetHostTimeClock())
            let tick = Int64((CMTimeGetSeconds(CMTimeSubtract(arrival, fixtureStart)) * Double(self.options.fps)).rounded())
            guard tick > previousTick else { return }; previousTick = tick
            let frameNumber = Int(tick)
            let now = CMTimeAdd(fixtureStart, CMTime(value: tick, timescale: CMTimeScale(self.options.fps)))
            do {
                var pixels: CVPixelBuffer?
                guard CVPixelBufferCreate(kCFAllocatorDefault, self.width, self.height, kCVPixelFormatType_32BGRA,
                    [kCVPixelBufferCGImageCompatibilityKey: true, kCVPixelBufferCGBitmapContextCompatibilityKey: true] as CFDictionary, &pixels) == kCVReturnSuccess,
                    let pixels = pixels else { throw failure("Fixture pixel allocation failed") }
                CVPixelBufferLockBaseAddress(pixels, [])
                if let context = CGContext(data: CVPixelBufferGetBaseAddress(pixels), width: self.width, height: self.height,
                    bitsPerComponent: 8, bytesPerRow: CVPixelBufferGetBytesPerRow(pixels), space: CGColorSpaceCreateDeviceRGB(),
                    bitmapInfo: CGImageAlphaInfo.noneSkipFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue) {
                    context.setFillColor(CGColor(red: 0.08, green: 0.15, blue: 0.11, alpha: 1)); context.fill(CGRect(x: 0, y: 0, width: self.width, height: self.height))
                    context.setFillColor(CGColor(red: 0.4, green: 0.75, blue: 0.55, alpha: 1)); context.fill(CGRect(x: (frameNumber * 4) % 580, y: 120, width: 60, height: 120))
                }
                CVPixelBufferUnlockBaseAddress(pixels, [])
                var desc: CMVideoFormatDescription?
                CMVideoFormatDescriptionCreateForImageBuffer(allocator: kCFAllocatorDefault, imageBuffer: pixels, formatDescriptionOut: &desc)
                var timing = CMSampleTimingInfo(duration: CMTime(value: 1, timescale: CMTimeScale(self.options.fps)), presentationTimeStamp: now, decodeTimeStamp: .invalid)
                var sample: CMSampleBuffer?
                CMSampleBufferCreateReadyWithImageBuffer(allocator: kCFAllocatorDefault, imageBuffer: pixels, formatDescription: desc!, sampleTiming: &timing, sampleBufferOut: &sample)
                if self.options.fixtureScenario == "frame-gaps" {
                    let elapsed = Double(tick) / Double(self.options.fps)
                    let status: SCFrameStatus = elapsed >= 1 && elapsed < 2 ? .blank : elapsed >= 2 && elapsed < 3 ? .suspended : elapsed >= 3 && elapsed < 3.5 ? .idle : .complete
                    let attachments = CMSampleBufferGetSampleAttachmentsArray(sample!, createIfNecessary: true)! as NSArray
                    (attachments[0] as! NSMutableDictionary)[SCStreamFrameInfo.status.rawValue] = status.rawValue
                }
                if self.options.fixtureScenario == "frame-health" {
                    let elapsed = Double(tick) / Double(self.options.fps)
                    // Leave time for the one-second status heartbeat to report
                    // healthy idle, suspension, stale idle and actual recovery.
                    let status: SCFrameStatus = elapsed >= 1 && elapsed < 3 ? .idle : elapsed >= 3 && elapsed < 5 ? .suspended : elapsed >= 5 && elapsed < 7 ? .idle : .complete
                    let attachments = CMSampleBufferGetSampleAttachmentsArray(sample!, createIfNecessary: true)! as NSArray
                    (attachments[0] as! NSMutableDictionary)[SCStreamFrameInfo.status.rawValue] = status.rawValue
                }
                let elapsed = Double(tick) / Double(self.options.fps)
                if self.options.fixtureScenario == "commit-backlog" {
                    // Each short blank finishes a segment; held commits pile up.
                    let blank = [1.0, 1.4, 1.8].contains { elapsed >= $0 && elapsed < $0 + 0.2 }
                    let attachments = CMSampleBufferGetSampleAttachmentsArray(sample!, createIfNecessary: true)! as NSArray
                    (attachments[0] as! NSMutableDictionary)[SCStreamFrameInfo.status.rawValue] = (blank ? SCFrameStatus.blank : .complete).rawValue
                }
                if self.options.fixtureScenario == "capture-diagnostics" {
                    let status: SCFrameStatus = elapsed >= 1 && elapsed < 3 ? .idle : elapsed >= 3 && elapsed < 9 ? .suspended : .complete
                    let attachments = CMSampleBufferGetSampleAttachmentsArray(sample!, createIfNecessary: true)! as NSArray
                    (attachments[0] as! NSMutableDictionary)[SCStreamFrameInfo.status.rawValue] = status.rawValue
                    if elapsed >= 9 && elapsed < 10 { CMSampleBufferInvalidate(sample!) }
                    if elapsed >= 10 && elapsed < 11 {
                        var invalidTiming = CMSampleTimingInfo(duration: timing.duration, presentationTimeStamp: .invalid, decodeTimeStamp: .invalid)
                        var invalidPTS: CMSampleBuffer?
                        CMSampleBufferCreateCopyWithNewTiming(allocator: kCFAllocatorDefault, sampleBuffer: sample!,
                            sampleTimingEntryCount: 1, sampleTimingArray: &invalidTiming, sampleBufferOut: &invalidPTS)
                        guard let invalidPTS = invalidPTS else { throw failure("Cannot create invalid PTS fixture") }
                        sample = invalidPTS
                    }
                }
                if ["video-stream-error", "video-target-gone"].contains(self.options.fixtureScenario) && elapsed >= 2 && !sentStreamError {
                    // The error SCK reported in a real meeting while the
                    // selected window still existed.
                    sentStreamError = true
                    self.fixtureVideoFlowing = false
                    self.videoStreamStopped("Failed to find any displays or windows to capture")
                }
                if ["audio-stream-error", "audio-stream-lost"].contains(self.options.fixtureScenario) && elapsed >= 2 && !sentStreamError {
                    // The shared microphone/system-audio stream stops with an error.
                    sentStreamError = true
                    self.fixtureAudioFlowing = false
                    self.audioStreamStopped("The stream was stopped by the system")
                }
                if self.options.fixtureScenario == "media-queue-hang" && elapsed >= 2 {
                    // A writer call that never returns blocks the media queue.
                    Thread.sleep(forTimeInterval: 600)
                }
                if !self.fixtureVideoFlowing {
                    // A stopped synthetic stream delivers no video callbacks.
                } else if self.options.fixtureScenario == "zero-pts-stop" && elapsed >= 2 {
                    // Reproduce SCK's terminal control callback with PTS zero,
                    // then stop video callbacks while independent audio runs.
                    if !sentZeroPTSStop {
                        let attachments = CMSampleBufferGetSampleAttachmentsArray(sample!, createIfNecessary: true)! as NSArray
                        (attachments[0] as! NSMutableDictionary)[SCStreamFrameInfo.status.rawValue] = SCFrameStatus.stopped.rawValue
                        var stoppedTiming = CMSampleTimingInfo(duration: .invalid, presentationTimeStamp: .zero, decodeTimeStamp: .invalid)
                        var stoppedSample: CMSampleBuffer?
                        CMSampleBufferCreateCopyWithNewTiming(allocator: kCFAllocatorDefault, sampleBuffer: sample!,
                            sampleTimingEntryCount: 1, sampleTimingArray: &stoppedTiming, sampleBufferOut: &stoppedSample)
                        guard let stoppedSample = stoppedSample else { throw failure("Cannot create zero PTS control fixture") }
                        self.consume(stoppedSample, type: .screen)
                        sentZeroPTSStop = true
                    }
                // Simulate video callback loss without suppressing audio.
                } else if self.options.fixtureScenario == "callback-silence" && ((elapsed >= 2 && elapsed < 5) || elapsed >= 7) {
                    // No callbacks of any kind and no error: the selected
                    // window moved off screen. Audio continues.
                } else if !(self.options.fixtureScenario == "capture-diagnostics" && elapsed >= 5 && elapsed < 9) {
                    self.consume(sample!, type: .screen)
                }
                for (source, channels, frequency) in [(SCStreamOutputType.microphone, 1, 440.0), (SCStreamOutputType.audio, 2, 220.0)] where self.fixtureAudioFlowing {
                    // A selected microphone that never delivers a buffer.
                    if source == .microphone && (!self.options.microphone || self.options.fixtureScenario == "microphone-silent") { continue }
                    if source == .audio && !self.options.systemAudio { continue }
                    let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 48000, channels: AVAudioChannelCount(channels), interleaved: true)!
                    let frames = 48000 / self.options.fps
                    let values = (0..<(frames * channels)).map { i in Float(sin((Double(frameNumber * frames + i / channels) / 48000) * 2 * .pi * frequency) * 0.15) }
                    var block: CMBlockBuffer?
                    let byteCount = values.count * MemoryLayout<Float>.size
                    CMBlockBufferCreateWithMemoryBlock(allocator: kCFAllocatorDefault, memoryBlock: nil, blockLength: byteCount,
                        blockAllocator: kCFAllocatorDefault, customBlockSource: nil, offsetToData: 0, dataLength: byteCount, flags: 0, blockBufferOut: &block)
                    values.withUnsafeBytes { data in _ = CMBlockBufferReplaceDataBytes(with: data.baseAddress!, blockBuffer: block!, offsetIntoDestination: 0, dataLength: byteCount) }
                    // Deliberately delivered after video despite an earlier PTS.
                    let audioPTS = self.options.fixtureScenario == "clock-reorder" ? CMTimeSubtract(now, CMTime(value: 50, timescale: 1000)) : now
                    var audioTiming = CMSampleTimingInfo(duration: CMTime(value: 1, timescale: 48000), presentationTimeStamp: audioPTS, decodeTimeStamp: .invalid)
                    var size = channels * MemoryLayout<Float>.size
                    var audioSample: CMSampleBuffer?
                    CMSampleBufferCreateReady(allocator: kCFAllocatorDefault, dataBuffer: block, formatDescription: format.formatDescription,
                        sampleCount: frames, sampleTimingEntryCount: 1, sampleTimingArray: &audioTiming,
                        sampleSizeEntryCount: 1, sampleSizeArray: &size, sampleBufferOut: &audioSample)
                    self.consume(audioSample!, type: source)
                }
            } catch { self.abort(error.localizedDescription) }
        }
        timer.resume()
    }
    // Media queue. How long each source has been in its state, and how long
    // it has been continuously not delivering across changes between trouble
    // states, in recording time: the clock stands still before the start and
    // while paused, and a count interrupted by a pause continues after Resume.
    var sourceStates: [String: (state: String, seconds: Double, trouble: Double)] = [:]
    var sourceStatesSampledAt: CMTime?
    // Per selected audio source: whether buffers are arriving now, the age of
    // the last written buffer, how long it has been in its state, and a level
    // that is zero unless live.
    static let audioTrouble: Set<String> = ["waiting", "stalled", "restarting", "unavailable"]
    func audioSourceStatus() -> [String: [String: Any]] {
        let now = CMClockGetTime(CMClockGetHostTimeClock())
        let counting = hasStarted && !paused
        let elapsed = counting ? sourceStatesSampledAt.map { max(0, CMTimeGetSeconds(CMTimeSubtract(now, $0))) } ?? 0 : 0
        sourceStatesSampledAt = counting ? now : nil
        var result: [String: [String: Any]] = [:]
        for source in ["system", "microphone"] where source == "system" ? options.systemAudio : options.microphone {
            let age = lastWrittenHost[source].map { CMTimeGetSeconds(CMTimeSubtract(now, $0)) }
            let state: String
            if source == "microphone" && !micEnabled { state = "off" }
            else if paused { state = "paused" }
            else if audioLink == .lost { state = "unavailable" }
            else if case .reconnecting? = audioLink { state = "restarting" }
            else if let age = age { state = age < 1.5 ? "live" : "stalled" }
            else { state = "waiting" }
            var seconds = 0.0, trouble = 0.0
            if state != "paused" {
                let previous = sourceStates[source]
                seconds = previous?.state == state ? previous!.seconds + elapsed : 0
                if Self.audioTrouble.contains(state) {
                    trouble = Self.audioTrouble.contains(previous?.state ?? "") ? previous!.trouble + elapsed : 0
                }
                sourceStates[source] = (state, seconds, trouble)
            }
            var entry: [String: Any] = ["state": state, "stateSeconds": seconds, "troubleSeconds": trouble,
                "level": state == "live" ? level[source] ?? 0 : 0]
            if let age = age { entry["lastWriteAgeSeconds"] = age }
            result[source] = entry
        }
        return result
    }
    // Media queue: snapshot media state for the status file and refresh the
    // menu bar. The file itself is written by writeStatusFile.
    func refreshStatus() {
        do { try updateStatus() } catch { abort("Control/status persistence failed: \(error.localizedDescription)") }
    }
    // Any queue. Adds the heartbeat time and the age of the media snapshot.
    func writeStatusFile() throws {
        controlLock.lock(); defer { controlLock.unlock() }
        guard !finalStatusWritten, !latestStatus.isEmpty else { return }
        var status = latestStatus
        status["updatedAt"] = ISO8601DateFormatter().string(from: Date())
        let now = CMClockGetTime(CMClockGetHostTimeClock())
        // How long usable picture has been missing during recording; the app
        // notifies the user from this. A blocked media queue records nothing.
        var missing = pictureLostAt.map { CMTimeGetSeconds(CMTimeSubtract(now, $0)) }
        if let refreshed = statusRefreshedAt {
            let age = CMTimeGetSeconds(CMTimeSubtract(now, refreshed))
            status["mediaQueueAgeSeconds"] = age
            if age > 2 && status["state"] as? String == "recording" { missing = max(missing ?? 0, age) }
            // The menu-bar title is otherwise set from the blocked media queue
            // and would keep saying that recording continues.
            if age >= 5 && status["state"] as? String == "recording" {
                DispatchQueue.main.async {
                    self.controls?.item.button?.title = "⚠ Recording · Not Confirmed"
                    self.controls?.item.button?.setAccessibilityLabel("MinuteShelf: Recording not confirmed")
                    self.controls?.item.button?.toolTip = "MinuteShelf cannot confirm that the meeting is still being recorded. Choose Stop and Save to keep what was recorded."
                }
            }
        }
        if let missing = missing { status["pictureMissingSeconds"] = missing }
        try atomicJSON(status, at: directory.appendingPathComponent("capture-status.json"))
    }
    func updateStatus() throws {
        let attrs = try FileManager.default.attributesOfFileSystem(forPath: directory.path)
        var free = (attrs[.systemFreeSize] as? NSNumber)?.int64Value ?? Int64.max
        if fixtureMode && options.fixtureScenario == "low-disk" {
            // Test-only: 1.5 GB free, then below the 100 MB limit after 3 s.
            free = CMTimeGetSeconds(CMTimeSubtract(CMClockGetTime(CMClockGetHostTimeClock()), diagnosticStart)) < 3 ? 1_500_000_000 : 50_000_000
        }
        let audioSources = audioSourceStatus()
        let status: [String: Any] = ["pid": getpid(), "hostID": hostID,
            "state": stopping ? "finalizing" : (!hasStarted ? "starting" : (paused ? "paused" : "recording")),
            "stopTimeoutSeconds": stopTimeout, "captureKind": options.captureKind,
            "windowID": options.windowID, "displayID": options.displayID,
            "micEnabled": micEnabled, "micAuthorized": options.microphone, "systemAudio": options.systemAudio,
            "width": width, "height": height, "fixture": fixtureMode,
            "audioSources": audioSources, "levels": audioSources.mapValues { $0["level"] ?? 0 }, "freeBytes": free,
            "videoAvailable": hasUsableVideo, "videoState": videoState, "videoWarning": videoWarning,
            "diagnostics": diagnosticSnapshot(reason: "status"),
            "lastWrittenPTS": lastWrittenPTS.mapValues { ptsObject($0) },
            "originPTS": origin.map { ptsObject($0) } ?? [:], "clockPTS": ptsObject(CMClockGetTime(CMClockGetHostTimeClock()))]
        let now = CMClockGetTime(CMClockGetHostTimeClock())
        let missing = hasStarted && !paused && !stopping && !hasUsableVideo
        controlLock.lock()
        latestStatus = status; statusRefreshedAt = now
        // The video gap start is on the host clock; otherwise count from now.
        pictureLostAt = missing ? (pictureLostAt ?? videoGapStart ?? now) : nil
        controlLock.unlock()
        persistDiagnostics(reason: "periodic")
        if free < 2_000_000_000 && !warnedLowDisk {
            warnedLowDisk = true
            emit(["event": "warning", "detail": "Less than 2 GB free; no archives will be deleted automatically", "freeBytes": free])
        }
        if free < 100_000_000 && !stopping { abort("Less than 100 MB free; recording stopped to finalize existing media") }
        // The shared rule: a source in trouble for 10 seconds of recording time.
        let audioInterrupted = audioSources.values.contains { ($0["troubleSeconds"] as? Double ?? 0) >= 10 }
        let title = stopping ? "◌ Saving" : (!hasStarted ? "◌ Preparing to Record" : (paused ? "Ⅱ Recording Paused" : (!hasUsableVideo ? "⚠ Recording · Video Unavailable"
            : (audioInterrupted ? "⚠ Recording · Audio Interrupted" : (micEnabled ? "● Recording · Mic On" : "● Recording · Mic Off")))))
        let warning = videoWarning, micOn = micEnabled, saving = stopping
        DispatchQueue.main.async {
            self.controls?.showMicrophone(recording: micOn)
            self.controls?.showSaving(saving)
            self.controls?.item.button?.title = title
            self.controls?.item.button?.setAccessibilityLabel("MinuteShelf: " + title)
            self.controls?.item.button?.toolTip = warning.isEmpty ? "MinuteShelf recording controls" : "MinuteShelf: " + warning
        }
    }
    func control(_ object: [String: Any]) throws {
        guard !stopping else { throw failure("Recording is finalizing") }
        let now = CMClockGetTime(CMClockGetHostTimeClock())
        switch object["command"] as? String {
        case "stop": requestStop()
        case "pause":
            paused = true
            closeVideo(at: now)
            lastPixels = nil // Frames may change while all paused samples are discarded.
            for file in audio.values { try file.finish() }
            audio.removeAll()
            emit(["event": "pause", "pts": ptsObject(now)])
        case "resume": paused = false; emit(["event": "resume", "pts": ptsObject(now)])
        case "mic":
            guard let enabled = object["enabled"] as? Bool else { throw failure("Mic command requires enabled") }
            if enabled && !options.microphone { throw failure("Microphone was not authorized at start; start a new recording with it enabled") }
            // This app's gate applies before acknowledgment. Disabled source
            // buffers never reach disk; meeting-app mute has no effect on it.
            micEnabled = enabled
            try audio.removeValue(forKey: "microphone")?.finish()
            emit(["event": "mic", "enabled": enabled, "pts": ptsObject(now)])
        case "bookmark":
            var event: [String: Any] = ["event": "bookmark", "id": object["id"] ?? UUID().uuidString,
                "text": String((object["text"] as? String ?? "").prefix(4000)), "pts": ptsObject(now)]
            // An agent's bookmark names the agent, as its stop does; anything else is the operator's.
            if let by = object["by"] as? [String: Any], by["kind"] as? String == "agent", let name = by["name"] as? String, !name.isEmpty {
                event["by"] = ["kind": "agent", "name": String(name.prefix(100))]
            }
            emit(event)
        default: throw failure("Unsupported recorder command")
        }
    }
    func stream(_ stream: SCStream, didStopWithError error: Error) {
        queue.async {
            if stream === self.videoStream { self.videoStreamStopped(error.localizedDescription) }
            else if stream === self.audioStream { self.audioStreamStopped(error.localizedDescription) }
        }
    }
    // Record a gap per recording source and restart the shared audio stream.
    // The first buffer written per source after the restart ends its gap.
    func audioStreamStopped(_ detail: String) {
        guard !stopping else { return }
        guard audioLink == .live else { audioStream = nil; return } // An in-flight attempt retries.
        let now = CMClockGetTime(CMClockGetHostTimeClock())
        let old = audioStream; audioStream = nil
        Task { try? await old?.stopCapture() }
        for source in ["system", "microphone"] where source == "system" ? options.systemAudio : options.microphone && micEnabled {
            audioGapStart[source] = now
            emit(["event": "gap", "source": source, "reason": "stream-stopped", "detail": detail, "pts": ptsObject(now)])
        }
        do { for a in audio.values { try a.finish() }; audio.removeAll() }
        catch { abort(error.localizedDescription) }
        audioLink = .reconnecting(attempt: 0)
        scheduleRestart(.audio)
    }
    func stream(_ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer, of type: SCStreamOutputType) {
        // A late sample from a replaced stream must not end a gap.
        if stream !== (type == .screen ? videoStream : audioStream) { return }
        consume(sample, type: type)
    }
    func consume(_ sample: CMSampleBuffer, type: SCStreamOutputType) {
        guard !stopping else { return }
        let source = type == .screen ? "video" : (type == .audio ? "system" : "microphone")
        received[source, default: 0] += 1
        if type == .screen { videoSilent = false }
        let receivedAt = CMClockGetTime(CMClockGetHostTimeClock())
        lastReceivedHostPTS[source] = receivedAt
        let time = CMSampleBufferGetPresentationTimeStamp(sample)
        if time.isValid && CMTimeGetSeconds(time).isFinite { lastReceivedMediaPTS[source] = time }
        if type == .screen && sample.isValid {
            let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]]
            let status = attachments?.first?[.status] as? Int
            let bucket = status == nil ? "missing" : (SCFrameStatus(rawValue: status!) == nil ? "unknown" : frameStatusName(status))
            receivedVideoStatus[bucket, default: 0] += 1
        }
        if paused {
            if type == .screen { droppedVideo["paused", default: 0] += 1 }
            return
        }
        guard sample.isValid else {
            if type == .screen { droppedVideo["invalidSample", default: 0] += 1 }
            return
        }
        if type == .microphone && !micEnabled { return }
        if type == .screen {
            let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]]
            let status = attachments?.first?[.status] as? Int ?? SCFrameStatus.complete.rawValue
            let hasPixels = status == SCFrameStatus.complete.rawValue ? CMSampleBufferGetImageBuffer(sample) != nil : lastPixels != nil
            let recordable = (status == SCFrameStatus.complete.rawValue || status == SCFrameStatus.idle.rawValue) && hasPixels
            if !recordable {
                // SCK can send a stopped/status buffer with a zero or invalid
                // sentinel PTS. It is diagnostic information, not media. Use
                // callback receipt time for its gap boundary while retaining
                // the original timestamp in the event for investigation.
                let hasEventTime = time.isValid && CMTimeGetSeconds(time).isFinite && time > .zero
                var provenance: [String: Any] = [:]
                if !hasEventTime {
                    var original: [String: Any] = ["value": time.value, "timescale": time.timescale, "flags": time.flags.rawValue]
                    if time.isValid && CMTimeGetSeconds(time).isFinite { original["seconds"] = CMTimeGetSeconds(time) }
                    provenance = ["samplePTS": original, "ptsSource": "host-receipt"]
                }
                do { try appendVideo(sample, time: hasEventTime ? time : receivedAt, timingProvenance: provenance) }
                catch { abort(error.localizedDescription) }
                return
            }
        }
        guard time.isValid, CMTimeGetSeconds(time).isFinite else {
            if type == .screen { droppedVideo["invalidPTS", default: 0] += 1 }
            return
        }
        do {
            if type == .screen { try appendVideo(sample, time: time) }
            else if (type == .audio || type == .microphone) && CMSampleBufferGetNumSamples(sample) > 0 {
                try appendAudio(sample, source: type == .audio ? "system" : "microphone", time: time)
            }
        } catch { abort(error.localizedDescription) }
    }
    func observeWrittenMediaTime(_ time: CMTime) throws {
        // Only successfully written image/audio data can establish the origin.
        // Real sources may arrive out of PTS order; preserve their raw values,
        // including a legitimate zero-based media clock. Status callbacks and
        // empty audio buffers never pass this boundary.
        if origin == nil || time < origin! {
            let previous = origin
            origin = time
            if timelineObservedAt == nil { timelineObservedAt = ISO8601DateFormatter().string(from: Date()) }
            try atomicJSON(["schemaVersion": 1, "clock": "SCK-presentation-time", "originPTS": ptsObject(time),
                            "originPolicy": "earliest-written-source-PTS", "wallClockObservedAt": timelineObservedAt!], at: directory.appendingPathComponent("timeline.json"))
            emit(["event": "timeline", "originPTS": ptsObject(time), "rebased": previous != nil])
        }
        lastPTS = lastPTS.map { CMTimeMaximum($0, time) } ?? time
    }
    func appendVideo(_ sample: CMSampleBuffer, time: CMTime, timingProvenance: [String: Any] = [:]) throws {
        guard videoAvailable else { droppedVideo["videoUnavailable", default: 0] += 1; return }
        let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]]
        let status = attachments?.first?[.status] as? Int ?? SCFrameStatus.complete.rawValue
        if status == SCFrameStatus.complete.rawValue { lastPixels = CMSampleBufferGetImageBuffer(sample) }
        let usable = (status == SCFrameStatus.complete.rawValue || status == SCFrameStatus.idle.rawValue) && lastPixels != nil
        if status != frameState {
            frameState = status
            emit(["event": "frame-state", "status": status, "state": frameStatusName(status), "pts": ptsObject(time), "usable": usable]
                .merging(timingProvenance) { _, new in new })
        }
        guard usable, let pixels = lastPixels else {
            if status == SCFrameStatus.complete.rawValue || status == SCFrameStatus.idle.rawValue {
                droppedVideo["missingPixels", default: 0] += 1
            }
            if videoGapStart == nil {
                videoGapStart = time
                emit(["event": "gap", "source": "video", "reason": "frame-unavailable", "status": status,
                      "state": frameStatusName(status), "detail": videoWarning, "pts": ptsObject(time)]
                    .merging(timingProvenance) { _, new in new })
            }
            // Finish at the first unavailable PTS. An open MP4 would otherwise
            // freeze its last real image through the missing interval.
            if let old = video { finishVideo(old, at: time); video = nil }
            lastPixels = nil
            return
        }
        // An idle frame repeats the last actual image; no screen is synthesized.
        if let old = video, CMTimeGetSeconds(CMTimeSubtract(time, old.start)) >= options.segmentSeconds {
            finishVideo(old, at: time); video = nil
        }
        if video == nil && pendingVideos >= 3 {
            // Bound memory: drop frames instead of opening a fourth writer,
            // and record a video gap. Audio is unaffected.
            droppedVideo["commitBacklog", default: 0] += 1
            if !videoBacklogged {
                videoBacklogged = true
                emit(["event": "gap", "source": "video", "reason": "commit-backlog", "pendingSegments": pendingVideos, "pts": ptsObject(time)])
            }
            if videoGapStart == nil { videoGapStart = time }
            return
        }
        videoBacklogged = false
        if let gap = videoGapStart {
            emit(["event": "gap-end", "source": "video", "reason": "frame-available", "startPTS": ptsObject(gap), "pts": ptsObject(time)])
            videoGapStart = nil
        }
        if video == nil {
            counts["video", default: 0] += 1
            video = try VideoSegment(directory: directory, sequence: counts["video"]!, start: time,
                                     width: width, height: height, options: options)
        }
        if try video?.append(pixels, at: time) == false {
            droppedVideo["encoderBackpressure", default: 0] += 1
            emit(["event": "gap", "source": "video", "pts": ptsObject(time), "reason": "encoder-backpressure"])
        } else {
            lastWrittenPTS["video"] = time; videoFramesWritten += 1
            try observeWrittenMediaTime(time)
        }
    }
    func appendAudio(_ sample: CMSampleBuffer, source: String, time: CMTime) throws {
        guard let desc = CMSampleBufferGetFormatDescription(sample), let format = AVAudioFormat(cmAudioFormatDescription: desc) as AVAudioFormat? else { throw failure("Missing audio format") }
        var needed = 0
        CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(sample, bufferListSizeNeededOut: &needed, bufferListOut: nil,
            bufferListSize: 0, blockBufferAllocator: nil, blockBufferMemoryAllocator: nil, flags: 0, blockBufferOut: nil)
        guard needed > 0 else { throw failure("Missing audio buffer list") }
        let memory = UnsafeMutableRawPointer.allocate(byteCount: needed, alignment: MemoryLayout<AudioBufferList>.alignment)
        defer { memory.deallocate() }
        let list = memory.assumingMemoryBound(to: AudioBufferList.self)
        var retained: CMBlockBuffer?
        let result = CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(sample, bufferListSizeNeededOut: nil,
            bufferListOut: list, bufferListSize: needed, blockBufferAllocator: kCFAllocatorDefault,
            blockBufferMemoryAllocator: kCFAllocatorDefault, flags: kCMSampleBufferFlag_AudioBufferList_Assure16ByteAlignment,
            blockBufferOut: &retained)
        guard result == noErr, let pcm = AVAudioPCMBuffer(pcmFormat: format, bufferListNoCopy: list) else { throw failure("Cannot read source audio buffers") }
        guard pcm.frameLength > 0 else { return }
        if let previous = audio[source] {
            let delta = CMTimeGetSeconds(CMTimeSubtract(time, previous.end))
            if delta > 0.25 || delta < -0.05 {
                emit(["event": "gap", "source": source, "reason": "audio-PTS-discontinuity", "deltaSeconds": delta,
                      "startPTS": ptsObject(previous.end), "pts": ptsObject(time)])
            }
        }
        if let old = audio[source], !old.format.isEqual(format) || CMTimeGetSeconds(CMTimeSubtract(time, old.start)) >= options.segmentSeconds {
            if !old.format.isEqual(format) { emit(["event": "gap", "source": source, "reason": "audio-format-epoch", "pts": ptsObject(time)]) }
            try old.finish(); audio.removeValue(forKey: source)
        }
        if audio[source] == nil {
            counts[source, default: 0] += 1
            audio[source] = try AudioSegment(directory: directory, source: source, sequence: counts[source]!, start: time, format: format)
        }
        try withExtendedLifetime(retained) { try audio[source]?.append(pcm, pts: time, duration: CMSampleBufferGetDuration(sample)) }
        lastWrittenPTS[source] = time
        lastWrittenHost[source] = CMClockGetTime(CMClockGetHostTimeClock())
        if let start = audioGapStart.removeValue(forKey: source) {
            emit(["event": "gap-end", "source": source, "reason": "stream-restarted", "startPTS": ptsObject(start), "pts": ptsObject(time)])
        }
        try observeWrittenMediaTime(time)
        // Meter source PCM without dropping, modifying or analyzing samples.
        let buffers = UnsafeMutableAudioBufferListPointer(pcm.mutableAudioBufferList)
        if format.commonFormat == .pcmFormatFloat32, let first = buffers.first, let bytes = first.mData {
            let samples = bytes.assumingMemoryBound(to: Float.self)
            let count = Int(first.mDataByteSize) / MemoryLayout<Float>.size
            var peak: Float = 0
            for i in stride(from: 0, to: count, by: 16) { peak = max(peak, abs(samples[i])) }
            level[source] = Double(peak)
        }
    }
    func finishVideo(_ segment: VideoSegment, at time: CMTime) {
        pendingVideos += 1
        finishing.enter()
        let commit = {
            segment.finish(at: time) { error in
                self.queue.async {
                    self.pendingVideos -= 1
                    if let error = error {
                        self.hasError = true
                        emit(["event": "error", "detail": error.localizedDescription])
                        if !self.stopping {
                            self.controlLock.lock(); if self.endDetail == nil { self.endDetail = error.localizedDescription }; self.controlLock.unlock()
                            self.stop()
                        }
                    }
                    self.finishing.leave()
                }
            }
        }
        if let hold = fixtureCommitHold { queue.asyncAfter(deadline: hold, execute: commit) } else { commit() }
    }
    // The stream stopped, but the target may still exist: record a gap and
    // reconnect to the same target. Frames from the new stream end the gap.
    func videoStreamStopped(_ detail: String) {
        guard !stopping else { return }
        guard videoLink == .live else {
            // A stream opened by an attempt still in flight stopped; that
            // attempt sees the missing stream, reports failure and retries.
            videoStream = nil; return
        }
        let now = CMClockGetTime(CMClockGetHostTimeClock())
        emit(["event": "gap", "source": "video", "reason": "stream-stopped", "detail": detail, "pts": ptsObject(now)])
        if videoGapStart == nil { videoGapStart = now }
        closeVideo(at: now)
        lastPixels = nil
        let old = videoStream; videoStream = nil
        Task { try? await old?.stopCapture() }
        videoLink = .reconnecting(attempt: 0)
        scheduleRestart(.video)
    }
    func link(_ kind: StreamKind) -> StreamLink? { kind == .video ? videoLink : audioLink }
    func setLink(_ kind: StreamKind, _ value: StreamLink) { if kind == .video { videoLink = value } else { audioLink = value } }
    func scheduleRestart(_ kind: StreamKind) {
        guard case .reconnecting(let attempt)? = link(kind) else { return }
        guard attempt < Self.restartDelays.count else {
            if kind == .video {
                loseVideo("Could not reconnect to the \(options.targetName) after \(attempt) attempts; no target replacement")
            } else {
                audioLink = .lost
                emit(["event": "warning", "source": "audio", "detail": "Could not restart audio capture after \(attempt) attempts",
                      "pts": ptsObject(CMClockGetTime(CMClockGetHostTimeClock()))])
                if !videoAvailable { abort("All capture sources are unavailable") }
            }
            return
        }
        queue.asyncAfter(deadline: .now() + Self.restartDelays[attempt] * (fixtureMode ? 0.05 : 1)) {
            guard !self.stopping, self.link(kind) == .reconnecting(attempt: attempt) else { return }
            Task {
                var detail: String?
                var target: [String: Any]?
                do {
                    if kind == .audio { try await self.openAudioStream() }
                    else {
                        let observation = try await self.probeTarget()
                        target = observation.json
                        if observation.exists { try await self.openVideoStream() }
                        else { detail = "The \(self.options.targetName) is not available" }
                    }
                } catch { detail = error.localizedDescription }
                self.queue.async {
                    guard !self.stopping, self.link(kind) == .reconnecting(attempt: attempt) else { return }
                    let stream = kind == .video ? self.videoStream : self.audioStream
                    if detail == nil && !self.fixtureMode && stream == nil { detail = "The restarted stream stopped" }
                    var event: [String: Any] = ["event": "stream-restart", "source": kind.rawValue, "attempt": attempt + 1, "ok": detail == nil,
                        "pts": ptsObject(CMClockGetTime(CMClockGetHostTimeClock()))]
                    if let target = target { event["target"] = target }
                    if let detail = detail { event["detail"] = detail }
                    emit(event)
                    self.setLink(kind, detail == nil ? .live : .reconnecting(attempt: attempt + 1))
                    self.scheduleRestart(kind)
                }
            }
        }
    }
    func loseVideo(_ detail: String) {
        guard videoAvailable, !stopping else { return }
        videoLink = .lost; lastPixels = nil
        let now = CMClockGetTime(CMClockGetHostTimeClock())
        emit(["event": "gap", "source": "video", "reason": detail, "pts": ptsObject(now)])
        closeVideo(at: now)
        let old = videoStream; videoStream = nil
        Task { try? await old?.stopCapture() }
        if audioLink == nil || audioLink == .lost { abort("No available audio source remains after losing the \(options.targetName)") }
    }
    func abort(_ detail: String) {
        guard !stopping else { return }
        controlLock.lock(); if endDetail == nil { endDetail = detail }; controlLock.unlock()
        hasError = true
        emit(["event": "error", "detail": detail])
        stop()
    }
    func stop() {
        guard !stopping else { return }
        stopping = true
        armStopWatchdog()
        monitor?.cancel(); fixtureTimer?.cancel(); silenceTimer?.cancel()
        refreshStatus(); try? writeStatusFile()
        Task {
            do { try await videoStream?.stopCapture(); try await audioStream?.stopCapture() }
            catch { emit(["event": "warning", "detail": error.localizedDescription]) }
            queue.async {
                let end = CMClockGetTime(CMClockGetHostTimeClock())
                self.closeVideo(at: end)
                do { for file in self.audio.values { try file.finish() } }
                catch { self.hasError = true; emit(["event": "error", "detail": error.localizedDescription]) }
                self.audio.removeAll()
                self.finishing.notify(queue: self.queue) {
                    // The stop watchdog may already have written the final status and exited.
                    self.controlLock.lock()
                    guard !self.finalStatusWritten else { self.controlLock.unlock(); return }
                    self.finalStatusWritten = true
                    defer { self.controlLock.unlock() }
                    self.persistDiagnostics(reason: "stopped")
                    emit(["event": "stopped", "clean": !self.hasError, "endPTS": ptsObject(end)])
                    self.heartbeat?.cancel()
                    try? atomicJSON(["state": self.hasError ? "partial" : "recorded", "pid": getpid(), "hostID": self.hostID,
                        "updatedAt": ISO8601DateFormatter().string(from: Date()), "endPTS": ptsObject(end),
                        "diagnostics": self.diagnosticSnapshot(reason: "stopped")].merging(self.endFields()) { $1 },
                        at: self.directory.appendingPathComponent("capture-status.json"))
                    try? eventFile?.synchronize()
                    exit(self.hasError ? 1 : 0)
                }
            }
        }
    }
}

final class RecorderControls: NSObject {
    let item: NSStatusItem
    weak var capture: ArchiveCapture?
    private var micItem: NSMenuItem?
    private var pauseItem: NSMenuItem?
    init(capture: ArchiveCapture) {
        self.capture = capture
        item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        super.init()
        item.button?.title = "◌ Preparing to Record"
        item.button?.toolTip = "MinuteShelf recording controls"
        item.button?.setAccessibilityLabel("MinuteShelf: Preparing to Record")
        let menu = NSMenu()
        menu.autoenablesItems = false
        let heading = NSMenuItem(title: "MinuteShelf", action: nil, keyEquivalent: "")
        heading.isEnabled = false; menu.addItem(heading); menu.addItem(.separator())
        for (title, action, key) in [("", #selector(toggleMic), "m"),
                                     ("Pause / Resume All Recording", #selector(togglePause), "p"),
                                     ("Stop and Save", #selector(stop), "s")] {
            let entry = NSMenuItem(title: title, action: action, keyEquivalent: key)
            entry.target = self; menu.addItem(entry)
            if action == #selector(toggleMic) { micItem = entry; entry.isEnabled = capture.options.microphone }
            if action == #selector(togglePause) { pauseItem = entry }
        }
        item.menu = menu
        showMicrophone(recording: capture.micEnabled)
    }
    // The same names as the app's microphone control (MicrophoneControl in MeetingArchiveShell.swift).
    func showMicrophone(recording: Bool) {
        let title = recording ? "Stop Recording Microphone" : "Record Microphone"
        micItem?.title = title; micItem?.setAccessibilityLabel(title)
    }
    // Main thread. While the recording is saved, pause and the microphone
    // can no longer change, so they are not offered.
    func showSaving(_ saving: Bool) {
        pauseItem?.isEnabled = !saving
        micItem?.isEnabled = !saving && (capture?.options.microphone ?? false)
    }
    @objc func toggleMic() { run("The microphone setting did not change") { try $0.control(["command": "mic", "enabled": !$0.micEnabled]) } }
    @objc func togglePause() { run("The recording was not paused or resumed") { try $0.control(["command": $0.paused ? "resume" : "pause"]) } }
    // Applies a menu command on the media queue. A refused or failed command
    // is shown to the operator instead of being dropped.
    private func run(_ failureTitle: String, _ command: @escaping (ArchiveCapture) throws -> Void) {
        capture?.queue.async { [weak self] in
            guard let capture = self?.capture else { return }
            do { try command(capture) } catch {
                let detail = error.localizedDescription
                DispatchQueue.main.async {
                    let alert = NSAlert(); alert.alertStyle = .warning
                    alert.messageText = failureTitle
                    alert.informativeText = detail + "\nThe menu bar item shows the current recording state."
                    NSApp.activate(ignoringOtherApps: true); alert.runModal()
                }
            }
            capture.refreshStatus()
        }
    }
    @objc func stop() { capture?.requestStop() }
}

func microphones() -> [AVCaptureDevice] {
    AVCaptureDevice.DiscoverySession(deviceTypes: [.microphone, .external], mediaType: .audio, position: .unspecified).devices
}

@main struct Main {
    static var owner: ArchiveCapture?
    @MainActor static func main() {
        signal(SIGHUP, SIG_IGN)
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        Task {
        do {
            let options = try Options(CommandLine.arguments)
            switch options.command {
            case "permissions": emit(capturePermissions())
            case "request-permissions": emit(await requestCapturePermissions(screen: options.requestScreen, microphone: options.microphone))
            case "open-settings":
                let page = options.permission == "screen" ? "Privacy_ScreenCapture" : "Privacy_Microphone"
                guard NSWorkspace.shared.open(URL(string: "x-apple.systempreferences:com.apple.preference.security?" + page)!) else {
                    throw failure("Cannot open System Settings. Open Privacy & Security manually and select the requested permission.")
                }
                emit(capturePermissions())
            case "inspect":
                let asset = AVURLAsset(url: URL(fileURLWithPath: options.file))
                let playable = try await asset.load(.isPlayable)
                let duration = try await asset.load(.duration)
                let tracks = try await asset.loadTracks(withMediaType: .video)
                var decoded = false
                if !tracks.isEmpty && duration.seconds > 0 {
                    let generator = AVAssetImageGenerator(asset: asset)
                    _ = try await generator.image(at: .zero)
                    _ = try await generator.image(at: CMTime(seconds: max(0, duration.seconds - 0.1), preferredTimescale: 600))
                    decoded = true
                }
                emit(["playable": playable, "durationSeconds": duration.seconds, "videoTracks": tracks.count, "decodedBoundaryFrames": decoded])
            case "list":
                try requireScreenPermission()
                let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
                let defaultMicrophone = AVCaptureDevice.default(for: .audio)?.uniqueID
                emit(["windows": content.windows.filter { $0.frame.width > 100 && $0.frame.height > 100 }.map {
                    ["id": $0.windowID, "title": $0.title ?? "", "app": $0.owningApplication?.applicationName ?? "",
                     "bundleID": $0.owningApplication?.bundleIdentifier ?? "", "widthPoints": $0.frame.width, "heightPoints": $0.frame.height] as [String: Any]
                }, "displays": content.displays.map { display in
                    let screen = NSScreen.screens.first { ($0.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value == display.displayID }
                    return ["id": display.displayID, "name": screen?.localizedName ?? "Display \(display.displayID)",
                        "widthPixels": display.width, "heightPixels": display.height] as [String: Any]
                }, "microphones": microphones().map { ["id": $0.uniqueID, "name": $0.localizedName, "default": $0.uniqueID == defaultMicrophone] as [String: Any] }])
            case "preview":
                try requireScreenPermission()
                let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: false)
                let filter = try captureFilter(content, options)
                let config = SCStreamConfiguration()
                let ratio = min(1, 960 / max(filter.contentRect.width * CGFloat(filter.pointPixelScale), filter.contentRect.height * CGFloat(filter.pointPixelScale)))
                config.width = max(2, Int(filter.contentRect.width * CGFloat(filter.pointPixelScale) * ratio))
                config.height = max(2, Int(filter.contentRect.height * CGFloat(filter.pointPixelScale) * ratio))
                config.ignoreShadowsSingleWindow = true
                let cg = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
                guard let jpeg = NSBitmapImageRep(cgImage: cg).representation(using: .jpeg, properties: [.compressionFactor: 0.8]) else { throw failure("Preview encoding failed") }
                emit(["jpeg": jpeg.base64EncodedString(), "captureKind": options.captureKind, "windowID": options.windowID, "displayID": options.displayID])
            case "record", "fixture":
                let raw = URL(fileURLWithPath: options.directory)
                try FileManager.default.createDirectory(at: raw, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
                let log = raw.appendingPathComponent("capture_events.jsonl")
                guard !FileManager.default.fileExists(atPath: log.path) else { throw failure("Archive already exists; recording never overwrites an existing raw archive") }
                FileManager.default.createFile(atPath: log.path, contents: nil)
                eventFile = try FileHandle(forWritingTo: log)
                let capturer = ArchiveCapture(options)
                owner = capturer
                capturer.controls = RecorderControls(capture: capturer)
                if options.command == "fixture" { try capturer.startFixture() }
                else { try await capturer.start() }
                return
            default: throw failure("Use list, preview or record")
            }
            exit(0)
        } catch { emit(["event": "error", "detail": error.localizedDescription]); try? eventFile?.synchronize(); exit(2) }
        }
        app.run()
    }
}
