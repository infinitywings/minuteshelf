import Foundation
import AppKit
import WebKit

// Default checks do not open NSApplication. --settings-ui uses an isolated
// Settings window, temporary preferences, and a fake local status service;
// neither mode reads user archives/credentials or requests permissions/network.
@main struct MeetingArchiveShellTests {
    static var checks = 0
    static func check(_ condition: @autoclosure () -> Bool, _ message: String) throws {
        guard condition() else { throw NSError(domain: "MeetingArchiveShellTests", code: 1, userInfo: [NSLocalizedDescriptionKey: message]) }
        checks += 1
    }
    @MainActor static func main() async throws {
        if CommandLine.arguments.contains("--settings-ui") {
            do { try await settingsLifecycle() }
            catch { fputs("Settings lifecycle regression: \(error.localizedDescription)\n", stderr); exit(1) }
            return
        }
        try check(DistributionSigning.summary("adhoc").contains("ad hoc signed") && DistributionSigning.accessAfterUpdate("adhoc").contains("renewed consent"), "An ad hoc build must say that updates need new consent")
        for kind in ["local-identity", "developer-id"] {
            let text = DistributionSigning.summary(kind) + DistributionSigning.accessAfterUpdate(kind)
            try check(!text.contains("ad hoc") && text.lowercased().contains("access is kept across updates"), "A \(kind) build keeps access and must not be called ad hoc signed")
        }
        try check(ArchiveMeetingTitle.normalized("  测试 meeting  ") == "测试 meeting", "Unicode names must be preserved and trimmed")
        try check(ArchiveMeetingTitle.normalized("Cafe\u{301}") == "Café", "Names must normalize to NFC")
        try check(ArchiveMeetingTitle.normalized("Family 👨‍👩‍👧‍👦") == "Family 👨‍👩‍👧‍👦", "Valid Unicode joiners must not be mistaken for forbidden control characters")
        for invalid in ["", " \n ", "line\nline", "a\tb", "bad\u{0}name", String(repeating: "x", count: 301)] {
            try check(ArchiveMeetingTitle.normalized(invalid) == nil, "Invalid title was accepted")
        }
        try check(ArchiveMeetingTitle.normalized(String(repeating: "会", count: 300)) != nil, "300 code points should be supported")
        try check(ArchiveMeetingTitle.normalized(String(repeating: "👨‍👩‍👧‍👦", count: 44)) == nil, "Title limit must match backend code points, not grapheme clusters")

        func row(_ status: String, blocked: Bool = false) -> ArchiveMeetingRow {
            ArchiveMeetingRow(id: "synthetic", title: "Meeting", createdAt: "", status: status, projectId: nil, notesPreview: "", mutationBlocked: blocked)
        }
        for status in ["starting", "recording", "paused", "finalizing", "processing", "queued"] {
            try check(!row(status).canChange, "Active or busy status \(status) must not be changed")
        }
        for status in ["recorded", "partial", "failed", "ready"] {
            try check(row(status).canChange, "Inactive meeting \(status) should support rename and delete")
        }
        try check(!row("recorded", blocked: true).canChange, "Backend busy state must override saved capture status")

        var value: [String: Any] = ["version": 1, "view": "home", "projects": [], "meetings": [
            ["id": "first", "title": "First meeting", "status": "recorded"],
            ["id": "second", "title": "Second meeting", "status": "recorded", "mutationBlocked": true]
        ]]
        let oldSnapshot = ArchiveShellSnapshot(value)
        try check(oldSnapshot?.deletedMeetings.isEmpty == true, "Older snapshots without trash must remain compatible")
        try check(oldSnapshot?.meetings.first?.canChange == true, "Saved meeting must remain actionable")
        try check(oldSnapshot?.meetings.last?.canChange == false, "Snapshot must propagate processing locks")
        value["deletedMeetings"] = [["id": "deleted", "title": "Restorable meeting"], ["title": "Invalid missing ID"]]
        let deleted = ArchiveShellSnapshot(value)?.deletedMeetings
        try check(deleted?.count == 1 && deleted?.first?.id == "deleted", "Recently Deleted must retain stable IDs and reject malformed rows")
        try check(deleted?.first?.title == "Restorable meeting", "Recently Deleted must display its own title")
        let childMeetings: [[String: Any]] = (0..<12).map { ["id": "note-\($0)", "title": "Note \($0)", "status": "recorded", "projectId": $0 == 11 ? "other" : "project"] }
        var treeValue: [String: Any] = ["version":1, "view":"meeting", "selectedMeetingId":"note-9", "selectedProjectId":"project",
            "projects":[["id":"project","name":"Research"],["id":"other","name":"Other project"]], "meetings":childMeetings]
        let tree = ArchiveShellSnapshot(treeValue)!
        let collapsed = ArchiveSidebarRow.build(tree, expanded: [])
        try check(!collapsed.contains(where: { $0.key.hasPrefix("project-note:") }), "Collapsed projects must hide their children")
        let expanded = ArchiveSidebarRow.build(tree, expanded: ["project"])
        try check(expanded.filter { $0.key.hasPrefix("project-note:project:") }.count == 11, "Project children must include notes beyond the Recent Meetings limit")
        try check(!expanded.contains(where: { $0.key == "project-note:project:note-11" }), "Notes from other projects must not leak into a folder")
        try check(ArchiveSidebarRow.selectedKey(tree, expanded: ["project"]) == "project-note:project:note-9", "Expanded projects must highlight the selected child")
        try check(Set(expanded.map(\.key)).count == expanded.count, "Project and recent rows need distinct stable keys")
        try check(expanded.first(where: { $0.key == "project-note:project:note-9" })?.meeting?.id == "note-9", "Child context menus must retain the meeting ID")
        var moved = childMeetings; moved[9]["projectId"] = "other"; moved[0]["title"] = "Renamed note"
        treeValue["meetings"] = moved
        let refreshed = ArchiveSidebarRow.build(ArchiveShellSnapshot(treeValue)!, expanded: ["project","other"])
        try check(!refreshed.contains(where: { $0.key == "project-note:project:note-9" }), "Reassignment must remove the old child row")
        try check(refreshed.contains(where: { $0.key == "project-note:other:note-9" }), "Reassignment must add the new child row")
        try check(refreshed.first(where: { $0.key == "project-note:project:note-0" })?.title == "Renamed note", "Polling must update child titles without changing stable IDs")
        try pictureLossNotifications()
        try audioLossNotifications()
        try recordingBarAppearance()
        try await quitWhileSaving()
        try await recordingWatchRunsUntilCancelled()
        try agentStartIsAnnounced()
        try staleRecorderSnapshot()
        try recordingCommandsIgnoreUnrelatedWork()
        try pendingRecordingCommands()
        try await recordingEndsOnItsOwn()
        print("MeetingArchiveShellTests: \(checks) checks passed (no UI, permissions, or user data opened).")
    }

