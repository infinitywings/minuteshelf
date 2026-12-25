// Local speech recognition: Qwen3-ASR-1.7B, Core ML build for the Neural Engine, greedy decoding.
// No capture, network or credential APIs. Node runs it inside a deny-network sandbox.
//   local-speech selftest --model DIR
//   local-speech transcribe --request FILE
// The model layout and call sequence follow the model card (README.md next to the model files).
import Accelerate
import CoreML
import Darwin
import Foundation
import Synchronization

private let hidden = 2048, prefillRows = 64, tailRows = 16, windowFrames = 800, windowTokens = 104
private let partSize = 37_984

private func cpuSeconds() -> Double {
    var u = rusage(); getrusage(RUSAGE_SELF, &u)
    return Double(u.ru_utime.tv_sec + u.ru_stime.tv_sec) + Double(u.ru_utime.tv_usec + u.ru_stime.tv_usec) / 1e6
}
private func nowSeconds() -> Double { Double(DispatchTime.now().uptimeNanoseconds) / 1e9 }

// MARK: stop requests

private let stopRequested = Atomic<Bool>(false)
private func throwIfStopped() throws { if stopRequested.load(ordering: .relaxed) { throw SpeechStopped() } }
/// Files that must not survive an interrupted run. Guarded because the fallback exit runs on another queue.
private let pendingFiles = Mutex<[String]>([])
private func removePendingFiles() { pendingFiles.withLock { for path in $0 { unlink(path) } } }

private func watchStopSignals() -> [DispatchSourceSignal] {
    [SIGTERM, SIGINT].map { number in
        signal(number, SIG_IGN)
        let source = DispatchSource.makeSignalSource(signal: number, queue: .global(qos: .userInitiated))
        source.setEventHandler {
            stopRequested.store(true, ordering: .relaxed)
            // Decoding checks the flag between Core ML calls. Model loading does not; exit anyway after a second.
            DispatchQueue.global().asyncAfter(deadline: .now() + 1) { removePendingFiles(); _exit(143) }
        }
        source.resume(); return source
    }
}
private func watchParent() -> DispatchSourceTimer? {
    guard let value = ProcessInfo.processInfo.environment["MEETING_ANALYSIS_PARENT_PID"], let parent = Int32(value), parent > 1 else { return nil }
    let timer = DispatchSource.makeTimerSource(queue: .global(qos: .utility))
    timer.schedule(deadline: .now(), repeating: .milliseconds(500))
    timer.setEventHandler {
        if getppid() != parent || (kill(parent, 0) != 0 && errno == ESRCH) { removePendingFiles(); _exit(125) }
    }
    timer.resume(); return timer
}

// MARK: mel features (Whisper / HF WhisperFeatureExtractor, no 30 s padding)

private final class Mel {
    let filters: [Double]   // 128 x 201
    let cosT: [Double], sinT: [Double]  // 400 x 201
    let window: [Double]
    init(melBin: URL) throws {
        let d = try Data(contentsOf: melBin)
        guard d.count == 128 * 201 * 4 else { throw SpeechFailure("mel.bin has an unexpected size") }
        filters = d.withUnsafeBytes { Array($0.bindMemory(to: Float.self)) }.map(Double.init)
        window = (0..<400).map { 0.5 - 0.5 * cos(2 * Double.pi * Double($0) / 400) }
        var c = [Double](repeating: 0, count: 400 * 201), s = c
        for n in 0..<400 { for k in 0..<201 { let a = 2 * Double.pi * Double(n * k % 400) / 400; c[n * 201 + k] = cos(a); s[n * 201 + k] = -sin(a) } }
        cosT = c; sinT = s
    }
    /// Returns (features 128 x T row-major, T).
    func features(_ x: ArraySlice<Float>) -> ([Float], Int) {
        let n = x.count, base = x.startIndex, t = n / 160
        guard t > 0 else { return ([], 0) }
        func sample(_ i: Int) -> Double { var j = i - 200; if j < 0 { j = -j }; if j >= n { j = 2 * n - 2 - j }; return Double(x[base + max(0, min(n - 1, j))]) }
        var frames = [Double](repeating: 0, count: t * 400)
        for f in 0..<t { for k in 0..<400 { frames[f * 400 + k] = sample(f * 160 + k) * window[k] } }
        var re = [Double](repeating: 0, count: t * 201), im = re
        cblas_dgemm(CblasRowMajor, CblasNoTrans, CblasNoTrans, Int32(t), 201, 400, 1, frames, 400, cosT, 201, 0, &re, 201)
        cblas_dgemm(CblasRowMajor, CblasNoTrans, CblasNoTrans, Int32(t), 201, 400, 1, frames, 400, sinT, 201, 0, &im, 201)
        var power = [Double](repeating: 0, count: t * 201)
        for i in 0..<power.count { power[i] = re[i] * re[i] + im[i] * im[i] }
        var mel = [Double](repeating: 0, count: 128 * t)
        cblas_dgemm(CblasRowMajor, CblasNoTrans, CblasTrans, 128, Int32(t), 201, 1, filters, 201, power, 201, 0, &mel, Int32(t))
        var top = -Double.infinity
        for i in 0..<mel.count { mel[i] = log10(max(mel[i], 1e-10)); top = max(top, mel[i]) }
        return (mel.map { Float((max($0, top - 8) + 4) / 4) }, t)
    }
}

