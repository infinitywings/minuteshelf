import Foundation

// Pure rules of the local speech helper, checked without the model.
@main struct LocalSpeechCoreTests {
    static var checks = 0
    static func check(_ condition: @autoclosure () throws -> Bool, _ message: String) throws {
        guard try condition() else { throw SpeechFailure("FAILED: \(message)") }
        checks += 1
    }
    static func rejects(_ message: String, _ action: () throws -> Void) throws {
        do { try action() } catch { checks += 1; return }
        throw SpeechFailure("FAILED: expected rejection: \(message)")
    }
    /// Same synthetic signal as the Python reference: round(a * sin(2 pi (220 + 30 i) t / 16000)) per piece.
    static func signal(_ pieces: [(Double, Double)]) -> [Int16] {
        var out: [Int16] = []
        for (i, piece) in pieces.enumerated() {
            let count = Int(piece.0 * 16000), frequency = 220.0 + 30.0 * Double(i)
            for t in 0..<count { out.append(Int16((piece.1 * sin(2 * Double.pi * frequency * Double(t) / 16000)).rounded())) }
        }
        return out
    }
    static func starts(_ windows: [Range<Int>]) -> [Int] { windows.map(\.lowerBound) + [windows.last?.upperBound ?? 0] }
    static func partitions(_ windows: [Range<Int>], _ count: Int) -> Bool {
        windows.first?.lowerBound == 0 && windows.last?.upperBound == count && zip(windows, windows.dropFirst()).allSatisfy { $0.upperBound == $1.lowerBound }
    }

    /// Speech-like audio: a 220 Hz tone whose loudness moves at a syllable rate (4 Hz) without ever falling to a pause.
    /// Each dip lowers it to amplitude 400 for 0.1 s: quieter than any syllable, still louder than the pause threshold.
    static func speech(_ seconds: Double, dips: [Double] = []) -> [Int16] {
        (0..<Int((seconds * 16000).rounded())).map { i in
            let t = Double(i) / 16000
            let level = dips.contains { t >= $0 && t < $0 + 0.1 } ? 400 : 3000 * (0.6 + 0.4 * sin(2 * Double.pi * 4 * t))
            return Int16((level * sin(2 * Double.pi * 220 * t)).rounded())
        }
    }
    static func pause(_ seconds: Double) -> [Int16] { [Int16](repeating: 0, count: Int((seconds * 16000).rounded())) }
    static func microphone(_ index: Int, startMs: Double, frames: Int) -> SpeechChunk {
        SpeechChunk(path: "audio/microphone-\(index).wav", source: "microphone", startMs: startMs, endMs: startMs + Double(frames) / 16, timeline: nil)
    }
    /// Cuts `stream` into the media step's 30 s chunks from `startMs`, as AnalysisMedia does, and plans them in order.
    static func plan(_ stream: [Int16], startMs: Double) -> [SpeechWindow] {
        var planner = SpeechWindowPlanner(), windows: [SpeechWindow] = [], offset = 0, index = 0
        while offset < stream.count {
            let count = min(30 * 16000, stream.count - offset)
            windows += planner.append(index: index, chunk: microphone(index, startMs: startMs + Double(offset) / 16, frames: count), samples: Array(stream[offset..<offset + count]))
            offset += count; index += 1
        }
        return windows + planner.finish()
    }