    // Quitting stops only recordings that can still be stopped and waits,
    // visibly, for recordings that are already being saved.
    @MainActor static func quitWhileSaving() async throws {
        var active: [[String: Any]] = [["id": "live", "status": "recording"], ["id": "held", "status": "paused"],
            ["id": "saving", "status": "finalizing"]]
        var stopped: [String] = [], progress: [String] = [], polls = 0
        var clock = Date(timeIntervalSince1970: 0)
        let flow = RecordingQuitFlow(
            activeRecordings: {
                polls += 1
                // Each recording finishes saving one poll after it was stopped.
                if polls == 2 { active.removeAll { $0["id"] as? String == "saving" } }
                if polls == 3 { active.removeAll() }
                return active
            },
            stop: { id in
                // The recorder refuses a second stop for a recording it is saving.
                guard active.first(where: { $0["id"] as? String == id })?["status"] as? String != "finalizing" else {
                    throw NSError(domain: "Recorder", code: 1, userInfo: [NSLocalizedDescriptionKey: "Recording is finalizing"])
                }
                stopped.append(id)
                for index in active.indices where active[index]["id"] as? String == id { active[index]["status"] = "finalizing" }
            },
            showProgress: { progress.append($0) },
            sleep: { clock.addTimeInterval(0.5) },
            now: { clock },
            // The paused recording's save timed out and left media to recover.
            meeting: { id in ["id": id, "title": id == "held" ? "Held meeting" : "Other", "capture": ["state": id == "held" ? "needs-recovery" : "recorded"],
                              "interruptedTail": id == "held" ? ["microphone-000002.partial.wav"] : []] })
        try check(RecordingQuitFlow.needsConfirmation(active), "Recording and paused meetings need confirmation before quitting")
        try check(!RecordingQuitFlow.needsConfirmation([["id": "saving", "status": "finalizing"]]), "A recording being saved needs no stop confirmation")
        let unfinished = try await flow.run(active)
        try check(unfinished == ["Held meeting"], "Quit reports every stopped recording that needs recovery: \(unfinished)")
        try check(stopped == ["live", "held"], "Quit stops only recordings that are starting, recording or paused")
        try check(progress.last == "Saving the recording…", "Quit shows that it is waiting for the save")
        try check(active.isEmpty && polls == 3, "Quit waits until every recording is saved")

        active = [["id": "slow", "status": "finalizing"]]; stopped = []; progress = []
        let stuck = RecordingQuitFlow(activeRecordings: { active }, stop: { stopped.append($0) }, showProgress: { progress.append($0) },
                                      sleep: { clock.addTimeInterval(5) }, now: { clock })
        do { try await stuck.run(active); try check(false, "A save that never finishes must not quit") }
        catch { try check(error.localizedDescription.contains("still being saved"), "A slow save keeps the app open with an explanation") }
        try check(stopped.isEmpty && progress == ["Saving the recording…"], "A finalizing-only quit sends no stop and shows the saving state")
    }

    // The health watch has no quit state: it keeps polling, and so keeps
    // notifying, until the app terminates and cancels it.
    @MainActor static func recordingWatchRunsUntilCancelled() async throws {
        let notifier = FakeNotifier(), attention = RecordingAttention(notifier: notifier)
        var clock = Date(timeIntervalSince1970: 3_000_000), polls = 0
        let watch = Task {
            await RecordingWatch.run(attention: attention, active: {
                polls += 1
                // The picture goes missing at the third poll and stays missing.
                let missing = polls >= 3 ? Double(polls - 3) * 2 : nil
                var capture: [String: Any] = ["state": "recording", "audioSources": [:]]
                if let missing { capture["pictureMissingSeconds"] = missing }
                return [["id": "watched", "title": "Board meeting", "status": "recording", "capture": capture]]
            }, meeting: { _ in nil }, now: { clock }, sleep: {
                clock.addTimeInterval(2)
                if polls >= 12 { try await Task.sleep(nanoseconds: 60_000_000_000) } else { await Task.yield() }
            })
        }
        while polls < 12 { await Task.yield() }
        try check(notifier.posted.count == 1 && notifier.posted[0].identifier == "picture-watched",
                  "The watch keeps polling and notifies a loss that starts after earlier polls")
        watch.cancel(); await watch.value
        try check(polls == 12, "Cancelling the watch at termination ends it")
    }