// MARK: tokens

private final class Vocab {
    let embed: Data, scales: [Float], pieces: [Int: [UInt8]]
    init(dir: URL) throws {
        embed = try Data(contentsOf: dir.appendingPathComponent("embeddings.i8"), options: .alwaysMapped)
        let s = try Data(contentsOf: dir.appendingPathComponent("embeddings.scale"))
        scales = s.withUnsafeBytes { Array($0.bindMemory(to: Float.self)) }
        guard embed.count == scales.count * hidden else { throw SpeechFailure("Embedding files do not match") }
        guard let json = try JSONSerialization.jsonObject(with: Data(contentsOf: dir.appendingPathComponent("vocab.json"))) as? [String: Int] else { throw SpeechFailure("Invalid vocab.json") }
        // GPT-2 byte-level BPE: printable code points stand for bytes.
        var printable = Array(33...126) + Array(161...172) + Array(174...255), extra = 0
        var codes = printable
        for b in 0..<256 where !printable.contains(b) { printable.append(b); codes.append(256 + extra); extra += 1 }
        var byteFor: [Character: UInt8] = [:]
        for (b, c) in zip(printable, codes) { byteFor[Character(UnicodeScalar(c)!)] = UInt8(b) }
        var p: [Int: [UInt8]] = [:]
        for (piece, id) in json { p[id] = piece.compactMap { byteFor[$0] } }
        pieces = p
    }
    func row(_ id: Int, into dst: UnsafeMutablePointer<Float16>) {
        let scale = scales[id]
        embed.withUnsafeBytes { raw in
            let src = raw.baseAddress!.assumingMemoryBound(to: Int8.self) + id * hidden
            for k in 0..<hidden { dst[k] = Float16(Float(src[k]) * scale) }
        }
    }
    func decode(_ ids: [Int]) -> String {
        var bytes: [UInt8] = []
        for id in ids { if let p = pieces[id] { bytes += p } else if id == SpeechHeaderRule.asrText { bytes += Array("<asr_text>".utf8) } }
        return String(decoding: bytes, as: UTF8.self)
    }
}

// MARK: Core ML helpers

private func array(_ shape: [Int]) throws -> MLMultiArray { try MLMultiArray(shape: shape.map(NSNumber.init), dataType: .float16) }
private func fill(_ a: MLMultiArray, _ v: Float16 = 0) {
    a.withUnsafeMutableBytes { raw, _ in let p = raw.bindMemory(to: Float16.self); for i in 0..<p.count { p[i] = v } }
}
private func write(_ a: MLMultiArray, _ body: (UnsafeMutablePointer<Float16>, [Int]) -> Void) {
    a.withUnsafeMutableBytes { raw, strides in body(raw.baseAddress!.assumingMemoryBound(to: Float16.self), strides) }
}
/// Reads a float16/float32/int32 multiarray as Float honoring strides; index is a full coordinate.
private func reader(_ a: MLMultiArray) -> ([Int]) -> Float {
    let strides = a.strides.map(\.intValue), type = a.dataType
    return { idx in
        var off = 0; for (i, s) in zip(idx, strides) { off += i * s }
        return a.withUnsafeBytes { raw -> Float in
            switch type {
            case .float16: return Float(raw.baseAddress!.assumingMemoryBound(to: Float16.self)[off])
            case .float32: return raw.baseAddress!.assumingMemoryBound(to: Float.self)[off]
            case .int32: return Float(raw.baseAddress!.assumingMemoryBound(to: Int32.self)[off])
            case .double: return Float(raw.baseAddress!.assumingMemoryBound(to: Double.self)[off])
            default: return .nan
            }
        }
    }
}
private func output(_ r: MLFeatureProvider, _ name: String) throws -> MLMultiArray {
    guard let value = r.featureValue(for: name)?.multiArrayValue else { throw SpeechFailure("Model output \(name) is missing") }
    return value
}

