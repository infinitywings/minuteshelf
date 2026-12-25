// Native navigation and recording controls. The web document remains the sole
// owner of drafts/navigation, and the local service remains the archive owner.
// Views consume snapshots; every mutation goes through the guarded JS bridge.
import AppKit
import WebKit

struct ArchiveProjectRow: Equatable {
    let id: String
    let name: String
}
struct ArchiveMeetingRow: Equatable {
    let id: String
    let title: String
    let createdAt: String
    let status: String
    let projectId: String?
    let notesPreview: String
    let mutationBlocked: Bool
    var canChange: Bool {
        !mutationBlocked && !["starting", "recording", "paused", "finalizing", "processing", "queued"].contains(status)
    }
}
struct ArchiveDeletedMeetingRow: Equatable {
    let id: String
    let title: String
}
enum ArchiveMeetingTitle {
    static func normalized(_ value: String) -> String? {
        let title = value.precomposedStringWithCanonicalMapping.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !title.isEmpty, title.unicodeScalars.count <= 300,
              !title.unicodeScalars.contains(where: { $0.value <= 0x1f || (0x7f...0x9f).contains($0.value) }) else { return nil }
        return title
    }
}
struct ArchiveRecordingState: Equatable {
    let id: String
    let title: String
    let status: String
    let micEnabled: Bool
    let microphoneSelected: Bool
    let warning: String
    // "stop", "pause", "resume" or "mic" while the page is sending it.
    var pendingCommand: String? = nil
}
// Posts and requests permission for user notifications; injected so tests
// never show a real notification or permission prompt.
protocol RecordingNotifier: AnyObject {
    func requestAuthorization()
    func post(identifier: String, title: String, body: String)
}
// Tells the user when an active recording has had no usable picture, or an
// enabled audio source has recorded nothing, for about ten seconds, and when it
// returns. The app polls api/status for this rather than the recorder posting
// it: the recorder is a bare helper executable, which cannot use
// UserNotifications, while the app process keeps running and polling with its
// window hidden.
@MainActor final class RecordingAttention {
    static let lossThreshold = 10.0
    // From this age of the recorder's media snapshot, no source is confirmed.
    static let staleSnapshot = 5.0
    // A flapping source gets at most one loss notice per interval.
    static let minimumInterval = 120.0
    // `waiting` means no buffer has arrived since the recorder started. Sources
    // deliver buffers continuously, silence included, so waiting past the
    // threshold means the source is recording nothing.
    static let audioTrouble: Set<String> = ["stalled", "restarting", "unavailable", "waiting"]
    private static let sourceNames = ["microphone": "Microphone", "system": "System audio"]
    private struct Watch { var reported = false; var lastLossNotice: Date? }
    private let notifier: RecordingNotifier
    // Recording ID, then "picture", "microphone" or "system".
    private var watches: [String: [String: Watch]] = [:]
    private var known: Set<String>?
    // Recordings whose start needs no notice, or had one.
    private var announced: Set<String> = []
    private var authorizationRequested = false
    // Recordings seen recording or paused, so their end can be checked.
    private var ongoing: Set<String> = []
    private var lowStorageNotified: Set<String> = []
    // The recorder's 2 GB low-space warning: about 30 minutes of recording at
    // the default 6 Mbit/s video plus PCM audio before it stops at 100 MB.
    static let lowStorageBytes = 2_000_000_000.0
    init(notifier: RecordingNotifier) { self.notifier = notifier }
    // `active` is the api/status `active` list: manifests with a `capture` status.
    // Returns the IDs of recordings that were recording and have now ended;
    // pass each one's manifest to `ended` to report how it ended.
    @discardableResult func observe(active: [[String: Any]], at now: Date) -> [String] {
        let ids = Set(active.compactMap { $0["id"] as? String })
        let finished = ongoing.subtracting(ids)
        ongoing.subtract(finished); lowStorageNotified.formIntersection(ids)
        defer { notifyLowStorage(active) }
        // Permission is requested only when a recording starts while the app is
        // open, a moment the user has just chosen; never at launch.
        if let known, !ids.subtracting(known).isEmpty, !authorizationRequested {
            authorizationRequested = true
            notifier.requestAuthorization()
        }
        // An agent started it, not the operator: say so once it records. A
        // recording found when the app opens is not news.
        if known == nil { announced = ids }
        announced.formIntersection(ids)
        for recording in active where recording["status"] as? String == "recording" {
            guard let id = recording["id"] as? String, !announced.contains(id) else { continue }
            announced.insert(id)
            guard let agent = recording["startedBy"] as? String, !agent.isEmpty else { continue }
            notifier.post(identifier: "started-" + id, title: "Recording started",
                body: "Recording started by \(agent): \(recording["title"] as? String ?? "Meeting"). To stop it, use MinuteShelf or its menu bar item.")
        }
        known = ids
        watches = watches.filter { ids.contains($0.key) }
        for recording in active {
            guard let id = recording["id"] as? String else { continue }
            var parts = watches[id] ?? [:]
            defer { watches[id] = parts }
            if ["recording", "paused"].contains(recording["status"] as? String) { ongoing.insert(id) }
            guard recording["status"] as? String == "recording" else { continue }
            let capture = recording["capture"] as? [String: Any] ?? [:]
            let title = recording["title"] as? String ?? "Meeting"
            // The heartbeat runs apart from the media queue. When that queue
            // stops answering, the picture and audio values are its last
            // snapshot: nothing in them is confirmed, so they are not read.
            let snapshotAge = (capture["mediaQueueAgeSeconds"] as? NSNumber)?.doubleValue ?? 0
            update(&parts["recorder", default: Watch()], lost: snapshotAge >= Self.lossThreshold, returned: snapshotAge < Self.staleSnapshot, now: now) {
                notifier.post(identifier: "unconfirmed-" + id, title: "Recording not confirmed",
                    body: "MinuteShelf cannot confirm that the meeting “\(title)” is still being recorded. Its recorder has not reported on the picture or sound for \(Int(snapshotAge)) seconds."
                        + " To keep what was recorded, choose Stop and Save in the MinuteShelf menu bar item, then start a new recording.")
            } back: {
                notifier.post(identifier: "unconfirmed-" + id, title: "Recording confirmed again",
                    body: "MinuteShelf's recorder is reporting on “\(title)” again.")
            }
            guard snapshotAge < Self.staleSnapshot else { continue }
            let missing = (capture["pictureMissingSeconds"] as? NSNumber)?.doubleValue
            let entries = (capture["audioSources"] as? [String: Any] ?? [:]).compactMapValues { $0 as? [String: Any] }
            let sources = entries.compactMapValues { $0["state"] as? String }
            func others(than part: String) -> String { Self.otherParts(excluding: part, pictureMissing: missing != nil, sources: sources) }
            update(&parts["picture", default: Watch()], lost: missing.map { $0 >= Self.lossThreshold } ?? false, returned: missing == nil, now: now) {
                notifier.post(identifier: "picture-" + id, title: "Meeting picture is not being recorded",
                    body: "MinuteShelf is not receiving a picture for “\(title)”. " + others(than: "picture")
                        + " Check that the selected window or display is visible on screen.")
            } back: {
                notifier.post(identifier: "picture-" + id, title: "Meeting picture is recording again",
                    body: "MinuteShelf is receiving a picture for “\(title)” again.")
            }
            for (source, state) in sources {
                guard let name = Self.sourceNames[source] else { continue }
                let identifier = (source == "system" ? "system-audio-" : "microphone-") + id
                var watch = parts[source] ?? Watch()
                // Turning the microphone off is the user's choice, not a return.
                if state == "off" { watch.reported = false }
                // One rule everywhere: the recorder's count of recording time the
                // source has been continuously not delivering. stateSeconds only
                // for a recorder that does not report it.
                let entry = entries[source] ?? [:]
                let trouble = Self.audioTrouble.contains(state)
                    ? ((entry["troubleSeconds"] ?? entry["stateSeconds"]) as? NSNumber)?.doubleValue ?? 0 : 0
                let lost = trouble >= Self.lossThreshold
                update(&watch, lost: lost, returned: state == "live", now: now) {
                    notifier.post(identifier: identifier, title: "\(name) is not being recorded",
                        body: "MinuteShelf is not receiving \(name.lowercased()) sound for “\(title)”. " + others(than: source))
                } back: {
                    notifier.post(identifier: identifier, title: "\(name) is recording again",
                        body: "MinuteShelf is receiving \(name.lowercased()) sound for “\(title)” again.")
                }
                parts[source] = watch
            }
        }
        return finished.sorted()
    }
    // The save did not finish (stop timeout) or left .partial media behind.
    static func needsRecovery(_ manifest: [String: Any]) -> Bool {
        (manifest["capture"] as? [String: Any])?["state"] as? String == "needs-recovery"
            || !((manifest["interruptedTail"] as? [Any])?.isEmpty ?? true)
    }
    // A recording that nobody stopped, neither the operator nor an agent, is
    // announced. A Stop is announced
    // only when its save left media that needs recovery.
    func ended(_ manifest: [String: Any]) {
        guard let id = manifest["id"] as? String else { return }
        let title = manifest["title"] as? String ?? "Meeting"
        let capture = manifest["capture"] as? [String: Any] ?? [:]
        let recovery = Self.needsRecovery(manifest)
        guard !["operator", "agent"].contains(capture["endedBy"] as? String ?? "") else {
            if recovery {
                notifier.post(identifier: "ended-" + id, title: "Recording needs recovery",
                    body: "“\(title)” was stopped, but saving did not finish. Unfinished media was kept: open the meeting in MinuteShelf to recover it.")
            }
            return
        }
        let reason: String
        if let detail = capture["endDetail"] as? String, !detail.isEmpty { reason = detail.hasSuffix(".") ? detail : detail + "." }
        else if capture["endedBy"] as? String == "signal" { reason = "macOS asked the recorder to quit." }
        else { reason = "The recorder ended without saving its final status." }
        notifier.post(identifier: "ended-" + id, title: "Recording stopped unexpectedly",
            body: "MinuteShelf is no longer recording “\(title)”. \(reason) "
                + (recovery ? "Unfinished media was kept: open the meeting in MinuteShelf to recover it." : "What was recorded until then is saved.")
                + " Start a new recording to continue.")
    }
    private func notifyLowStorage(_ active: [[String: Any]]) {
        for recording in active {
            guard let id = recording["id"] as? String, !lowStorageNotified.contains(id),
                  let free = ((recording["capture"] as? [String: Any])?["freeBytes"] as? NSNumber)?.doubleValue,
                  free < Self.lowStorageBytes else { continue }
            lowStorageNotified.insert(id)
            let title = recording["title"] as? String ?? "Meeting"
            notifier.post(identifier: "storage-" + id, title: "Storage is running low",
                body: "Only \(ByteCountFormatter.string(fromByteCount: Int64(max(0, free)), countStyle: .file)) is free on the disk that holds the archive. "
                    + "Recording of “\(title)” stops on its own when less than 100 MB is free. Free up space now.")
        }
    }
    private func update(_ watch: inout Watch, lost: Bool, returned: Bool, now: Date, loss: () -> Void, back: () -> Void) {
        if lost, !watch.reported, watch.lastLossNotice.map({ now.timeIntervalSince($0) >= Self.minimumInterval }) ?? true {
            watch.reported = true; watch.lastLossNotice = now; loss()
        } else if returned, watch.reported {
            watch.reported = false; back()
        }
    }
    // Says what still records and what else is missing, so a notice never
    // claims that a source continues when it does not.
    private static func otherParts(excluding part: String, pictureMissing: Bool, sources: [String: String]) -> String {
        if part == "picture" && sources.isEmpty { return "No audio source is recording." }
        var continuing: [String] = [], missing: [String] = [], off: [String] = []
        if part != "picture" { if pictureMissing { missing.append("the picture") } else { continuing.append("the picture") } }
        for source in ["microphone", "system"] where source != part {
            guard let state = sources[source], let name = sourceNames[source]?.lowercased() else { continue }
            if state == "live" { continuing.append(name) }
            else if audioTrouble.contains(state) { missing.append(name) }
            else if state == "off" { off.append(name) }
        }
        func sentence(_ names: [String], _ one: String, _ many: String) -> String? {
            guard !names.isEmpty else { return nil }
            let text = names.joined(separator: " and ")
            return text.prefix(1).uppercased() + text.dropFirst() + (names.count == 1 ? one : many)
        }
        return [sentence(continuing, " continues to record.", " continue to record."),
                sentence(missing, " is also not being recorded.", " are also not being recorded."),
                sentence(off, " is off.", " are off.")].compactMap { $0 }.joined(separator: " ")
    }
}
// Polls recording health until the task is cancelled when the app terminates.
// A Quit the operator cancels must leave it running, so nothing else ends it.
@MainActor enum RecordingWatch {
    // `meeting` reads one meeting's manifest, to learn how a recording ended.
    static func run(attention: RecordingAttention, active: () async -> [[String: Any]]?,
                    meeting: (String) async -> [String: Any]?,
                    now: () -> Date = Date.init, sleep: () async throws -> Void) async {
        while !Task.isCancelled {
            if let list = await active() {
                for id in attention.observe(active: list, at: now()) {
                    if let manifest = await meeting(id) { attention.ended(manifest) }
                }
            }
            try? await sleep()
        }
    }
}
// Stop, Pause/Resume and the microphone depend only on the connection and the
// recording's state. Unrelated page work (`busy`), a meeting sheet or a quit in
// progress never disables them: the page runs recording commands on their own queue.
enum RecordingCommands {
    // The recording a command applies to, or nil when none can be sent now.
    static func target(_ snapshot: ArchiveShellSnapshot?) -> ArchiveRecordingState? {
        guard let snapshot, snapshot.connected, let active = snapshot.activeRecording,
              ["recording", "paused"].contains(active.status), active.pendingCommand == nil else { return nil }
        return active
    }
    static let pendingLabels = ["stop": "Stop requested…", "pause": "Pause requested…",
                                "resume": "Resume requested…", "mic": "Microphone change requested…"]
    static func pendingLabel(_ command: String) -> String? { pendingLabels[command] }
}
// The library's message line. A recording message stays until the page clears
// its message; a later unrelated message never replaces it.
struct ArchiveMessageLine {
    private(set) var text = ""
    private(set) var isError = false
    private var recording: String?
    mutating func apply(_ snapshot: ArchiveShellSnapshot) {
        if snapshot.messageIsRecording { recording = snapshot.message }
        else if snapshot.message.isEmpty { recording = nil }
        if let recording { text = recording; isError = true }
        else { text = snapshot.message; isError = snapshot.messageIsError }
    }
}
// One name for the microphone control in the bar, the app menu and VoiceOver.
// The menu-bar recorder (ArchiveCapture.swift) uses the same two strings.
enum MicrophoneControl {
    static func title(recording: Bool) -> String { recording ? "Stop Recording Microphone" : "Record Microphone" }
}
// What the build's signature means for macOS access. The build writes the kind
// into Info.plist; a missing one gets the ad hoc wording, which promises least.
enum DistributionSigning {
    static var kind: String { Bundle.main.object(forInfoDictionaryKey: "MeetingArchiveDistribution") as? String ?? "adhoc" }
    static func summary(_ kind: String) -> String {
        switch kind {
        case "developer-id": return "Standalone app, signed with Developer ID."
        case "local-identity": return "Standalone app, signed with a local identity. Access is kept across updates built with the same identity. Not notarized for distribution."
        default: return "Standalone app, ad hoc signed. Not notarized for distribution."
        }
    }
    static func accessAfterUpdate(_ kind: String) -> String {
        switch kind {
        case "developer-id": return "Access is kept across updates signed with the same Developer ID. macOS may retain the old Meeting Archive name."
        case "local-identity": return "This build is signed with a local identity: access is kept across updates built with the same identity. macOS may retain the old Meeting Archive name."
        default: return "After an update, check access again: macOS may retain the old Meeting Archive name or require renewed consent for this ad hoc signed build."
        }
    }
}
enum RecordingBarStyle {
    static let fill = NSColor.controlBackgroundColor
    // System orange is about 2.2:1 on the light bar; a darker orange keeps the
    // warning colour above 4.5:1 there, and system orange already passes in dark mode.
    static let warningText = NSColor(name: "RecordingWarning") { appearance in
        appearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua ? .systemOrange : NSColor(srgbRed: 0.70, green: 0.31, blue: 0, alpha: 1)
    }
    static let warningFont = NSFont.systemFont(ofSize: NSFont.smallSystemFontSize, weight: .medium)
}
// A layer fill resolved again on every appearance change. A CGColor assigned
// once keeps the light or dark value of the moment it was assigned.
final class AppearanceFillView: NSView {
    let fill: NSColor
    init(fill: NSColor) {
        self.fill = fill
        super.init(frame: .zero)
        wantsLayer = true; applyFill()
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }
    override func viewDidChangeEffectiveAppearance() { super.viewDidChangeEffectiveAppearance(); applyFill() }
    private func applyFill() { effectiveAppearance.performAsCurrentDrawingAppearance { layer?.backgroundColor = fill.cgColor } }
}
// Quit sends Stop only to recordings that can still be stopped. A recording
// already being saved answers Stop with an error, so it is only waited for.
@MainActor struct RecordingQuitFlow {
    static let stoppable: Set<String> = ["starting", "recording", "paused"]
    var activeRecordings: () async throws -> [[String: Any]]
    var stop: (String) async throws -> Void
    var showProgress: (String) -> Void
    var sleep: () async throws -> Void
    var now: () -> Date = Date.init
    var timeout: TimeInterval = 30
    // Reads one meeting's manifest after it is saved.
    var meeting: (String) async -> [String: Any]? = { _ in nil }
    static func needsConfirmation(_ active: [[String: Any]]) -> Bool {
        active.contains { stoppable.contains($0["status"] as? String ?? "") }
    }
    // Returns the titles of the saved recordings whose media needs recovery.
    @discardableResult func run(_ active: [[String: Any]]) async throws -> [String] {
        let toStop = active.filter { Self.stoppable.contains($0["status"] as? String ?? "") }
        if !toStop.isEmpty { showProgress("Stopping and saving the recording…") }
        for recording in toStop {
            guard let id = recording["id"] as? String, id.range(of: "^[a-z0-9-]{1,100}$", options: .regularExpression) != nil else {
                throw NSError(domain: "MeetingArchiveApp", code: 1, userInfo: [NSLocalizedDescriptionKey: "The recording ID is invalid."])
            }
            try await stop(id)
        }
        showProgress("Saving the recording…")
        let deadline = now().addingTimeInterval(timeout)
        while !(try await activeRecordings()).isEmpty {
            guard now() < deadline else {
                throw NSError(domain: "MeetingArchiveApp", code: 1, userInfo: [NSLocalizedDescriptionKey: "The recording is still being saved. Try quitting again shortly."])
            }
            try await sleep()
        }
        var unfinished: [String] = []
        for recording in active {
            guard let id = recording["id"] as? String, let manifest = await meeting(id), RecordingAttention.needsRecovery(manifest) else { continue }
            unfinished.append(manifest["title"] as? String ?? "Meeting")
        }
        return unfinished
    }
}
struct ArchiveShellSnapshot {
    let view: String
    let selectedMeetingId: String?
    let selectedProjectId: String?
    let projects: [ArchiveProjectRow]
    let meetings: [ArchiveMeetingRow]
    let deletedMeetings: [ArchiveDeletedMeetingRow]
    let activeRecording: ArchiveRecordingState?
    let archivePath: String
    let freeBytes: Double?
    let connected: Bool
    let busy: Bool
    let notesDirty: Bool
    let message: String
    let messageIsError: Bool
    let messageIsRecording: Bool
    let permissions: [String: String]
    let settingsError: String
    let settingsChecking: Bool

