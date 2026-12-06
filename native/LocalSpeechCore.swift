// Pure planning rules for the local speech helper. Nothing here touches Core ML,
// the clock or the model files, so every rule is testable without the 2.7 GB model.
import Foundation

enum Speech {
    static let sampleRate = 16000
    static let cacheRows = 512
    static let provider = "local-qwen-ane"
}

struct SpeechFailure: Error, CustomStringConvertible {
    let description: String
    init(_ text: String) { description = text }
}

/// Upper bound on generated tokens for a window: ceil(8 x seconds) + 16. Normal speech
/// stays well below it; a runaway repetition stops here instead of at the cache size.
func speechTokenLimit(samples: Int) -> Int {
    Int((8 * Double(samples) / Double(Speech.sampleRate)).rounded(.up)) + 16
}

/// Encoder output rows for `frames` mel frames: 13 per full 100-frame chunk and
/// ceil(n / 8) for a partial chunk, as the model card specifies.
func speechAudioTokens(melFrames frames: Int) -> Int {
    func partial(_ n: Int) -> Int { n == 0 ? 0 : (((n - 1) / 2 + 1 - 1) / 2 + 1 - 1) / 2 + 1 }
    return frames / 100 * 13 + partial(frames % 100)
}

/// Pause-based windows. Same rule as tools/local-asr.py `pause_windows` (20 ms windows, quiet when the
/// mean square is below 250^2, quiet runs of at least 0.4 s, cut at a run's middle when it is at least
/// 2.5 s after the previous cut and 1 s before the end), plus a cap: no window exceeds `capSeconds`;
/// without a qualifying pause the cut goes to the quietest 20 ms window 8 s to `capSeconds` after the
/// previous cut. Windows partition the input exactly: no sample is dropped, repeated or reordered.
func speechPauseWindows(_ samples: [Int16], capSeconds: Double? = 16) -> [Range<Int>] {
    let n = samples.count, rate = Speech.sampleRate, width = rate / 50
    guard n > 0 else { return [] }
    let count = (n + width - 1) / width
    var energy = [Double](repeating: 0, count: count), sizes = [Int](repeating: width, count: count)
    for w in 0..<count {
        let lower = w * width, upper = min(n, lower + width)
        var sum: Int64 = 0
        for i in lower..<upper { let v = Int64(samples[i]); sum += v * v }
        energy[w] = Double(sum); sizes[w] = upper - lower
    }
    var quietRanges: [(Int, Int)] = [], quietStart: Int? = nil
    for w in 0..<count {
        let offset = w * width, quiet = energy[w] < Double(250 * 250 * sizes[w])
        if quiet && quietStart == nil { quietStart = offset }
        else if !quiet, let start = quietStart {
            if offset - start >= rate * 2 / 5 { quietRanges.append((start, offset)) }
            quietStart = nil
        }
    }
    if let start = quietStart, n - start >= rate * 2 / 5 { quietRanges.append((start, n)) }
    var cuts = [0]
    func force(until limit: Int) {
        guard let cap = capSeconds else { return }
        let capSamples = Int(cap * Double(rate))
        while limit - cuts[cuts.count - 1] > capSamples {
            let last = cuts[cuts.count - 1]
            let a = (last + 8 * rate) / width, b = min(last + capSamples, n - rate) / width
            var best = a, bestValue = Double.infinity
            for w in a..<max(b, a + 1) where w < count {
                let value = energy[w] / Double(sizes[w])
                if value < bestValue { bestValue = value; best = w }
            }
            cuts.append(best * width)
        }
    }
    for (start, end) in quietRanges {
        let middle = (start + end) / 2
        force(until: middle)
        if middle - cuts[cuts.count - 1] >= rate * 5 / 2 && n - middle >= rate { cuts.append(middle) }
    }
    force(until: n)
    cuts.append(n)
    return zip(cuts, cuts.dropFirst()).map { $0..<$1 }
}

/// Prompt rows: the fixed prefix, one placeholder (-1) per audio token, the fixed suffix.
struct SpeechPrompt: Equatable {
    let ids: [Int]
    let audioStart: Int
    let audioCount: Int
    init(prefix: [Int], audioTokens: Int, suffix: [Int]) {
        ids = prefix + [Int](repeating: -1, count: audioTokens) + suffix
        audioStart = prefix.count; audioCount = audioTokens
    }
    /// The decoder cache holds 512 rows: the prompt plus every generated token must fit.
    func fits(tokenLimit: Int) -> Bool { ids.count + tokenLimit <= Speech.cacheRows }
}