/// Decoder-call inputs for S rows (64 for prefill, 1 for a step).
private final class RowInputs {
    let s: Int, embeds: MLMultiArray, place: MLMultiArray, placeT: MLMultiArray, cos: MLMultiArray, sin: MLMultiArray, mask: MLMultiArray
    init(rows: Int) throws {
        s = rows
        embeds = try array([1, rows, hidden]); place = try array([1, 1, Speech.cacheRows, rows]); placeT = try array([1, 1, rows, Speech.cacheRows])
        cos = try array([1, 1, 128, rows]); sin = try array([1, 1, 128, rows]); mask = try array([1, 1, rows, Speech.cacheRows])
    }
    static let invFreq: [Double] = (0..<64).map { pow(1_000_000.0, -Double(2 * $0) / 128.0) }
    /// Rows j < real write cache row at + j; padding rows write nothing.
    func set(at: Int, real: Int) {
        fill(place); fill(placeT)
        write(place) { p, st in for j in 0..<real { p[(at + j) * st[2] + j * st[3]] = 1 } }
        write(placeT) { p, st in for j in 0..<real { p[j * st[2] + (at + j) * st[3]] = 1 } }
        write(cos) { c, st in for j in 0..<s { let pos = Double(at + j); for d in 0..<128 { c[d * st[2] + j * st[3]] = Float16(Foundation.cos(pos * RowInputs.invFreq[d % 64])) } } }
        write(sin) { c, st in for j in 0..<s { let pos = Double(at + j); for d in 0..<128 { c[d * st[2] + j * st[3]] = Float16(Foundation.sin(pos * RowInputs.invFreq[d % 64])) } } }
        write(mask) { m, st in
            for j in 0..<s { let last = min(at + j, at + max(real, 1) - 1); for c in 0..<Speech.cacheRows { m[j * st[2] + c * st[3]] = c <= last ? 0 : -10000 } }
        }
    }
    func features(_ extra: [String: MLMultiArray]) throws -> MLDictionaryFeatureProvider {
        var d: [String: Any] = ["place": place, "placeT": placeT, "cos": cos, "sin": sin, "mask": mask]
        for (k, v) in extra { d[k] = v }
        return try MLDictionaryFeatureProvider(dictionary: d)
    }
}

struct DecodedWindow {
    let rawText: String
    let language: String?
    let text: String
    let tokens: Int
    let hitTokenLimit: Bool
    let headerCorrected: Bool
    let rejectedHeaderToken: Int?
    /// What happened to this window's glossary decode; nil when none was tried.
    var glossary: SpeechGlossaryOutcome? = nil
}

/// Wall time of every Core ML call, by part, for the self-test.
struct CallTimes { var byPart: [String: [Double]] = [:]; mutating func add(_ part: String, _ seconds: Double) { byPart[part, default: []].append(seconds) } }

private final class Engine {
    static let parts: [(name: String, file: String, function: String?)] = [
        ("encoder", "encoder.mlmodelc", nil), ("decoder-a.main", "decoder-ane-a.mlmodelc", "main"), ("decoder-a.step", "decoder-ane-a.mlmodelc", "step"),
        ("decoder-b.main", "decoder-ane-b.mlmodelc", "main"), ("decoder-b.tail", "decoder-ane-b.mlmodelc", "tail"), ("decoder-b.step", "decoder-ane-b.mlmodelc", "step")]
    let mel: Mel, vocab: Vocab, prefix: [Int], suffix: [Int], eos: Set<Int>
    /// The prompt prefix used for decoding: `prefix`, or `prefix` with a glossary in its system message.
    private(set) var decodePrefix: [Int]
    private(set) var glossaryTerms: [String] = []
    let encoder: MLModel, aMain: MLModel, aStep: MLModel, bMain: MLModel, bTail: MLModel, bStep: MLModel
    let prefill: RowInputs, step: RowInputs, encMel: MLMultiArray, encMask: MLMultiArray, tailSel: MLMultiArray, stepSel: MLMultiArray
    var loadSeconds: [String: Double] = [:]
    var times: CallTimes? = nil

    init(dir: URL, computeUnits: MLComputeUnits) throws {
        mel = try Mel(melBin: dir.appendingPathComponent("mel.bin"))
        vocab = try Vocab(dir: dir)
        guard let meta = try JSONSerialization.jsonObject(with: Data(contentsOf: dir.appendingPathComponent("speakey.json"))) as? [String: Any],
              let prefix = meta["prefix"] as? [Int], let suffix = meta["suffix"] as? [Int], let eos = meta["eos"] as? [Int] else { throw SpeechFailure("Invalid speakey.json") }
        self.prefix = prefix; self.suffix = suffix; self.eos = Set(eos); decodePrefix = prefix
        var models: [MLModel] = [], loads: [String: Double] = [:]
        for part in Engine.parts {
            try throwIfStopped()
            let configuration = MLModelConfiguration(); configuration.computeUnits = computeUnits
            if let function = part.function { configuration.functionName = function }
            let started = nowSeconds()
            models.append(try MLModel(contentsOf: dir.appendingPathComponent(part.file), configuration: configuration))
            loads[part.name] = nowSeconds() - started
        }
        loadSeconds = loads
        (encoder, aMain, aStep, bMain, bTail, bStep) = (models[0], models[1], models[2], models[3], models[4], models[5])
        prefill = try RowInputs(rows: prefillRows); step = try RowInputs(rows: 1)
        encMel = try MLMultiArray(shape: [1, 128, NSNumber(value: windowFrames)], dataType: .float16)
        encMask = try array([1, 1, 1, windowTokens])
        tailSel = try array([1, prefillRows, tailRows]); stepSel = try array([1, 1, 1]); fill(stepSel, 1)
    }