    init?(_ value: [String: Any]) {
        guard value["version"] as? Int == 1,
              let view = value["view"] as? String, ["home", "setup", "meeting", "project"].contains(view),
              let rawProjects = value["projects"] as? [[String: Any]],
              let rawMeetings = value["meetings"] as? [[String: Any]] else { return nil }
        self.view = view
        selectedMeetingId = value["selectedMeetingId"] as? String
        selectedProjectId = value["selectedProjectId"] as? String
        projects = rawProjects.compactMap { row in
            guard let id = row["id"] as? String, let name = row["name"] as? String else { return nil }
            return ArchiveProjectRow(id: id, name: name)
        }
        meetings = rawMeetings.compactMap { row in
            guard let id = row["id"] as? String, let title = row["title"] as? String else { return nil }
            return ArchiveMeetingRow(id: id, title: title, createdAt: row["createdAt"] as? String ?? "",
                status: row["status"] as? String ?? "unavailable", projectId: row["projectId"] as? String,
                notesPreview: row["notesPreview"] as? String ?? "", mutationBlocked: row["mutationBlocked"] as? Bool ?? false)
        }
        deletedMeetings = (value["deletedMeetings"] as? [[String: Any]] ?? []).compactMap { row in
            guard let id = row["id"] as? String, let title = row["title"] as? String else { return nil }
            return ArchiveDeletedMeetingRow(id: id, title: title)
        }
        if let recording = value["activeRecording"] as? [String: Any], let id = recording["id"] as? String {
            activeRecording = ArchiveRecordingState(id: id, title: recording["title"] as? String ?? "Meeting",
                status: recording["status"] as? String ?? "starting", micEnabled: recording["micEnabled"] as? Bool ?? false,
                microphoneSelected: recording["microphoneSelected"] as? Bool ?? false, warning: recording["warning"] as? String ?? "",
                pendingCommand: (recording["pendingCommand"] as? String).flatMap { RecordingCommands.pendingLabels[$0] != nil ? $0 : nil })
        } else { activeRecording = nil }
        archivePath = value["archivePath"] as? String ?? ""
        freeBytes = (value["freeBytes"] as? NSNumber)?.doubleValue
        connected = value["connected"] as? Bool ?? false
        busy = value["busy"] as? Bool ?? false
        notesDirty = value["notesDirty"] as? Bool ?? false
        message = value["message"] as? String ?? ""
        messageIsError = value["messageKind"] as? String != "info"
        messageIsRecording = value["messageKind"] as? String == "recording"
        let settings = value["settings"] as? [String: Any] ?? [:]
        permissions = settings["permissions"] as? [String: String] ?? [:]
        settingsError = settings["error"] as? String ?? ""
        settingsChecking = settings["checking"] as? Bool ?? false
    }
}

