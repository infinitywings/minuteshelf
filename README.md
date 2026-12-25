<p align="center">
  <img src="design/brand/meeting-archive-app-icon-v1.png" alt="MinuteShelf — a folder with an audio waveform" width="128">
</p>

<h1 align="center">MinuteShelf</h1>

<p align="center"><strong>Meetings, kept in context.</strong></p>
<p align="center">A local-first, bot-free meeting recorder for macOS.<br>Your recordings stay on your Mac. You choose where AI runs.</p>

<p align="center">
  <strong>Local first</strong> · <strong>No meeting bot</strong> · <strong>macOS 15+</strong> · <strong>Apple Silicon</strong> · <strong>MIT</strong>
</p>

<p align="center">
  <a href="https://github.com/infinitywings/minuteshelf/releases/tag/v0.4.1">Download for Mac</a> ·
  <a href="#get-started">Get started</a> ·
  <a href="#a-quick-look">Screenshots</a> ·
  <a href="#choose-your-models">Models</a> ·
  <a href="#capture-support">Capture support</a> ·
  <a href="#roadmap">Roadmap</a> ·
  <a href="#contributing">Contributing</a>
</p>

MinuteShelf keeps the original meeting on your Mac, then helps you revisit it with transcripts, selected screen images, and notes linked to their sources. Group related meetings into projects and keep the background documents beside the conversation.

**No extra participant. No Zoom integration to authorize.** MinuteShelf records the window or display and audio sources you select on your Mac. It does not join the meeting, invite a recording bot, require a Zoom plugin, or ask you to connect your Zoom account. macOS screen/microphone permissions and your meeting's recording policy still apply.

**Privacy by default, model choice by task.** Capture and storage are local. Use local models for local inference, or explicitly allow a remote provider for STT, VLM, or LLM work. Remote analysis sends only the content categories you approve; signing in or saving a model choice does not upload a meeting.

**Status:** 0.4.1 development preview. 0.4.1 fixes defects found by an independent code review and by two independent end-to-end test runs on synthetic recordings (recording health reporting, recovery after a recorder crash, the agent access boundary, the upload review, transcript timing). It has not been installed or used for a live recording yet. Since 0.2.0 the 0.4 line shows audio problems during a recording and notifies you about them, records system audio by default, applies Analysis settings as you change them, chooses local transcription windows at pauses instead of every 30 seconds, and adds a read-only MCP server with a Claude Code plugin, Codex setup and three skills, plus a pre-meeting context pack whose glossary helps the local transcriber on English speech. The automated tests pass, and the recorder, playback audio, export and Neural Engine transcription were used on one short real recording on one Mac (M4, macOS 27) with an earlier 0.2.x build of the same recorder. The glossary was measured on one English and one mostly Chinese recording; it is applied to English speech only. The agent tools were exercised with Claude Code 2.1 and Codex 0.164 on test data. Its legacy bundle identifier and storage path are retained so existing installations keep their data and credential scope.

## Record once. Choose how to understand it.

Capture stays local. After the meeting, choose a **speech model (STT)**, a **vision model (VLM)**, and a **summary model (LLM)** independently. Keep the original files and rerun analysis when your models or context change.

<p align="center">
  <img src="docs/assets/minuteshelf-workflow.svg" alt="MinuteShelf workflow: local screen and audio recording enters one meeting folder. STT turns audio into transcripts; VLM turns selected frames into visual evidence. LLM combines both with notes and optional documents. Results link back to playback and can be organized by project or exported. Model providers are chosen separately for each task." width="1100">
</p>

## A quick look

Interface examples from an isolated synthetic demo of 0.1.10. Version 0.1.12 simplifies playback to one continuous audio track and adds expandable project notes in the sidebar. Transcript and summary examples are fixtures, not results from a real meeting or a model-quality benchmark. Click a screenshot to view it at full size.

