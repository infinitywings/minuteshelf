// Offline, file-only export worker. Never captures a screen/microphone or
// rewrites raw media. Uses source sample offsets + PTS, not concatenated bytes.
import Foundation
import AVFoundation
import CoreGraphics
import CryptoKit
import Darwin

struct VideoPart: Decodable { let path: String; let startSeconds: Double; let durationSeconds: Double }
struct AudioSpan: Decodable { let startSeconds: Double; let frameOffset: Int64; let frames: Int64 }
struct AudioPart: Decodable { let path: String; let source: String; let sampleRate: Double; let spans: [AudioSpan] }
struct Plan: Decodable {
    let durationSeconds: Double; let video: [VideoPart]; let audio: [AudioPart]
    let mixedAudioGainPerSource: Float; let jitterToleranceMs: Double
}
func problem(_ message: String) -> Error { NSError(domain: "MeetingExport", code: 1, userInfo: [NSLocalizedDescriptionKey: message]) }
func time(_ seconds: Double) -> CMTime { CMTime(seconds: seconds, preferredTimescale: 1_000_000_000) }
func saveJSON(_ value: [String: Any], _ url: URL) throws {
    let data = try JSONSerialization.data(withJSONObject: value, options: [.prettyPrinted, .sortedKeys])
    try data.write(to: url, options: .atomic)
    try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
    let file = try FileHandle(forWritingTo: url); try file.synchronize(); try file.close()
}
func checksum(_ url: URL) throws -> String {
    let file = try FileHandle(forReadingFrom: url); defer { try? file.close() }
    var digest = SHA256()
    while let data = try file.read(upToCount: 1024 * 1024), !data.isEmpty { digest.update(data: data) }
    return digest.finalize().map { String(format: "%02x", $0) }.joined()
}
func sourceURL(_ root: URL, _ relative: String) throws -> URL {
    guard !relative.hasPrefix("/"), !relative.contains("\\"), !relative.split(separator: "/").contains("..") else { throw problem("Invalid source path") }
    let url = root.appendingPathComponent(relative).resolvingSymlinksInPath()
    guard url.path.hasPrefix(root.resolvingSymlinksInPath().path + "/"), FileManager.default.fileExists(atPath: url.path) else { throw problem("Source not in this meeting archive") }
    return url
}
func removePartials(_ job: URL) {
    for name in (try? FileManager.default.contentsOfDirectory(atPath: job.path)) ?? [] where name.contains(".partial.") {
        try? FileManager.default.removeItem(at: job.appendingPathComponent(name))
    }
}

// AVFoundation can park every CoreMedia thread without returning or failing.
// The watchdog runs on its own thread so it still fires when the main actor
// is blocked, records why the job stopped, and ends the process.
final class Watchdog: @unchecked Sendable {
    let lock = NSLock(), limit: TimeInterval, job: URL
    var lastAdvance = Date(), phase = "Starting"
    init(job: URL, limit: TimeInterval) { self.job = job; self.limit = limit }
    func advanced(_ phase: String) { lock.lock(); lastAdvance = Date(); self.phase = phase; lock.unlock() }
    func start() {
        Thread.detachNewThread { [self] in
            while true {
                Thread.sleep(forTimeInterval: min(1, limit / 4))
                lock.lock(); let idle = Date().timeIntervalSince(lastAdvance), current = phase; lock.unlock()
                guard idle > limit else { continue }
                let statusURL = job.appendingPathComponent("export-status.json")
                var state = ((try? JSONSerialization.jsonObject(with: Data(contentsOf: statusURL))) as? [String: Any]) ?? [:]
                state["status"] = "failed"; state["reason"] = "stalled"; state["phase"] = "Failed"
                state["error"] = "Stopped after \(Int(limit)) seconds without progress (\(current)). Try again; the originals are preserved."
                state["updatedAt"] = ISO8601DateFormatter().string(from: Date())
                try? saveJSON(state, statusURL); removePartials(job)
                fputs("Export stalled during \(current)\n", stderr); exit(3)
            }
        }
    }
}

// One output sample position per source sample period. Every edit is an
// integer frame index on this grid, so nothing depends on how AVFoundation
// rounds nanosecond edit times.
let outputRate = 48_000.0
struct Placement {
    let url: URL; let inputRate: Double; let frameOffset: Int64; let frames: Int64
    let destinationStart: Int64; let destinationFrames: Int64; let trim: Int64
}