enum ArchiveSidebarRow: Equatable {
    case library, heading(String), project(ArchiveProjectRow), meeting(ArchiveMeetingRow), projectNote(String, ArchiveMeetingRow), deletedMeeting(ArchiveDeletedMeetingRow), newProject
    var key: String {
        switch self {
        case .library: return "library"
        case .heading(let text): return "heading:" + text
        case .project(let row): return "project:" + row.id
        case .meeting(let row): return "meeting:" + row.id
        case .projectNote(let projectId, let row): return "project-note:" + projectId + ":" + row.id
        case .deletedMeeting(let row): return "deleted:" + row.id
        case .newProject: return "new-project"
        }
    }
    var title: String {
        switch self {
        case .library: return "All Meetings"
        case .heading(let title): return title
        case .project(let row): return row.name
        case .meeting(let row): return row.title
        case .projectNote(_, let row): return row.title
        case .deletedMeeting(let row): return row.title
        case .newProject: return "New Project…"
        }
    }
    var symbol: String {
        switch self {
        case .library: return "tray.full"
        case .project: return "folder"
        case .meeting(let row), .projectNote(_, let row): return ["starting", "recording", "paused", "finalizing"].contains(row.status) ? "record.circle" : "doc.text"
        case .deletedMeeting: return "trash"
        case .newProject: return "plus"
        case .heading: return ""
        }
    }
    var meeting: ArchiveMeetingRow? {
        switch self { case .meeting(let meeting), .projectNote(_, let meeting): return meeting; default: return nil }
    }
    static func build(_ snapshot: ArchiveShellSnapshot, expanded: Set<String>) -> [ArchiveSidebarRow] {
        var result: [ArchiveSidebarRow] = [.library, .heading("Projects")]
        for project in snapshot.projects {
            result.append(.project(project))
            if expanded.contains(project.id) {
                result += snapshot.meetings.filter { $0.projectId == project.id }.map { .projectNote(project.id, $0) }
            }
        }
        result += [.newProject, .heading("Recent Meetings")] + snapshot.meetings.prefix(8).map(ArchiveSidebarRow.meeting)
        if !snapshot.deletedMeetings.isEmpty { result += [.heading("Recently Deleted")] + snapshot.deletedMeetings.map(ArchiveSidebarRow.deletedMeeting) }
        return result
    }
    static func selectedKey(_ snapshot: ArchiveShellSnapshot, expanded: Set<String>) -> String {
        if snapshot.view == "home" { return "library" }
        if snapshot.view == "project" { return "project:" + (snapshot.selectedProjectId ?? "") }
        let id = snapshot.selectedMeetingId ?? ""
        if let projectId = snapshot.meetings.first(where: { $0.id == id })?.projectId, expanded.contains(projectId) {
            return "project-note:" + projectId + ":" + id
        }
        return "meeting:" + id
    }
}

private final class ArchiveContentViewController: NSViewController {
    override func loadView() { view = NSView() }
}
private final class ArchiveNavigationTableView: NSTableView {
    var contextMenuForRow: ((Int) -> NSMenu?)?
    var disclosureForRow: ((Int, Bool) -> Bool)?
    override func menu(for event: NSEvent) -> NSMenu? {
        // A secondary click can target a different row from the open meeting.
        // Capture that row now; menu actions must never consult selectedRow.
        let row = row(at: convert(event.locationInWindow, from: nil))
        guard isEnabled, row >= 0 else { return nil }
        return contextMenuForRow?(row)
    }
    override func keyDown(with event: NSEvent) {
        if isEnabled, selectedRow >= 0, [123,124].contains(event.keyCode), disclosureForRow?(selectedRow,event.keyCode == 124) == true { return }
        if isEnabled, selectedRow >= 0, [36, 49, 76].contains(event.keyCode), let action {
            NSApp.sendAction(action, to: target, from: self)
        } else { super.keyDown(with: event) }
    }
}
private final class ArchiveProjectDisclosure: NSButton { var projectId = "" }

@MainActor final class MeetingArchiveShell: NSObject, NSTableViewDataSource, NSTableViewDelegate, NSSearchFieldDelegate, NSToolbarDelegate, NSTabViewDelegate, NSWindowDelegate {
    let split = NSSplitViewController()
    private let sidebarController = ArchiveContentViewController()
    private let contentController = ArchiveContentViewController()
    private let web: WKWebView
    private weak var window: NSWindow?
    var onAction: ((String, [String: Any]) -> Void)?
    var localSTTRequest: ((Bool) async throws -> [String: Any])?
    var onSettings: (() -> Void)?
    private(set) var snapshot: ArchiveShellSnapshot?
    private(set) var snapshotReceived = false
    private var interactionEnabled = false
    private var meetingSheetOpen = false
    private var messageLine = ArchiveMessageLine()
    private weak var renameTitleField: NSTextField?
    private weak var renameSaveButton: NSButton?
    private var quitLocked = false
    private var searchFocusedBeforeQuit = false
    private var searchSelectionBeforeQuit: NSRange?
    private var updatingSelection = false
    private var confirmedSelectionKey = ""
    private var rows: [ArchiveSidebarRow] = []
    private var expandedProjectIds: Set<String> = []
    private var expansionPreferenceKey: String?
    private var visibleMeetings: [ArchiveMeetingRow] = []
    private let sidebar = ArchiveNavigationTableView()
    private let library = ArchiveNavigationTableView()
    private let searchField = NSSearchField()
    private let libraryView = NSView()
    private let libraryCount = NSTextField(labelWithString: "Loading your meetings…")
    private let emptyTitle = NSTextField(labelWithString: "Your meetings, together")
    private let emptySubtitle = NSTextField(wrappingLabelWithString: "Record a meeting to keep its video, audio, notes, and context in one place.")
    private let emptyView = NSStackView()
    private let errorLabel = NSTextField(wrappingLabelWithString: "")
    private let storageLabel = NSTextField(labelWithString: "Local archive")
    private let connectionLabel = NSTextField(labelWithString: "Connecting…")
    private let recordingBar = AppearanceFillView(fill: RecordingBarStyle.fill)
    private let recordingTitle = NSTextField(labelWithString: "")
    private let recordingStatus = NSTextField(labelWithString: "")
    private let recordingWarning = NSTextField(wrappingLabelWithString: "")
    private let recordingHeight: NSLayoutConstraint
    private let pauseButton = NSButton(title: "Pause", target: nil, action: nil)
    private let stopButton = NSButton(title: "Stop & Save", target: nil, action: nil)
    private let micButton = NSButton(title: MicrophoneControl.title(recording: false), target: nil, action: nil)
    private let newButton = NSButton(title: "New Meeting", target: nil, action: nil)
    private let settingsButton = NSButton(title: "Settings", target: nil, action: nil)
    private let sidebarButton = NSButton(title: "Sidebar", target: nil, action: nil)
    private let emptyNewButton = NSButton(title: "New Meeting", target: nil, action: nil)
    private var toolbar: NSToolbar!
    private var settingsWindow: NSWindow?
    private weak var settingsTabs: NSTabView?
    private var dataDirectory: URL?
    private var analysisPreferences: AnalysisPreferencesViewController?
    private let settingsPath = NSTextField(wrappingLabelWithString: "Loading archive location…")
    private let settingsSpace = NSTextField(labelWithString: "")
    private let settingsScreen = NSTextField(labelWithString: "Not checked")
    private let settingsMic = NSTextField(labelWithString: "Not checked")
    private let settingsAccessibility = NSTextField(labelWithString: "Not required")
    private let settingsError = NSTextField(wrappingLabelWithString: "")
    private let settingsRefresh = NSButton(title: "Check Permissions", target: nil, action: nil)
    private let settingsScreenRequest = NSButton(title: "Request Access", target: nil, action: nil)
    private let settingsScreenOpen = NSButton(title: "Open Settings…", target: nil, action: nil)
    private let settingsMicRequest = NSButton(title: "Request Access", target: nil, action: nil)
    private let settingsMicOpen = NSButton(title: "Open Settings…", target: nil, action: nil)
    private let revealFolder = NSButton(title: "Show in Finder", target: nil, action: nil)

