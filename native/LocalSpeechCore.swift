// Pure planning rules for the local speech helper. Nothing here touches Core ML,
// the clock or the model files, so every rule is testable without the 2.7 GB model.
import Foundation

enum Speech {
    static let sampleRate = 16000
    static let cacheRows = 512
    static let provider = "local-qwen-ane"
    /// A 20 ms block is quiet when its mean square is below this level squared: the pause rule's threshold.
    static let quietLevel = 250
}

struct SpeechFailure: Error, CustomStringConvertible {
    let description: String
    init(_ text: String) { description = text }
}
/// A stop request (SIGTERM, SIGINT) observed between model calls.
struct SpeechStopped: Error {}

/// One greedy decode, advanced a token at a time. `advance` takes the pending token and computes the next; it returns
/// false once decoding has ended (end of text or the token limit).
protocol SpeechDecoding {
    var generated: [Int] { get }
    var hitLimit: Bool { get }
    mutating func advance() throws -> Bool
}
/// What happened to a window's glossary decode: its text was used, the plain decode's was, or it failed and the plain
/// decode's was.
enum SpeechGlossaryOutcome: String { case kept, rejected, failed }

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
        let offset = w * width, quiet = energy[w] < Double(Speech.quietLevel * Speech.quietLevel * sizes[w])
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

/// The audible part of a window: from the first to the end of the last 20 ms block at or above the pause rule's
/// threshold, and the milliseconds of such blocks inside it. Nil when every block is quiet.
func speechAudible(_ samples: ArraySlice<Int16>) -> (range: Range<Int>, ms: Double)? {
    let width = Speech.sampleRate / 50, base = samples.startIndex
    func loud(_ block: Int) -> Bool {
        let lower = base + block * width, upper = min(samples.endIndex, lower + width)
        var sum: Int64 = 0
        for i in lower..<upper { let v = Int64(samples[i]); sum += v * v }
        return Double(sum) >= Double(Speech.quietLevel * Speech.quietLevel * (upper - lower))
    }
    let count = (samples.count + width - 1) / width
    let audible = (0..<count).filter(loud)
    guard let first = audible.first, let last = audible.last else { return nil }
    return (first * width..<min(samples.count, (last + 1) * width), Double(audible.count * 20))
}

