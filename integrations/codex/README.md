# MinuteShelf for Codex

Connect Codex to the read-only MinuteShelf MCP server and add the two MinuteShelf skills. The server ships inside MinuteShelf.app, so install the app in `/Applications` first.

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

`default_tools_approval_mode = "writes"` makes Codex ask only before tools that are not marked read-only. Every MinuteShelf tool is read-only.

Check the result with `codex mcp list`.

## Add the skills

Codex reads user skills from `~/.agents/skills/<name>/SKILL.md`. Copy both folders there:

```sh
mkdir -p ~/.agents/skills
cp -R /Applications/MinuteShelf.app/Contents/Resources/integrations/codex/skills/meeting-recall ~/.agents/skills/
cp -R /Applications/MinuteShelf.app/Contents/Resources/integrations/codex/skills/meeting-summary ~/.agents/skills/
```

Start a new Codex session. Type `$meeting-recall` or `$meeting-summary`, or ask about a meeting and let Codex pick the skill. Repeat the copy after you update MinuteShelf.

## Skills

- `meeting-recall` finds meetings and answers questions from the record, citing evidence ids such as `t000123` (a transcript line) and `v000004` (a screen event).
- `meeting-summary` writes or proofreads a summary of one meeting in the chat. It cannot save the summary back to MinuteShelf.

These skills are the same files as the Claude Code plugin's skills in `../claude-code/plugins/minuteshelf/skills/`. A repository test keeps the copies identical.

## Limits

- The server reads only. It cannot change meetings, notes or summaries.
- A meeting whose agent access is off in MinuteShelf (Files tab) shows only its id and the fact that access is off. This switch controls what MinuteShelf offers. It cannot stop Codex from opening the meeting folder directly if you let Codex read files on this Mac.