    private func call(_ part: String, _ model: MLModel, _ input: MLFeatureProvider, state: MLState? = nil) throws -> MLFeatureProvider {
        try throwIfStopped()
        let started = nowSeconds()
        let result = try state.map { try model.prediction(from: input, using: $0) } ?? model.prediction(from: input)
        times?.add(part, nowSeconds() - started)
        return result
    }

    /// Encoder in 800-frame windows; per-token fp16 rows (A x 2048).
    func encode(_ feats: [Float], frames t: Int) throws -> [Float16] {
        var out: [Float16] = [], w = 0
        while w * windowFrames < t {
            let f = min(windowFrames, t - w * windowFrames), k = speechAudioTokens(melFrames: f)
            fill(encMel)
            write(encMel) { p, st in for m in 0..<128 { for i in 0..<f { p[m * st[1] + i * st[2]] = Float16(feats[m * t + w * windowFrames + i]) } } }
            fill(encMask); write(encMask) { p, st in for i in k..<windowTokens { p[i * st[3]] = -10000 } }
            let audio = try output(call("encoder", encoder, MLDictionaryFeatureProvider(dictionary: ["mel": encMel, "mask": encMask])), "audio")
            let get = reader(audio)
            for i in 0..<k { for c in 0..<hidden { out.append(Float16(get([0, i, c]))) } }
            w += 1
        }
        return out
    }

    /// The best token of each vocabulary quarter at column t of (1, 4, 1, T) vals/idx.
    func candidates(_ r: MLFeatureProvider, column t: Int) throws -> [SpeechHeaderRule.Candidate] {
        let vals = reader(try output(r, "vals")), idx = reader(try output(r, "idx"))
        return (0..<4).map { SpeechHeaderRule.Candidate(id: Int(idx([0, $0, 0, t])) + $0 * partSize, value: vals([0, $0, 0, t])) }
    }

    /// Prefill of the prompt; returns the decoder states and the first generated token.
    func prefillPrompt(_ prompt: SpeechPrompt, audio: [Float16]) throws -> (MLState, MLState, [SpeechHeaderRule.Candidate]) {
        let stateA = aMain.makeState(), stateB = bMain.makeState()
        var at = 0, first: [SpeechHeaderRule.Candidate] = []
        while at < prompt.ids.count {
            let real = min(prefillRows, prompt.ids.count - at)
            prefill.set(at: at, real: real)
            fill(prefill.embeds)
            write(prefill.embeds) { p, st in
                for j in 0..<real {
                    let id = prompt.ids[at + j], row = p + j * st[1]
                    if id >= 0 { vocab.row(id, into: row) } else { let ai = at + j - prompt.audioStart; for k in 0..<hidden { row[k] = audio[ai * hidden + k] } }
                }
            }
            let h = try output(call("decoder-a.main", aMain, prefill.features(["embeds": prefill.embeds]), state: stateA), "hidden_out")
            if at + real == prompt.ids.count {
                fill(tailSel); write(tailSel) { p, st in p[(real - 1) * st[1]] = 1 }
                first = try candidates(call("decoder-b.tail", bTail, prefill.features(["hidden": h, "sel": tailSel]), state: stateB), column: 0)
            } else {
                _ = try call("decoder-b.main", bMain, prefill.features(["hidden": h]), state: stateB)
            }
            at += real
        }
        return (stateA, stateB, first)
    }

    func stepCandidates(token: Int, position: Int, stateA: MLState, stateB: MLState) throws -> [SpeechHeaderRule.Candidate] {
        step.set(at: position, real: 1)
        write(step.embeds) { p, _ in vocab.row(token, into: p) }
        let h = try output(call("decoder-a.step", aStep, step.features(["embeds": step.embeds]), state: stateA), "hidden_out")
        return try candidates(call("decoder-b.step", bStep, step.features(["hidden": h, "sel": stepSel]), state: stateB), column: 0)
    }

    /// Puts the highest-ranked glossary terms that fit the budget into the system message of every later window.
    func useGlossary(_ terms: [String]) throws -> (used: Int, tokens: Int) {
        guard !terms.isEmpty else { return (0, 0) }
        let budget = SpeechGlossary.budget(prefix: prefix.count, suffix: suffix.count)
        let fit = SpeechGlossary.fit(terms, budget: budget, encode: SpeechTokenizer(pieces: vocab.pieces).encode)
        decodePrefix = try SpeechGlossary.prefix(prefix, glossary: fit.ids); glossaryTerms = Array(terms.prefix(fit.used))
        return (fit.used, fit.ids.count)
    }