    static func crossChunkWindows() throws {
        let startMs = 144.625
        var stream: [Int16] = [], spoken: [(Double, Double)] = [], dips: [(Double, Double)] = []
        func say(_ seconds: Double, dipsAt: [Double] = []) {
            let at = Double(stream.count) / 16000
            spoken.append((at, at + seconds)); dips += dipsAt.map { (at + $0, at + $0 + 0.1) }
            stream += speech(seconds, dips: dipsAt)
        }
        func silence(_ seconds: Double) { stream += pause(seconds) }
        /// Boundaries between windows, in seconds from the stream start.
        func cuts(_ windows: [SpeechWindow]) -> [Double] { windows.dropFirst().map { ($0.startMs - startMs) / 1000 } }
        func inside(_ at: Double, _ spans: [(Double, Double)]) -> Bool { spans.contains { at > $0.0 + 0.001 && at < $0.1 - 0.001 } }
        func wellFormed(_ windows: [SpeechWindow], _ what: String) throws {
            try check(windows.flatMap(\.samples) == stream, "\(what): windows keep every sample once, in order")
            try check(windows.allSatisfy { $0.samples.count <= 16 * 16000 }, "\(what): no window exceeds 16 s")
            try check(windows.first?.startMs == startMs && abs((windows.last?.endMs ?? 0) - (startMs + Double(stream.count) / 16)) < 0.001, "\(what): windows cover the recording")
            try check(zip(windows, windows.dropFirst()).allSatisfy { abs($0.endMs - $1.startMs) < 0.001 } && windows.allSatisfy { abs($0.endMs - $0.startMs - Double($0.samples.count) / 16) < 0.001 },
                      "\(what): window times stay on the meeting clock")
            try check(windows.allSatisfy { abs($0.startMs - startMs - Double($0.chunkIndex * 480000 + $0.startFrame) / 16) < 0.001 && abs($0.endMs - startMs - Double($0.endChunkIndex * 480000 + $0.endFrame) / 16) < 0.001 },
                      "\(what): windows locate their first and last sample in the chunks")
        }

        // A sentence runs across the 30 s chunk join; pauses fall elsewhere. The join is not a pause, so no window ends there.
        say(5); silence(0.6); say(5.4); silence(0.6); say(5.4); silence(0.6); say(5.8); silence(0.6)
        say(13); silence(0.6); say(6.4); silence(0.6); say(7.4); silence(0.6); say(7.4)
        try check(stream.count == 60 * 16000, "pause fixture is two chunks long")
        let paused = plan(stream, startMs: startMs)
        try wellFormed(paused, "pauses")
        try check(!cuts(paused).contains { inside($0, spoken) }, "windows end only in pauses, never at the chunk join inside speech: cuts \(cuts(paused))")

        // Speech without a pause for 34 s, across the join: the 16 s cap cuts at the quietest moments near it, not at the join.
        stream = []; spoken = []; dips = []
        say(9.4); silence(0.6); say(9.4); silence(0.6); say(34, dipsAt: [13, 26]); silence(0.6); say(5.4)
        try check(stream.count == 60 * 16000, "cap fixture is two chunks long")
        let capped = plan(stream, startMs: startMs)
        try wellFormed(capped, "cap")
        try check(cuts(capped).allSatisfy { cut in !inside(cut, spoken) || dips.contains { cut >= $0.0 && cut < $0.1 } }, "long speech is cut only at its quietest moments: cuts \(cuts(capped))")
        try check(dips.allSatisfy { d in cuts(capped).contains { $0 >= d.0 && $0 < d.1 } }, "both quiet moments are used: cuts \(cuts(capped))")

        // A real gap in the recording ends a stream: no window spans it, and each side keeps its own clock.
        var gapped = SpeechWindowPlanner(), aSpeech = speech(10), bSpeech = speech(10)
        let a = microphone(0, startMs: 1000, frames: aSpeech.count), b = microphone(1, startMs: 16000, frames: bSpeech.count)
        let across = gapped.append(index: 0, chunk: a, samples: aSpeech) + gapped.append(index: 1, chunk: b, samples: bSpeech) + gapped.finish()
        try check(across.map(\.startMs) == [1000, 16000] && across.map(\.endMs) == [11000, 26000] && across.map(\.chunkIndex) == [0, 1], "a recording gap splits windows and keeps both clocks")
        // The media step starts a new chunk after a gap above 2 ms; within that tolerance the chunks continue each other.
        for (gap, expected) in [(1.0, 1), (3.0, 2)] {
            var planner = SpeechWindowPlanner()
            aSpeech = speech(6); bSpeech = speech(6)
            let first = microphone(0, startMs: 0, frames: aSpeech.count), second = microphone(1, startMs: 6000 + gap, frames: bSpeech.count)
            let windows = planner.append(index: 0, chunk: first, samples: aSpeech) + planner.append(index: 1, chunk: second, samples: bSpeech) + planner.finish()
            try check(windows.count == expected, "a \(gap) ms gap gives \(expected) window(s)")
        }

        // Continuity follows the mapped clock, not the nominal duration. The media step joins spans up to 2 ms apart into one
        // chunk, so three joins can move a chunk's last sample 3.8 ms from start + samples / 16 kHz.
        func drifting(_ index: Int, startMs: Double, step: Double) -> SpeechChunk {
            SpeechChunk(path: "audio/microphone-\(index).wav", source: "microphone", startMs: startMs, endMs: startMs + 6000,
                        timeline: (0..<3).map { SpeechTimeMap(derivedStartFrame: $0 * 32000, frames: 32000, sessionStartMs: startMs + Double($0) * (2000 + step)) })
        }
        for (step, nextStartMs, expected, what) in [(1.9, 6003.8, 1, "continuous audio after a late-drifting chunk stays one stream"),
                                                    (-1.9, 6000.5, 2, "a 4.3 ms gap after an early-drifting chunk ends the stream")] {
            var planner = SpeechWindowPlanner()
            aSpeech = speech(6); bSpeech = speech(6)
            let first = drifting(0, startMs: 0, step: step), second = microphone(1, startMs: nextStartMs, frames: bSpeech.count)
            let windows = planner.append(index: 0, chunk: first, samples: aSpeech) + planner.append(index: 1, chunk: second, samples: bSpeech) + planner.finish()
            try check(windows.count == expected, "\(what): \(windows.count) window(s)")
            if expected == 2 { try check(abs(windows[0].endMs - 5996.2) < 0.001, "the stream ends at the chunk's last mapped sample, not its nominal end: \(windows[0].endMs)") }
        }
        let late = drifting(0, startMs: 0, step: 1.9)
        try check(abs(late.sessionMs(frame: 96000) - 6003.8) < 0.001, "the end of a late-drifting chunk keeps its mapped time instead of the nominal 6000 ms")
    }