    // A media queue that stops answering leaves the last audio snapshot in the
    // status. From 5 seconds nothing in it is confirmed: no notice may say a
    // source continues, and the stall has a notice of its own.
    @MainActor static func staleRecorderSnapshot() throws {
        func active(age: Double?, mic: String = "live") -> [String: Any] {
            var capture: [String: Any] = ["state": "recording",
                "audioSources": ["microphone": ["state": mic], "system": ["state": "live"]]]
            // The recorder counts a blocked media queue as missing picture.
            if let age { capture["mediaQueueAgeSeconds"] = age; if age > 2 { capture["pictureMissingSeconds"] = age } }
            return ["id": "stuck", "title": "Budget review", "status": "recording", "capture": capture]
        }
        let start = Date(timeIntervalSince1970: 4_000_000)
        let notifier = FakeNotifier(), attention = RecordingAttention(notifier: notifier)
        for second in stride(from: 0.0, through: 8.0, by: 2) { attention.observe(active: [active(age: second)], at: start.addingTimeInterval(second)) }
        try check(notifier.posted.isEmpty, "A media snapshot younger than 10 seconds does not notify yet")
        for second in stride(from: 10.0, through: 30.0, by: 2) { attention.observe(active: [active(age: second, mic: "stalled")], at: start.addingTimeInterval(second)) }
        try check(notifier.posted.count == 1, "A stalled recorder notifies once, not once per source: \(notifier.posted.map(\.title))")
        try check(notifier.posted.first?.identifier == "unconfirmed-stuck", "The stall has its own notice")
        try check(notifier.posted.first?.body.contains("MinuteShelf cannot confirm that the meeting “Budget review” is still being recorded.") == true,
                  "The notice says the recording cannot be confirmed")
        try check(!notifier.posted.contains { $0.body.contains("continue") }, "A stale snapshot never claims that anything continues")
        attention.observe(active: [active(age: 0.4)], at: start.addingTimeInterval(32))
        try check(notifier.posted.count == 2 && notifier.posted.last?.identifier == "unconfirmed-stuck"
                  && notifier.posted.last?.title == "Recording confirmed again", "A fresh snapshot ends the stall notice")
    }

    // A recording that ends without the operator stopping it is announced
    // with its reason; low free space is announced once, before the limit.
    @MainActor static func recordingEndsOnItsOwn() async throws {
        let start = Date(timeIntervalSince1970: 5_000_000)
        func recording(_ id: String, free: Double = 50_000_000_000) -> [String: Any] {
            ["id": id, "title": "Quarterly plan", "status": "recording",
             "capture": ["state": "recording", "freeBytes": free, "audioSources": ["microphone": ["state": "live"]]]]
        }
        let finals: [String: [String: Any]] = [
            "full": ["id": "full", "title": "Quarterly plan", "interruptedTail": [],
                     "capture": ["state": "partial", "endedBy": "recorder", "endDetail": "Less than 100 MB free; recording stopped to finalize existing media"]],
            "crashed": ["id": "crashed", "title": "Quarterly plan", "interruptedTail": ["video-000003.partial.mp4"],
                        "capture": ["state": "recording"]],
            "stopped": ["id": "stopped", "title": "Quarterly plan", "interruptedTail": [],
                        "capture": ["state": "recorded", "endedBy": "operator"]],
            "unsaved": ["id": "unsaved", "title": "Quarterly plan", "interruptedTail": ["video-000001.partial.mp4"],
                        "capture": ["state": "needs-recovery", "endedBy": "operator"]]]
        let notifier = FakeNotifier(), attention = RecordingAttention(notifier: notifier)
        var polls: [[[String: Any]]] = [
            [recording("full", free: 2_500_000_000), recording("crashed"), recording("stopped"), recording("unsaved")],
            [recording("full", free: 1_500_000_000), recording("crashed"), recording("stopped"), recording("unsaved")],
            [recording("full", free: 1_400_000_000), recording("crashed"), recording("stopped"), recording("unsaved")],
            [], []]
        var clock = start, read: [String] = []
        await RecordingWatch.run(attention: attention, active: { polls.isEmpty ? nil : polls.removeFirst() },
            meeting: { id in read.append(id); return finals[id] }, now: { clock }, sleep: {
                clock.addTimeInterval(2)
                if polls.isEmpty { withUnsafeCurrentTask { $0?.cancel() } }
            })
        let storage = notifier.posted.filter { $0.identifier == "storage-full" }
        try check(storage.count == 1 && storage[0].title == "Storage is running low" && storage[0].body.contains("1.5 GB"),
                  "Free space below 2 GB is announced once, with the amount: \(storage.map(\.body))")
        try check(read == ["crashed", "full", "stopped", "unsaved"], "Each ended recording is read once")
        let full = notifier.posted.first { $0.identifier == "ended-full" }
        try check(full?.title == "Recording stopped unexpectedly" && full?.body.contains("Less than 100 MB free") == true
                  && full?.body.contains("Quarterly plan") == true, "A recording ended by the recorder is announced with its reason")
        let crashed = notifier.posted.first { $0.identifier == "ended-crashed" }
        try check(crashed?.body.contains("without saving its final status") == true && crashed?.body.contains("recover") == true,
                  "A recorder that vanished is announced, with the recovery it needs")
        try check(!notifier.posted.contains { $0.identifier == "ended-stopped" }, "An operator's Stop is not announced as unexpected")
        let unsaved = notifier.posted.first { $0.identifier == "ended-unsaved" }
        try check(unsaved?.title == "Recording needs recovery" && unsaved?.body.contains("recover") == true,
                  "A Stop whose save did not finish says the recording needs recovery")
    }