    /// One greedy decode of a prefilled prompt, advanced a token at a time.
    private struct Decoding: SpeechDecoding {
        let engine: Engine, rows: Int, limit: Int, stateA: MLState, stateB: MLState
        var choice: (token: Int, corrected: Bool), generated: [Int] = [], hitLimit = false, corrected = false, rejected: Int? = nil
        mutating func advance() throws -> Bool {
            guard !engine.eos.contains(choice.token), !hitLimit else { return false }
            generated.append(choice.token)
            if generated.count >= limit { hitLimit = true; return false }
            let next = try engine.stepCandidates(token: choice.token, position: rows + generated.count - 1, stateA: stateA, stateB: stateB)
            choice = SpeechHeaderRule.next(generated: generated, candidates: next)
            if choice.corrected { corrected = true; rejected = SpeechHeaderRule.best(next) }
            return true
        }
    }
    private func start(_ prefix: [Int], audio: [Float16], limit: Int) throws -> Decoding {
        let prompt = SpeechPrompt(prefix: prefix, audioTokens: audio.count / hidden, suffix: suffix)
        guard prompt.fits(tokenLimit: limit) else { throw SpeechFailure("A window is too long for the decoder cache") }
        let (stateA, stateB, first) = try prefillPrompt(prompt, audio: audio)
        return Decoding(engine: self, rows: prompt.ids.count, limit: limit, stateA: stateA, stateB: stateB, choice: SpeechHeaderRule.next(generated: [], candidates: first))
    }
    private func window(_ d: Decoding) -> DecodedWindow {
        let raw = vocab.decode(d.generated), split = SpeechHeaderRule.split(raw)
        return DecodedWindow(rawText: raw, language: split.language, text: split.text, tokens: d.generated.count, hitTokenLimit: d.hitLimit, headerCorrected: d.corrected, rejectedHeaderToken: d.rejected)
    }

    /// Without a glossary: one greedy decode, as always. With one, `SpeechGlossary.decode` decides per window whether
    /// the glossary decode is tried and whether its result is kept; otherwise the plain decode simply continues.
    func transcribe(_ pcm: ArraySlice<Float>, limit: Int) throws -> DecodedWindow {
        let (feats, t) = mel.features(pcm)
        guard t > 0 else { return DecodedWindow(rawText: "", language: nil, text: "", tokens: 0, hitTokenLimit: false, headerCorrected: false, rejectedHeaderToken: nil) }
        let audio = try encode(feats, frames: t)
        let (decoding, outcome) = try SpeechGlossary.decode(plain: start(prefix, audio: audio, limit: limit), glossary: decodePrefix != prefix,
                                                            biased: { try start(decodePrefix, audio: audio, limit: limit) }, text: { window($0).text }, terms: glossaryTerms)
        var result = window(decoding); result.glossary = outcome
        return result
    }
}

// MARK: files

private func saveJSON(_ object: Any, to file: URL) throws {
    let data = try JSONSerialization.data(withJSONObject: object, options: [.sortedKeys, .withoutEscapingSlashes])
    let temporary = file.deletingLastPathComponent().appendingPathComponent(file.lastPathComponent + ".partial")
    pendingFiles.withLock { $0.append(temporary.path) }
    defer { pendingFiles.withLock { $0.removeAll { $0 == temporary.path } } }
    guard FileManager.default.createFile(atPath: temporary.path, contents: data, attributes: [.posixPermissions: 0o600]) else { throw SpeechFailure("Cannot write \(file.lastPathComponent)") }
    let handle = try FileHandle(forWritingTo: temporary); try handle.synchronize(); try handle.close()
    guard rename(temporary.path, file.path) == 0 else { unlink(temporary.path); throw SpeechFailure("Cannot publish \(file.lastPathComponent)") }
}
private func scoped(_ relative: String, root: URL) throws -> URL {
    let file = root.appendingPathComponent(relative).resolvingSymlinksInPath()
    guard file.path.hasPrefix(root.path + "/"), (try file.resourceValues(forKeys: [.isRegularFileKey])).isRegularFile == true else {
        throw SpeechFailure("ASR audio must be a regular file inside this analysis run")
    }
    return file
}
private func clock(_ ms: Double) -> String {
    let s = Int(ms / 1000); return String(format: "%02d:%02d:%02d", s / 3600, s / 60 % 60, s % 60)
}

// MARK: commands

private func arg(_ name: String) -> String? {
    let a = CommandLine.arguments
    guard let i = a.firstIndex(of: name), i + 1 < a.count else { return nil }
    return a[i + 1]
}