/// Qwen2 byte-level BPE from the model's vocab.json alone (the model folder has no merges.txt). In this vocabulary every
/// merged piece has id 256 + its merge rank, so merging the adjacent pair whose joined piece has the lowest id follows
/// merges.txt exactly: checked against the reference Qwen3-ASR merges.txt on 211,659 strings, with no difference.
struct SpeechTokenizer {
    private let ids: [[UInt8]: Int]
    /// `pieces` maps a token id to its bytes.
    init(pieces: [Int: [UInt8]]) { ids = Dictionary(pieces.map { ($0.value, $0.key) }, uniquingKeysWith: min) }
    /// Qwen2's pre-tokenizer pattern; text is NFC-normalized first, as the reference tokenizer does.
    private static let pattern = try! NSRegularExpression(pattern: #"(?i:'s|'t|'re|'ve|'m|'ll|'d)|[^\r\n\p{L}\p{N}]?\p{L}+|\p{N}| ?[^\s\p{L}\p{N}]+[\r\n]*|\s*[\r\n]+|\s+(?!\S)|\s+"#)
    func encode(_ text: String) -> [Int] {
        let normalized = text.precomposedStringWithCanonicalMapping as NSString
        return Self.pattern.matches(in: normalized as String, range: NSRange(location: 0, length: normalized.length))
            .flatMap { merge(Array(normalized.substring(with: $0.range).utf8)) }
    }
    private func merge(_ bytes: [UInt8]) -> [Int] {
        var parts = bytes.map { [$0] }
        while parts.count > 1 {
            var best: (id: Int, at: Int)? = nil
            for i in 0..<parts.count - 1 {
                if let id = ids[parts[i] + parts[i + 1]], id < best?.id ?? .max { best = (id, i) }
            }
            guard let best else { break }
            parts[best.at] += parts[best.at + 1]; parts.remove(at: best.at + 1)
        }
        return parts.compactMap { ids[$0] }
    }
}

/// A meeting glossary in the decoder's system message, where Qwen3-ASR's chat template puts context text.
/// Terms only, joined by ", ": an explanatory sentence there once made the model translate Chinese speech.
enum SpeechGlossary {
    static let maxTerms = 200, maxLength = 48, separator = ", "
    /// The context pack's term rule, applied again because the helper does not trust its caller: trimmed, 1 to 48
    /// characters, one line, no control characters. Other terms and repeats are dropped; at most 200 are kept.
    static func sanitized(_ terms: [String]) -> [String] {
        var seen = Set<String>(), kept: [String] = []
        for raw in terms {
            let term = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard (1...maxLength).contains(term.count), !term.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) || CharacterSet.newlines.contains($0) }),
                  seen.insert(term).inserted else { continue }
            kept.append(term)
            if kept.count == maxTerms { break }
        }
        return kept
    }
    /// Decoder rows left for the glossary in the longest window: the cache minus the prompt around 16 s of audio and
    /// that window's token limit. Every window then fits with the same glossary.
    static func budget(prefix: Int, suffix: Int) -> Int {
        Speech.cacheRows - prefix - suffix - speechAudioTokens(melFrames: 16 * Speech.sampleRate / 160) - speechTokenLimit(samples: 16 * Speech.sampleRate)
    }
    /// The highest-ranked terms whose joined text fits `budget` tokens: lower-ranked terms are dropped from the end.
    static func fit(_ terms: [String], budget: Int, encode: (String) -> [Int]) -> (used: Int, ids: [Int]) {
        var best: (used: Int, ids: [Int]) = (0, [])
        for count in terms.indices.map({ $0 + 1 }) {
            let ids = encode(terms[..<count].joined(separator: separator))
            guard ids.count <= budget else { break }
            best = (count, ids)
        }
        return best
    }
    /// The prompt prefix with the glossary ids after `<|im_start|>system\n`. No glossary leaves the prefix unchanged.
    static func prefix(_ prefix: [Int], glossary: [Int]) throws -> [Int] {
        guard !glossary.isEmpty else { return prefix }
        guard prefix.starts(with: systemHeader) else { throw SpeechFailure("The model prompt has no system message for a glossary") }
        return systemHeader + glossary + prefix.dropFirst(systemHeader.count)
    }
    /// `<|im_start|>`, `system`, `\n`.
    static let systemHeader = [151644, 8948, 198]

    /// Where the glossary is used, from measuring it on an English talk and a mostly-Chinese meeting (2026-12-05).
    /// On English speech it fixed most misheard terms. On Chinese and mixed speech it made the model translate into
    /// English or drop text; forcing the language instead stopped the translation but made it recite the glossary in a
    /// near-silent window. So it is tried only on a window the model calls English without it (`language English`),
    /// and kept only if that decode is still English and does not read out glossary terms in a row; otherwise the
    /// window keeps its plain decode.
    static let englishHeader = [SpeechHeaderRule.languageToken, SpeechHeaderRule.english]
    static func tries(plainHeader: [Int]) -> Bool { plainHeader == englishHeader }
    /// A glossary decode replaces the plain one only when it is complete English speech: the English header, the text
    /// marker, some text, ended before its token limit, and no recital of the glossary.
    static func keeps(generated: [Int], text: String, hitLimit: Bool, terms: [String]) -> Bool {
        generated.starts(with: englishHeader + [SpeechHeaderRule.asrText]) && !text.isEmpty && !hitLimit && !recites(text, terms: terms)
    }
    /// Decodes one window. The plain decode always survives: with a glossary, it stops after its language header; on
    /// English the glossary decode runs, and unless `keeps` accepts it (or it fails) the plain decode continues where it
    /// stopped. Only a stop request ends the window from inside the glossary decode.
    static func decode<D: SpeechDecoding>(plain start: D, glossary: Bool, biased: () throws -> D, text: (D) -> String, terms: [String]) throws
        -> (decoding: D, outcome: SpeechGlossaryOutcome?) {
        var plain = start, outcome: SpeechGlossaryOutcome? = nil
        if glossary {
            while plain.generated.count < englishHeader.count { guard try plain.advance() else { break } }
            if tries(plainHeader: plain.generated) {
                do {
                    var decoding = try biased()
                    while try decoding.advance() {}
                    if keeps(generated: decoding.generated, text: text(decoding), hitLimit: decoding.hitLimit, terms: terms) { return (decoding, .kept) }
                    outcome = .rejected
                } catch let stop as SpeechStopped { throw stop } catch { outcome = .failed }
            }
        }
        while try plain.advance() {}
        return (plain, outcome)
    }
    /// Three or more glossary terms in a row, separated only by commas, are a recital, not speech.
    static func recites(_ text: String, terms: [String]) -> Bool {
        let known = Set(terms.map { $0.lowercased() })
        var run = 0
        for part in text.split(whereSeparator: { ",，、;".contains($0) }) {
            run = known.contains(part.trimmingCharacters(in: .whitespacesAndNewlines.union(CharacterSet(charactersIn: ".。!?！？"))).lowercased()) ? run + 1 : 0
            if run >= 3 { return true }
        }
        return false
    }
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
    static let languageToken = 11528, chinese = 8453, english = 6364, none = 2240, asrText = 151704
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

    /// Session time just after the last sample: the end of the last time-map entry. `endMs` is start plus duration,
    /// which differs from it by the small offsets the media step tolerates where it joins spans.
    var mappedEndMs: Double {
        guard let last = timeline?.last else { return endMs }
        return last.sessionStartMs + Double(last.frames) * 1000 / Double(Speech.sampleRate)
    }
    /// Session time of a derived frame index. Uses the chunk's own time map when present (each entry is a
    /// contiguous run of samples), else the chunk start. Always inside [startMs, mappedEndMs].
    func sessionMs(frame: Int) -> Double {
        var value = startMs + Double(frame) * 1000 / Double(Speech.sampleRate)
        if let map = timeline?.last(where: { $0.derivedStartFrame <= frame }) {
            value = map.sessionStartMs + Double(frame - map.derivedStartFrame) * 1000 / Double(Speech.sampleRate)
        }
        return min(mappedEndMs, max(startMs, value))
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
    /// Glossary terms, highest ranked first. Sanitized again by `SpeechGlossary.sanitized`.
    let glossary: [String]?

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
    /// The audible sound inside the window (`speechAudible`), on the session clock: a line's time. The window
    /// bounds when nothing in it is above the pause threshold.
    let speechStartMs: Double
    let speechEndMs: Double
    /// Milliseconds of that span at or above the pause threshold; 0 when nothing is.
    let audibleMs: Double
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
        if let last = parts.last, abs(chunk.startMs - last.chunk.mappedEndMs) > 2 { released = finish() }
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
    /// The chunk holding `pending[index]`, or for an end the one holding the sample before it.
    private func part(_ index: Int, end: Bool = false) -> (index: Int, chunk: SpeechChunk, start: Int, count: Int) {
        parts.last { end ? $0.start < index : $0.start <= index }!
    }
    private func sessionMs(_ index: Int, end: Bool = false) -> Double {
        let part = part(index, end: end)
        return part.chunk.sessionMs(frame: index - part.start)
    }
    private func window(_ range: Range<Int>) -> SpeechWindow {
        let first = part(range.lowerBound), last = part(range.upperBound, end: true)
        let sound = speechAudible(pending[range])
        let audible = sound.map { (range.lowerBound + $0.range.lowerBound)..<(range.lowerBound + $0.range.upperBound) } ?? range
        return SpeechWindow(chunkIndex: first.index, startFrame: range.lowerBound - first.start, endChunkIndex: last.index, endFrame: range.upperBound - last.start,
                            startMs: sessionMs(range.lowerBound), endMs: sessionMs(range.upperBound, end: true),
                            speechStartMs: sessionMs(audible.lowerBound), speechEndMs: sessionMs(audible.upperBound, end: true), audibleMs: sound?.ms ?? 0,
                            tokenLimit: speechTokenLimit(samples: range.count), samples: Array(pending[range]))
    }
}