    /// A line's time is the sound inside its pause window, not the window: leading and trailing audio below the
    /// pause threshold is trimmed, so lines from two sources sort in spoken order.
    static func speechTimes() throws {
        let startMs = 40_000.0
        // Microphone: quiet from 40 s, speech 58.0-60.7 s, quiet, speech 64.0-66.0 s (Fable's line spoken at 58.0-60.7 s
        // was timed 49.92-65.91 s). The noise floor is below the threshold but not digital silence.
        let floor = signal([(1, 120)])
        func quiet(_ seconds: Double) -> [Int16] { (0..<Int((seconds * 16000).rounded())).map { floor[$0 % floor.count] } }
        let mic = quiet(18) + speech(2.7) + quiet(3.3) + speech(2) + quiet(4)
        let micWindows = plan(mic, startMs: startMs)
        try check(micWindows.flatMap(\.samples) == mic, "trimming does not change which audio is decoded")
        let spoken = [(58_000.0, 60_700.0), (64_000.0, 66_000.0)]
        for (from, to) in spoken {
            guard let window = micWindows.first(where: { $0.startMs <= from && $0.endMs >= to }) else { throw SpeechFailure("FAILED: no window holds \(from)") }
            try check(window.startMs < from - 1000, "the window starts well before the speech (\(window.startMs))")
            try check(abs(window.speechStartMs - from) <= 20 && abs(window.speechEndMs - to) <= 20,
                      "the line is timed to its speech \(from)-\(to): \(window.speechStartMs)-\(window.speechEndMs)")
        }
        // System audio spoken at 54.6-57.1 s, in a window that opens after the microphone's (53.5 s), sorts before the
        // microphone line spoken at 58.0 s.
        let system = speech(13) + quiet(1.6) + speech(2.5) + quiet(2.9)
        var planner = SpeechWindowPlanner()
        let chunk = SpeechChunk(path: "audio/system-0.wav", source: "system", startMs: startMs, endMs: startMs + Double(system.count) / 16, timeline: nil)
        let systemWindows = planner.append(index: 0, chunk: chunk, samples: system) + planner.finish()
        let line = systemWindows.first { $0.startMs <= 54_600 && $0.endMs >= 57_100 }
        try check(line.map { abs($0.speechStartMs - 54_600) <= 20 && abs($0.speechEndMs - 57_100) <= 20 } == true, "system speech is timed 54.6-57.1 s")
        let micLine = micWindows.first { $0.startMs <= 58_000 && $0.endMs >= 60_700 }!
        try check(line!.speechStartMs < micLine.speechStartMs && line!.startMs > micLine.startMs, "sorted by speech, the system line comes first; by window it would not")
        // A window with no sound above the threshold keeps its window bounds.
        let hush = plan(quiet(6), startMs: 0)
        try check(hush.allSatisfy { $0.speechStartMs == $0.startMs && $0.speechEndMs == $0.endMs }, "a window without audible sound keeps its bounds")
    }

    /// The rate rule only marks a line, and only when the sound it is judged by is trustworthy.
    static func speechRates() throws {
        func marks(_ text: String, _ ms: Double, audible: Double? = nil) -> Bool { speechImplausible(text: text, speechMs: ms, audibleMs: audible ?? ms) }
        func words(_ n: Int) -> String { Array(repeating: "word", count: n).joined(separator: " ") }
        func characters(_ n: Int) -> String { String(repeating: "好", count: n) }
        let sentence = "Hello there, Sam. Which kind of soup would you like? I like the tomato.", chinese = "今天下午三点我们在会议室讨论下个季度的计划"
        try check(marks(sentence, 840) && marks(chinese, 840), "a full sentence on an 840 ms noise burst is marked")
        for text in ["Yes.", "Okay, thanks.", "No, I don't.", "好的", "好的，没问题。", "OK 好的"] {
            try check(!marks(text, 400), "\(text) is not marked on a short sound")
        }
        for text in [sentence, chinese] {
            try check(!marks(text, 20) && !marks(text, 320), "a span of a few blocks says nothing about the text")
            try check(marks(text, 840, audible: 160) && marks(text, 900, audible: 300), "a burst that is mostly quiet inside its span is still marked (the real case: 160 of 840 ms audible)")
        }
        for seconds in [1, 2, 5, 16] {
            try check(!marks(words(6 * seconds), Double(seconds) * 1000), "very fast English (6 words/s) is not marked over \(seconds) s")
            try check(!marks(characters(8 * seconds), Double(seconds) * 1000), "fast Mandarin (8 characters/s) is not marked over \(seconds) s")
            try check(marks(words(12 * seconds), Double(seconds) * 1000) && marks(characters(16 * seconds), Double(seconds) * 1000), "twice the fastest speech is marked over \(seconds) s")
        }
        try check(!marks("我们用 PyTorch 训练这个 model", 1000) && marks(words(6) + characters(8), 1000), "a mixed line needs the time of its words and its characters")
        try check(!marks("It's state-of-the-art, isn't it?", 400), "joined words count once")
        try check(!marks("...", 400), "text without words is not a rate")

        // The same rule on planned audio: quiet speech stays below the pause threshold except where stated.
        func quiet(_ seconds: Double) -> [Int16] { signal([(seconds, 300)]) }
        func marked(_ audio: [Int16]) throws -> Bool {
            let windows = plan(audio, startMs: 0)
            try check(windows.count == 1, "the fixture is one window")
            return marks(sentence, windows[0].speechEndMs - windows[0].speechStartMs, audible: windows[0].audibleMs)
        }
        let loud = [Int16](repeating: 3000, count: 320)
        try check(try !marked(quiet(2.4) + loud + quiet(0.9)), "one click over quiet speech does not mark its line")
        try check(try marked(quiet(1.4) + loud + quiet(0.38) + loud + quiet(0.38) + loud + quiet(0.9)), "peaks that span 0.8 s mark a 14-word line: the line is kept, only flagged")
        try check(try marked(quiet(0.5735) + speech(0.12) + quiet(0.68) + speech(0.04) + quiet(0.9)), "the real burst pattern (loud start, quiet middle, loud end over 840 ms) marks a 14-word line")
        try check(try !marked(quiet(3.4)), "quiet speech without any audible block does not mark its line")
        try check(try marked(quiet(0.5735) + speech(0.84) + quiet(0.9)), "an 840 ms burst marks a 14-word line")
    }

