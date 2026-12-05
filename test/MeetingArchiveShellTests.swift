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
        try await quitWhileSaving()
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
            now: { clock })
        try check(RecordingQuitFlow.needsConfirmation(active), "Recording and paused meetings need confirmation before quitting")
        try check(!RecordingQuitFlow.needsConfirmation([["id": "saving", "status": "finalizing"]]), "A recording being saved needs no stop confirmation")
        try await flow.run(active)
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
        try check(notifier.posted.last?.body.contains("Audio continues to record") == true, "The notification says audio continues")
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
        print("Settings lifecycle: \(checks) checks passed (recording/export/install recovery, isolated preferences, no model downloads).")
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