/// Mandarin and English only. The model writes `language X<asr_text>` before the text. Its output exposes
/// the best token of each vocabulary quarter, not full scores, so the language word is constrained this
/// way: keep the model's choice when it is Chinese, English or None; otherwise take the best allowed
/// token still visible, else Chinese. A corrected header marks the window for review.
enum SpeechHeaderRule {
    static let languageToken = 11528, chinese = 8453, english = 6364, none = 2240
    static let allowed: Set<Int> = [chinese, english, none]
    struct Candidate: Equatable { let id: Int; let value: Float }

    static func best(_ candidates: [Candidate]) -> Int {
        var best = candidates.first?.id ?? 0, bestValue = -Float.infinity
        for candidate in candidates where candidate.value > bestValue { bestValue = candidate.value; best = candidate.id }
        return best
    }
    /// Next token given what has been generated so far.
    static func next(generated: [Int], candidates: [Candidate]) -> (token: Int, corrected: Bool) {
        let choice = best(candidates)
        guard generated == [languageToken], !allowed.contains(choice) else { return (choice, false) }
        let visible = candidates.filter { allowed.contains($0.id) }
        return (visible.isEmpty ? chinese : best(visible), true)
    }
    /// Splits decoded output into its language label and text.
    static func split(_ raw: String) -> (language: String?, text: String) {
        guard let marker = raw.range(of: "<asr_text>") else { return (nil, raw.trimmingCharacters(in: .whitespacesAndNewlines)) }
        let header = raw[..<marker.lowerBound].trimmingCharacters(in: .whitespacesAndNewlines)
        let label = header.hasPrefix("language ") ? String(header.dropFirst("language ".count)) : header
        return (label.isEmpty ? nil : label, raw[marker.upperBound...].trimmingCharacters(in: .whitespacesAndNewlines))
    }
}

/// One entry of a prepared chunk's `timeline`: derived 16 kHz frames starting at `derivedStartFrame`
/// begin at `sessionStartMs` on the session clock.
struct SpeechTimeMap: Decodable, Equatable {
    let derivedStartFrame: Int
    let frames: Int
    let sessionStartMs: Double
}

struct SpeechChunk: Decodable {
    let path: String
    let source: String
    let startMs: Double
    let endMs: Double
    let timeline: [SpeechTimeMap]?

    /// Session time of a derived frame index. Uses the chunk's own time map when present (each entry is a
    /// contiguous run of samples), else the chunk start. Always inside [startMs, endMs].
    func sessionMs(frame: Int) -> Double {
        var value = startMs + Double(frame) * 1000 / Double(Speech.sampleRate)
        if let map = timeline?.last(where: { $0.derivedStartFrame <= frame }) {
            value = map.sessionStartMs + Double(frame - map.derivedStartFrame) * 1000 / Double(Speech.sampleRate)
        }
        return min(endMs, max(startMs, value))
    }
}

struct SpeechRequest: Decodable {
    let provider: String
    let model: String
    let modelPath: String
    let revision: String?
    let runDirectory: String
    let audio: [SpeechChunk]
    let attemptID: String?

    func validated() throws -> SpeechRequest {
        guard provider == Speech.provider else { throw SpeechFailure("This helper serves only the \(Speech.provider) provider") }
        guard audio.count <= 20000 else { throw SpeechFailure("Too many audio chunks") }
        if let attemptID, attemptID.count > 64 || !attemptID.allSatisfy({ "0123456789abcdef-".contains($0) }) { throw SpeechFailure("Invalid ASR attempt identifier") }
        for chunk in audio {
            guard ["microphone", "system"].contains(chunk.source) else { throw SpeechFailure("Unknown audio source") }
            guard chunk.startMs.isFinite, chunk.endMs.isFinite, chunk.startMs >= 0, chunk.startMs < chunk.endMs, chunk.endMs <= 86_400_100 else { throw SpeechFailure("Invalid ASR timeline") }
            guard !chunk.path.isEmpty, !chunk.path.hasPrefix("/"), !chunk.path.split(separator: "/").contains("..") else { throw SpeechFailure("ASR audio must be a relative path inside this analysis run") }
        }
        return self
    }
}

/// A pause window on the session clock with its samples. `chunkIndex`/`startFrame` locate its first sample in the
/// request's chunks; `endChunkIndex`/`endFrame` its end (exclusive).
struct SpeechWindow: Equatable {
    let chunkIndex: Int
    let startFrame: Int
    let endChunkIndex: Int
    let endFrame: Int
    let startMs: Double
    let endMs: Double
    let tokenLimit: Int
    let samples: [Int16]
}