    static func reviewReasons() throws {
        func reason(limit: Bool = false, implausible: Bool = false, language: String? = "English") -> String? {
            speechReviewReason(hitTokenLimit: limit, headerCorrected: false, implausible: implausible, language: language, text: "Some text.")
        }
        try check(reason() == nil, "a sound line needs no review")
        try check(reason(implausible: true)?.contains("too long for the short sound") == true, "an implausible line says why it is doubtful")
        let both = reason(limit: true, implausible: true) ?? ""
        try check(both.contains("too long for the short sound") && both.contains("length limit") && both.components(separatedBy: "Check the original audio.").count == 2, "a second reason does not hide the first")
    }

    /// The helper's transcript line: speech times, and `glossaryApplied` only when a kept glossary decode wrote the text.
    static func transcriptLines() throws {
        let window = SpeechWindow(chunkIndex: 0, startFrame: 0, endChunkIndex: 0, endFrame: 16000, startMs: 1000, endMs: 2000,
                                  speechStartMs: 1200.0004, speechEndMs: 1800, audibleMs: 600, tokenLimit: 24, samples: [])
        func line(_ outcome: SpeechGlossaryOutcome?, review: String? = nil) -> [String: Any] {
            speechLine(index: 7, source: "system", window: window, text: "SINDy fits the model.", language: "English", model: "m", revision: nil,
                       audioPath: "audio/system-000000.wav", glossary: outcome, reviewReason: review)
        }
        let kept = line(.kept)
        try check(kept["glossaryApplied"] as? Bool == true, "a line from a kept glossary decode is marked glossaryApplied")
        for outcome in [nil, SpeechGlossaryOutcome.rejected, .failed] {
            try check(line(outcome)["glossaryApplied"] == nil, "a line from the plain decode (\(outcome?.rawValue ?? "no glossary")) is not marked")
        }
        try check(kept["id"] as? String == "asr_000007" && kept["source"] as? String == "system" && kept["text"] as? String == "SINDy fits the model."
                  && kept["startMs"] as? Double == 1200 && kept["endMs"] as? Double == 1800 && kept["timing"] as? String == "pause-window"
                  && kept["audioPath"] as? String == "audio/system-000000.wav" && kept["speaker"] is NSNull && kept["modelRevision"] is NSNull,
                  "a line carries its id, source, text, speech times and audio")
        try check(kept["reviewRequired"] == nil && line(nil, review: "Check it.")["reviewReason"] as? String == "Check it."
                  && line(nil, review: "Check it.")["reviewRequired"] as? Bool == true, "a review reason marks the line")
    }