    // A recording an agent started is announced once, when it records. The
    // operator's own start, and one found when the app opens, are not.
    @MainActor static func agentStartIsAnnounced() throws {
        func active(_ id: String, _ status: String = "recording", by agent: String? = nil) -> [String: Any] {
            ["id": id, "title": "Weekly sync", "status": status, "startedBy": agent ?? NSNull(), "capture": ["state": status, "audioSources": [:]]]
        }
        let start = Date(timeIntervalSince1970: 6_000_000), notifier = FakeNotifier(), attention = RecordingAttention(notifier: notifier)
        attention.observe(active: [active("found", by: "Claude Code")], at: start)
        attention.observe(active: [], at: start.addingTimeInterval(2))
        attention.observe(active: [active("own")], at: start.addingTimeInterval(4))
        attention.observe(active: [active("agent", "starting", by: "Codex")], at: start.addingTimeInterval(6))
        try check(notifier.posted.isEmpty, "Nothing is announced before an agent's recording runs: \(notifier.posted)")
        for second in [8.0, 10, 12] { attention.observe(active: [active("agent", second == 10 ? "paused" : "recording", by: "Codex")], at: start.addingTimeInterval(second)) }
        try check(notifier.posted.count == 1 && notifier.posted[0].identifier == "started-agent" && notifier.posted[0].body.hasPrefix("Recording started by Codex: Weekly sync."),
                  "An agent's start is announced once, with the agent and the meeting: \(notifier.posted)")
        attention.ended(["id": "agent", "title": "Weekly sync", "interruptedTail": [], "capture": ["state": "recorded", "endedBy": "agent"]])
        try check(notifier.posted.count == 1, "An agent's Stop is not announced as unexpected")
    }

    // Stop, Pause/Resume and the microphone depend only on the connection and
    // the recording's state: unrelated work in the page never disables them.
    @MainActor static func recordingCommandsIgnoreUnrelatedWork() throws {
        func snapshot(busy: Bool = false, connected: Bool = true, status: String = "recording") -> ArchiveShellSnapshot {
            ArchiveShellSnapshot(["version": 1, "view": "home", "projects": [], "meetings": [], "busy": busy, "connected": connected,
                "activeRecording": ["id": "live", "title": "Standup", "status": status, "micEnabled": true, "microphoneSelected": true]])!
        }
        try check(RecordingCommands.target(snapshot(busy: true))?.id == "live", "A busy page (a meeting load, rename or permission check) does not block recording commands")
        try check(RecordingCommands.target(snapshot(status: "paused"))?.id == "live", "A paused recording can be resumed or stopped")
        try check(RecordingCommands.target(snapshot(connected: false)) == nil, "Without the local service no recording command is offered")
        for status in ["starting", "finalizing"] {
            try check(RecordingCommands.target(snapshot(status: status)) == nil, "A recording that is \(status) offers no command")
        }
    }

    // A recording command the page is still sending is shown, and not sent
    // twice; a recording message is never replaced by an unrelated one.
    @MainActor static func pendingRecordingCommands() throws {
        func snapshot(pending: String?, message: String = "", kind: String = "") -> ArchiveShellSnapshot {
            var active: [String: Any] = ["id": "live", "title": "Standup", "status": "recording", "micEnabled": true, "microphoneSelected": true]
            if let pending { active["pendingCommand"] = pending }
            return ArchiveShellSnapshot(["version": 1, "view": "home", "projects": [], "meetings": [], "connected": true,
                                         "activeRecording": active, "message": message, "messageKind": kind])!
        }
        try check(snapshot(pending: "stop").activeRecording?.pendingCommand == "stop", "The snapshot carries the pending command")
        try check(snapshot(pending: nil).activeRecording?.pendingCommand == nil, "No pending command when absent")
        try check(RecordingCommands.target(snapshot(pending: "stop")) == nil, "No recording command is sent while one is pending")
        let labels = ["stop": "Stop requested…", "pause": "Pause requested…", "resume": "Resume requested…", "mic": "Microphone change requested…"]
        for (command, label) in labels {
            try check(RecordingCommands.pendingLabel(command) == label, "The bar shows \(label)")
        }
        var line = ArchiveMessageLine()
        line.apply(snapshot(pending: nil, message: "Recording error: the recorder did not answer", kind: "recording"))
        try check(line.text == "Recording error: the recorder did not answer" && line.isError, "A recording message is shown as an error")
        line.apply(snapshot(pending: nil, message: "Notes saved", kind: "info"))
        try check(line.text == "Recording error: the recorder did not answer" && line.isError, "A later message does not replace a recording message")
        line.apply(snapshot(pending: nil))
        line.apply(snapshot(pending: nil, message: "Notes saved", kind: "info"))
        try check(line.text == "Notes saved" && !line.isError, "Once the page clears the recording message, later messages show")
    }