private func transcribe(requestFile: URL) throws {
    guard (try requestFile.resourceValues(forKeys: [.fileSizeKey])).fileSize ?? 0 <= 16 * 1024 * 1024 else { throw SpeechFailure("ASR request is too large") }
    let request = try JSONDecoder().decode(SpeechRequest.self, from: Data(contentsOf: requestFile)).validated()
    let root = URL(fileURLWithPath: request.runDirectory).resolvingSymlinksInPath()
    let model = URL(fileURLWithPath: request.modelPath).resolvingSymlinksInPath()
    guard (try? model.resourceValues(forKeys: [.isDirectoryKey]))?.isDirectory == true else { throw SpeechFailure("Install the local speech model before analysis") }
    let files = try request.audio.map { try scoped($0.path, root: root) }
    let wall0 = nowSeconds(), cpu0 = cpuSeconds()
    let engine = try Engine(dir: model, computeUnits: .cpuAndNeuralEngine)
    let terms = SpeechGlossary.sanitized(request.glossary ?? [])
    let glossary = try engine.useGlossary(terms)
    let loaded = nowSeconds()
    var segments: [[String: Any]] = [], raw: [[String: Any]] = [], uncertainties = [
        "Speaker diarization has not been run; audio source is not a person's identity.",
        "Local timestamps span the sound in a pause-based window (at most 16 seconds), not word or sentence alignment.",
        "Speech at a window boundary may be incomplete; verify against the original recording.",
        "Recognition is limited to Chinese and English; speech in other languages is not transcribed faithfully."]
    if glossary.used > 0 {
        uncertainties.append("English speech was transcribed with \(glossary.used) glossary term(s) from the meeting's context pack; its spelling may lean toward them.")
    }
    if glossary.used < terms.count { uncertainties.append("\(terms.count - glossary.used) lower-ranked glossary term(s) did not fit the speech model's prompt and were not used.") }
    var stats: [String: Int] = ["windows": 0, "silentWindows": 0, "emptyWindows": 0, "implausibleWindows": 0, "tokenLimitHits": 0, "headerCorrections": 0, "failedWindows": 0, "reviewSegments": 0]
    var implausibleLines: [String] = []
    var audioSeconds = 0.0, completed = 0, consecutiveFailures = 0, lastProgress = 0.0, chunksRead = 0
    let progressFile = root.appendingPathComponent("asr-progress.json")
    func decode(_ window: SpeechWindow) throws {
        try throwIfStopped()
        let chunk = request.audio[window.chunkIndex]
        stats["windows", default: 0] += 1
        var record: [String: Any] = ["chunk": chunk.path, "source": chunk.source, "startFrame": window.startFrame,
                                     "endChunk": request.audio[window.endChunkIndex].path, "endFrame": window.endFrame,
                                     "startMs": round3(window.startMs), "endMs": round3(window.endMs),
                                     "speechStartMs": round3(window.speechStartMs), "speechEndMs": round3(window.speechEndMs), "audibleMs": window.audibleMs, "tokenLimit": window.tokenLimit]
        if window.samples.allSatisfy({ $0 == 0 }) {
            stats["silentWindows", default: 0] += 1; record["exactDigitalSilence"] = true; raw.append(record); completed += 1; return
        }
        let started = nowSeconds()
        do {
            let result = try engine.transcribe(window.samples.map { Float($0) / 32768 }[...], limit: window.tokenLimit)
            consecutiveFailures = 0
            record.merge(["rawText": result.rawText, "language": result.language ?? NSNull(), "tokens": result.tokens, "hitTokenLimit": result.hitTokenLimit,
                          "headerCorrected": result.headerCorrected, "rejectedHeaderToken": result.rejectedHeaderToken ?? NSNull(),
                          "elapsedSeconds": round3(nowSeconds() - started)]) { $1 }
            if let outcome = result.glossary?.rawValue { record["glossary"] = outcome; stats["glossary" + outcome.capitalized, default: 0] += 1 }
            if result.hitTokenLimit {
                stats["tokenLimitHits", default: 0] += 1
                uncertainties.append("ASR reached its token limit for \(chunk.path) at \(clock(window.startMs)); transcription may be truncated.")
            }
            if result.headerCorrected { stats["headerCorrections", default: 0] += 1 }
            if result.text.isEmpty { stats["emptyWindows", default: 0] += 1 }
            else {
                let implausible = speechImplausible(text: result.text, speechMs: window.speechEndMs - window.speechStartMs, audibleMs: window.audibleMs)
                if implausible {
                    stats["implausibleWindows", default: 0] += 1; record["implausibleSpeechRate"] = true
                    implausibleLines.append("\(chunk.source) \(clock(window.speechStartMs))")
                }
                let reason = speechReviewReason(hitTokenLimit: result.hitTokenLimit, headerCorrected: result.headerCorrected, implausible: implausible, language: result.language, text: result.text)
                if reason != nil { stats["reviewSegments", default: 0] += 1 }
                segments.append(speechLine(index: segments.count, source: chunk.source, window: window, text: result.text, language: result.language,
                                           model: request.model, revision: request.revision, audioPath: chunk.path,
                                           glossary: result.glossary, reviewReason: reason))
            }
        } catch is SpeechStopped { throw SpeechStopped() }
        catch {
            consecutiveFailures += 1; stats["failedWindows", default: 0] += 1
            record["error"] = String(String(describing: error).prefix(500))
            uncertainties.append("Speech recognition failed for \(chunk.source) audio \(clock(window.startMs))-\(clock(window.endMs)); review the original recording.")
            if consecutiveFailures >= 3 { throw SpeechFailure("Speech recognition failed on three consecutive windows: \(error)") }
        }
        raw.append(record); completed += 1
        if nowSeconds() - lastProgress >= 1 {
            lastProgress = nowSeconds()
            try saveJSON(["currentAudioChunk": chunksRead, "totalAudioChunks": request.audio.count, "completedWindows": completed, "segments": segments], to: progressFile)
        }
    }
    // One planner per source: its windows may span that source's consecutive chunks.
    var planners: [String: SpeechWindowPlanner] = [:]
    for (index, chunk) in request.audio.enumerated() {
        try throwIfStopped()
        let samples = try speechReadWave(Data(contentsOf: files[index]))
        guard samples.count <= 31 * Speech.sampleRate, abs((chunk.endMs - chunk.startMs) - Double(samples.count) / 16) <= 1 else {
            throw SpeechFailure("ASR chunk length does not match its session timeline")
        }
        audioSeconds += Double(samples.count) / Double(Speech.sampleRate); chunksRead = index + 1
        for window in planners[chunk.source, default: SpeechWindowPlanner()].append(index: index, chunk: chunk, samples: samples) { try decode(window) }
    }
    for source in planners.keys.sorted() {
        for window in planners[source, default: SpeechWindowPlanner()].finish() { try decode(window) }
    }
    try throwIfStopped()
    if !implausibleLines.isEmpty {
        uncertainties.append("\(implausibleLines.count) transcript line(s) are marked for review because their text is too long for the short sound it came from, as happens on noise: \(implausibleLines.joined(separator: ", ")).")
    }
    if let failed = stats["glossaryFailed"] { uncertainties.append("The glossary decode failed on \(failed) English window(s); those windows use the decode without the glossary.") }
    let wall = nowSeconds() - wall0, cpu = cpuSeconds() - cpu0
    var engineInfo: [String: Any] = ["helper": "local-speech", "computeUnits": "cpuAndNeuralEngine", "loadSeconds": round3(loaded - wall0),
                                     "wallSeconds": round3(wall), "cpuSeconds": round3(cpu), "audioSeconds": round3(audioSeconds)]
    if !terms.isEmpty { engineInfo["glossary"] = ["terms": terms.count, "used": glossary.used, "tokens": glossary.tokens, "form": "comma-separated"] }
    try saveJSON(["currentAudioChunk": request.audio.count, "totalAudioChunks": request.audio.count, "completedWindows": completed, "segments": segments], to: progressFile)
    try saveJSON(["model": request.model, "revision": request.revision ?? NSNull(), "provider": request.provider, "chunks": raw, "engine": engineInfo, "stats": stats],
                 to: root.appendingPathComponent("asr-raw.json"))
    try saveJSON(["segments": segments, "uncertainties": uncertainties, "model": request.model, "revision": request.revision ?? NSNull(), "engine": engineInfo, "stats": stats],
                 to: root.appendingPathComponent("local-transcript.json"))
    print("{\"ok\":true,\"segments\":\(segments.count)}")
}