// Streams one source's placements as 48 kHz stereo blocks. Reading, rate
// conversion and channel mapping happen per span; gaps are never rendered.
final class SourceStream {
    let placements: [Placement], limit: Int64, gain: Float
    var index = 0, file: AVAudioFile?, fileURL: URL?, converter: AVAudioConverter?
    var remaining: Int64 = 0, emitted: Int64 = 0, open = false
    var pending: ([Float], [Float]) = ([], []), pendingStart: Int64 = 0
    init(_ placements: [Placement], limit: Int64, gain: Float) { self.placements = placements; self.limit = limit; self.gain = gain }

    func mix(into left: inout [Float], _ right: inout [Float], at blockStart: Int64) throws {
        let blockEnd = blockStart + Int64(left.count)
        while true {
            let count = Int64(pending.0.count)
            if count > 0 {
                let from = max(pendingStart, blockStart), to = min(pendingStart + count, blockEnd)
                if from < to {
                    for frame in from..<to {
                        let source = Int(frame - pendingStart), target = Int(frame - blockStart)
                        left[target] += pending.0[source] * gain; right[target] += pending.1[source] * gain
                    }
                }
                if pendingStart + count > blockEnd {
                    let consumed = Int(max(0, blockEnd - pendingStart))
                    if consumed > 0 { pending.0.removeFirst(consumed); pending.1.removeFirst(consumed); pendingStart = blockEnd }
                    return
                }
                pending = ([], [])
            }
            guard try nextChunk() else { return }
        }
    }

    // Produces the next rendered run of the current placement into `pending`.
    func nextChunk() throws -> Bool {
        while index < placements.count {
            let placement = placements[index]
            if !open {
                if fileURL != placement.url {
                    file = try AVAudioFile(forReading: placement.url, commonFormat: .pcmFormatFloat32, interleaved: false)
                    fileURL = placement.url
                }
                guard let file else { throw problem("Cannot read audio source") }
                guard abs(file.processingFormat.sampleRate - placement.inputRate) < 0.5 else { throw problem("Audio sample rate does not match its metadata") }
                guard placement.frameOffset + placement.frames <= file.length else { throw problem("Audio PTS refers beyond stored samples") }
                file.framePosition = placement.frameOffset
                remaining = placement.frames; emitted = 0; open = true
                converter = nil
                if placement.inputRate != outputRate {
                    let output = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: outputRate,
                                               channels: file.processingFormat.channelCount, interleaved: false)!
                    guard let value = AVAudioConverter(from: file.processingFormat, to: output) else { throw problem("Cannot convert audio sample rate") }
                    value.sampleRateConverterQuality = AVAudioQuality.high.rawValue
                    converter = value
                }
            }
            guard let file else { throw problem("Cannot read audio source") }
            let capacity: AVAudioFrameCount = 32_768
            var buffer: AVAudioPCMBuffer, finished: Bool
            if let converter {
                buffer = AVAudioPCMBuffer(pcmFormat: converter.outputFormat, frameCapacity: capacity)!
                var readError: Error?, conversionError: NSError?
                let status = converter.convert(to: buffer, error: &conversionError) { [self] requested, state in
                    let count = AVAudioFrameCount(min(Int64(requested), remaining))
                    guard count > 0, let input = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: count) else { state.pointee = .endOfStream; return nil }
                    do { try file.read(into: input, frameCount: count) } catch { readError = error; state.pointee = .endOfStream; return nil }
                    guard input.frameLength > 0 else { state.pointee = .endOfStream; return nil }
                    remaining -= Int64(input.frameLength); state.pointee = .haveData; return input
                }
                if let readError { throw readError }
                if status == .error { throw conversionError ?? problem("Cannot convert audio sample rate") }
                finished = status == .endOfStream
            } else {
                let count = AVAudioFrameCount(min(Int64(capacity), remaining))
                buffer = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: max(count, 1))!
                if count > 0 { try file.read(into: buffer, frameCount: count) }
                remaining -= Int64(buffer.frameLength)
                finished = remaining <= 0 || buffer.frameLength == 0
            }
            let produced = Int64(buffer.frameLength), first = emitted
            emitted += produced
            if finished { open = false; index += 1 }
            // Drop the overlap trimmed at planning time, any converter
            // overshoot past the span, and anything past the session end.
            let from = max(first, placement.trim), to = min(emitted, placement.destinationFrames, limit - placement.destinationStart)
            guard from < to, let channels = buffer.floatChannelData else { continue }
            let left = channels[0], right = channels[buffer.format.channelCount > 1 ? 1 : 0]
            let range = Int(from - first)..<Int(to - first)
            pending = (Array(UnsafeBufferPointer(start: left + range.lowerBound, count: range.count)),
                       Array(UnsafeBufferPointer(start: right + range.lowerBound, count: range.count)))
            pendingStart = placement.destinationStart + from
            return true
        }
        return false
    }
}