/// Plans the pause windows of one audio source across its chunks. The media step cuts audio into 30 s chunks for the
/// cloud API's file limit; those cuts are not pauses. Chunks that continue each other (the next starts within 2 ms of the
/// previous end, the media step's own gap tolerance) form one stream, so a window can span a join. A recording gap ends the
/// stream. A window is released once at least the cap plus 1 s of audio follows it: later audio can no longer move its cut.
struct SpeechWindowPlanner {
    private var pending: [Int16] = []
    /// Chunks holding `pending`; `start` is the chunk's frame 0 in `pending` coordinates (negative once its head is released).
    private var parts: [(index: Int, chunk: SpeechChunk, start: Int, count: Int)] = []

    mutating func append(index: Int, chunk: SpeechChunk, samples: [Int16]) -> [SpeechWindow] {
        var released: [SpeechWindow] = []
        if let last = parts.last, abs(chunk.startMs - last.chunk.endMs) > 2 { released = finish() }
        parts.append((index, chunk, pending.count, samples.count)); pending += samples
        return released + release(keeping: 17 * Speech.sampleRate)
    }
    /// Releases every window still held; the next chunk starts a new stream.
    mutating func finish() -> [SpeechWindow] {
        let windows = release(keeping: 0)
        pending = []; parts = []
        return windows
    }
    /// Releases the leading windows that end at least `margin` samples before the audio received so far.
    private mutating func release(keeping margin: Int) -> [SpeechWindow] {
        let ranges = speechPauseWindows(pending).filter { $0.upperBound <= pending.count - margin }
        guard let end = ranges.last?.upperBound else { return [] }
        let windows = ranges.map(window)
        pending.removeFirst(end)
        parts = parts.compactMap { $0.start + $0.count > end ? ($0.index, $0.chunk, $0.start - end, $0.count) : nil }
        return windows
    }
    private func window(_ range: Range<Int>) -> SpeechWindow {
        let first = parts.last { $0.start <= range.lowerBound }!, last = parts.last { $0.start < range.upperBound }!
        return SpeechWindow(chunkIndex: first.index, startFrame: range.lowerBound - first.start, endChunkIndex: last.index, endFrame: range.upperBound - last.start,
                            startMs: first.chunk.sessionMs(frame: range.lowerBound - first.start), endMs: last.chunk.sessionMs(frame: range.upperBound - last.start),
                            tokenLimit: speechTokenLimit(samples: range.count), samples: Array(pending[range]))
    }
}

/// Review reason for a decoded window, or nil when its text can be used as is.
func speechReviewReason(hitTokenLimit: Bool, headerCorrected: Bool, language: String?, text: String) -> String? {
    if hitTokenLimit { return "Recognition reached its length limit; the text may be truncated or repeated. Check the original audio." }
    if headerCorrected { return "The model first identified a language other than Chinese or English; the language was restricted. Check the original audio." }
    if !text.isEmpty && (language == nil || language == "None") { return "The model produced text without identifying speech. Check the original audio." }
    return nil
}

/// 16-bit mono 16 kHz PCM samples of a RIFF/WAVE file. Other chunks (LIST, FLLR, ...) are skipped.
func speechReadWave(_ data: Data) throws -> [Int16] {
    let bytes = [UInt8](data)
    func u32(_ at: Int) -> Int { Int(bytes[at]) | Int(bytes[at + 1]) << 8 | Int(bytes[at + 2]) << 16 | Int(bytes[at + 3]) << 24 }
    func u16(_ at: Int) -> Int { Int(bytes[at]) | Int(bytes[at + 1]) << 8 }
    func tag(_ at: Int) -> String { String(decoding: bytes[at..<at + 4], as: UTF8.self) }
    guard bytes.count >= 12, tag(0) == "RIFF", tag(8) == "WAVE" else { throw SpeechFailure("Expected a WAVE file") }
    var offset = 12, format: (code: Int, channels: Int, rate: Int, bits: Int)? = nil
    while offset + 8 <= bytes.count {
        let id = tag(offset), size = u32(offset + 4), body = offset + 8
        if id == "data" {
            guard let format, format.code == 1 || format.code == 0xFFFE, format.channels == 1, format.rate == Speech.sampleRate, format.bits == 16 else {
                throw SpeechFailure("Expected a 16 kHz mono 16-bit PCM chunk")
            }
            let count = min(size, bytes.count - body) / 2
            return (0..<count).map { Int16(bitPattern: UInt16(bytes[body + 2 * $0]) | UInt16(bytes[body + 2 * $0 + 1]) << 8) }
        }
        guard body + size <= bytes.count else { throw SpeechFailure("Truncated WAVE chunk") }
        if id == "fmt " {
            guard size >= 16 else { throw SpeechFailure("Invalid WAVE format chunk") }
            format = (u16(body), u16(body + 2), u32(body + 4), u16(body + 14))
        }
        offset = body + size + size % 2
    }
    throw SpeechFailure("WAVE file has no audio data")
}