/// Verdict thresholds, from the self-test on a MacBook Air M4 (macOS 27.0, warm cache). Neural Engine: a decoder
/// step (both halves) took 31-34 ms with process CPU / wall 0.08-0.11. The same build forced onto the CPU
/// (`--compute-units cpu-only`) took 53 ms per step with CPU / wall 1.79. Step time alone cannot tell them apart
/// on a fast CPU; the CPU ratio can. Both must pass.
private let maxNeuralEngineStepMs = 45.0, maxNeuralEngineCPURatio = 0.5

private func median(_ values: [Double]) -> Double { let s = values.sorted(); return s.isEmpty ? 0 : s.count % 2 == 1 ? s[s.count / 2] : (s[s.count / 2 - 1] + s[s.count / 2]) / 2 }

private func selftest(model: URL, computeUnits: MLComputeUnits, unitsLabel: String, steps: Int) throws {
    let wall0 = nowSeconds()
    let engine = try Engine(dir: model, computeUnits: computeUnits)
    // Built-in input: 4 s of a quiet two-tone signal with a deterministic pseudo-random floor.
    var seed: UInt32 = 12345
    let pcm: [Float] = (0..<4 * Speech.sampleRate).map { i in
        seed = seed &* 1_103_515_245 &+ 12345
        let t = Double(i) / Double(Speech.sampleRate)
        return Float(0.05 * sin(2 * .pi * 220 * t) + 0.03 * sin(2 * .pi * 330 * t)) + Float(Int(seed >> 16) % 200 - 100) / 100_000
    }
    engine.times = CallTimes()
    let (feats, t) = engine.mel.features(pcm[...])
    for _ in 0..<3 { _ = try engine.encode(feats, frames: t) }
    let audio = try engine.encode(feats, frames: t)
    let prompt = SpeechPrompt(prefix: engine.prefix, audioTokens: audio.count / hidden, suffix: engine.suffix)
    let (stateA, stateB, first) = try engine.prefillPrompt(prompt, audio: audio)
    // Steps run a fixed count, ignoring end-of-text, so every run measures the same work.
    var token = SpeechHeaderRule.best(first)
    let stepWall0 = nowSeconds(), stepCPU0 = cpuSeconds()
    for i in 0..<steps {
        let next = try engine.stepCandidates(token: token, position: prompt.ids.count + i, stateA: stateA, stateB: stateB)
        token = SpeechHeaderRule.best(next)
        if Speech.cacheRows <= prompt.ids.count + i + 1 { break }
    }
    let stepWall = nowSeconds() - stepWall0, stepCPU = cpuSeconds() - stepCPU0
    let times = engine.times?.byPart ?? [:]
    let stepA = times["decoder-a.step"] ?? [], stepB = times["decoder-b.step"] ?? []
    let stepMs = median(zip(stepA, stepB).map { ($0 + $1) * 1000 }), ratio = stepWall > 0 ? stepCPU / stepWall : 0
    let neuralEngine = computeUnits == .cpuAndNeuralEngine && stepMs <= maxNeuralEngineStepMs && ratio <= maxNeuralEngineCPURatio
    let parts: [[String: Any]] = Engine.parts.map { part in
        let calls = times[part.name] ?? []
        return ["name": part.name, "loadMs": round3((engine.loadSeconds[part.name] ?? 0) * 1000), "calls": calls.count,
                "medianCallMs": round3(median(calls) * 1000), "maxCallMs": round3((calls.max() ?? 0) * 1000)]
    }
    let info = ProcessInfo.processInfo
    let result: [String: Any] = ["schemaVersion": 1, "verdict": neuralEngine ? "neural-engine" : "cpu-fallback", "computeUnits": unitsLabel,
        "parts": parts, "decoderStep": ["steps": stepA.count, "medianMs": round3(stepMs), "processCPUToWall": round3(ratio)],
        "thresholds": ["maxStepMs": maxNeuralEngineStepMs, "maxProcessCPUToWall": maxNeuralEngineCPURatio],
        "totalSeconds": round3(nowSeconds() - wall0), "osVersion": info.operatingSystemVersionString,
        "machine": { var size = 0; sysctlbyname("hw.model", nil, &size, nil, 0); var value = [CChar](repeating: 0, count: max(size, 1)); sysctlbyname("hw.model", &value, &size, nil, 0); return String(cString: value) }()]
    let data = try JSONSerialization.data(withJSONObject: result, options: [.sortedKeys, .withoutEscapingSlashes])
    FileHandle.standardOutput.write(data + Data("\n".utf8))
}