@MainActor final class ExportWorker {
    let root: URL; let job: URL; let plan: Plan; let statusURL: URL; let watchdog: Watchdog
    var state: [String: Any]; var files: [[String: Any]] = []; var adjustments: [[String: Any]] = []
    var lastProgress: Float = -1, lastPhase = ""
    init(root: URL, jobId: String, watchdog: Watchdog) throws {
        self.root = root; self.watchdog = watchdog; job = root.appendingPathComponent("exports/" + jobId)
        statusURL = job.appendingPathComponent("export-status.json")
        guard let saved = try JSONSerialization.jsonObject(with: Data(contentsOf: statusURL)) as? [String: Any] else { throw problem("Invalid export status") }
        state = saved
        plan = try JSONDecoder().decode(Plan.self, from: Data(contentsOf: job.appendingPathComponent("export-plan.json")))
        state["pid"] = getpid(); state["status"] = "processing"
    }
    // progressAt moves only when work advances, so a reader can tell a slow
    // job from a stuck one; updatedAt alone moves on every status write.
    func update(_ progress: Float, _ phase: String) throws {
        let now = ISO8601DateFormatter().string(from: Date())
        if progress > lastProgress || phase != lastPhase {
            lastProgress = max(lastProgress, progress); lastPhase = phase
            state["progressAt"] = now; watchdog.advanced(phase)
        }
        state["progress"] = progress; state["phase"] = phase; state["files"] = files
        state["updatedAt"] = now; try saveJSON(state, statusURL)
    }
    func blackPlaceholder(_ url: URL) async throws -> AVURLAsset {
        // Gap instructions without a real source sample can disappear from an
        // exported track, especially at non-frame-aligned capture boundaries.
        // Use actual session times: stretching a short clip can cause its held
        // final frame to be truncated. The tiny 1 fps clip stays inexpensive.
        let writer = try AVAssetWriter(outputURL: url, fileType: .mp4)
        let input = AVAssetWriterInput(mediaType: .video, outputSettings: [AVVideoCodecKey: AVVideoCodecType.h264,
            AVVideoWidthKey: 64, AVVideoHeightKey: 64])
        let adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input, sourcePixelBufferAttributes: [
            kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
            kCVPixelBufferWidthKey as String: 64, kCVPixelBufferHeightKey as String: 64])
        writer.add(input)
        guard writer.startWriting() else { throw writer.error ?? problem("Cannot prepare gap placeholder") }
        writer.startSession(atSourceTime: .zero)
        var buffer: CVPixelBuffer?
        guard CVPixelBufferCreate(kCFAllocatorDefault, 64, 64, kCVPixelFormatType_32BGRA, nil, &buffer) == kCVReturnSuccess,
              let buffer else { throw problem("Cannot allocate gap placeholder") }
        CVPixelBufferLockBaseAddress(buffer, [])
        if let base = CVPixelBufferGetBaseAddress(buffer) { memset(base, 0, CVPixelBufferGetDataSize(buffer)) }
        CVPixelBufferUnlockBaseAddress(buffer, [])
        var positions = Set((0...Int(floor(plan.durationSeconds))).map { Double($0) })
        positions.insert(max(0, plan.durationSeconds - 1.0 / 30))
        positions.insert(plan.durationSeconds)
        for position in positions.sorted() {
            while !input.isReadyForMoreMediaData {
                guard writer.status == .writing else { throw writer.error ?? problem("Cannot encode gap placeholder") }
                try await Task.sleep(nanoseconds: 10_000_000)
            }
            guard adaptor.append(buffer, withPresentationTime: time(position)) else { throw writer.error ?? problem("Cannot encode gap placeholder") }
        }
        writer.endSession(atSourceTime: time(plan.durationSeconds + 1.0 / 30)); input.markAsFinished(); await writer.finishWriting()
        guard writer.status == .completed else {
            throw writer.error ?? problem("Cannot save gap placeholder")
        }
        return AVURLAsset(url: url)
    }
    func partial(_ name: String) -> URL {
        job.appendingPathComponent(name.replacingOccurrences(of: ".", with: ".partial.", range: name.range(of: ".", options: .backwards)))
    }
    // Verifies a finished temporary file and only then gives it its final name.
    func publish(_ temporary: URL, as name: String, type: AVFileType, progress: Float) async throws -> URL {
        let outputAsset = AVURLAsset(url: temporary)
        let actualDuration = try await outputAsset.load(.duration).seconds
        guard abs(actualDuration - plan.durationSeconds) < 0.1 else { throw problem("Output duration does not preserve session timeline") }
        let videoTracks = try await outputAsset.loadTracks(withMediaType: .video)
        let audioTracks = try await outputAsset.loadTracks(withMediaType: .audio)
        if type == .mp4 && !plan.video.isEmpty && videoTracks.isEmpty { throw problem("Export has no video track") }
        if type == .mp4, let track = videoTracks.first {
            let range = try await track.load(.timeRange)
            guard range.start.seconds < 0.05, range.end.seconds >= plan.durationSeconds - 0.05 else {
                throw problem("Exported video ends before the session timeline")
            }
            // The movie duration may be supplied by audio even if video samples
            // stop early. Decode the tail before publishing a playable export.
            let generator = AVAssetImageGenerator(asset: outputAsset)
            generator.maximumSize = CGSize(width: 128, height: 128)
            generator.requestedTimeToleranceBefore = time(1.0 / 30)
            generator.requestedTimeToleranceAfter = time(1.0 / 30)
            _ = try await generator.image(at: time(max(0, actualDuration - 0.05)))
        }
        if !plan.audio.isEmpty && audioTracks.isEmpty { throw problem("Export has no audio track") }
        let file = try FileHandle(forWritingTo: temporary); try file.synchronize(); try file.close()
        let output = job.appendingPathComponent(name); try FileManager.default.moveItem(at: temporary, to: output)
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: output.path)
        files.append(["path": "exports/\(job.lastPathComponent)/\(name)", "durationSeconds": actualDuration,
                      "videoTracks": videoTracks.count, "audioTracks": audioTracks.count, "sha256": try checksum(output)])
        try update(progress, name)
        return output
    }
    // Places every span on one integer-frame timeline, mixes the selected
    // sources and writes one continuous AAC track covering the full session,
    // silence included. No AVFoundation edit list is involved.
    func mixAudio(from: Float, to: Float) async throws -> URL {
        let total = Int64((plan.durationSeconds * outputRate).rounded())
        let tolerance = Int64((plan.jitterToleranceMs / 1000 * outputRate).rounded()) + 1
        var streams: [SourceStream] = []
        for source in Set(plan.audio.map { $0.source }).sorted() {
            var placements: [Placement] = [], cursor: Int64 = 0
            for part in plan.audio.filter({ $0.source == source }).sorted(by: { $0.spans[0].startSeconds < $1.spans[0].startSeconds }) {
                let url = try sourceURL(root, part.path)
                for span in part.spans {
                    let start = Int64((span.startSeconds * outputRate).rounded())
                    let frames = Int64((Double(span.frames) * outputRate / part.sampleRate).rounded())
                    var trim: Int64 = 0
                    if start < cursor {
                        trim = cursor - start
                        guard trim <= tolerance else { throw problem("Overlapping audio PTS require review") }
                        adjustments.append(["source": part.path, "frameOffset": span.frameOffset, "leadingTrimSeconds": Double(trim) / outputRate])
                    }
                    guard frames > trim, Double(start + frames) / outputRate <= plan.durationSeconds + 0.002 else { throw problem("Invalid audio span") }
                    placements.append(Placement(url: url, inputRate: part.sampleRate, frameOffset: span.frameOffset, frames: span.frames,
                                                destinationStart: start, destinationFrames: frames, trim: trim))
                    cursor = start + frames
                }
            }
            streams.append(SourceStream(placements, limit: total, gain: plan.mixedAudioGainPerSource))
        }
        let temporary = partial("recording.m4a")
        try? FileManager.default.removeItem(at: temporary)
        let writer = try AVAssetWriter(outputURL: temporary, fileType: .m4a)
        writer.shouldOptimizeForNetworkUse = true
        let input = AVAssetWriterInput(mediaType: .audio, outputSettings: [AVFormatIDKey: kAudioFormatMPEG4AAC,
            AVSampleRateKey: outputRate, AVNumberOfChannelsKey: 2, AVEncoderBitRateKey: 160_000])
        input.expectsMediaDataInRealTime = false
        writer.add(input)
        var description = AudioStreamBasicDescription(mSampleRate: outputRate, mFormatID: kAudioFormatLinearPCM,
            mFormatFlags: kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked, mBytesPerPacket: 8, mFramesPerPacket: 1,
            mBytesPerFrame: 8, mChannelsPerFrame: 2, mBitsPerChannel: 32, mReserved: 0)
        var format: CMAudioFormatDescription?
        guard CMAudioFormatDescriptionCreate(allocator: kCFAllocatorDefault, asbd: &description, layoutSize: 0, layout: nil,
                magicCookieSize: 0, magicCookie: nil, extensions: nil, formatDescriptionOut: &format) == noErr, let format else { throw problem("Cannot describe mixed audio") }
        guard writer.startWriting() else { throw writer.error ?? problem("Cannot start the audio writer") }
        writer.startSession(atSourceTime: .zero)
        let block = Int64(outputRate) * 2
        var position: Int64 = 0
        while position < total {
            let count = Int(min(block, total - position))
            var left = [Float](repeating: 0, count: count), right = [Float](repeating: 0, count: count)
            for stream in streams { try stream.mix(into: &left, &right, at: position) }
            var interleaved = [Float](repeating: 0, count: count * 2)
            for frame in 0..<count {
                interleaved[frame * 2] = min(1, max(-1, left[frame])); interleaved[frame * 2 + 1] = min(1, max(-1, right[frame]))
            }
            let bytes = count * 8
            var data: CMBlockBuffer?
            guard CMBlockBufferCreateWithMemoryBlock(allocator: kCFAllocatorDefault, memoryBlock: nil, blockLength: bytes,
                    blockAllocator: kCFAllocatorDefault, customBlockSource: nil, offsetToData: 0, dataLength: bytes,
                    flags: kCMBlockBufferAssureMemoryNowFlag, blockBufferOut: &data) == noErr, let data,
                  interleaved.withUnsafeBytes({ CMBlockBufferReplaceDataBytes(with: $0.baseAddress!, blockBuffer: data, offsetIntoDestination: 0, dataLength: bytes) }) == noErr
            else { throw problem("Cannot allocate mixed audio") }
            var sample: CMSampleBuffer?
            guard CMAudioSampleBufferCreateReadyWithPacketDescriptions(allocator: kCFAllocatorDefault, dataBuffer: data,
                    formatDescription: format, sampleCount: count, presentationTimeStamp: CMTime(value: position, timescale: CMTimeScale(outputRate)),
                    packetDescriptions: nil, sampleBufferOut: &sample) == noErr, let sample else { throw problem("Cannot package mixed audio") }
            while !input.isReadyForMoreMediaData {
                guard writer.status == .writing else { throw writer.error ?? problem("Cannot encode mixed audio") }
                try await Task.sleep(nanoseconds: 5_000_000)
            }
            guard input.append(sample) else { throw writer.error ?? problem("Cannot encode mixed audio") }
            position += Int64(count)
            try update(from + Float(Double(position) / Double(total)) * (to - from) * 0.95, "Mixing audio")
        }
        input.markAsFinished()
        writer.endSession(atSourceTime: CMTime(value: total, timescale: CMTimeScale(outputRate)))
        await writer.finishWriting()
        guard writer.status == .completed else { throw writer.error ?? problem("Cannot save mixed audio") }
        return try await publish(temporary, as: "recording.m4a", type: .m4a, progress: to)
    }
    func exportVideo(_ composition: AVMutableComposition, videoComposition: AVMutableVideoComposition, from: Float, to: Float) async throws {
        guard let session = AVAssetExportSession(asset: composition, presetName: AVAssetExportPresetHighestQuality) else { throw problem("Cannot create media export session") }
        let temporary = partial("meeting.mp4")
        session.shouldOptimizeForNetworkUse = true
        session.videoComposition = videoComposition
        session.timeRange = CMTimeRange(start: .zero, duration: time(plan.durationSeconds))
        let progress = Task { [self] in
            for await state in session.states(updateInterval: 0.5) {
                if Task.isCancelled { break }
                if case .exporting(let progress) = state { try? update(from + Float(progress.fractionCompleted) * (to - from), "meeting.mp4") }
            }
        }
        defer { progress.cancel() }
        try await session.export(to: temporary, as: .mp4)
        _ = try await publish(temporary, as: "meeting.mp4", type: .mp4, progress: to)
    }
    func run() async throws {
        try update(0, "Preparing timeline")
        guard plan.durationSeconds > 0, plan.durationSeconds <= 86400,
              plan.audio.allSatisfy({ !$0.spans.isEmpty && $0.sampleRate >= 8000 && $0.sampleRate <= 384000 && $0.sampleRate.rounded() == $0.sampleRate }) else { throw problem("Invalid export plan") }
        // The mixed track is both the audio-only file and the movie's sound,
        // so the movie export never stitches hundreds of WAV edits.
        let audioShare: Float = plan.video.isEmpty ? 1 : 0.25
        let mixed = plan.audio.isEmpty ? nil : try await mixAudio(from: 0, to: audioShare)
        if !plan.video.isEmpty { try await composeVideo(audio: mixed, from: plan.audio.isEmpty ? 0 : audioShare) }
        try saveJSON(["schemaVersion": "meeting-export-report-1", "durationSeconds": plan.durationSeconds,
                      "files": files, "jitterToleranceMs": plan.jitterToleranceMs, "leadingTrimAdjustments": adjustments,
                      "audioSources": Array(Set(plan.audio.map { $0.source })).sorted(), "gainPerSource": plan.mixedAudioGainPerSource,
                      "audioTimeline": "sample-aligned-\(Int(outputRate))hz",
                      "gapPolicy": "preserve-time-black-video-silent-audio", "rawUnchanged": true], job.appendingPathComponent("export-report.json"))
        state["status"] = "ready"; try update(1, "Saved")
    }
    func composeVideo(audio: URL?, from: Float) async throws {
        let composition = AVMutableComposition(), total = time(plan.durationSeconds)
        var instructions: [AVVideoCompositionInstructionProtocol] = []
        var canvas = CGSize.zero, lastVideoEnd = 0.0, lastVideoTime = CMTime.zero
        var background: AVMutableCompositionTrack?
        let placeholder = job.appendingPathComponent("black-placeholder.partial.mp4")
        defer { try? FileManager.default.removeItem(at: placeholder) }
        func black(_ start: CMTime, _ end: CMTime) {
            guard end > start else { return }
            let instruction = AVMutableVideoCompositionInstruction()
            instruction.timeRange = CMTimeRange(start: start, end: end)
            instruction.backgroundColor = CGColor(gray: 0, alpha: 1)
            instruction.layerInstructions = background.map { [AVMutableVideoCompositionLayerInstruction(assetTrack: $0)] } ?? []
            instructions.append(instruction)
        }
        guard let track = composition.addMutableTrack(withMediaType: .video, preferredTrackID: kCMPersistentTrackID_Invalid) else { throw problem("Cannot add gap track") }
        let blackAsset = try await blackPlaceholder(placeholder)
        guard let blackSource = try await blackAsset.loadTracks(withMediaType: .video).first else { throw problem("Cannot read gap placeholder") }
        let blackRange = try await blackSource.load(.timeRange)
        try withExtendedLifetime(blackAsset) { try track.insertTimeRange(blackRange, of: blackSource, at: .zero) }
        background = track
        guard let destination = composition.addMutableTrack(withMediaType: .video, preferredTrackID: kCMPersistentTrackID_Invalid) else { throw problem("Cannot add video track") }
        destination.naturalTimeScale = 1_000_000_000
        for (index, part) in plan.video.enumerated() {
            try update(from + 0.02 * Float(index + 1) / Float(plan.video.count), "Preparing video")
            let asset = AVURLAsset(url: try sourceURL(root, part.path))
            guard let track = try await asset.loadTracks(withMediaType: .video).first else { throw problem("No video track in source") }
            let sourceRange = try await track.load(.timeRange)
            var start = part.startSeconds, skip = 0.0
            if start < lastVideoEnd {
                skip = lastVideoEnd - start
                guard skip <= plan.jitterToleranceMs / 1000 + 0.00001 else { throw problem("Overlapping video PTS require review") }
                adjustments.append(["source": part.path, "leadingTrimSeconds": skip]); start = lastVideoEnd
            }
            let duration = min(part.durationSeconds, sourceRange.duration.seconds) - skip
            guard duration > 0 else { throw problem("Invalid video duration") }
            // Adjacent instruction boundaries share exact rational values.
            // Separately rounding (end - start) creates nanosecond gaps
            // which AVFoundation rejects as an invalid composition.
            let startTime = time(start), endTime = time(start + duration)
            black(lastVideoTime, startTime)
            try destination.insertTimeRange(CMTimeRange(start: CMTimeAdd(sourceRange.start, time(skip)), duration: CMTimeSubtract(endTime, startTime)), of: track, at: startTime)
            let naturalSize = try await track.load(.naturalSize), preferred = try await track.load(.preferredTransform)
            let bounds = CGRect(origin: .zero, size: naturalSize).applying(preferred)
            let size = CGSize(width: abs(bounds.width), height: abs(bounds.height))
            if canvas == .zero { canvas = CGSize(width: floor(size.width / 2) * 2, height: floor(size.height / 2) * 2) }
            let scale = min(1, canvas.width / size.width, canvas.height / size.height)
            let transform = preferred.concatenating(CGAffineTransform(translationX: -bounds.minX, y: -bounds.minY))
                .concatenating(CGAffineTransform(scaleX: scale, y: scale))
                .concatenating(CGAffineTransform(translationX: (canvas.width - size.width * scale) / 2, y: (canvas.height - size.height * scale) / 2))
            let layer = AVMutableVideoCompositionLayerInstruction(assetTrack: destination); layer.setTransform(transform, at: time(start))
            let instruction = AVMutableVideoCompositionInstruction()
            instruction.timeRange = CMTimeRange(start: startTime, end: endTime)
            instruction.backgroundColor = CGColor(gray: 0, alpha: 1); instruction.layerInstructions = [layer]
            instructions.append(instruction); lastVideoEnd = start + duration; lastVideoTime = endTime
        }
        black(lastVideoTime, total)
        // The audio track can outlive the last captured frame. Instructions
        // alone do not extend a composition track: without an empty tail,
        // AVFoundation stops emitting video and players freeze the last frame.
        if lastVideoTime < total {
            destination.insertEmptyTimeRange(CMTimeRange(start: lastVideoTime, end: total))
        }
        // One edit of the already mixed, already gap-filled track.
        let mixedAsset = audio.map { AVURLAsset(url: $0) }
        if let mixedAsset {
            guard let source = try await mixedAsset.loadTracks(withMediaType: .audio).first,
                  let destination = composition.addMutableTrack(withMediaType: .audio, preferredTrackID: kCMPersistentTrackID_Invalid) else { throw problem("Cannot add audio track") }
            let range = try await source.load(.timeRange)
            try destination.insertTimeRange(CMTimeRange(start: range.start, duration: CMTimeMinimum(range.duration, total)), of: source, at: .zero)
        }
        if composition.duration < total { composition.insertEmptyTimeRange(CMTimeRange(start: composition.duration, duration: CMTimeSubtract(total, composition.duration))) }
        let video = AVMutableVideoComposition(); video.renderSize = canvas; video.frameDuration = CMTime(value: 1, timescale: 30); video.instructions = instructions
        guard video.isValid(for: try await composition.load(.tracks), assetDuration: total,
                            timeRange: CMTimeRange(start: .zero, duration: total), validationDelegate: nil) else { throw problem("Video composition timeline is invalid") }
        defer { withExtendedLifetime(mixedAsset) {} }
        try await exportVideo(composition, videoComposition: video, from: from + 0.02, to: 1)
    }
}
@main struct Main {
    static func inspect(_ file: URL, at positions: [Double]) async throws -> [String: Any] {
        let asset = AVURLAsset(url: file), duration = try await asset.load(.duration).seconds
        let videoTracks = try await asset.loadTracks(withMediaType: .video), audioTracks = try await asset.loadTracks(withMediaType: .audio)
        func codecs(_ tracks: [AVAssetTrack]) async throws -> [String] {
            var result: [String] = []
            for track in tracks { for format in try await track.load(.formatDescriptions) {
                let code = CMFormatDescriptionGetMediaSubType(format)
                result.append(String(bytes: [UInt8((code >> 24) & 255), UInt8((code >> 16) & 255), UInt8((code >> 8) & 255), UInt8(code & 255)], encoding: .ascii) ?? String(code))
            } }; return result
        }
        var samples: [[String: Any]] = []
        for point in positions {
            var row: [String: Any] = ["seconds": point]
            if !videoTracks.isEmpty {
                let generator = AVAssetImageGenerator(asset: asset); generator.requestedTimeToleranceBefore = .zero; generator.requestedTimeToleranceAfter = .zero
                let result = try await generator.image(at: time(point)), image = result.image
                var pixels = [UInt8](repeating: 0, count: 32 * 32 * 4)
                pixels.withUnsafeMutableBytes { data in
                    let context = CGContext(data: data.baseAddress, width: 32, height: 32, bitsPerComponent: 8, bytesPerRow: 32 * 4,
                                            space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
                    context.draw(image, in: CGRect(x: 0, y: 0, width: 32, height: 32))
                }
                row["meanRGB"] = Double(pixels.enumerated().filter { $0.offset % 4 < 3 }.reduce(0) { $0 + Int($1.element) }) / Double(32 * 32 * 3)
                row["decodedFrameSeconds"] = result.actualTime.seconds
            }
            if let track = audioTracks.first {
                let reader = try AVAssetReader(asset: asset)
                reader.timeRange = CMTimeRange(start: time(point), duration: time(0.1))
                let output = AVAssetReaderTrackOutput(track: track, outputSettings: [AVFormatIDKey: kAudioFormatLinearPCM,
                    AVLinearPCMBitDepthKey: 32, AVLinearPCMIsFloatKey: true, AVLinearPCMIsBigEndianKey: false, AVLinearPCMIsNonInterleaved: false])
                reader.add(output); guard reader.startReading() else { throw reader.error ?? problem("Cannot decode exported audio") }
                var energy = 0.0, count = 0
                while let sample = output.copyNextSampleBuffer() {
                    guard let block = CMSampleBufferGetDataBuffer(sample), let description = CMSampleBufferGetFormatDescription(sample),
                          let format = CMAudioFormatDescriptionGetStreamBasicDescription(description) else { continue }
                    var data = [Float](repeating: 0, count: CMBlockBufferGetDataLength(block) / 4)
                    data.withUnsafeMutableBytes { bytes in _ = CMBlockBufferCopyDataBytes(block, atOffset: 0, dataLength: bytes.count, destination: bytes.baseAddress!) }
                    let pts = CMSampleBufferGetPresentationTimeStamp(sample).seconds, channels = Int(format.pointee.mChannelsPerFrame), rate = format.pointee.mSampleRate
                    for (index, value) in data.enumerated() {
                        let at = pts + Double(index / channels) / rate
                        if at >= point && at < point + 0.1 { energy += Double(value * value); count += 1 }
                    }
                }
                row["audioRMS"] = count > 0 ? sqrt(energy / Double(count)) : 0; row["audioValuesDecoded"] = count
            }
            samples.append(row)
        }
        return ["durationSeconds": duration, "videoTracks": videoTracks.count, "audioTracks": audioTracks.count,
                "videoCodecs": try await codecs(videoTracks), "audioCodecs": try await codecs(audioTracks), "samples": samples]
    }
    @MainActor static func main() async {
        var worker: ExportWorker?
        do {
            let args = CommandLine.arguments
            if args.count == 5, args[1] == "--inspect", args[3] == "--sample-times" {
                let report = try await inspect(URL(fileURLWithPath: args[2]), at: args[4].split(separator: ",").compactMap { Double($0) })
                print(String(data: try JSONSerialization.data(withJSONObject: report, options: [.sortedKeys]), encoding: .utf8)!); exit(0)
            }
            guard args.count == 5, args[1] == "--archive", args[3] == "--job", UUID(uuidString: args[4]) != nil else { throw problem("Use --archive <meeting-directory> --job <uuid>") }
            let root = URL(fileURLWithPath: args[2])
            let limit = Double(ProcessInfo.processInfo.environment["MEETING_EXPORT_STALL_SECONDS"] ?? "") ?? 120
            let watchdog = Watchdog(job: root.appendingPathComponent("exports/" + args[4]), limit: max(1, limit)); watchdog.start()
            let value = try ExportWorker(root: root, jobId: args[4], watchdog: watchdog); worker = value
            try await value.run(); exit(0)
        } catch {
            if let worker { worker.state["status"] = "failed"; worker.state["error"] = error.localizedDescription; try? worker.update(0, "Failed") }
            fputs(String(describing: error as NSError) + "\n", stderr); exit(2)
        }
    }
}