    final class FakeNotifier: RecordingNotifier {
        var authorizationRequests = 0
        var posted: [(identifier: String, title: String, body: String)] = []
        func requestAuthorization() { authorizationRequests += 1 }
        func post(identifier: String, title: String, body: String) { posted.append((identifier, title, body)) }
    }
    // Picture loss is reported from api/status as the app polls it, so it works
    // with the window hidden. No real notification or permission is requested.
    @MainActor static func pictureLossNotifications() throws {
        func active(_ status: String = "recording", id: String = "meeting-1", missing: Double? = nil, audio: Bool = true) -> [String: Any] {
            var capture: [String: Any] = ["state": status, "audioSources": audio ? ["microphone": ["state": "live"]] : [:]]
            if let missing { capture["pictureMissingSeconds"] = missing }
            return ["id": id, "title": "Weekly sync", "status": status, "capture": capture]
        }
        let start = Date(timeIntervalSince1970: 1_000_000)
        let notifier = FakeNotifier()
        let attention = RecordingAttention(notifier: notifier)
        // A recording already running at launch never asks for permission.
        attention.observe(active: [active()], at: start)
        try check(notifier.authorizationRequests == 0, "Launch must not request notification permission")
        attention.observe(active: [], at: start.addingTimeInterval(1))
        attention.observe(active: [active("starting", id: "meeting-2")], at: start.addingTimeInterval(2))
        try check(notifier.authorizationRequests == 1, "Starting a recording requests notification permission")
        attention.observe(active: [active(id: "meeting-2", missing: 4)], at: start.addingTimeInterval(4))
        try check(notifier.posted.isEmpty, "A short picture loss does not notify")
        attention.observe(active: [active(id: "meeting-2", missing: 10.5)], at: start.addingTimeInterval(11))
        try check(notifier.posted.count == 1, "About 10 seconds without picture notifies once")
        try check(notifier.posted.last?.title == "Meeting picture is not being recorded", "The notification names the problem")
        try check(notifier.posted.last?.body.contains("Microphone continues to record.") == true, "The notification names the audio that continues")
        try check(notifier.posted.last?.body.contains("Weekly sync") == true, "The notification names the meeting")
        attention.observe(active: [active(id: "meeting-2", missing: 30)], at: start.addingTimeInterval(31))
        try check(notifier.posted.count == 1, "A continuing loss is not repeated")
        attention.observe(active: [active("paused", id: "meeting-2")], at: start.addingTimeInterval(32))
        try check(notifier.posted.count == 1, "Pausing is not reported as the picture returning")
        attention.observe(active: [active(id: "meeting-2")], at: start.addingTimeInterval(33))
        try check(notifier.posted.count == 2 && notifier.posted.last?.title == "Meeting picture is recording again", "Returning picture notifies")
        try check(notifier.posted.map(\.identifier) == ["picture-meeting-2", "picture-meeting-2"], "Both notices share one identifier per recording")
        // A flapping source: a second loss within two minutes stays quiet
        // until the interval has passed and the picture is still missing.
        attention.observe(active: [active(id: "meeting-2", missing: 12)], at: start.addingTimeInterval(45))
        attention.observe(active: [active(id: "meeting-2")], at: start.addingTimeInterval(46))
        attention.observe(active: [active(id: "meeting-2", missing: 12)], at: start.addingTimeInterval(60))
        try check(notifier.posted.count == 2, "A flapping source cannot spam notifications")
        attention.observe(active: [active(id: "meeting-2", missing: 140)], at: start.addingTimeInterval(140))
        try check(notifier.posted.count == 3 && notifier.posted.last?.title == "Meeting picture is not being recorded", "A loss that persists past the interval is reported")
        attention.observe(active: [], at: start.addingTimeInterval(150))
        try check(notifier.posted.count == 3, "Stopping the recording sends no further notices")
        let videoOnly = FakeNotifier(), quiet = RecordingAttention(notifier: videoOnly)
        quiet.observe(active: [active(missing: 11, audio: false)], at: start)
        try check(videoOnly.posted.first?.body.contains("No audio source is recording") == true, "Video-only recordings never claim audio continues")
    }

