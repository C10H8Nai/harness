# Gemini CLI

| Field | Value |
|---|---|
| Type ID | `gemini-cli` |
| Executable | `gemini` (Windows: npm shim `gemini.cmd`) |
| Verified version | 0.72.1 (latest published version on 2026-12-08; not run locally) |
| Verified on | 2026-12-08 (documentation review; not run on a machine) |
| Confidence | Official docs for detection, headless call, agents, permissions, ACP; Source code for the license (Apache-2.0) |
| Sources | [CLI reference](https://github.com/google-gemini/gemini-cli/blob/main/docs/cli/cli-reference.md), [Headless mode](https://github.com/google-gemini/gemini-cli/blob/main/docs/cli/headless.md), [Subagents](https://github.com/google-gemini/gemini-cli/blob/main/docs/core/subagents.md), [Plan mode](https://github.com/google-gemini/gemini-cli/blob/main/docs/cli/plan-mode.md), [ACP mode](https://github.com/google-gemini/gemini-cli/blob/main/docs/cli/acp-mode.md), [npm](https://www.npmjs.com/package/@google/gemini-cli) |
| Harness tier | 2 — can join as a member once the user's check in **Harness: Add a member** has passed; until then, bridge it |
| ACP | Yes: `gemini --acp` |

Read [README.md](README.md) first: it holds the bridging rules every caller must follow.

Note: this is Google's open-source `gemini` CLI, not Antigravity (`agy`), which Harness already supports as a built-in member.

## 1. Find it
- `gemini --version` (also `-v`). It does not call a model.
- Expected output: a version string such as `0.72.1`. Exact output shape: Not verified (the sources above give the command only).
- Installed with `npm i -g @google/gemini-cli` or `brew install gemini-cli`.

## 2. List its agents
- No command lists agents (Not verified: the sources above found none). Scan the folders instead:
  - project: `.gemini/agents/*.md`
  - user: `~/.gemini/agents/*.md`
- Each file has YAML frontmatter with `name` and `description` (optional `kind`, `tools`, `mcpServers`, `model`, `temperature`, `max_turns`) plus a Markdown system prompt.
- Built-in agents: `codebase_investigator`, `cli_help`, `generalist`, `browser_agent`.
- No flag was found that starts the main session as a chosen subagent; the main model delegates to subagents. So "use the CLI default" means: pass no agent selection.

## 3. One-shot call
`-p` takes the prompt; text piped on stdin is appended to it. Prefer stdin for long prompts.

```sh
# POSIX shell
gemini -p "Follow the instructions on stdin." -o stream-json --approval-mode plan < prompt.txt
```
```powershell
# PowerShell
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)  # Windows PowerShell 5.1 pipes ASCII otherwise
Get-Content -Raw -Encoding UTF8 prompt.txt | gemini -p "Follow the instructions on stdin." -o stream-json --approval-mode plan
```

- Output format: `-o` / `--output-format` `text | json | stream-json`.
- Model: `-m <model>`. No command lists models (Not verified).
- Time limit: 10 minutes; the caller kills the process if exceeded.

## 4. Permissions and where data goes
- Read-only: `--approval-mode plan` (add Policy Engine TOML rules to forbid writes and shell).
- Editable: `--approval-mode auto_edit`; optional `--sandbox` (macOS Seatbelt or Docker/Podman).
- Full access: `--approval-mode yolo` (`-y`).
- Uses the user's own Google login or API key and Google's models. Whether calls cost money depends on the account; the sources above do not say. Treat paid use as needing user approval.

## 5. Stop and resume
- Stop: kill the process; no cancel signal is documented in the sources above (Not verified). Over ACP, `session/cancel` exists.
- Resume: `gemini -r latest` or `gemini -r <session-id>`; `gemini --list-sessions` lists them.

## 6. Read the result back
- `stream-json` is NDJSON, one event per line, with `type` one of `init`, `message`, `tool_use`, `tool_result`, `error`, `result` ([event types, v0.72.1](https://github.com/google-gemini/gemini-cli/blob/v0.72.1/packages/core/src/output/types.ts)).
- The answer: join, in order, the `content` of every event with `type: "message"` and `role: "assistant"`. The `result` event carries no answer text, only `status` (`success` or `error`), an optional `error` (`type`, `message`) and `stats` (tokens, duration, tool calls).
  ```text
  {"type":"message","role":"assistant","content":"The tests ","delta":true,"timestamp":"…"}
  {"type":"message","role":"assistant","content":"all pass.","delta":true,"timestamp":"…"}
  {"type":"result","status":"success","stats":{…},"timestamp":"…"}
  ```
  gives the answer `The tests all pass.` Whether `delta` ever marks a whole message instead of a chunk is Not verified: check a real run before relying on it.
- Success versus failure: the `result` event's `status`; with `error`, report its `message`. Exit codes are Not verified: treat a non-zero exit, a missing `result` event or `status: "error"` as failure.

## 7. Stop and report to the user when
- It asks for a login or API key that is not set.
- The run opens an interactive prompt or only the interactive UI works.
- The output cannot be parsed or has no `result` event.
- It asks for permission interactively, or the plan-mode run tries to write.
- It would use a paid account or quota the user has not approved.

This CLI speaks ACP, and Harness ships a descriptor for it: the user can make it a member with **Harness: Add a member**, which checks it first. The descriptor Harness ships for it has no `restricted` entry, so it works with full access only: the setting that makes it treat a folder as untrusted, whatever was trusted before, is not documented.
