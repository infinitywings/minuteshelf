# MinuteShelf for Codex

Connect Codex to the MinuteShelf MCP server and add the four MinuteShelf skills. The server ships inside MinuteShelf.app, so install the app in `/Applications` first.

## Register the server

Run once in Terminal:

```sh
codex mcp add minuteshelf -- /Applications/MinuteShelf.app/Contents/Helpers/node /Applications/MinuteShelf.app/Contents/Resources/runtime/mcp/minuteshelf-mcp.js
```

To read a data folder other than the app's default, add `--env MEETING_DATA=/path/to/folder` before `--`.

Or add this block to `~/.codex/config.toml` yourself:

```toml
[mcp_servers.minuteshelf]
command = "/Applications/MinuteShelf.app/Contents/Helpers/node"
args = ["/Applications/MinuteShelf.app/Contents/Resources/runtime/mcp/minuteshelf-mcp.js"]
default_tools_approval_mode = "writes"
```

`default_tools_approval_mode = "writes"` makes Codex ask only before tools that are not marked read-only. The MinuteShelf tools that read meetings are read-only. Codex asks before `propose_upcoming_meeting` and `propose_context`, which hand MinuteShelf a prepared meeting or a context pack, and before `list_recordable`, `start_recording`, `add_bookmark` and `stop_recording`, which control a recording. That question comes from Codex: MinuteShelf itself starts a recording an agent asks for without a confirmation.

Check the result with `codex mcp list`.

## Add the skills

Codex reads user skills from `~/.agents/skills/<name>/SKILL.md`. Copy the four folders there:

```sh
mkdir -p ~/.agents/skills
cp -R /Applications/MinuteShelf.app/Contents/Resources/integrations/codex/skills/meeting-prep ~/.agents/skills/
cp -R /Applications/MinuteShelf.app/Contents/Resources/integrations/codex/skills/meeting-recall ~/.agents/skills/
cp -R /Applications/MinuteShelf.app/Contents/Resources/integrations/codex/skills/meeting-record ~/.agents/skills/
cp -R /Applications/MinuteShelf.app/Contents/Resources/integrations/codex/skills/meeting-summary ~/.agents/skills/
```

Start a new Codex session. Type `$meeting-prep`, `$meeting-record`, `$meeting-recall` or `$meeting-summary`, or ask about a meeting and let Codex pick the skill. Copy the four folders again after you update MinuteShelf: Codex keeps the old copies until you do.

## Skills

- `meeting-prep` prepares a meeting: it gathers background from the sources you ask for and gives MinuteShelf a context pack, a glossary of names and terms for the local transcriber, used on English speech only, and a brief with sources.
- `meeting-record` starts a recording of the window you name or your Zoom meeting, reports its health, stops it, and then reads the transcript.
- `meeting-recall` finds meetings and answers questions from the record, citing evidence ids such as `t000123` (a transcript line) and `v000004` (a screen event).
- `meeting-summary` writes or proofreads a summary of one meeting in the chat. It cannot save the summary back to MinuteShelf.

These skills are the same files as the Claude Code plugin's skills in `../claude-code/plugins/minuteshelf/skills/`. A repository test keeps the copies identical.

A meeting needs a transcript for `meeting-recall` and `meeting-summary` to use what was said: in MinuteShelf, choose **Review & analyze**, then **Transcript only** or the full analysis. A transcript stays readable when a later step of the analysis fails.

## Limits

- The server can add a prepared meeting and a meeting's context pack, and it can start, bookmark and stop a recording while MinuteShelf is open. It cannot change or delete a saved recording, notes or summaries. To refuse recording requests, switch off **Claude Code and Codex can start and stop recordings** on any meeting's Files tab. MinuteShelf checks each proposal and applies or rejects it; you can see, edit and remove a context pack on the meeting's Files tab.
- Glossary terms reach the transcript when the meeting is analysed. To apply changed terms to an existing transcript, run Review & analyze again. How much the glossary improves accuracy is still being measured.
- A meeting whose agent access is off in MinuteShelf (Files tab) shows only its id and the fact that access is off, and a context pack for it is rejected. While it is being recorded, Codex can see that a recording runs, for how long and any warning, and can stop it, but cannot add bookmarks. This switch controls what MinuteShelf offers. It cannot stop Codex from opening the meeting folder directly if you let Codex read files on this Mac.