    // Each enabled audio source is announced like the picture: once after about
    // ten seconds of trouble, once when it returns, throttled, never for pause or off.
    @MainActor static func audioLossNotifications() throws {
        // `trouble` is what the recorder reports as troubleSeconds for a source
        // that is not delivering; a live, off or paused source reports 0.
        func active(_ status: String = "recording", mic: String? = "live", system: String? = "live", pictureMissing: Double? = nil, trouble: Double = 0) -> [String: Any] {
            func entry(_ state: String) -> [String: Any] {
                ["state": state, "lastWriteAgeSeconds": 0.1, "troubleSeconds": RecordingAttention.audioTrouble.contains(state) ? trouble : 0]
            }
            var sources: [String: Any] = [:]
            if let mic { sources["microphone"] = entry(mic) }
            if let system { sources["system"] = entry(system) }
            var capture: [String: Any] = ["state": status, "audioSources": sources]
            if let pictureMissing { capture["pictureMissingSeconds"] = pictureMissing }
            return ["id": "meeting-3", "title": "Design review", "status": status, "capture": capture]
        }
        let start = Date(timeIntervalSince1970: 2_000_000)
        func at(_ seconds: Double) -> Date { start.addingTimeInterval(seconds) }
        let notifier = FakeNotifier(), attention = RecordingAttention(notifier: notifier)
        attention.observe(active: [active()], at: at(0))
        for (offset, state) in [(2.0, "stalled"), (4.0, "restarting"), (6.0, "unavailable"), (8.0, "stalled")] {
            attention.observe(active: [active(system: state, trouble: offset - 2)], at: at(offset))
        }
        try check(notifier.posted.isEmpty, "Audio trouble shorter than about ten seconds does not notify")
        attention.observe(active: [active(system: "stalled", trouble: 10)], at: at(12))
        try check(notifier.posted.count == 1, "About ten seconds of stalled, restarting or unavailable system audio notifies once")
        try check(notifier.posted.last?.identifier == "system-audio-meeting-3", "System audio notices have their own identifier")
        try check(notifier.posted.last?.title == "System audio is not being recorded", "The notification names the lost source")
        try check(notifier.posted.last?.body.contains("Design review") == true, "The notification names the meeting")
        try check(notifier.posted.last?.body.contains("The picture and microphone continue to record.") == true, "The notification says the picture and the other source continue")
        attention.observe(active: [active(system: "unavailable", trouble: 38)], at: at(40))
        try check(notifier.posted.count == 1, "A continuing audio loss is not repeated")
        attention.observe(active: [active("paused", mic: "paused", system: "paused")], at: at(42))
        try check(notifier.posted.count == 1, "Pausing is not reported as audio returning")
        attention.observe(active: [active()], at: at(44))
        try check(notifier.posted.count == 2 && notifier.posted.last?.title == "System audio is recording again", "Returning system audio notifies")
        try check(notifier.posted.last?.identifier == "system-audio-meeting-3", "The return notice replaces the loss notice")
        // Flapping: a second loss within two minutes of the first notice stays quiet.
        for offset in stride(from: 46.0, through: 60.0, by: 2) { attention.observe(active: [active(system: "stalled", trouble: offset - 46)], at: at(offset)) }
        attention.observe(active: [active()], at: at(62))
        try check(notifier.posted.count == 2, "A flapping audio source cannot spam notifications")
        // The microphone, with the picture also missing and system audio fine.
        for offset in stride(from: 70.0, through: 82.0, by: 2) { attention.observe(active: [active(mic: "stalled", pictureMissing: 30, trouble: offset - 70)], at: at(offset)) }
        let micNotice = notifier.posted.last { $0.identifier == "microphone-meeting-3" }
        try check(micNotice?.title == "Microphone is not being recorded", "Microphone loss notifies with its own title")
        try check(micNotice?.body.contains("System audio continues to record.") == true, "The microphone notice says system audio continues")
        try check(micNotice?.body.contains("The picture is also not being recorded.") == true, "The microphone notice says the picture is missing too")
        // Paused and off never notify, however long they last.
        let quiet = FakeNotifier(), still = RecordingAttention(notifier: quiet)
        for offset in stride(from: 0.0, through: 60.0, by: 2) { still.observe(active: [active(mic: "off")], at: at(offset)) }
        for offset in stride(from: 62.0, through: 120.0, by: 2) { still.observe(active: [active("paused", mic: "paused", system: "paused")], at: at(offset)) }
        try check(quiet.posted.isEmpty, "A microphone turned off or a paused recording never notifies")
        // Turning a lost microphone off is the user's choice, not a return.
        for offset in stride(from: 122.0, through: 134.0, by: 2) { still.observe(active: [active(mic: "stalled", trouble: offset - 122)], at: at(offset)) }
        try check(quiet.posted.count == 1, "A stalled microphone notifies")
        still.observe(active: [active(mic: "off")], at: at(136))
        try check(quiet.posted.count == 1, "Turning the microphone off sends no return notice")
        // A selected source that never delivers sound after the start counts as lost.
        let silent = FakeNotifier(), waiting = RecordingAttention(notifier: silent)
        waiting.observe(active: [active(mic: "waiting", system: nil)], at: at(0))
        waiting.observe(active: [active(mic: "waiting", system: nil, trouble: 4)], at: at(4))
        try check(silent.posted.isEmpty, "Waiting for the first sound at the start does not notify")
        waiting.observe(active: [active(mic: "waiting", system: nil, trouble: 11)], at: at(11))
        try check(silent.posted.first?.title == "Microphone is not being recorded", "A microphone that never delivers sound notifies")
        try check(silent.posted.first?.body.contains("The picture continues to record.") == true && silent.posted.first?.body.contains("System audio") == false,
                  "A source that was not selected is not mentioned")
        // The recorder's count covers trouble that began before the app first saw
        // the recording, for example after a relaunch. A recorder that does not
        // report troubleSeconds is read by its stateSeconds.
        let late = FakeNotifier(), relaunched = RecordingAttention(notifier: late)
        var long = active(mic: "waiting", system: nil)
        var capture = long["capture"] as! [String: Any]
        capture["audioSources"] = ["microphone": ["state": "waiting", "stateSeconds": 42.0]]
        long["capture"] = capture
        relaunched.observe(active: [long], at: at(0))
        try check(late.posted.first?.title == "Microphone is not being recorded", "A source waiting for 42 seconds notifies at the first poll")
        // A loss that went from restarting to unavailable one second ago is
        // still one loss: the recorder's troubleSeconds decides.
        let switched = FakeNotifier(), changed = RecordingAttention(notifier: switched)
        var moved = active(mic: "live", system: nil)
        var movedCapture = moved["capture"] as! [String: Any]
        movedCapture["audioSources"] = ["microphone": ["state": "unavailable", "stateSeconds": 1.0, "troubleSeconds": 11.0]]
        moved["capture"] = movedCapture
        changed.observe(active: [moved], at: at(0))
        try check(switched.posted.first?.title == "Microphone is not being recorded", "Trouble across a state change notifies at 10 seconds")
    }