    init(web: WKWebView, window: NSWindow) {
        self.web = web; self.window = window
        recordingHeight = recordingBar.heightAnchor.constraint(equalToConstant: 0)
        super.init()
        buildSidebar(); buildContent(); buildToolbar()
        let sidebarItem = NSSplitViewItem(sidebarWithViewController: sidebarController)
        sidebarItem.minimumThickness = 180; sidebarItem.maximumThickness = 280
        sidebarItem.preferredThicknessFraction = 0.20
        sidebarItem.canCollapse = true
        split.addSplitViewItem(sidebarItem)
        let detail = NSSplitViewItem(viewController: contentController)
        detail.minimumThickness = 460
        split.addSplitViewItem(detail)
        split.splitView.autosaveName = "MeetingArchiveNativeSidebar"
        window.contentViewController = split
        libraryView.isHidden = false; web.isHidden = true
        setInteractionEnabled(false)
    }
    private func pin(_ view: NSView, to container: NSView, inset: CGFloat = 0) {
        view.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([view.leadingAnchor.constraint(equalTo: container.leadingAnchor, constant: inset),
            view.trailingAnchor.constraint(equalTo: container.trailingAnchor, constant: -inset),
            view.topAnchor.constraint(equalTo: container.topAnchor, constant: inset),
            view.bottomAnchor.constraint(equalTo: container.bottomAnchor, constant: -inset)])
    }
    private func configureTable(_ table: NSTableView, name: String) -> NSScrollView {
        table.headerView = nil; table.focusRingType = .default
        table.selectionHighlightStyle = .regular; table.allowsEmptySelection = true
        table.allowsMultipleSelection = false; table.dataSource = self; table.delegate = self
        table.setAccessibilityLabel(name)
        table.addTableColumn(NSTableColumn(identifier: NSUserInterfaceItemIdentifier("title")))
        table.columnAutoresizingStyle = .lastColumnOnlyAutoresizingStyle
        let scroll = NSScrollView(); scroll.documentView = table; scroll.hasVerticalScroller = true
        scroll.autohidesScrollers = true; scroll.drawsBackground = false
        return scroll
    }
    private func buildSidebar() {
        sidebar.style = .sourceList
        sidebar.contextMenuForRow = { [weak self] row in self?.meetingMenu(inSidebar: true, row: row) }
        sidebar.disclosureForRow = { [weak self] row, expand in
            guard let self, self.canAct, self.rows.indices.contains(row) else { return false }
            if case .project(let project) = self.rows[row] { self.setProjectExpanded(project.id, expand); return true }
            if !expand, case .projectNote(let id, _) = self.rows[row], let parent = self.rows.firstIndex(where: { $0.key == "project:" + id }) {
                self.sidebar.selectRowIndexes(IndexSet(integer: parent), byExtendingSelection: false); return true
            }
            return false
        }
        sidebar.target = self; sidebar.action = #selector(sidebarClicked)
        let scroll = configureTable(sidebar, name: "Projects and recent meetings")
        let footer = NSStackView(views: [connectionLabel, storageLabel]); footer.orientation = .vertical
        footer.alignment = .leading; footer.spacing = 4
        connectionLabel.font = .systemFont(ofSize: 12, weight: .medium)
        storageLabel.font = .systemFont(ofSize: 12); storageLabel.textColor = .secondaryLabelColor
        storageLabel.lineBreakMode = .byTruncatingMiddle
        let view = sidebarController.view
        view.addSubview(scroll); view.addSubview(footer)
        scroll.translatesAutoresizingMaskIntoConstraints = false; footer.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([scroll.topAnchor.constraint(equalTo: view.topAnchor, constant: 10),
            scroll.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 6),
            scroll.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -6),
            scroll.bottomAnchor.constraint(equalTo: footer.topAnchor, constant: -12),
            footer.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 18),
            footer.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -12),
            footer.bottomAnchor.constraint(equalTo: view.bottomAnchor, constant: -16)])
        rows = [.library, .heading("Projects"), .newProject]; sidebar.reloadData()
    }
    private func buildContent() {
        let view = contentController.view, body = NSView()
        view.addSubview(recordingBar); view.addSubview(body)
        recordingBar.translatesAutoresizingMaskIntoConstraints = false; body.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([recordingBar.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            recordingBar.trailingAnchor.constraint(equalTo: view.trailingAnchor), recordingBar.topAnchor.constraint(equalTo: view.topAnchor), recordingHeight,
            body.topAnchor.constraint(equalTo: recordingBar.bottomAnchor), body.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            body.trailingAnchor.constraint(equalTo: view.trailingAnchor), body.bottomAnchor.constraint(equalTo: view.bottomAnchor)])
        body.addSubview(web); pin(web, to: body)
        body.addSubview(libraryView); pin(libraryView, to: body)
        buildRecordingBar(); buildLibrary()
    }
    private func buildLibrary() {
        let title = NSTextField(labelWithString: "Meetings")
        title.font = .systemFont(ofSize: 29, weight: .bold)
        libraryCount.font = .systemFont(ofSize: 13); libraryCount.textColor = .secondaryLabelColor
        let header = NSStackView(views: [title, libraryCount]); header.orientation = .vertical; header.alignment = .leading; header.spacing = 6
        let scroll = configureTable(library, name: "Meeting library")
        library.style = .fullWidth; library.rowHeight = 88; library.intercellSpacing = NSSize(width: 0, height: 4)
        library.target = self; library.action = #selector(libraryClicked)
        library.contextMenuForRow = { [weak self] row in self?.meetingMenu(inSidebar: false, row: row) }
        errorLabel.textColor = .systemRed; errorLabel.font = .systemFont(ofSize: 12); errorLabel.isSelectable = true
        libraryView.addSubview(header); libraryView.addSubview(errorLabel); libraryView.addSubview(scroll)
        [header, errorLabel, scroll].forEach { $0.translatesAutoresizingMaskIntoConstraints = false }
        NSLayoutConstraint.activate([header.leadingAnchor.constraint(equalTo: libraryView.leadingAnchor, constant: 30),
            header.topAnchor.constraint(equalTo: libraryView.topAnchor, constant: 30),
            header.trailingAnchor.constraint(lessThanOrEqualTo: libraryView.trailingAnchor, constant: -30),
            errorLabel.topAnchor.constraint(equalTo: header.bottomAnchor, constant: 10),
            errorLabel.leadingAnchor.constraint(equalTo: header.leadingAnchor),
            errorLabel.trailingAnchor.constraint(equalTo: libraryView.trailingAnchor, constant: -30),
            errorLabel.heightAnchor.constraint(lessThanOrEqualToConstant: 80),
            scroll.topAnchor.constraint(equalTo: errorLabel.bottomAnchor, constant: 12),
            scroll.leadingAnchor.constraint(equalTo: libraryView.leadingAnchor, constant: 14),
            scroll.trailingAnchor.constraint(equalTo: libraryView.trailingAnchor, constant: -14),
            scroll.bottomAnchor.constraint(equalTo: libraryView.bottomAnchor, constant: -16)])
        emptyTitle.font = .systemFont(ofSize: 21, weight: .semibold)
        emptySubtitle.textColor = .secondaryLabelColor; emptySubtitle.alignment = .center
        emptyNewButton.bezelStyle = .rounded; emptyNewButton.target = self; emptyNewButton.action = #selector(newMeeting)
        emptyView.orientation = .vertical; emptyView.alignment = .centerX; emptyView.spacing = 14
        emptyView.addArrangedSubview(emptyTitle); emptyView.addArrangedSubview(emptySubtitle); emptyView.addArrangedSubview(emptyNewButton)
        libraryView.addSubview(emptyView); emptyView.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([emptyView.centerXAnchor.constraint(equalTo: libraryView.centerXAnchor),
            emptyView.centerYAnchor.constraint(equalTo: libraryView.centerYAnchor),
            emptyView.widthAnchor.constraint(lessThanOrEqualToConstant: 380),
            emptyView.leadingAnchor.constraint(greaterThanOrEqualTo: libraryView.leadingAnchor, constant: 35),
            emptyView.trailingAnchor.constraint(lessThanOrEqualTo: libraryView.trailingAnchor, constant: -35)])
    }
    private func buildRecordingBar() {
        recordingTitle.font = .systemFont(ofSize: 12, weight: .semibold); recordingTitle.lineBreakMode = .byTruncatingTail
        recordingStatus.font = .systemFont(ofSize: 11); recordingStatus.textColor = .secondaryLabelColor
        // Up to two lines, so a warning about the picture and an audio source fits.
        recordingWarning.font = RecordingBarStyle.warningFont; recordingWarning.textColor = RecordingBarStyle.warningText
        recordingWarning.maximumNumberOfLines = 2; recordingWarning.cell?.truncatesLastVisibleLine = true
        let text = NSStackView(views: [recordingTitle, recordingStatus, recordingWarning]); text.orientation = .vertical; text.alignment = .leading; text.spacing = 2
        pauseButton.target = self; pauseButton.action = #selector(togglePause)
        stopButton.target = self; stopButton.action = #selector(stopRecording)
        micButton.target = self; micButton.action = #selector(toggleMic)
        for button in [pauseButton, stopButton, micButton] { button.bezelStyle = .rounded; button.controlSize = .regular }
        stopButton.contentTintColor = .systemRed
        micButton.toolTip = "Controls this app’s microphone capture independently of your meeting app."
        let controls = NSStackView(views: [micButton, pauseButton, stopButton]); controls.orientation = .horizontal; controls.spacing = 6
        recordingBar.addSubview(text); recordingBar.addSubview(controls)
        text.translatesAutoresizingMaskIntoConstraints = false; controls.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([text.leadingAnchor.constraint(equalTo: recordingBar.leadingAnchor, constant: 16),
            text.centerYAnchor.constraint(equalTo: recordingBar.centerYAnchor),
            text.trailingAnchor.constraint(lessThanOrEqualTo: controls.leadingAnchor, constant: -12),
            text.widthAnchor.constraint(greaterThanOrEqualToConstant: 100),
            controls.centerYAnchor.constraint(equalTo: recordingBar.centerYAnchor),
            controls.trailingAnchor.constraint(equalTo: recordingBar.trailingAnchor, constant: -14)])
        text.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        recordingTitle.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        recordingWarning.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
    }
    private func buildToolbar() {
        toolbar = NSToolbar(identifier: "MeetingArchiveNativeToolbar"); toolbar.delegate = self
        toolbar.displayMode = .iconOnly; toolbar.allowsUserCustomization = false
        searchField.placeholderString = "Search meetings"; searchField.delegate = self
        searchField.setAccessibilityLabel("Search meetings")
        searchField.sendsSearchStringImmediately = true; searchField.sendsWholeSearchString = false
        searchField.controlSize = .regular
        searchField.widthAnchor.constraint(equalToConstant: 220).isActive = true
        for button in [newButton, settingsButton, sidebarButton] { button.bezelStyle = .texturedRounded }
        newButton.image = NSImage(systemSymbolName: "plus", accessibilityDescription: nil); newButton.imagePosition = .imageLeading
        newButton.target = self; newButton.action = #selector(newMeeting); newButton.toolTip = "New Meeting (⌘N)"
        settingsButton.image = NSImage(systemSymbolName: "gearshape", accessibilityDescription: "Settings")
        settingsButton.imagePosition = .imageOnly; settingsButton.target = self; settingsButton.action = #selector(openSettings)
        settingsButton.toolTip = "Settings (⌘,)"
        sidebarButton.image = NSImage(systemSymbolName: "sidebar.left", accessibilityDescription: "Toggle Sidebar")
        sidebarButton.imagePosition = .imageOnly; sidebarButton.target = self; sidebarButton.action = #selector(toggleSidebar)
        sidebarButton.toolTip = "Toggle Sidebar"
        window?.toolbar = toolbar; window?.toolbarStyle = .unified
    }
    func toolbarAllowedItemIdentifiers(_ toolbar: NSToolbar) -> [NSToolbarItem.Identifier] { toolbarDefaultItemIdentifiers(toolbar) }
    func toolbarDefaultItemIdentifiers(_ toolbar: NSToolbar) -> [NSToolbarItem.Identifier] {
        [NSToolbarItem.Identifier("sidebar"), .flexibleSpace, NSToolbarItem.Identifier("search"), NSToolbarItem.Identifier("new"), NSToolbarItem.Identifier("settings")]
    }
    func toolbar(_ toolbar: NSToolbar, itemForItemIdentifier identifier: NSToolbarItem.Identifier, willBeInsertedIntoToolbar flag: Bool) -> NSToolbarItem? {
        let item = NSToolbarItem(itemIdentifier: identifier)
        switch identifier.rawValue {
        case "sidebar": item.view = sidebarButton; item.label = "Toggle Sidebar"
        case "search": item.view = searchField; item.label = "Search Meetings"
        case "new": item.view = newButton; item.label = "New Meeting"
        case "settings": item.view = settingsButton; item.label = "Settings"
        default: return nil
        }
        return item
    }
    func apply(_ snapshot: ArchiveShellSnapshot) {
        self.snapshot = snapshot; snapshotReceived = true
        let newRows = ArchiveSidebarRow.build(snapshot, expanded: expandedProjectIds)
        let highlightedKey = rows.indices.contains(sidebar.selectedRow) ? rows[sidebar.selectedRow].key : nil
        if rows != newRows {
            rows = newRows; sidebar.reloadData()
            if let highlightedKey, let row = rows.firstIndex(where: { $0.key == highlightedKey }) {
                sidebar.selectRowIndexes(IndexSet(integer: row), byExtendingSelection: false)
            }
        }
        updatingSelection = true
        let selectedKey = ArchiveSidebarRow.selectedKey(snapshot, expanded: expandedProjectIds)
        if selectedKey != confirmedSelectionKey {
            confirmedSelectionKey = selectedKey
            if let index = rows.firstIndex(where: { $0.key == selectedKey }) {
                if sidebar.selectedRow != index { sidebar.selectRowIndexes(IndexSet(integer: index), byExtendingSelection: false) }
            } else { sidebar.deselectAll(nil) }
        }
        updatingSelection = false
        libraryView.isHidden = snapshot.view != "home"; web.isHidden = snapshot.view == "home"
        connectionLabel.stringValue = snapshot.connected ? "On this Mac" : "Local service disconnected"
        connectionLabel.textColor = snapshot.connected ? .secondaryLabelColor : .systemOrange
        storageLabel.stringValue = snapshot.freeBytes.map { ByteCountFormatter.string(fromByteCount: Int64(max(0, $0)), countStyle: .file) + " available" } ?? "Local archive"
        storageLabel.toolTip = snapshot.archivePath
        // The page marks transient confirmations as info; only errors and
        // recording messages are red.
        messageLine.apply(snapshot)
        errorLabel.textColor = messageLine.text.isEmpty || messageLine.isError ? .systemRed : .secondaryLabelColor
        errorLabel.stringValue = messageLine.text.isEmpty && !snapshot.connected ? "The local service is disconnected. Your saved recordings remain on this Mac." : messageLine.text
        updateLibrary(); updateRecordingBar(); updateSettings(); refreshControls()
    }
    // interactionEnabled is false once the local service has stopped.
    private var recordingTarget: ArchiveRecordingState? { interactionEnabled ? RecordingCommands.target(snapshot) : nil }
    private var canAct: Bool { interactionEnabled && !quitLocked && !meetingSheetOpen && snapshot?.connected == true && snapshot?.busy != true }
    func setInteractionEnabled(_ enabled: Bool) { interactionEnabled = enabled; refreshControls() }
    func setDataDirectory(_ directory: URL) {
        dataDirectory = directory
        expansionPreferenceKey = "MinuteShelf.ExpandedProjects." + directory.standardizedFileURL.path
        expandedProjectIds = Set(UserDefaults.standard.stringArray(forKey: expansionPreferenceKey!) ?? [])
        if let snapshot { apply(snapshot) }
    }
    private func setProjectExpanded(_ id: String, _ expanded: Bool) {
        guard canAct, let snapshot, snapshot.projects.contains(where: { $0.id == id }) else { return }
        if expanded { expandedProjectIds.insert(id) } else { expandedProjectIds.remove(id) }
        if let key = expansionPreferenceKey { UserDefaults.standard.set(expandedProjectIds.sorted(), forKey: key) }
        // Expansion changes a cell's chevron even for an empty project.
        confirmedSelectionKey = ""; apply(snapshot); sidebar.reloadData(); restoreConfirmedSelection()
    }
    @objc private func toggleProject(_ sender: ArchiveProjectDisclosure) { setProjectExpanded(sender.projectId, !expandedProjectIds.contains(sender.projectId)) }
    func beginQuitLock() {
        if !quitLocked { searchFocusedBeforeQuit = searchIsFocused; searchSelectionBeforeQuit = searchSelection }
        quitLocked = true; refreshControls()
    }
    func endQuitLock() {
        quitLocked = false; refreshControls()
        if searchFocusedBeforeQuit { focusSearch(selection: searchSelectionBeforeQuit) }
        searchFocusedBeforeQuit = false; searchSelectionBeforeQuit = nil
    }
    var searchIsFocused: Bool {
        guard let editor = searchField.currentEditor() else { return window?.firstResponder === searchField }
        return window?.firstResponder === editor
    }
    var searchSelection: NSRange? { (searchField.currentEditor() as? NSTextView)?.selectedRange() }
    var controlsAreLocked: Bool { quitLocked && !searchField.isEnabled && !newButton.isEnabled && !settingsButton.isEnabled && !stopButton.isEnabled }
    var controlsAreRestored: Bool { !quitLocked && searchField.isEnabled && settingsButton.isEnabled }
    func focusSearch(selection: NSRange? = nil) {
        guard interactionEnabled, !quitLocked else { return }
        // A queued navigation must not move the caret backwards while the
        // user is still typing in an already-focused native search field.
        if searchIsFocused { return }
        window?.makeFirstResponder(searchField)
        if let selection, let editor = searchField.currentEditor() as? NSTextView {
            let length = (searchField.stringValue as NSString).length
            let start = min(selection.location, length)
            editor.setSelectedRange(NSRange(location: start, length: min(selection.length, length - start)))
        }
    }
    private func refreshControls() {
        searchField.isEnabled = interactionEnabled && !quitLocked
        sidebar.isEnabled = canAct; library.isEnabled = canAct
        for index in rows.indices {
            guard case .project = rows[index], let cell = sidebar.view(atColumn: 0, row: index, makeIfNecessary: false) else { continue }
            for stack in cell.subviews.compactMap({ $0 as? NSStackView }) {
                for button in stack.arrangedSubviews.compactMap({ $0 as? ArchiveProjectDisclosure }) { button.isEnabled = canAct }
            }
        }
        newButton.isEnabled = canAct && snapshot?.activeRecording == nil; emptyNewButton.isEnabled = newButton.isEnabled
        settingsButton.isEnabled = interactionEnabled && !quitLocked
        sidebarButton.isEnabled = !quitLocked
        let active = recordingTarget
        let controllable = active != nil
        pauseButton.isEnabled = controllable; stopButton.isEnabled = controllable
        micButton.isEnabled = controllable && active?.microphoneSelected == true
        let permissionsEnabled = canAct && snapshot?.settingsChecking != true
        settingsRefresh.isEnabled = permissionsEnabled
        settingsScreenOpen.isEnabled = permissionsEnabled; settingsMicOpen.isEnabled = permissionsEnabled
        settingsScreenRequest.isEnabled = permissionsEnabled && snapshot?.permissions["screenCapture"] != "granted"
        settingsMicRequest.isEnabled = permissionsEnabled && !["granted", "denied", "restricted"].contains(snapshot?.permissions["microphone"] ?? "")
        revealFolder.isEnabled = !quitLocked && !(snapshot?.archivePath.isEmpty ?? true)
        analysisPreferences?.setInteractionEnabled(!quitLocked)
    }
    private func updateLibrary() {
        guard let snapshot else { return }
        let query = searchField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        let filtered = snapshot.meetings.filter { meeting in
            query.isEmpty || meeting.title.localizedStandardContains(query) || meeting.notesPreview.localizedStandardContains(query)
                || snapshot.projects.first(where: { $0.id == meeting.projectId })?.name.localizedStandardContains(query) == true
        }
        if filtered != visibleMeetings {
            let highlightedID = visibleMeetings.indices.contains(library.selectedRow) ? visibleMeetings[library.selectedRow].id : nil
            visibleMeetings = filtered; library.reloadData()
            if let highlightedID, let row = visibleMeetings.firstIndex(where: { $0.id == highlightedID }) {
                library.selectRowIndexes(IndexSet(integer: row), byExtendingSelection: false)
            }
        }
        libraryCount.stringValue = query.isEmpty ? "\(snapshot.meetings.count) \(snapshot.meetings.count == 1 ? "meeting" : "meetings") · Your local archive"
            : "\(filtered.count) \(filtered.count == 1 ? "result" : "results")"
        emptyView.isHidden = !filtered.isEmpty
        emptyTitle.stringValue = query.isEmpty ? "Your meetings, together" : "No matching meetings"
        emptySubtitle.stringValue = query.isEmpty ? "Record a meeting to keep its video, audio, notes, and context in one place." : "Try another title, project, or phrase from your notes."
        emptyNewButton.isHidden = !query.isEmpty
    }
    private func updateRecordingBar() {
        guard let active = snapshot?.activeRecording else { recordingBar.isHidden = true; recordingHeight.constant = 0; return }
        recordingBar.isHidden = false; recordingHeight.constant = active.warning.isEmpty ? 62 : 92
        recordingTitle.stringValue = active.title
        let status = statusLabel(active.status)
        recordingStatus.stringValue = (active.pendingCommand.flatMap(RecordingCommands.pendingLabel) ?? status)
            + (active.microphoneSelected ? " · Microphone " + (active.micEnabled ? "on" : "off") : " · Microphone not recorded")
        recordingStatus.textColor = active.status == "recording" ? .systemRed : .secondaryLabelColor
        recordingWarning.stringValue = active.warning; recordingWarning.isHidden = active.warning.isEmpty; recordingWarning.toolTip = active.warning
        micButton.title = MicrophoneControl.title(recording: active.micEnabled); micButton.isHidden = !active.microphoneSelected
        micButton.image = NSImage(systemSymbolName: active.micEnabled ? "mic.fill" : "mic.slash", accessibilityDescription: nil)
        micButton.imagePosition = .imageLeading
        micButton.setAccessibilityLabel(micButton.title)
        pauseButton.title = active.status == "paused" ? "Resume" : "Pause"
        stopButton.title = active.status == "finalizing" ? "Saving…" : "Stop & Save"
    }
    private func statusLabel(_ status: String) -> String {
        ["starting": "Preparing", "recording": "Recording", "paused": "Paused", "finalizing": "Saving",
         "recorded": "Saved", "partial": "Partially saved · Gaps detected", "failed": "Recording failed", "needs-recovery": "Needs recovery", "unavailable": "Unavailable"][status] ?? status.capitalized
    }
    func numberOfRows(in tableView: NSTableView) -> Int { tableView === sidebar ? rows.count : visibleMeetings.count }
    func tableView(_ tableView: NSTableView, heightOfRow row: Int) -> CGFloat {
        if tableView === library { return 88 }
        if case .heading = rows[row] { return 28 }
        return 32
    }
    func tableView(_ tableView: NSTableView, isGroupRow row: Int) -> Bool {
        guard tableView === sidebar else { return false }
        if case .heading = rows[row] { return true }; return false
    }
    func tableView(_ tableView: NSTableView, shouldSelectRow row: Int) -> Bool {
        guard canAct else { return false }
        if tableView === sidebar, case .heading = rows[row] { return false }
        return true
    }
    func tableView(_ tableView: NSTableView, viewFor tableColumn: NSTableColumn?, row: Int) -> NSView? {
        if tableView === sidebar {
            let row = rows[row], cell = NSTableCellView()
            let label = NSTextField(labelWithString: row.title); label.lineBreakMode = .byTruncatingTail
            label.font = .systemFont(ofSize: 13); cell.textField = label
            if case .heading = row {
                label.font = .systemFont(ofSize: 11, weight: .semibold); label.textColor = .secondaryLabelColor
                cell.addSubview(label); label.translatesAutoresizingMaskIntoConstraints = false
                NSLayoutConstraint.activate([label.leadingAnchor.constraint(equalTo: cell.leadingAnchor, constant: 8), label.centerYAnchor.constraint(equalTo: cell.centerYAnchor), label.trailingAnchor.constraint(equalTo: cell.trailingAnchor, constant: -5)])
            } else {
                let icon = NSImageView(image: NSImage(systemSymbolName: row.symbol, accessibilityDescription: nil) ?? NSImage())
                icon.contentTintColor = .secondaryLabelColor
                var elements: [NSView] = [icon, label]
                if case .project(let project) = row {
                    let expanded = expandedProjectIds.contains(project.id)
                    let disclosure = ArchiveProjectDisclosure(title: "", target: self, action: #selector(toggleProject(_:)))
                    disclosure.projectId = project.id; disclosure.isBordered = false; disclosure.imagePosition = .imageOnly
                    disclosure.image = NSImage(systemSymbolName: expanded ? "chevron.down" : "chevron.right", accessibilityDescription: nil)
                    disclosure.contentTintColor = .secondaryLabelColor; disclosure.isEnabled = canAct
                    disclosure.setAccessibilityLabel((expanded ? "Collapse " : "Expand ") + project.name)
                    disclosure.toolTip = (expanded ? "Hide" : "Show") + " project notes"
                    disclosure.widthAnchor.constraint(equalToConstant: 14).isActive = true
                    elements.insert(disclosure, at: 0)
                }
                let stack = NSStackView(views: elements); stack.spacing = 7; stack.orientation = .horizontal
                cell.addSubview(stack); stack.translatesAutoresizingMaskIntoConstraints = false
                let inset: CGFloat = { if case .projectNote = row { return 34 }; return 6 }()
                NSLayoutConstraint.activate([stack.leadingAnchor.constraint(equalTo: cell.leadingAnchor, constant: inset),
                    stack.trailingAnchor.constraint(equalTo: cell.trailingAnchor, constant: -6), stack.centerYAnchor.constraint(equalTo: cell.centerYAnchor)])
                icon.widthAnchor.constraint(equalToConstant: 17).isActive = true
            }
            // Tooltips are resolved from the current row by the delegate.
            // A cached cell tooltip can otherwise show the prior meeting after
            // a rename, insertion, deletion, or a snapshot reload.
            cell.toolTip = nil; cell.setAccessibilityLabel(row.title); return cell
        }
        let meeting = visibleMeetings[row], cell = NSTableCellView()
        let title = NSTextField(labelWithString: meeting.title); title.font = .systemFont(ofSize: 15, weight: .semibold); title.lineBreakMode = .byTruncatingTail
        let date = displayDate(meeting.createdAt)
        let project = snapshot?.projects.first(where: { $0.id == meeting.projectId })?.name
        let detail = NSTextField(labelWithString: [date, project, statusLabel(meeting.status)].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · "))
        detail.font = .systemFont(ofSize: 11); detail.textColor = .secondaryLabelColor; detail.lineBreakMode = .byTruncatingTail
        let preview = NSTextField(labelWithString: meeting.notesPreview.isEmpty ? "Open meeting notes and recordings" : meeting.notesPreview)
        preview.font = .systemFont(ofSize: 12); preview.textColor = .secondaryLabelColor; preview.lineBreakMode = .byTruncatingTail
        let stack = NSStackView(views: [title, detail, preview]); stack.orientation = .vertical; stack.alignment = .leading; stack.spacing = 7
        cell.addSubview(stack); stack.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([stack.leadingAnchor.constraint(equalTo: cell.leadingAnchor, constant: 16), stack.trailingAnchor.constraint(equalTo: cell.trailingAnchor, constant: -16), stack.centerYAnchor.constraint(equalTo: cell.centerYAnchor)])
        cell.textField = title; cell.toolTip = nil; cell.setAccessibilityLabel(meeting.title + ", " + detail.stringValue)
        return cell
    }
    func tableView(_ tableView: NSTableView, toolTipFor cell: NSCell, rect: NSRectPointer, tableColumn: NSTableColumn?, row: Int, mouseLocation: NSPoint) -> String {
        if tableView === sidebar { return rows.indices.contains(row) ? rows[row].title : "" }
        return visibleMeetings.indices.contains(row) ? visibleMeetings[row].title : ""
    }
    private func canChangeMeeting(_ id: String) -> Bool {
        canAct && snapshot?.activeRecording?.id != id && snapshot?.meetings.first(where: { $0.id == id })?.canChange == true
    }
    private func meetingMenu(inSidebar: Bool, row: Int) -> NSMenu? {
        guard canAct else { return nil }
        if inSidebar {
            guard rows.indices.contains(row) else { return nil }
            if case .deletedMeeting(let meeting) = rows[row] {
                let menu = NSMenu(); menu.autoenablesItems = false
                let restore = NSMenuItem(title: "Restore", action: #selector(restoreMeeting(_:)), keyEquivalent: "")
                restore.target = self; restore.representedObject = meeting.id; menu.addItem(restore)
                return menu
            }
            guard let meeting = rows[row].meeting else { return nil }
            return meetingMenu(meeting)
        }
        guard visibleMeetings.indices.contains(row) else { return nil }
        return meetingMenu(visibleMeetings[row])
    }
    private func meetingMenu(_ meeting: ArchiveMeetingRow) -> NSMenu {
        let menu = NSMenu(); menu.autoenablesItems = false
        for (title, action) in [("Rename…", #selector(renameMeeting(_:))), ("Delete…", #selector(deleteMeeting(_:)))] {
            let item = NSMenuItem(title: title, action: action, keyEquivalent: "")
            item.target = self; item.representedObject = meeting.id; item.isEnabled = canChangeMeeting(meeting.id)
            if !item.isEnabled { item.toolTip = "Stop recording or wait for this meeting’s processing to finish first." }
            menu.addItem(item)
        }
        return menu
    }
    @objc private func renameMeeting(_ sender: NSMenuItem) {
        guard let id = sender.representedObject as? String, canChangeMeeting(id),
              let meeting = snapshot?.meetings.first(where: { $0.id == id }), let window else { return }
        let alert = NSAlert(); alert.messageText = "Rename meeting"
        alert.informativeText = "Enter a name for “\(meeting.title)”. Use up to 300 characters without line breaks."
        let save = alert.addButton(withTitle: "Rename"); alert.addButton(withTitle: "Cancel")
        let field = NSTextField(string: meeting.title); field.frame = NSRect(x: 0, y: 0, width: 360, height: 24)
        field.placeholderString = "Meeting name"; field.setAccessibilityLabel("Meeting name"); field.delegate = self
        alert.accessoryView = field; alert.window.initialFirstResponder = field
        renameTitleField = field; renameSaveButton = save
        save.isEnabled = ArchiveMeetingTitle.normalized(field.stringValue) != nil
        meetingSheetOpen = true; refreshControls()
        alert.beginSheetModal(for: window) { [weak self] response in
            guard let self else { return }
            self.meetingSheetOpen = false; self.renameTitleField = nil; self.renameSaveButton = nil; self.refreshControls()
            guard response == .alertFirstButtonReturn, self.canChangeMeeting(id),
                  let title = ArchiveMeetingTitle.normalized(field.stringValue) else { return }
            self.onAction?("meeting-rename", ["id": id, "title": title])
        }
    }
    @objc private func deleteMeeting(_ sender: NSMenuItem) {
        guard let id = sender.representedObject as? String, canChangeMeeting(id),
              let meeting = snapshot?.meetings.first(where: { $0.id == id }), let window else { return }
        let alert = NSAlert(); alert.messageText = "Delete “\(meeting.title)”?"
        alert.informativeText = "This meeting and its recordings, documents, and generated files will move to Recently Deleted in MinuteShelf. You can restore them from the sidebar. Nothing is permanently erased."
        alert.alertStyle = .warning
        alert.addButton(withTitle: "Move to Recently Deleted"); alert.addButton(withTitle: "Cancel")
        // Return should keep the archive; deleting remains an explicit click.
        alert.buttons[0].keyEquivalent = ""; alert.buttons[1].keyEquivalent = "\r"
        meetingSheetOpen = true; refreshControls()
        alert.beginSheetModal(for: window) { [weak self] response in
            guard let self else { return }
            self.meetingSheetOpen = false; self.refreshControls()
            guard response == .alertFirstButtonReturn, self.canChangeMeeting(id) else { return }
            self.onAction?("meeting-trash", ["id": id])
        }
    }
    @objc private func restoreMeeting(_ sender: NSMenuItem) {
        guard let id = sender.representedObject as? String else { return }
        restoreMeeting(id: id)
    }
    private func restoreMeeting(id: String) {
        guard canAct, let meeting = snapshot?.deletedMeetings.first(where: { $0.id == id }), let window else { return }
        let alert = NSAlert(); alert.messageText = "Restore “\(meeting.title)”?"
        alert.informativeText = "The meeting and all its saved files will return to your meeting library."
        alert.addButton(withTitle: "Restore"); alert.addButton(withTitle: "Cancel")
        meetingSheetOpen = true; refreshControls()
        alert.beginSheetModal(for: window) { [weak self] response in
            guard let self else { return }
            self.meetingSheetOpen = false; self.refreshControls(); self.restoreConfirmedSelection()
            guard response == .alertFirstButtonReturn, self.canAct,
                  self.snapshot?.deletedMeetings.contains(where: { $0.id == id }) == true else { return }
            self.onAction?("meeting-restore", ["id": id])
        }
    }
    private func displayDate(_ value: String) -> String {
        let format = ISO8601DateFormatter(); format.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        var date = format.date(from: value)
        if date == nil { format.formatOptions = [.withInternetDateTime]; date = format.date(from: value) }
        guard let date else { return value }
        let display = DateFormatter(); display.dateStyle = .medium; display.timeStyle = .short
        return display.string(from: date)
    }
    func tableViewSelectionDidChange(_ notification: Notification) {
        // Selection is visual feedback only until the bridge confirms draft
        // saving and publishes navigation. Keyboard selection remains useful.
        guard !updatingSelection, canAct else { return }
    }
    @objc private func sidebarClicked() {
        guard canAct, sidebar.selectedRow >= 0 else { return }
        switch rows[sidebar.selectedRow] {
        case .library: onAction?("library", [:])
        case .project(let project): setProjectExpanded(project.id, true); onAction?("project", ["id": project.id])
        case .meeting(let meeting), .projectNote(_, let meeting): onAction?("meeting", ["id": meeting.id])
        case .deletedMeeting(let meeting): restoreMeeting(id: meeting.id)
        case .newProject: onAction?("new-project", [:])
        case .heading: break
        }
    }
    @objc private func libraryClicked() {
        guard canAct, library.selectedRow >= 0, visibleMeetings.indices.contains(library.selectedRow) else { return }
        onAction?("meeting", ["id": visibleMeetings[library.selectedRow].id])
    }
    func restoreConfirmedSelection() {
        guard let snapshot else { return }
        updatingSelection = true
        let key = ArchiveSidebarRow.selectedKey(snapshot, expanded: expandedProjectIds)
        if let row = rows.firstIndex(where: { $0.key == key }) { sidebar.selectRowIndexes(IndexSet(integer: row), byExtendingSelection: false) }
        else { sidebar.deselectAll(nil) }
        updatingSelection = false
    }
    func controlTextDidChange(_ obj: Notification) {
        if let field = obj.object as? NSTextField, field === renameTitleField {
            renameSaveButton?.isEnabled = ArchiveMeetingTitle.normalized(field.stringValue) != nil
            return
        }
        guard obj.object as? NSSearchField === searchField, !quitLocked else { return }
        updateLibrary()
        if snapshot?.view != "home" { onAction?("search", [:]) }
    }
    @objc private func newMeeting() { guard canAct, snapshot?.activeRecording == nil else { return }; onAction?("new", [:]) }
    @objc private func openSettings() { guard interactionEnabled, !quitLocked else { return }; onSettings?() }
    @objc private func toggleSidebar() { guard !quitLocked else { return }; split.toggleSidebar(nil) }
    @objc private func togglePause() {
        guard let active = recordingTarget else { return }
        onAction?(active.status == "paused" ? "resume" : "pause", ["id": active.id])
    }
    @objc private func toggleMic() {
        guard let active = recordingTarget, active.microphoneSelected else { return }
        onAction?("mic", ["id": active.id, "enabled": !active.micEnabled])
    }
    @objc private func stopRecording() {
        guard let active = recordingTarget else { return }
        onAction?("stop", ["id": active.id])
    }
    // Without a tab, Settings opens on the tab last shown, as ⌘, does on macOS.
    func showSettings(tab: String? = nil, refresh: Bool = true) {
        constructSettings(); updateSettings(); refreshControls()
        if let tab, let tabs = settingsTabs, tabs.tabViewItems.contains(where: { $0.identifier as? String == tab }) {
            tabs.selectTabViewItem(withIdentifier: tab)
        }
        settingsWindow?.makeKeyAndOrderFront(nil)
        if refresh && canAct {
            onAction?("settings-refresh", [:])
            analysisPreferences?.refreshModelCatalogsIfNeeded()
        }
    }
    func refreshPermissionsAfterActivation() {
        // Returning from System Settings only rechecks access; it never prompts
        // or refreshes model catalogs. Permission requests remain user actions.
        guard settingsWindow?.isVisible == true, canAct, snapshot?.settingsChecking != true else { return }
        onAction?("settings-refresh", [:])
    }
    func stopCodexConnection() { analysisPreferences?.stopCodexConnection() }
    func tabView(_ tabView: NSTabView, didSelect tabViewItem: NSTabViewItem?) {
        // NSTabView owns plain views, so NSViewController appearance callbacks
        // do not restart the polling that stopped while Analysis was hidden.
        guard tabViewItem?.identifier as? String == "analysis" else { return }
        analysisPreferences?.refreshSpeechSetup()
    }
    // Analysis settings save as they change; only a change that failed
    // validation is still unsaved, and closing must not drop it silently.
    func windowShouldClose(_ sender: NSWindow) -> Bool {
        guard sender === settingsWindow, let analysis = analysisPreferences, let reason = analysis.unsavedReason else { return true }
        settingsTabs?.selectTabViewItem(withIdentifier: "analysis")
        let alert = NSAlert(); alert.alertStyle = .warning
        alert.messageText = "An Analysis setting was not saved"
        alert.informativeText = reason + " Keep editing to correct it, or discard the change and keep the saved settings."
        alert.addButton(withTitle: "Keep Editing"); alert.addButton(withTitle: "Discard Change")
        alert.beginSheetModal(for: sender) { response in
            guard response == .alertSecondButtonReturn else { return }
            analysis.discardUnsavedChanges(); sender.close()
        }
        return false
    }
    private func constructSettings() {
        guard settingsWindow == nil else { return }
        let panel = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 700, height: 570), styleMask: [.titled, .closable, .resizable], backing: .buffered, defer: false)
        panel.title = "MinuteShelf Settings"; panel.isReleasedWhenClosed = false; panel.center()
        panel.contentMinSize = NSSize(width: 660, height: 520); panel.delegate = self
        let tabs = NSTabView(); tabs.tabViewType = .topTabsBezelBorder; tabs.delegate = self; settingsTabs = tabs
        let general = NSTabViewItem(identifier: "general"); general.label = "General"; general.view = NSView()
        tabs.addTabViewItem(general)
        if let dataDirectory {
            let analysis = AnalysisPreferencesViewController(dataDirectory: dataDirectory)
            analysis.localSTTRequest = { [weak self] install in
                guard let request = self?.localSTTRequest else { throw NSError(domain: "LocalSTT", code: 1, userInfo: [NSLocalizedDescriptionKey:"The local service is unavailable."]) }
                return try await request(install)
            }
            analysisPreferences = analysis
            let item = NSTabViewItem(identifier: "analysis"); item.label = "Analysis"; item.view = analysis.view
            tabs.addTabViewItem(item)
        }
        if let content = panel.contentView { content.addSubview(tabs); pin(tabs, to: content, inset: 16) }
        let body = NSStackView(); body.orientation = .vertical; body.alignment = .leading; body.spacing = 14
        let storageTitle = NSTextField(labelWithString: "Archive Storage"); storageTitle.font = .systemFont(ofSize: 15, weight: .semibold)
        settingsPath.font = .systemFont(ofSize: 12); settingsPath.isSelectable = true; settingsPath.lineBreakMode = .byTruncatingMiddle
        settingsSpace.font = .systemFont(ofSize: 12); settingsSpace.textColor = .secondaryLabelColor
        revealFolder.bezelStyle = .rounded; revealFolder.target = self; revealFolder.action = #selector(revealArchive)
        let permissionTitle = NSTextField(labelWithString: "Permissions"); permissionTitle.font = .systemFont(ofSize: 15, weight: .semibold)
        for (button, scope, label, request) in [
            (settingsScreenRequest, 0, "Request screen and system audio access", true),
            (settingsScreenOpen, 0, "Open screen and system audio settings", false),
            (settingsMicRequest, 1, "Request microphone access", true),
            (settingsMicOpen, 1, "Open microphone settings", false)
        ] {
            button.bezelStyle = .rounded; button.controlSize = .small
            button.target = self; button.tag = scope
            button.action = request ? #selector(requestPermission(_:)) : #selector(openPermissionSettings(_:))
            button.setAccessibilityLabel(label)
        }
        settingsScreenRequest.toolTip = "Ask macOS for screen and system audio access. If a prompt does not appear, use Open Settings."
        settingsMicRequest.toolTip = "Ask macOS for microphone access. Previously denied access must be changed in System Settings."
        let screenActions = NSStackView(views: [settingsScreenRequest, settingsScreenOpen]); screenActions.spacing = 6
        let micActions = NSStackView(views: [settingsMicRequest, settingsMicOpen]); micActions.spacing = 6
        let grid = NSGridView(views: [[NSTextField(labelWithString: "Screen & System Audio"), settingsScreen, screenActions],
            [NSTextField(labelWithString: "Microphone"), settingsMic, micActions],
            [NSTextField(labelWithString: "Accessibility"), settingsAccessibility, NSGridCell.emptyContentView]])
        grid.columnSpacing = 14; grid.rowSpacing = 12
        grid.rowAlignment = .firstBaseline
        for field in [settingsScreen, settingsMic, settingsAccessibility] { field.font = .systemFont(ofSize: 12); field.textColor = .secondaryLabelColor }
        settingsRefresh.bezelStyle = .rounded; settingsRefresh.target = self; settingsRefresh.action = #selector(checkPermissions)
        let hint = NSTextField(wrappingLabelWithString: "Choose Request Access to show the macOS prompt, or Open Settings to enable MinuteShelf. \(DistributionSigning.accessAfterUpdate(DistributionSigning.kind)) An enabled switch alone does not confirm access. Restart if macOS asks, then check again. Microphone recording is separate from your meeting app’s mute control. Accessibility access is not needed.")
        hint.font = .systemFont(ofSize: 11); hint.textColor = .secondaryLabelColor
        settingsError.font = .systemFont(ofSize: 11); settingsError.textColor = .systemRed; settingsError.isSelectable = true
        for item in [storageTitle, settingsPath, settingsSpace, revealFolder, permissionTitle, grid, settingsRefresh, hint, settingsError] { body.addArrangedSubview(item) }
        general.view?.addSubview(body); body.translatesAutoresizingMaskIntoConstraints = false
        if let view = general.view {
            NSLayoutConstraint.activate([body.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 26),
                body.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -26), body.topAnchor.constraint(equalTo: view.topAnchor, constant: 24),
                body.bottomAnchor.constraint(lessThanOrEqualTo: view.bottomAnchor, constant: -20)])
            settingsPath.widthAnchor.constraint(equalTo: body.widthAnchor).isActive = true
            hint.widthAnchor.constraint(equalTo: body.widthAnchor).isActive = true
            settingsError.widthAnchor.constraint(equalTo: body.widthAnchor).isActive = true
        }
        settingsWindow = panel
    }
    private func updateSettings() {
        guard let snapshot else { return }
        settingsPath.stringValue = snapshot.archivePath.isEmpty ? "Archive location unavailable" : snapshot.archivePath
        settingsPath.toolTip = snapshot.archivePath
        settingsSpace.stringValue = snapshot.freeBytes.map { ByteCountFormatter.string(fromByteCount: Int64(max(0, $0)), countStyle: .file) + " available on the archive volume" } ?? ""
        let labels = ["granted": "Allowed", "not-granted": "Not allowed", "not-determined": "Not requested", "denied": "Denied", "restricted": "Restricted by macOS", "not-required": "Not required"]
        settingsScreen.stringValue = labels[snapshot.permissions["screenCapture"] ?? ""] ?? "Not checked"
        settingsMic.stringValue = labels[snapshot.permissions["microphone"] ?? ""] ?? "Not checked"
        settingsAccessibility.stringValue = labels[snapshot.permissions["accessibility"] ?? ""] ?? "Not required"
        settingsRefresh.title = snapshot.settingsChecking ? "Checking…" : "Check Permissions"
        settingsError.stringValue = snapshot.settingsError
    }
    @objc private func checkPermissions() { guard canAct, snapshot?.settingsChecking != true else { return }; onAction?("settings-refresh", [:]) }
    @objc private func requestPermission(_ sender: NSButton) {
        guard canAct, sender.isEnabled, snapshot?.settingsChecking != true else { return }
        onAction?("settings-request-permission", ["permission": sender.tag == 0 ? "screen" : "microphone"])
    }
    @objc private func openPermissionSettings(_ sender: NSButton) {
        guard canAct, sender.isEnabled, snapshot?.settingsChecking != true else { return }
        onAction?("settings-open-permission", ["permission": sender.tag == 0 ? "screen" : "microphone"])
    }
    @objc private func revealArchive() {
        guard !quitLocked, let path = snapshot?.archivePath, path.hasPrefix("/"), FileManager.default.fileExists(atPath: path) else { return }
        NSWorkspace.shared.selectFile(nil, inFileViewerRootedAtPath: path)
    }
    func smokeStructure() -> [String: Bool] {
        constructSettings() // No show, refresh, API calls, or permission prompts.
        return ["sidebar": sidebar.window === window && split.splitViewItems.count == 2,
            "toolbar": window?.toolbar === toolbar && toolbar.items.count >= 4,
            "nativeSearch": searchField.window === window,
            "stateSnapshot": snapshotReceived, "nativeLibrary": library.window === window && !libraryView.isHidden,
            "nativeSettings": settingsWindow?.title == "MinuteShelf Settings"]
    }
}
