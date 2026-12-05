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
        try check(speechReviewReason(hitTokenLimit: false, headerCorrected: false, language: "Chinese", text: "好") == nil, "normal text needs no review")
        try check(speechReviewReason(hitTokenLimit: true, headerCorrected: false, language: "English", text: "yeah yeah")?.contains("length limit") == true, "token-limit hits are flagged")
        try check(speechReviewReason(hitTokenLimit: false, headerCorrected: true, language: "English", text: "x")?.contains("other than Chinese or English") == true, "header corrections are flagged")
        try check(speechReviewReason(hitTokenLimit: false, headerCorrected: false, language: "None", text: "words") != nil, "text with a no-speech header is flagged")
        try check(speechReviewReason(hitTokenLimit: false, headerCorrected: false, language: "None", text: "") == nil, "silence needs no review")

        // Session clock: the chunk's time map wins, and times stay inside the chunk.
        let mapped = SpeechChunk(path: "a.wav", source: "system", startMs: 1000, endMs: 21000.5,
                                 timeline: [SpeechTimeMap(derivedStartFrame: 0, frames: 160000, sessionStartMs: 1000), SpeechTimeMap(derivedStartFrame: 160000, frames: 160008, sessionStartMs: 11000.5)])
        try check(mapped.sessionMs(frame: 16000) == 2000, "frames map from the first entry")
        try check(mapped.sessionMs(frame: 160000) == 11000.5 && mapped.sessionMs(frame: 176000) == 12000.5, "a later entry carries its own offset")
        try check(mapped.sessionMs(frame: 10_000_000) == 21000.5, "times never pass the chunk end")
        let plain = SpeechChunk(path: "a.wav", source: "microphone", startMs: 5000, endMs: 35000, timeline: nil)
        let windows = speechWindows(chunk: plain, index: 2, samples: quiet)
        try check(windows.map(\.startMs) == [5000, 20000] && windows.map(\.endMs) == [20000, 35000] && windows.allSatisfy { $0.chunkIndex == 2 && $0.tokenLimit == 136 }, "windows carry session times and token limits")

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