    // The recording bar warning is readable small text in light and dark mode,
    // and the bar fill follows a live appearance switch.
    @MainActor static func recordingBarAppearance() throws {
        func resolved(_ color: NSColor, _ name: NSAppearance.Name) -> NSColor {
            var value = color
            NSAppearance(named: name)!.performAsCurrentDrawingAppearance { value = color.usingColorSpace(.sRGB)! }
            return value
        }
        func luminance(_ color: NSColor) -> Double {
            func channel(_ value: CGFloat) -> Double { let v = Double(value); return v <= 0.04045 ? v / 12.92 : pow((v + 0.055) / 1.055, 2.4) }
            return 0.2126 * channel(color.redComponent) + 0.7152 * channel(color.greenComponent) + 0.0722 * channel(color.blueComponent)
        }
        func contrast(_ text: NSColor, on fill: NSColor, _ name: NSAppearance.Name) -> Double {
            let a = luminance(resolved(text, name)), b = luminance(resolved(fill, name))
            return (max(a, b) + 0.05) / (min(a, b) + 0.05)
        }
        try check(contrast(.systemOrange, on: RecordingBarStyle.fill, .aqua) < 4.5, "Fixture: plain system orange is too faint on the light bar")
        for name in [NSAppearance.Name.aqua, .darkAqua] {
            try check(contrast(RecordingBarStyle.warningText, on: RecordingBarStyle.fill, name) >= 4.5, "The recording warning needs 4.5:1 contrast in \(name.rawValue)")
        }
        try check(RecordingBarStyle.warningFont.pointSize >= NSFont.smallSystemFontSize, "The recording warning is at least the small system size")
        let bar = AppearanceFillView(fill: RecordingBarStyle.fill)
        bar.appearance = NSAppearance(named: .aqua)
        let light = bar.layer?.backgroundColor
        bar.appearance = NSAppearance(named: .darkAqua)
        let dark = bar.layer?.backgroundColor
        try check(light != nil && dark != nil && light != dark, "The bar fill changes when the appearance changes")
        for (layerColor, name) in [(light, NSAppearance.Name.aqua), (dark, .darkAqua)] {
            let shown = layerColor.flatMap { NSColor(cgColor: $0)?.usingColorSpace(.sRGB) }
            try check(shown.map { abs(luminance($0) - luminance(resolved(RecordingBarStyle.fill, name))) < 0.01 } == true, "The bar fill matches the \(name.rawValue) appearance")
        }
    }

    @MainActor static func settingsLifecycle() async throws {
        _ = NSApplication.shared
        NSApp.setActivationPolicy(.accessory)
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("meeting-settings-lifecycle-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: directory) }
        _ = try AnalysisPreferencesStore(dataDirectory: directory).save(AnalysisPreferences())
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 900, height: 600), styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        let configuration = WKWebViewConfiguration(); configuration.websiteDataStore = .nonPersistent()
        let shell = MeetingArchiveShell(web: WKWebView(frame: .zero, configuration: configuration), window: window)
        shell.setDataDirectory(directory)
        shell.apply(ArchiveShellSnapshot(["version": 1, "view": "home", "connected": true, "busy": false, "projects": [], "meetings": []])!)
        shell.setInteractionEnabled(true)
        var reads = 0, installs = 0
        var status: [String: Any] = [:]
        shell.localSTTRequest = { install in
            if install { installs += 1 }
            else { reads += 1 }
            return status
        }
        shell.showSettings(refresh: false)
        guard let panel = NSApp.windows.first(where: { $0.title == "MinuteShelf Settings" }),
              let content = panel.contentView else { throw failure("Settings window was not constructed") }
        defer { shell.stopCodexConnection(); panel.close(); window.close() }
        func descendants(_ view: NSView) -> [NSView] { [view] + view.subviews.flatMap(descendants) }
        guard let tabs = descendants(content).compactMap({ $0 as? NSTabView }).first,
              let analysis = tabs.tabViewItems.first(where: { $0.identifier as? String == "analysis" }),
              let analysisView = analysis.view,
              let installButton = descendants(analysisView).compactMap({ $0 as? NSButton }).first(where: { $0.title == "Install / Update Local STT…" }) else {
            throw failure("Analysis controls were not constructed")
        }
        try check(tabs.selectedTabViewItem?.identifier as? String == "general", "Settings must initially show General")
        let cases: [(String, [String: Any], [String: Any])] = [
            ("recording", ["recording": true], ["recording": false]),
            ("export", ["busy": true], ["busy": false]),
            ("installation", ["busy": true, "installation": ["status": "installing", "message": "Fixture installing"]],
                ["busy": false, "installation": ["status": "ready", "message": "Fixture ready"]])
        ]
        for (name, active, finished) in cases {
            // Reproduce opening Settings on General while work is active.
            tabs.selectTabViewItem(withIdentifier: "general")
            status = active; let initialReads = reads
            shell.showSettings()
            try await eventually("\(name) must initially disable installation") { reads > initialReads && !installButton.isEnabled }
            try check(analysisView.window == nil, "General must detach the Analysis view to exercise the polling guard")
            try await Task.sleep(nanoseconds: 2_200_000_000)
            let hiddenReads = reads
            status = finished
            tabs.selectTabViewItem(analysis)
            try await eventually("Returning to Analysis after \(name) must fetch fresh status and re-enable installation") {
                reads > hiddenReads && installButton.isEnabled
            }

            // While Analysis stays visible, existing polling must also recover.
            tabs.selectTabViewItem(withIdentifier: "general")
            status = active; let visibleReads = reads
            tabs.selectTabViewItem(analysis)
            try await eventually("Visible \(name) must disable installation") { reads > visibleReads && !installButton.isEnabled }
            status = finished
            try await eventually("Visible polling must restore installation after \(name)") { installButton.isEnabled }
        }
        try check(installs == 0, "Tab activation and polling must only read status, never start installation")
        try await settingsApplyImmediately(shell: shell, panel: panel, tabs: tabs, analysisView: analysisView, installButton: installButton,
                                           directory: directory, installs: { installs })
        try microphoneControlName(shell: shell, window: window)
        print("Settings lifecycle: \(checks) checks passed (recording/export/install recovery, isolated preferences, no model downloads).")
    }