    /// A decode that produces `tokens` then ends, as the engine's does: it fails at token index `failAt`, and stops at `limit`.
    struct Scripted: SpeechDecoding {
        let tokens: [Int]; var limit = 100; var failAt: Int? = nil; var error: Error = SpeechFailure("synthetic Core ML failure")
        var generated: [Int] = [], hitLimit = false
        mutating func advance() throws -> Bool {
            guard generated.count < tokens.count, !hitLimit else { return false }
            if generated.count == failAt { throw error }
            generated.append(tokens[generated.count])
            if generated.count >= limit { hitLimit = true; return false }
            return true
        }
    }
    /// The production decision between the plain decode and the glossary decode, on scripted decoders.
    static func twoDecoders(terms: [String]) throws {
        let english = [SpeechHeaderRule.languageToken, SpeechHeaderRule.english, SpeechHeaderRule.asrText]
        let chinese = [SpeechHeaderRule.languageToken, SpeechHeaderRule.chinese, SpeechHeaderRule.asrText]
        let words: [Int: String] = [1: "plain", 2: "words", 3: "with", 4: "PyTorch"]
        func text(_ d: Scripted) -> String { d.generated.compactMap { words[$0] }.joined(separator: " ") }
        var started = 0
        func run(plain: Scripted, biased: Scripted, glossary: Bool = true) throws -> (decoding: Scripted, outcome: SpeechGlossaryOutcome?) {
            started = 0
            return try SpeechGlossary.decode(plain: plain, glossary: glossary, biased: { started += 1; return biased }, text: text, terms: terms)
        }
        let plain = Scripted(tokens: english + [1, 2])

        var result = try run(plain: plain, biased: Scripted(tokens: english + [3, 4]))
        try check(result.outcome == .kept && result.decoding.generated == english + [3, 4], "English speech keeps a complete glossary decode")
        result = try run(plain: Scripted(tokens: chinese + [1, 2]), biased: Scripted(tokens: english + [3, 4]))
        try check(result.outcome == nil && started == 0 && result.decoding.generated == chinese + [1, 2], "Chinese speech never starts the glossary decode")
        result = try run(plain: plain, biased: Scripted(tokens: english + [3, 4]), glossary: false)
        try check(result.outcome == nil && started == 0 && result.decoding.generated == english + [1, 2], "without a glossary only the plain decode runs")
        result = try run(plain: plain, biased: Scripted(tokens: english))
        try check(result.outcome == .rejected && result.decoding.generated == english + [1, 2], "an empty glossary decode leaves the whole plain decode")
        result = try run(plain: plain, biased: Scripted(tokens: english + [3, 4, 3, 4], limit: 5))
        try check(result.outcome == .rejected && result.decoding.generated == english + [1, 2], "a glossary decode cut by its token limit leaves the plain decode")
        result = try run(plain: plain, biased: Scripted(tokens: english + [3, 4], failAt: 4))
        try check(result.outcome == .failed && result.decoding.generated == english + [1, 2], "a failing glossary decode leaves the whole plain decode")
        result = try run(plain: plain, biased: Scripted(tokens: english + [3, 4], failAt: 0))
        try check(result.outcome == .failed && result.decoding.generated == english + [1, 2], "a glossary decode that fails at once leaves the plain decode")
        var failedToStart = false
        let none = try SpeechGlossary.decode(plain: plain, glossary: true, biased: { () throws -> Scripted in failedToStart = true; throw SpeechFailure("no prefill") }, text: text, terms: terms)
        try check(failedToStart && none.outcome == .failed && none.decoding.generated == english + [1, 2], "a glossary prompt that cannot be prefilled leaves the plain decode")
        try rejects("a stop request inside the glossary decode ends the window") {
            _ = try run(plain: plain, biased: Scripted(tokens: english + [3, 4], failAt: 3, error: SpeechStopped()))
        }
        try rejects("a failing plain decode fails the window") { _ = try run(plain: Scripted(tokens: english + [1, 2], failAt: 3), biased: Scripted(tokens: english)) }
    }

    static func main() {
        do { try run(); print("LocalSpeechCoreTests: \(checks) checks passed") }
        catch { FileHandle.standardError.write(Data("\(error)\n".utf8)); exit(1) }
    }