<table>
  <tr>
    <td width="50%"><strong>Keep related meetings together</strong><br>Browse a project's meetings and notes in one place.<br><a href="docs/assets/screenshot-project.webp"><img src="docs/assets/screenshot-project.webp" alt="Project view with two synthetic research meetings and chronological notes" width="520"></a></td>
    <td width="50%"><strong>Review notes with evidence</strong><br>Check summary items against their source references.<br><a href="docs/assets/screenshot-notes.webp"><img src="docs/assets/screenshot-notes.webp" alt="A clearly labeled synthetic summary with transcript and screen evidence references" width="520"></a></td>
  </tr>
  <tr>
    <td><strong>Return to the recording</strong><br>Inspect the original screen content on the meeting timeline.<br><a href="docs/assets/screenshot-playback.webp"><img src="docs/assets/screenshot-playback.webp" alt="Playback of a synthetic research slide with the meeting timeline and audio controls" width="520"></a></td>
    <td><strong>Keep the supporting material</strong><br>Import background documents and choose media exports.<br><a href="docs/assets/screenshot-files.webp"><img src="docs/assets/screenshot-files.webp" alt="Meeting files view showing imported synthetic documents and media export controls" width="520"></a></td>
  </tr>
</table>

## Why MinuteShelf?

- **Keep the meeting participant list unchanged.** Capture on your Mac without adding a bot, connecting your Zoom account, or installing a Zoom integration.
- **Keep the original.** Save the selected window or display, microphone, and system audio locally. Analysis can be retried without overwriting the recording.
- **Record first. Analyze later.** The Swift recorder runs separately from the interface and analysis workers. Heavy AI work happens after the meeting.
- **Follow a note back to its source.** Review transcript and screen references on the meeting timeline. Missing video remains a visible gap.
- **Keep a project together.** Organize meetings, your notes, and imported documents.
- **Choose where analysis runs.** Use local speech recognition and choose local or remote providers separately for screen understanding and summaries.
- **Take your files with you.** Each meeting has its own folder. Export a combined MP4 or an audio-only M4A while retaining separate source recordings.

## A meeting, from start to shelf

1. **Choose and preview** a window or display, then select microphone and system audio separately.
2. **Record** while taking notes and adding bookmarks. The menu bar keeps the recording status visible.
3. **Save** the meeting and assign it to a project. Add documents when useful.
4. **Review & analyze** when ready. Review which content may leave your Mac, then start the full analysis, or **Transcript only** to transcribe and stop. A connection that is missing is named there, before anything starts.
5. **Revisit** the recording, inspect the evidence behind a note, or export the meeting.

Closing the app window leaves recording running. Quitting asks to stop and save; if a recording is still being saved, quitting waits for it to finish. The recorder's microphone switch is independent of Zoom's mute button. Current system-audio capture includes **all system audio**, not just the meeting application.

## Get started

### Download and install