    // Analysis settings apply as they change, an unsavable change is not
    // dropped silently on close, Install saves first, and the web entry point
    // opens the Analysis tab while ⌘, keeps the last tab.
    @MainActor static func settingsApplyImmediately(shell: MeetingArchiveShell, panel: NSWindow, tabs: NSTabView, analysisView: NSView,
                                                    installButton: NSButton, directory: URL, installs: () -> Int) async throws {
        func descendants(_ view: NSView) -> [NSView] { [view] + view.subviews.flatMap(descendants) }
        let store = AnalysisPreferencesStore(dataDirectory: directory)
        tabs.selectTabViewItem(withIdentifier: "analysis")
        try check(!descendants(analysisView).contains { ($0 as? NSButton)?.title == "Save Preferences" }, "Analysis settings have no separate Save step")
        guard let policy = descendants(analysisView).compactMap({ $0 as? NSPopUpButton }).first(where: { $0.itemTitles.contains("Allow selected remote providers") }),
              let model = descendants(analysisView).compactMap({ $0 as? NSComboBox }).first else { throw failure("Analysis controls were not found") }
        policy.selectItem(withTitle: "Allow selected remote providers"); _ = policy.sendAction(policy.action, to: policy.target)
        let savedPolicy = try store.load().networkPolicy
        try check(savedPolicy == .selectedRemoteAllowed, "A changed setting is saved without a Save button")

        // A change that cannot be saved asks before the window closes.
        let savedModel = try store.load().tasks.transcription.model
        model.stringValue = "bad\u{7}model"
        NotificationCenter.default.post(name: NSControl.textDidChangeNotification, object: model)
        let modelAfterInvalid = try store.load().tasks.transcription.model
        try check(modelAfterInvalid == savedModel, "An invalid value is not written")
        panel.performClose(nil)
        try await eventually("Closing with an unsaved change must ask first") { panel.attachedSheet != nil }
        try check(panel.isVisible, "The settings window stays open while asking")
        guard let sheet = panel.attachedSheet, let discard = descendants(sheet.contentView!).compactMap({ $0 as? NSButton }).first(where: { $0.title == "Discard Change" }) else {
            throw failure("The close prompt offers no Discard Change button")
        }
        discard.performClick(nil)
        try await eventually("Discard Change closes the window") { !panel.isVisible }
        try check(model.stringValue == savedModel, "Discarding restores the saved value")

        // ⌘, reopens the last tab; the web "Analysis settings…" entry selects Analysis.
        tabs.selectTabViewItem(withIdentifier: "general")
        shell.showSettings(refresh: false)
        try check(tabs.selectedTabViewItem?.identifier as? String == "general", "Settings reopens the tab last used")
        shell.showSettings(tab: "analysis", refresh: false)
        try check(tabs.selectedTabViewItem?.identifier as? String == "analysis", "The Analysis entry point selects the Analysis tab")

        // Install on a fresh setup saves the speech choice itself.
        try FileManager.default.removeItem(at: store.file)
        try await eventually("Install is available before any save") { installButton.isEnabled }
        installButton.performClick(nil)
        try await eventually("Install asks for confirmation") { panel.attachedSheet != nil }
        guard let confirm = descendants(panel.attachedSheet!.contentView!).compactMap({ $0 as? NSButton }).first(where: { $0.title == "Download & Install" }) else {
            throw failure("The install confirmation was not shown")
        }
        confirm.performClick(nil)
        try await eventually("Confirming starts installation") { installs() == 1 }
        try check(FileManager.default.fileExists(atPath: store.file.path), "Install saves the speech choice before it starts")
    }

    // The recording bar's microphone button has one name, shown and spoken alike.
    @MainActor static func microphoneControlName(shell: MeetingArchiveShell, window: NSWindow) throws {
        func descendants(_ view: NSView) -> [NSView] { [view] + view.subviews.flatMap(descendants) }
        for (enabled, expected) in [(true, "Stop Recording Microphone"), (false, "Record Microphone")] {
            shell.apply(ArchiveShellSnapshot(["version": 1, "view": "meeting", "connected": true, "busy": false, "projects": [], "meetings": [],
                "activeRecording": ["id": "m1", "title": "Weekly sync", "status": "recording", "micEnabled": enabled, "microphoneSelected": true, "warning": ""]])!)
            let buttons = descendants(window.contentView!).compactMap { $0 as? NSButton }
            let mic = buttons.first { $0.title == expected }
            try check(mic != nil && mic?.isHidden == false, "The microphone button reads “\(expected)”")
            try check(mic?.accessibilityLabel() == expected, "VoiceOver hears the visible title “\(expected)”")
            try check(!buttons.contains { ["Mute Mic", "Enable Mic", "Mic Off"].contains($0.title) }, "No other microphone label remains")
        }
    }

    static func failure(_ message: String) -> NSError {
        NSError(domain: "MeetingArchiveShellTests", code: 1, userInfo: [NSLocalizedDescriptionKey: message])
    }
    @MainActor static func eventually(_ message: String, _ condition: () -> Bool) async throws {
        let deadline = Date().addingTimeInterval(5)
        while !condition() {
            guard Date() < deadline else { throw failure(message) }
            try await Task.sleep(nanoseconds: 20_000_000)
        }
        checks += 1
    }
}