/// Whether nobody could have said `text` in `speechMs` of sound, `audibleMs` of it above the pause threshold: the model
/// sometimes writes a fluent sentence for a noise burst. The line is marked for review, never removed.
/// The span says nothing about the text when quiet speech lies around it, below the threshold: a click or a loud syllable
/// then gives a span of a block or two, and a few such peaks give a longer span that is mostly quiet. So a span is
/// evidence only from 400 ms on and when at least a quarter of it is audible. On synthesized speech whose
/// peaks just crossed the threshold, 14-33 % of the longer spans was audible; in noise bursts it was over 85 %.
/// Fast speech reaches about 6 English words or 8 Chinese characters a second; the ceilings are 7 and 10, and a
/// mixed line needs the sum of both. The half second of allowance covers quiet syllables outside the audible range and
/// keeps short utterances. A word joined by apostrophes, periods or hyphens counts once.
func speechImplausible(text: String, speechMs: Double, audibleMs: Double) -> Bool {
    guard speechMs >= 400, audibleMs >= speechMs / 4 else { return false }
    let wordsPerSecond = 7.0, charactersPerSecond = 10.0, allowanceSeconds = 0.5
    func count(_ pattern: String) -> Double { Double(text.matches(of: try! Regex(pattern)).count) }
    let characters = count(#"[[\p{Han}\p{Hiragana}\p{Katakana}]&&\p{L}]"#) // \p{Han} alone also matches 。 and 、
    let letter = #"[[\p{L}\p{N}]--[\p{Han}\p{Hiragana}\p{Katakana}]]"#
    let words = count("\(letter)+(?:['’.-]\(letter)+)*")
    return words / wordsPerSecond + characters / charactersPerSecond > speechMs / 1000 + allowanceSeconds
}

/// Milliseconds rounded to a microsecond, as the helper writes them.
func round3(_ value: Double) -> Double { (value * 1000).rounded() / 1000 }

/// One transcript line of the helper's output for a decoded window with text. `glossaryApplied` marks text written by
/// a kept glossary decode; a window whose glossary decode was rejected or failed uses the plain decode and is not marked.
func speechLine(index: Int, source: String, window: SpeechWindow, text: String, language: String?, model: String, revision: String?,
                audioPath: String, glossary: SpeechGlossaryOutcome?, reviewReason: String?) -> [String: Any] {
    var line: [String: Any] = ["id": String(format: "asr_%06d", index), "source": source,
                               "startMs": round3(window.speechStartMs), "endMs": round3(window.speechEndMs),
                               "text": text, "language": language ?? NSNull(), "model": model, "modelRevision": revision ?? NSNull(),
                               "speaker": NSNull(), "timing": "pause-window", "audioPath": audioPath]
    if glossary == .kept { line["glossaryApplied"] = true }
    if let reviewReason { line["reviewRequired"] = true; line["reviewReason"] = reviewReason }
    return line
}

/// Review reason for a decoded window, or nil when its text can be used as is.
func speechReviewReason(hitTokenLimit: Bool, headerCorrected: Bool, implausible: Bool, language: String?, text: String) -> String? {
    var reasons: [String] = []
    if implausible { reasons.append("The text is too long for the short sound it came from; the model may have made it up from noise.") }
    if hitTokenLimit { reasons.append("Recognition reached its length limit; the text may be truncated or repeated.") }
    else if headerCorrected { reasons.append("The model first identified a language other than Chinese or English; the language was restricted.") }
    else if !text.isEmpty && (language == nil || language == "None") { reasons.append("The model produced text without identifying speech.") }
    return reasons.isEmpty ? nil : (reasons + ["Check the original audio."]).joined(separator: " ")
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