    static func run() throws {
        // Token limit: ceil(8 x seconds) + 16.
        try check(speechTokenLimit(samples: 16000) == 24, "1 s allows 24 tokens")
        try check(speechTokenLimit(samples: 16 * 16000) == 144, "16 s allows 144 tokens")
        try check(speechTokenLimit(samples: 8001) == 21, "a partial second rounds up")
        try check(speechTokenLimit(samples: 0) == 16, "the floor is 16 tokens")

        // Encoder rows per mel frames.
        try check(speechAudioTokens(melFrames: 800) == 104, "a full 8 s window gives 104 rows")
        try check(speechAudioTokens(melFrames: 100) == 13, "a full 100-frame chunk gives 13 rows")
        try check(speechAudioTokens(melFrames: 99) == 13 && speechAudioTokens(melFrames: 1) == 1 && speechAudioTokens(melFrames: 8) == 1 && speechAudioTokens(melFrames: 9) == 2, "a partial chunk gives ceil(n / 8)")

        // Pause windows match tools/local-asr.py pause_windows without the cap and the benchmark span rule with it.
        // Expected cuts were produced by the Python reference functions on the identical signal.
        let short = signal([(3, 3000), (1, 50), (5, 3000), (0.3, 0), (2, 3000), (0.6, 100), (4, 2000)])
        try check(short.count == 254400, "short fixture length")
        try check(starts(speechPauseWindows(short, capSeconds: nil)) == [0, 56000, 185600, 254400], "pause rule matches local-asr.py")
        try check(starts(speechPauseWindows(short)) == [0, 56000, 185600, 254400], "the cap changes nothing below 16 s")
        let long = signal([(12, 3000), (0.1, 400), (9, 3000), (0.5, 10), (1, 3000), (12, 4000), (0.45, 0), (9, 3000)])
        try check(long.count == 704800, "long fixture length")
        try check(starts(speechPauseWindows(long, capSeconds: nil)) == [0, 341600, 557120, 704800], "uncapped long fixture matches local-asr.py")
        let capped = speechPauseWindows(long)
        try check(starts(capped) == [0, 192000, 341600, 557120, 704800], "the 16 s cap cuts at the quietest point 8-16 s after the previous cut")
        try check(capped.allSatisfy { $0.count <= 16 * 16000 } && partitions(capped, long.count), "capped windows are at most 16 s and partition the audio")
        let loud = [Int16](repeating: 2000, count: 60 * 16000), loudWindows = speechPauseWindows(loud)
        try check(loudWindows.allSatisfy { $0.count <= 16 * 16000 && $0.count >= 8 * 16000 } && partitions(loudWindows, loud.count), "speech without pauses is cut every 8-16 s, losing nothing")
        let quiet = [Int16](repeating: 0, count: 30 * 16000)
        try check(starts(speechPauseWindows(quiet)) == [0, 240000, 480000], "silence splits at the middle of the quiet run")
        try check(speechPauseWindows([]).isEmpty && starts(speechPauseWindows([Int16](repeating: 9, count: 100))) == [0, 100], "tiny inputs stay whole")

        // Prompt assembly and cache capacity.
        let prompt = SpeechPrompt(prefix: [1, 2, 3], audioTokens: 4, suffix: [7, 8])
        try check(prompt.ids == [1, 2, 3, -1, -1, -1, -1, 7, 8] && prompt.audioStart == 3 && prompt.audioCount == 4, "prompt places audio rows between prefix and suffix")
        let longest = SpeechPrompt(prefix: [Int](repeating: 0, count: 9), audioTokens: speechAudioTokens(melFrames: 16 * 100), suffix: [Int](repeating: 0, count: 6))
        try check(longest.fits(tokenLimit: speechTokenLimit(samples: 16 * 16000)), "a 16 s window and its token limit fit the 512-row cache")
        try check(!SpeechPrompt(prefix: [], audioTokens: 500, suffix: []).fits(tokenLimit: 13), "an oversized prompt is refused")

        // Language header rule: Chinese, English or None only.
        typealias C = SpeechHeaderRule.Candidate
        let portuguese = 42188, word = 5000
        try check(SpeechHeaderRule.next(generated: [], candidates: [C(id: word, value: 1), C(id: SpeechHeaderRule.languageToken, value: 9)]) == (SpeechHeaderRule.languageToken, false), "the first token is the model's choice")
        try check(SpeechHeaderRule.next(generated: [SpeechHeaderRule.languageToken], candidates: [C(id: SpeechHeaderRule.english, value: 3), C(id: SpeechHeaderRule.chinese, value: 5)]) == (SpeechHeaderRule.chinese, false), "an allowed language is kept")
        try check(SpeechHeaderRule.next(generated: [SpeechHeaderRule.languageToken], candidates: [C(id: portuguese, value: 9), C(id: SpeechHeaderRule.english, value: 4), C(id: SpeechHeaderRule.none, value: 2)]) == (SpeechHeaderRule.english, true), "another language becomes the best visible allowed one")
        try check(SpeechHeaderRule.next(generated: [SpeechHeaderRule.languageToken], candidates: [C(id: portuguese, value: 9), C(id: word, value: 4)]) == (SpeechHeaderRule.chinese, true), "with no allowed language visible the header becomes Chinese")
        try check(SpeechHeaderRule.next(generated: [SpeechHeaderRule.languageToken, SpeechHeaderRule.chinese], candidates: [C(id: portuguese, value: 9)]) == (portuguese, false), "text tokens after the header are never constrained")
        try check(SpeechHeaderRule.split("language Chinese<asr_text>你好 world ") == ("Chinese", "你好 world"), "header and text are separated")
        try check(SpeechHeaderRule.split("language None<asr_text>") == ("None", ""), "no-speech header has no text")
        try check(SpeechHeaderRule.split(" plain ") == (nil, "plain"), "output without a header keeps its text")

        // Review reasons.
        try check(speechReviewReason(hitTokenLimit: false, headerCorrected: false, implausible: false, language: "Chinese", text: "好") == nil, "normal text needs no review")
        try check(speechReviewReason(hitTokenLimit: true, headerCorrected: false, implausible: false, language: "English", text: "yeah yeah")?.contains("length limit") == true, "token-limit hits are flagged")
        try check(speechReviewReason(hitTokenLimit: false, headerCorrected: true, implausible: false, language: "English", text: "x")?.contains("other than Chinese or English") == true, "header corrections are flagged")
        try check(speechReviewReason(hitTokenLimit: false, headerCorrected: false, implausible: false, language: "None", text: "words") != nil, "text with a no-speech header is flagged")
        try check(speechReviewReason(hitTokenLimit: false, headerCorrected: false, implausible: false, language: "None", text: "") == nil, "silence needs no review")

        // Session clock: the chunk's time map wins, and times stay inside the chunk.
        let mapped = SpeechChunk(path: "a.wav", source: "system", startMs: 1000, endMs: 21000.5,
                                 timeline: [SpeechTimeMap(derivedStartFrame: 0, frames: 160000, sessionStartMs: 1000), SpeechTimeMap(derivedStartFrame: 160000, frames: 160008, sessionStartMs: 11000.5)])
        try check(mapped.sessionMs(frame: 16000) == 2000, "frames map from the first entry")
        try check(mapped.sessionMs(frame: 160000) == 11000.5 && mapped.sessionMs(frame: 176000) == 12000.5, "a later entry carries its own offset")
        try check(mapped.sessionMs(frame: 10_000_000) == 21001, "times never pass the chunk's last mapped sample (11000.5 ms + 160008 frames)")
        let plain = SpeechChunk(path: "a.wav", source: "microphone", startMs: 5000, endMs: 35000, timeline: nil)
        var single = SpeechWindowPlanner()
        let windows = single.append(index: 2, chunk: plain, samples: quiet) + single.finish()
        try check(windows.map(\.startMs) == [5000, 20000] && windows.map(\.endMs) == [20000, 35000] && windows.allSatisfy { $0.chunkIndex == 2 && $0.tokenLimit == 136 }, "windows carry session times and token limits")

        try crossChunkWindows()
        try speechTimes()
        try transcriptLines()
        try speechRates(); try reviewReasons()

        // WAVE reading.
        func wave(rate: Int, channels: Int, samples: [Int16], extra: Bool) -> Data {
            var data = Data()
            func u32(_ v: Int) { withUnsafeBytes(of: UInt32(v).littleEndian) { data.append(contentsOf: $0) } }
            func u16(_ v: Int) { withUnsafeBytes(of: UInt16(v).littleEndian) { data.append(contentsOf: $0) } }
            data.append(contentsOf: Array("RIFF".utf8)); u32(0); data.append(contentsOf: Array("WAVE".utf8))
            data.append(contentsOf: Array("fmt ".utf8)); u32(16); u16(1); u16(channels); u32(rate); u32(rate * channels * 2); u16(channels * 2); u16(16)
            if extra { data.append(contentsOf: Array("LIST".utf8)); u32(3); data.append(contentsOf: [1, 2, 3, 0]) }
            data.append(contentsOf: Array("data".utf8)); u32(samples.count * 2)
            for s in samples { withUnsafeBytes(of: s.littleEndian) { data.append(contentsOf: $0) } }
            return data
        }
        try check(try speechReadWave(wave(rate: 16000, channels: 1, samples: [0, -32768, 32767, 5], extra: true)) == [0, -32768, 32767, 5], "PCM samples are read past other chunks")
        try rejects("a 48 kHz file") { _ = try speechReadWave(wave(rate: 48000, channels: 1, samples: [1], extra: false)) }
        try rejects("a stereo file") { _ = try speechReadWave(wave(rate: 16000, channels: 2, samples: [1, 2], extra: false)) }
        try rejects("not a wave file") { _ = try speechReadWave(Data("hello world!".utf8)) }

        // Glossary: the encoder against the reference tokenizer, then sanitizing, budget and prompt layout.
        func bytes(_ hex: String) -> [UInt8] { stride(from: 0, to: hex.count, by: 2).map { UInt8(hex.dropFirst($0).prefix(2), radix: 16)! } }
        let fixture = try JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: "test/local-speech-bpe.json"))) as! [String: Any]
        let tokenizer = SpeechTokenizer(pieces: Dictionary(uniqueKeysWithValues: (fixture["pieces"] as! [String: String]).map { (Int($0.key)!, bytes($0.value)) }))
        for item in fixture["cases"] as! [[String: Any]] {
            let text = item["text"] as! String, ids = item["ids"] as! [Int]
            try check(tokenizer.encode(text) == ids, "\(text.debugDescription) encodes as the reference tokenizer does: \(tokenizer.encode(text)) vs \(ids)")
        }
        let tiny = SpeechTokenizer(pieces: [0: [97], 1: [98], 2: [99], 10: [98, 99], 11: [97, 98]])
        try check(tiny.encode("abc") == [0, 10], "the pair whose piece has the lowest id merges first")
        try check(tiny.encode("") == [], "empty text has no tokens")

        try check(SpeechGlossary.sanitized(["  PyTorch ", "PyTorch", "", "two\nlines", "tab\there", "bell\u{7}", String(repeating: "x", count: 49), String(repeating: "长", count: 48), "张伟"])
                  == ["PyTorch", String(repeating: "长", count: 48), "张伟"], "terms are trimmed, one line, 1 to 48 characters, without control characters, once")
        try check(SpeechGlossary.sanitized((0..<250).map { "term \($0)" }).count == 200, "at most 200 terms are kept")
        let prefix = [151644, 8948, 198, 151645, 198, 151644, 872, 198, 151669], suffix = [151670, 151645, 198, 151644, 77091, 198]
        let budget = SpeechGlossary.budget(prefix: prefix.count, suffix: suffix.count)
        try check(budget == 145, "a 16 s window leaves 145 rows for the glossary")
        let full = try SpeechGlossary.prefix(prefix, glossary: [Int](repeating: 5, count: budget))
        let withGlossary = SpeechPrompt(prefix: full, audioTokens: speechAudioTokens(melFrames: 1600), suffix: suffix + [11528, 6364, 151704])
        try check(withGlossary.fits(tokenLimit: speechTokenLimit(samples: 16 * 16000) - 3), "a 16 s window with a full glossary fits the cache; the fixed header counts against the token limit")
        try check(!SpeechPrompt(prefix: full + [5], audioTokens: 208, suffix: suffix + [11528, 6364, 151704]).fits(tokenLimit: 141), "one glossary token more would not fit")
        let bytesEncode: (String) -> [Int] = { Array($0.utf8).map(Int.init) }
        try check(SpeechGlossary.fit(["aa", "bbb", "c"], budget: 7, encode: bytesEncode) == (2, bytesEncode("aa, bbb")), "the highest-ranked terms that fit are used, joined by a comma")
        try check(SpeechGlossary.fit(["aa", String(repeating: "b", count: 20), "c"], budget: 7, encode: bytesEncode).used == 1, "terms after one that does not fit are dropped")
        try check(SpeechGlossary.fit(["toolong"], budget: 3, encode: bytesEncode) == (0, []) && SpeechGlossary.fit([], budget: 3, encode: bytesEncode) == (0, []), "no fitting term gives no glossary")
        try check(try SpeechGlossary.prefix(prefix, glossary: []) == prefix, "without a glossary the prompt is unchanged")
        try check(try SpeechGlossary.prefix(prefix, glossary: [7, 8]) == [151644, 8948, 198, 7, 8, 151645, 198, 151644, 872, 198, 151669], "the glossary sits inside the system message")
        try rejects("a prompt without a system message") { _ = try SpeechGlossary.prefix([151644, 872, 198], glossary: [7]) }
        let english = [SpeechHeaderRule.languageToken, SpeechHeaderRule.english], chinese = [SpeechHeaderRule.languageToken, SpeechHeaderRule.chinese]
        try check(SpeechGlossary.tries(plainHeader: english) && !SpeechGlossary.tries(plainHeader: chinese) && !SpeechGlossary.tries(plainHeader: [SpeechHeaderRule.languageToken, SpeechHeaderRule.none]),
                  "the glossary is tried only where the model hears English without it")
        let terms = ["PyTorch", "LoRA", "A*", "Kubernetes"]
        try check(SpeechGlossary.keeps(generated: english + [151704, 5], text: "selected by LoRA and PyTorch.", hitLimit: false, terms: terms), "an English decode that uses the terms is kept")
        try check(!SpeechGlossary.keeps(generated: chinese + [151704, 5], text: "公式", hitLimit: false, terms: terms), "a decode that switched language is not kept")
        try check(!SpeechGlossary.keeps(generated: [SpeechHeaderRule.languageToken, SpeechHeaderRule.none, 151704], text: "", hitLimit: false, terms: terms), "a decode that hears no speech is not kept")
        try check(SpeechGlossary.recites("PyTorch, LoRA, a*, and more", terms: terms) && SpeechGlossary.recites("Kubernetes、PyTorch、LoRA。", terms: terms), "three glossary terms in a row are a recital")
        try check(!SpeechGlossary.recites("PyTorch, LoRA, and Kubernetes", terms: terms) && !SpeechGlossary.recites("PyTorch and LoRA and Kubernetes", terms: terms), "terms inside speech are not a recital")
        try check(!SpeechGlossary.keeps(generated: english + [151704, 5], text: "PyTorch, LoRA, Kubernetes, A*", hitLimit: false, terms: terms), "a recital is not kept")
        try check(!SpeechGlossary.keeps(generated: english + [151704], text: "", hitLimit: false, terms: terms), "an English header, the marker and no text is not kept")
        try check(!SpeechGlossary.keeps(generated: english + [5, 6], text: "words", hitLimit: false, terms: terms), "a decode without the text marker is not kept")
        try check(!SpeechGlossary.keeps(generated: english + [151704, 5, 6], text: "cut off", hitLimit: true, terms: terms), "a decode that reached its token limit is not kept")
        try twoDecoders(terms: terms)

        // Request validation.
        func request(_ provider: String, path: String = "media/x/audio/system-000000.wav", attempt: String? = "0f-1") throws -> SpeechRequest {
            let json = ["provider": provider, "model": "m", "modelPath": "/m", "runDirectory": "/r", "attemptID": attempt as Any,
                        "audio": [["path": path, "source": "system", "startMs": 0, "endMs": 1000]]] as [String: Any]
            return try JSONDecoder().decode(SpeechRequest.self, from: JSONSerialization.data(withJSONObject: json)).validated()
        }
        try check(try request("local-qwen-ane").audio.count == 1, "a valid request is accepted")
        try rejects("another provider") { _ = try request("local-qwen") }
        try rejects("path traversal") { _ = try request("local-qwen-ane", path: "../raw/a.wav") }
        try rejects("absolute path") { _ = try request("local-qwen-ane", path: "/etc/passwd") }
        try rejects("bad attempt id") { _ = try request("local-qwen-ane", attempt: "../x") }
    }
}