@main private struct Main {
    static func main() {
        let signals = watchStopSignals(), parent = watchParent()
        defer { parent?.cancel(); signals.forEach { $0.cancel() } }
        let args = CommandLine.arguments
        do {
            switch args.count > 1 ? args[1] : "" {
            case "selftest":
                guard let model = arg("--model") else { throw SpeechFailure("selftest needs --model DIR") }
                // cpu-only exists to measure the fallback the verdict must detect; the app never asks for it.
                let units = arg("--compute-units") ?? "cpu-and-neural-engine"
                guard ["cpu-and-neural-engine", "cpu-only"].contains(units) else { throw SpeechFailure("Unknown compute units") }
                try selftest(model: URL(fileURLWithPath: model).resolvingSymlinksInPath(), computeUnits: units == "cpu-only" ? .cpuOnly : .cpuAndNeuralEngine,
                             unitsLabel: units, steps: min(200, max(4, Int(arg("--steps") ?? "") ?? 32)))
            case "transcribe":
                guard let request = arg("--request") else { throw SpeechFailure("transcribe needs --request FILE") }
                try transcribe(requestFile: URL(fileURLWithPath: request))
            default: throw SpeechFailure("Usage: local-speech selftest --model DIR | transcribe --request FILE")
            }
        } catch is SpeechStopped {
            removePendingFiles(); FileHandle.standardError.write(Data("Stopped.\n".utf8)); exit(143)
        } catch {
            removePendingFiles(); FileHandle.standardError.write(Data("\(error)\n".utf8)); exit(1)
        }
    }
}
