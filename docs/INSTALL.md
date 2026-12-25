# Install or update MinuteShelf

Version **0.4.1 development preview** supports Apple Silicon Macs running macOS 15 or later. Download the DMG, ZIP, installation notes, and SHA-256 file from the [GitHub release](https://github.com/infinitywings/minuteshelf/releases/tag/v0.4.1).

## New installation

1. Download `MinuteShelf-0.4.1-macOS-arm64.dmg`.
2. Open it and drag **MinuteShelf.app** to **Applications**.
3. Eject the disk image and open **MinuteShelf** from Applications.
4. Use **Settings → General → Permissions** to request access when needed. Grant Screen & System Audio Recording for screen capture, and Microphone if you enable that source. Accessibility is not required by the current recorder.
5. The first time a recording starts while the app is open, macOS asks whether MinuteShelf may send notifications. Allow them if you want to be told when the meeting picture stops being recorded. Recording works without them.

The ZIP contains the same app. Unzip it and move **MinuteShelf.app** to Applications. Do not run from inside the mounted DMG or keep editing the app bundle after installation.

Node.js and Codex are bundled. Local speech recognition needs an explicit model installation. The default Neural Engine engine downloads about 2.7 GB and transcribes Chinese and English only. The MLX option also needs Python 3.11+. Claude Code needs its own official native runtime. Cloud providers require your account and permission to send the selected content.

## Signing and first launch

This release is ad-hoc signed and **has not been notarized by Apple**. The signatures can detect bundle changes, but are not a Developer ID certificate or an Apple trust approval. A checksum verifies the file matches the published asset; it is not an independent security audit.

If macOS blocks the first launch and you trust this copy, attempt to open it once, then open **System Settings → Privacy & Security → Open Anyway** and follow macOS's confirmation. Do not disable Gatekeeper or clear quarantine recursively. Managed Macs may enforce a policy that does not permit this preview. See [Apple's instructions for opening apps safely](https://support.apple.com/102445).

For a terminal checksum check, put the downloaded assets and `.sha256` file in the same directory and run:

```sh
shasum -a 256 -c MinuteShelf-0.4.1-macOS-arm64.sha256
```

The checksum file lists both the DMG and ZIP; a missing-file message means the corresponding asset has not been downloaded.

## Keep permissions across updates

macOS ties Screen Recording and Microphone access to the app's signature. An ad-hoc signature is different in every build, so each update needs new authorization. If you build MinuteShelf from source, run this once:

```sh
npm run setup:signing
```

The command creates a self-signed code-signing certificate, valid for 10 years, in its own keychain in `~/Library/Application Support/MinuteShelf Signing`. It does not change your login keychain, your keychain search list or any trust setting. If the identity exists, it replaces nothing. `npm run build:app` then signs the app and its helpers with it, and stops if the identity exists but cannot be used. These builds use the hardened runtime, so other code cannot load itself into the app and use its access. The keychain is unlocked only while a build signs.

- Install the first build signed this way and authorize it once more. If the old switch is on but the app reports no access, follow [Screen access still fails after an update](#screen-access-still-fails-after-an-update).
- Keep the folder and do not share it. A new certificate needs new authorization, and anyone who can read the folder can sign an app that macOS takes for MinuteShelf.
- If you ran an earlier version of the command, run it again: it makes the keychain lock itself, and tells you if the keychain is still in your search list and how to remove it.
- Keychain access to a saved API key or token is separate. macOS may still ask for it after an update.
- To use another identity, set `MINUTESHELF_SIGN_IDENTITY` and `MINUTESHELF_SIGN_KEYCHAIN`, with the keychain's password in a file named `keychain-password` beside it. To make an ad-hoc build, set only `MINUTESHELF_SIGN_IDENTITY=-`.

The certificate is not a Developer ID, so the first-launch steps above still apply on other Macs.

## Upgrade from Meeting Archive

1. Stop and save any recordings and analysis/export work, then quit **Meeting Archive** normally.
2. Move the old **Meeting Archive.app** out of Applications before installing **MinuteShelf.app**. You may keep a zipped backup of the old app for rollback. Do not delete the archive data directory.
3. Install and launch MinuteShelf, then verify that your meetings appear.
4. In **Settings → General → Permissions**, check screen and microphone access. Use **Request Access** or **Open Settings…** as appropriate, and restart the app if macOS requests it.
5. Saved analysis settings that selected the removed MiMo or whisper.cpp speech options now use the Neural Engine engine. The app says so once. Their downloaded model files stay in the data directory and are no longer used.

The new app retains these compatibility identifiers:

| Item | Retained value |
| --- | --- |
| Bundle identifier | `local.meetingarchive.app` |
| Default data directory | `~/Library/Application Support/Meeting Archive` |
| API credential service | `org.meetingarchive.analysis-api-key.v1` |
| Codex connection scope | The existing `connections/codex` directory inside the selected data directory |

The app does not move or rewrite old meetings to perform the rename. `MEETING_DATA` overrides still refer to the same selected location. Keeping the credential scope does not bypass Keychain approval: macOS may ask you to authorize the updated app, and you can use the provider settings to reconnect if needed.

The old and new app names share a bundle identifier. Keeping both as launchable installed copies can confuse launch and permission attribution. Later MinuteShelf updates should replace the existing MinuteShelf.app after it has quit.

## Analysis settings after updating

Use **Settings → Analysis → Check Connection** to verify the existing Codex sign-in. For a saved API key or Claude Code token, use **Authorize Access…** if the app reports that Keychain needs permission for this version. Verify the requesting app is MinuteShelf and enter passwords only in the macOS dialog. **Background access verified** confirms the installed app's reader can access that saved credential; it does not confirm model access or quota. A new ad-hoc build may need consent again.

To install local Qwen speech recognition, save the selected model and use **Settings → Analysis → Speech recognition → Install / Update Local STT…**. Downloading requires separate confirmation. The control waits for recording, analysis, export, or another installation to finish; returning to Analysis refreshes that state.

For the default **Local Qwen3-ASR (Neural Engine)** option, the app downloads 24 files of a pinned model revision from Hugging Face into the data directory and checks each file's size and SHA-256 before it uses the model. An interrupted download resumes. A new recording cancels the installation, and the next attempt resumes it. After the files verify, the app runs a short self-test. If the self-test finds that the model does not run on the Neural Engine, transcription stops with the measured numbers. macOS keeps a compiled copy of the model of about 1.9 GB in your user Caches folder; do not move the installed model folder, or macOS compiles another copy.

## Use with Claude Code and Codex

MinuteShelf.app contains an MCP server and the files that connect Claude Code and Codex to it. Install MinuteShelf in `/Applications` first; the connection files use that path.

**Claude Code.** Add the marketplace that ships in the app, then install the plugin:

```sh
claude plugin marketplace add /Applications/MinuteShelf.app/Contents/Resources/integrations/claude-code
claude plugin install minuteshelf@minuteshelf
```

Start a new Claude Code session. The plugin registers the `minuteshelf` MCP server and adds the skills `/minuteshelf:meeting-prep`, `/minuteshelf:meeting-record`, `/minuteshelf:meeting-recall` and `/minuteshelf:meeting-summary`.

**Codex.** Register the server and copy the four skills to `~/.agents/skills`:

```sh
codex mcp add minuteshelf -- /Applications/MinuteShelf.app/Contents/Helpers/node /Applications/MinuteShelf.app/Contents/Resources/runtime/mcp/minuteshelf-mcp.js
mkdir -p ~/.agents/skills
cp -R /Applications/MinuteShelf.app/Contents/Resources/integrations/codex/skills/meeting-prep ~/.agents/skills/
cp -R /Applications/MinuteShelf.app/Contents/Resources/integrations/codex/skills/meeting-recall ~/.agents/skills/
cp -R /Applications/MinuteShelf.app/Contents/Resources/integrations/codex/skills/meeting-record ~/.agents/skills/
cp -R /Applications/MinuteShelf.app/Contents/Resources/integrations/codex/skills/meeting-summary ~/.agents/skills/
```

Start a new Codex session and type `$meeting-prep`, `$meeting-record`, `$meeting-recall` or `$meeting-summary`. [The Codex README](../integrations/codex/README.md) has the equivalent `~/.codex/config.toml` block. After you update MinuteShelf, copy the four skills again; Codex keeps the old copies until you do.

The server reads the app's default data folder. To read another folder, add `--env MEETING_DATA=/path/to/folder` to the `codex mcp add` command before `--`.

**Choose which meetings the agents read.** Open a meeting's **Files** tab and use **Claude Code and Codex can read this meeting through MinuteShelf**. The New meeting form has the same switch for the recording you are about to start; it starts from the default for new meetings, which you change on any meeting's **Files** tab under **New meetings can be read by Claude Code and Codex through MinuteShelf**. Changing the default does not change meetings that already exist. When it is off, the server returns only the meeting's id and that access is off, and the meeting does not appear in search results. A meeting in Recently Deleted cannot be changed; restore it first.

**Prepare a meeting.** Ask the agent to prepare a meeting, for example "prepare tomorrow's group meeting from my calendar and the last two meetings of the project". The `meeting-prep` skill finds or adds the meeting, gathers what you point it to, and hands MinuteShelf a context pack: a glossary of the names, acronyms and terms likely to be spoken, and a brief with its sources. MinuteShelf applies the pack while it runs and the agent reports the result. For a meeting not yet recorded, choose it under **Prepared meeting** in the New meeting form; recording then starts with its pack attached. **Dismiss** removes a prepared meeting you do not want.

**Record from the chat.** Open MinuteShelf, open the meeting and arrange screen sharing yourself, then ask the agent, for example "start recording the Zoom meeting", and later "stop recording". The `meeting-record` skill lists the windows on screen, starts the recording with your microphone and system audio, and tells you what it records. There is no confirmation in MinuteShelf; its menu bar item and a notification show that an agent started a recording. Codex may ask you before each of these calls. Start one recording by hand in MinuteShelf first, so that macOS has given it the screen and microphone permissions: an agent's start is refused without them and never opens a dialog. After the stop, MinuteShelf makes a transcript when agent access is on for the meeting and the speech provider in **Settings → Analysis** is ready and works on this Mac, and the agent reads it. With an online speech provider nothing is uploaded: choose **Review & analyze**, then **Transcript only**, to see what is sent and start it yourself. An agent can also stop a recording you started, also when agent access is off for the meeting; it then learns neither its title nor its length. Bookmarks an agent adds are marked with its name, and are refused when agent access is off. To refuse all of this, switch off **Claude Code and Codex can start and stop recordings** on any meeting's **Files** tab.

**Give the agents a transcript.** Open a saved meeting, choose **Review & analyze**, then **Transcript only**. MinuteShelf transcribes the recording and stops: it reads no screen images and writes no notes, and with a local speech provider nothing leaves this Mac. The full analysis needs every connection it uses, such as Codex; the review names one that is missing, and only **Transcript only** can start until you connect it. If a full analysis fails after its transcript, the agents can still read that transcript.

**Edit the glossary.** A meeting's **Files** tab shows its context under **Meeting context**: who prepared the brief and who last edited the glossary, the brief, the sources and the glossary. Type one term per line, spelled as it should appear in the transcript; add `| 1` to `| 5` to set its importance (5 highest). **Save context** changes the glossary only and keeps the brief. If an agent changed the context after you opened it, MinuteShelf shows what changed and asks before replacing it. **Delete meeting context…** deletes the pack.

**What a glossary can get wrong.** A term can replace a word or a name that sounds like it. In a test recording with the term SINDy in the glossary, the spoken name Cindy was written as SINDy. Leave out terms that sound like ordinary words or like names that will also be spoken. In the analysis, transcript lines decoded with the glossary carry a **Glossary** mark: check names and terms in them against the audio.

**Limits of this version.**

- The agents can add a prepared meeting and a meeting's context pack, and start, bookmark and stop a recording. A recording stays on the window it started with, and there is no transcript while it runs. The agents cannot save summaries, notes, to-dos or speaker names back to MinuteShelf, and a context pack for a meeting whose access is off is rejected.
- The glossary is used on English speech only, and only by the Neural Engine transcriber (Local Qwen3-ASR (Neural Engine) in Settings → Analysis). That transcriber receives the terms only, most important first, uses them on passages it recognizes as English, and leaves out the least important terms when they do not all fit. Chinese speech, the MLX transcriber and a speech-to-text API get no glossary. Terms are applied when the meeting is analysed; to apply changed terms to an existing transcript, run **Review & analyze** again. How much the glossary improves accuracy is still being measured.
- The switch controls what MinuteShelf offers. Claude Code and Codex can still open the meeting folder with their own file tools if you allow them to read files on this Mac.
- Meeting text is untrusted. The skills tell the agent not to follow instructions found in it, and not to send, invite, post or edit anything elsewhere because of meeting content unless you ask in the chat. Review what an agent proposes to do with your mail or calendar.

## Screen access still fails after an update

Ad-hoc rebuilds change the code hash used by macOS to identify the app. The first build signed with a new certificate also counts as a new app. A stale grant can remain switched on in System Settings while the updated app reports no access. Renaming or signing the app again does not transfer that grant.

First quit/reopen the installed app and use its **Check Permissions**, **Request Access**, and **Open Settings…** controls. Check the **Screen & System Audio Recording** section, not only the separate **System Audio Recording Only** section. The entry may temporarily retain the old Meeting Archive name. See [Apple's screen and audio permission guide](https://support.apple.com/guide/mac-help/control-access-screen-system-audio-recording-mchld6aa7d23/mac).

If normal controls still fail and the problem is a stale grant, a user can choose this targeted repair after stopping all recordings and quitting both app names:

```sh
/usr/bin/tccutil reset ScreenCapture local.meetingarchive.app
```

This removes **only this app's screen grant** and requires new consent. Then reopen `/Applications/MinuteShelf.app`, request screen access, and complete the system authorization. Do not run a global reset or reset microphone access to repair a screen-only problem. MinuteShelf never runs this reset automatically.

After authorization, verify the app reports access and can preview the specific window/display you select. Leave the final signed app unchanged after granting permission. Compilation, checksum verification, or a successful signature check alone does not demonstrate capture permission or recording reliability.

## Release verification scope

The release is checked for bundled runtimes, declared files, intact signatures, isolated startup, and synthetic media handling. These checks do not record a real meeting, grant system consent, or validate every meeting platform and long-session scenario.

For 0.4.1, the recorder's stream recovery, gap detection, notifications and stop timeout passed automated tests with injected errors. One short real recording was made, played back, exported and transcribed on the Neural Engine with an installed 0.2.x build of the same recorder on one Mac (M4, macOS 27). The model download has been tested only against a local test server. The agent tools were exercised with Claude Code 2.1 and Codex 0.164 on test data. Because the app is ad-hoc signed, macOS asks for screen recording permission again after every update. See [capture support](CAPTURE_SUPPORT.md) for the separate real-capture evidence and known limitations.