Download the [Apple Silicon DMG](https://github.com/infinitywings/minuteshelf/releases/download/v0.4.1/MinuteShelf-0.4.1-macOS-arm64.dmg), open it, and drag **MinuteShelf** into **Applications**. A ZIP and SHA-256 checksums are available on the [release page](https://github.com/infinitywings/minuteshelf/releases/tag/v0.4.1). Requires an M-series Mac and macOS 15+; Node.js and Codex are included.

This development preview is **ad-hoc signed, without Apple notarization**. macOS may block the first launch; if you trust the downloaded copy, use **System Settings → Privacy & Security → Open Anyway**. You do not need to disable Gatekeeper.

**Upgrading from Meeting Archive:** stop and save recordings, quit the old app, and move the old **Meeting Archive.app** out of Applications before installing **MinuteShelf.app**. Keep the data folder. Both names use the same bundle identifier, so avoid leaving two launchable copies in Applications. Recheck screen and microphone permissions in the new app; an enabled system toggle alone does not prove access survived an update. See the [installation and permission guide](docs/INSTALL.md).

### Build the macOS app

You need an **Apple Silicon Mac**, **macOS 15 or later**, **Xcode Command Line Tools**, and **Node.js 20+**.

```sh
git clone https://github.com/infinitywings/minuteshelf.git
cd minuteshelf
```

Then build from the repository root:

```sh
npm run vendor:node
npm run vendor:codex
npm run build:app
npm run start:app
```

The vendor commands download and verify pinned runtimes. The build produces `.build/MinuteShelf.app`, including the native helpers, Node backend, and Codex runtime. There are currently no external npm dependencies to install.

To create a local DMG and ZIP:

```sh
npm run package:app
```

Open the resulting DMG in `dist/` and drag **MinuteShelf** to **Applications**. Local builds are **not Apple-notarized**. After rebuilding or replacing the app, recheck recording access inside the installed app.

#### Keep permissions across updates

By default a build is ad-hoc signed, and macOS asks for Screen Recording and Microphone access again after every update. To keep the access, create a local signing identity once, before you build:

```sh
npm run setup:signing
```

Every later `npm run build:app` signs with it. Authorize the first such build once more. The [installation guide](docs/INSTALL.md#keep-permissions-across-updates) describes what the command creates and how to protect it.

The app requests screen/system-audio access and, when enabled, microphone access. When a recording starts while the app is open, it also asks for notification permission, which it uses to tell you when the meeting picture stops being recorded. Accessibility permission is not required by the current recorder. Inform participants before recording and follow the meeting's policy.

### Run the development interface

```sh
npm run build:native
npm start
```

Open the local access link printed by the server. This mode uses `data/` in the repository. The packaged app uses `~/Library/Application Support/Meeting Archive`. `MEETING_DATA` can select another directory; these locations are not automatically merged or migrated.

## Choose your models

Configure **STT**, **VLM**, and **LLM** independently in **Settings → Analysis**. Each task has its own provider and model; API connectors also expose an endpoint and authentication settings. Local and cloud modules can be mixed in one analysis run, subject to your upload choices.

| Task | Implemented options | Setup |
| --- | --- | --- |
| **STT — audio → transcript** | **Qwen3-ASR-1.7B on the Neural Engine** by default (Chinese and English only); Qwen3-ASR-1.7B MLX, a dedicated STT API, or transcript import | Both local options need **Install / Update Local STT…** in Settings → Analysis → Speech recognition. The Neural Engine model is a separate download of about 2.7 GB, checked against pinned SHA-256 checksums, followed by a short self-test. The MLX option also requires Python 3.11+. API transcription needs an endpoint and any required credentials. |
| **VLM — selected frames → visual evidence** | Codex, Claude Code, Anthropic API, OpenAI-compatible endpoints, local Ollama | Select an image-capable model available to your account/runtime. Remote image processing requires image-upload permission. |
| **LLM — evidence + context → notes** | Codex, Claude Code, Anthropic API, OpenAI-compatible endpoints, local Ollama | Select independently from the VLM. Review permissions for transcripts, notes, and any included background documents. |

For example, use **Qwen locally for STT**, an **image-capable cloud model for VLM**, and a **different local or cloud model for LLM summaries**. These are independently configurable routes, not a requirement to install one fixed model stack. The same compatible provider can also serve both VLM and LLM tasks.

Use **Connect Codex** for the bundled runtime's browser sign-in. Claude Code requires the official native CLI and its provider-specific credential field. API providers have separate key and endpoint settings. Credentials are stored in macOS Keychain by the native app; account access and usage limits depend on the provider.

Model fields accept custom identifiers. Codex and Claude offer refreshable catalogs; a listed model is not proof of account access. Saving preferences or signing in does not start analysis or upload a meeting.

The Neural Engine speech engine runs a self-test before its first transcription. If the model does not run on the Neural Engine, transcription stops and shows the measured numbers instead of running slowly on the CPU. Its accuracy has not been measured against reference transcripts.

Screen analysis currently samples a bounded set of images from the saved video. It does not send an entire audio/video recording to a coding agent and assume it will transcribe it. Local Qwen timestamps currently describe chunks, not word-level alignment. Stable whole-meeting speaker separation and automatic real-name assignment are still on the roadmap.

## Use with Claude Code and Codex

MinuteShelf includes an MCP server, a Claude Code plugin and Codex skills, so you can prepare meetings with Claude Code or Codex, start and stop recordings from the chat, and ask about meetings afterwards. Four skills come with it:

- **meeting-prep** prepares a meeting. The agent gathers background from the calendar, mail, documents and earlier meetings you point it to, then gives MinuteShelf a context pack: a glossary of names, acronyms and terms, spelled as they should appear in the transcript, and a brief with its sources.
- **meeting-record** records. Open the meeting, then ask the agent to start: it records the window you name, or your Zoom meeting, tells you what is being recorded, reports problems when it checks, and stops when you say so. MinuteShelf then makes a transcript if its speech provider is ready, and the agent reads it.
- **meeting-recall** finds meetings and answers questions from the transcript, screen events and your notes. Every answer cites evidence ids, such as `t000123` for a transcript line and `v000004` for a screen event.
- **meeting-summary** writes or checks a summary of one meeting in the chat, with the same evidence rules as the app's own analysis.

The agents need a transcript, not a finished analysis. A **Transcript only** run is enough, and a transcript stays readable when a later step of the analysis fails: MinuteShelf then tells the agent that the screens or summary are missing, and why.

Each meeting's **Files** tab has a switch, **Claude Code and Codex can read this meeting through MinuteShelf**, on by default. When it is off, the server shows only the meeting's id and that access is off. The switch controls what MinuteShelf offers. It cannot stop an agent that you allow to read files on this Mac from opening the meeting folder directly.

**Glossary and brief.** A pack lands on the meeting's **Files** tab under **Meeting context**, or, for a meeting not yet recorded, under **Prepared meeting** in the New meeting form, where you attach it when you start recording. You can also type terms there yourself, one per line. The Neural Engine transcriber receives the terms only, never the brief, and uses them on English speech only; the MLX transcriber and a speech-to-text API do not use them. Terms are applied when the meeting is analysed: after changing them, run **Review & analyze** again. How much the glossary improves accuracy is still being measured.

**What a glossary can get wrong.** A term can replace a word or a name that sounds like it. In a test recording with the term SINDy in the glossary, the spoken name Cindy was written as SINDy. Leave out terms that sound like ordinary words or like names that will also be spoken. In the analysis, transcript lines decoded with the glossary carry a **Glossary** mark: check names and terms in them against the audio.

**Recording from an agent.** MinuteShelf must be open. An agent's start needs no confirmation in the app; MinuteShelf shows its menu bar item, a notification and, on the meeting, which agent started it. It refuses when a recording already runs, a macOS permission is missing or less than 5 GB is free, and it never opens a permission dialog for an agent. To list what can be recorded, the agent sees the titles of the windows on your screen. When agent access is off for the meeting, an agent can still stop the recording and see whether it runs, for how long and any warning, but not its id or title, and it cannot add bookmarks; having started the recording makes no difference. After an agent's stop, MinuteShelf makes a transcript only with a speech provider on this Mac and only when agent access is on. It never uploads audio for this: with an online provider you start the transcript yourself, after the upload review. To turn all of this off, switch off **Claude Code and Codex can start and stop recordings** on any meeting's **Files** tab.

The agents can also add a prepared meeting and a context pack, and MinuteShelf checks each one before applying it. They cannot change or delete a saved recording or save a summary, notes or to-dos back to MinuteShelf. Content from meetings is treated as data, and the skills tell the agent never to send, invite, post or edit anything elsewhere because of it unless you ask in the chat. See [setup steps](docs/INSTALL.md#use-with-claude-code-and-codex).

## Your archive, on disk

Choose **Open in Finder** from a meeting to see its files together:

```text
meetings/<meeting-id>/
├── manifest.json          # Sources, media segments, timestamps, and known gaps
├── user_notes.md
├── raw/                   # Original video, separate audio, and capture events
├── context/
│   └── documents/         # Imported originals and their provenance
├── outputs/<run-id>/      # Transcripts, selected frames, notes, and job state
└── exports/<export-id>/    # Combined MP4 / M4A and export reports
```

Imported documents are copied into the archive. Current analysis reads text files and text-layer PDFs; scanned PDFs and full Office-document parsing need further work. Background context remains distinct from what was actually said or shown in the meeting.

Original recordings are retained by default. Analysis runs and exports have separate outputs.

The first time you play a meeting, MinuteShelf prepares one continuous combined audio track. You can watch the picture while the audio is prepared. **Cancel** stops a preparation or export, and **Retry preparation** starts a new one. Jobs for different meetings wait in a queue, and a job that stops making progress fails by itself. A new recording interrupts export work. Project grouping and chronological note views are implemented; automatic AI summaries across multiple meetings are not yet available.

## Privacy and control

MinuteShelf records from your Mac; it does not join Zoom as a participant or use a Zoom account integration to record. The capture path requires macOS permissions, with no Zoom OAuth, plugin, or bot invitation to configure.

The archive service binds to `127.0.0.1` with access-token and Host/Origin checks. Recording does not require cloud AI or a MinuteShelf cloud account. Model installation and remote analysis are explicit actions, with content categories and destinations reviewed before analysis starts.

Choosing a remote provider sends the approved content to that provider. Choosing local providers keeps inference local after their dependencies and models are installed. The archive service does not expose an MCP endpoint. Imported background documents are subject to the same analysis upload choices as the meeting content.

The default archive is outside the repository and common cloud-sync folders. Your own backup or synchronization settings still determine where copies may go. These are concrete privacy controls, not a promise that choosing a cloud provider keeps the approved data on your device.

## Capture support

**Zoom receiving a share:** a controlled 10-minute test captured a second participant's shared content in the Zoom desktop window, including changing slides, code, and small highlights. The sender was a separate browser participant on the **same Mac**, with audio disabled. This is not yet a cross-device, audio/video-sync, or long-meeting reliability certification.

**Zoom presenting from this Mac:** the original Zoom meeting window can become unavailable to capture while sharing. Select the **actual document/application window** or explicitly choose **Entire display** instead. A controlled test of the actual shared document window passed. Recording does **not** automatically follow Zoom's chosen sharing source; changing the recorder's source currently requires stopping and selecting again.

MinuteShelf never silently expands a window recording to the whole display. A hidden, suspended, protected, or unavailable source can leave a gap. If the video or audio stream stops with an error, the recorder retries the same source a limited number of times and keeps the other stream recording. Missing picture is recorded as a gap, also when macOS stops delivering frames without an error. A notification appears after about 10 seconds without picture, and the meeting page shows how much picture and audio was recorded. These recovery behaviors have passed automated tests with injected errors, not yet a live meeting. See [capture support and planned share following](docs/CAPTURE_SUPPORT.md) for the tested boundaries and proposed improvements.

## How it works

The desktop shell and settings use **AppKit**. The meeting interface runs in **WKWebView**. **ScreenCaptureKit** and **AVFoundation** handle native capture and media export, while a bundled **Node.js** backend manages archives and analysis. The recorder writes media directly to disk instead of sending full-resolution frames through the web interface.

The [workflow diagram](docs/assets/minuteshelf-workflow.svg) is an editable SVG. Screenshots show the actual interface with synthetic data; they do not imply that the roadmap items below are complete.

## Roadmap

- [x] Explicit window/display selection, separate audio sources, segmented recording, and timeline playback.
- [x] Projects, notes, bookmarks, document import, and media export.
- [x] Provider adapters, manual analysis runs, retryable stages, and evidence references.
- [ ] Confirmed source switching during a recording; investigate Zoom share-source suggestions.
- [ ] Mixed Chinese/English meeting evaluation, whole-meeting diarization, and better alignment.
- [ ] Adaptive visual indexing, OCR/region crops, and better handling of brief or small changes.
- [ ] Email/document connectors, cross-meeting AI project summaries, and task tracking.
- [ ] Cross-device sharing tests, long recordings, audio/video sync, and recovery acceptance.
- [x] Downloadable DMG/ZIP development previews with checksums and an upgrade guide.
- [ ] Developer ID signing and Apple notarization.

An implemented adapter is not a model-quality guarantee. Provider protocol tests use local test services; real account access and representative meeting quality still need separate validation.

## Contributing

Contributions to recording reliability, accessibility, multilingual evaluation, and source-grounded summaries are welcome. Keep changes focused and describe both the behavior changed and the evidence used to test it.

See [Contributing](CONTRIBUTING.md) for the public-file policy and validation, and [Security](SECURITY.md) for private vulnerability reports. Meeting archives, credentials, local reports, and generated builds do not belong in Git.

Start with `native/` for capture and the app shell, `server/` for archives and analysis, `web/` for the meeting interface, and `test/` for backend regressions.

```sh
npm test
```

For native/media changes, choose the relevant scripts in [package.json](package.json), such as `test:native`, `test:export`, or `test:playback-webkit`. Native tests may launch visible helper apps; read the script before running it. Use synthetic recordings and test services rather than private meetings or paid cloud calls in regression tests.

When reporting a capture issue, include app/macOS/meeting-client versions, the selected source type, whether you were presenting or receiving, and a synthetic reproduction. Remove credentials, meeting links, participant details, and private content from logs or screenshots before posting.

## License and acknowledgments

[MIT](LICENSE). This project began as a derivative of [clawd-scribe](https://github.com/clawdbotatg/clawd-scribe), whose copyright and license notices are retained. See [Third-party notices](THIRD_PARTY_NOTICES.md) for runtime and model boundaries. Zoom and the listed AI providers are independent services; this project is not affiliated with them.
