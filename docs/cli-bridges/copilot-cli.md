# GitHub Copilot CLI

| Field | Value |
|---|---|
| Type ID | `copilot-cli` |
| Executable | `copilot` (Windows: `copilot.exe` or npm shim `copilot.cmd`) |
| Verified version | 1.0.122 (latest published version on 2026-12-08; not run locally) |
| Verified on | 2026-12-08 (documentation review; not run on a machine) |
| Confidence | Official docs for all behavior and the proprietary license |
| Sources | [README](https://github.com/github/copilot-cli/blob/main/README.md), [Command reference](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference), [ACP server](https://docs.github.com/en/copilot/reference/copilot-cli-reference/acp-server), [LICENSE](https://github.com/github/copilot-cli/blob/main/LICENSE.md) |
| Harness tier | 2 — can join as a member once the user's check in **Harness: Add a member** has passed; until then, bridge it |
| ACP | Yes: `copilot --acp` (Public Preview; stdio by default, `--port <port>` for TCP NDJSON) |

Read [README.md](README.md) first: it holds the bridging rules every caller must follow.

## 1. Find it
- `copilot --version`. It does not call a model.
- Install: `npm i -g @github/copilot`, `winget install GitHub.Copilot`, Homebrew, or the install script. Config folder: `COPILOT_HOME` (default `~/.copilot/`).
- Output shape: Not verified. Seeing only a launcher on PATH is possible; Harness then shows "launcher found, CLI not installed".

## 2. List its agents
- No list command (Not verified: none found). Scan project `.github/agents/`, user `~/.copilot/agents/`, and plugin folders given by `--plugin-dir`.
- Select with `--agent=<name>`. Default: pass no `--agent`.

## 3. One-shot call
`-p` takes the prompt on argv; stdin input is Not verified. Read the prompt from a file.

```sh
# POSIX shell
copilot -p "$(cat prompt.txt)" --output-format json --mode=plan --available-tools="view,grep"
```
```powershell
# PowerShell
copilot -p (Get-Content -Raw -Encoding UTF8 prompt.txt) --output-format json --mode=plan --available-tools="view,grep"
```

- Output: `--output-format text | json` (`json` is JSONL events); `-s` / `--silent` trims progress.
- Other flags: `--model=<id|auto>`, `--effort=low|medium|high|xhigh|max`, `-C <dir>`, `--attachment <path>`. The tool names valid for `--available-tools` are Not verified beyond the example. No model-listing command (interactive `/models` only).
- Time limit: 10 minutes; the caller kills the process if exceeded.

## 4. Permissions and where data goes
- Read-only: `--mode=plan` with `--available-tools`, or `--excluded-tools` / `--deny-tool`; `--sandbox` adds an OS-level shell sandbox.
- Editable: `--allow-tool`, `--deny-tool`, `--allow-url`, `--deny-url`, `--assisted-approval` (a safety model approves compliant requests non-interactively).
- Full access: `--allow-all` / `--yolo` (= `--allow-all-tools --allow-all-paths --allow-all-urls`).
- Uses the user's GitHub Copilot account and quota, or BYOK via `COPILOT_PROVIDER_*` without GitHub login. Premium request billing details: Not verified.

## 5. Stop and resume
- Stop: kill the process (no documented signal); over ACP, `session/cancel`.
- Resume: `copilot --resume=<session-id>` (the ID cannot be omitted without a TTY) or `copilot --continue`; `--session-id=<uuid>` chooses the id.

## 6. Read the result back
- With `json`, read the JSONL events; the final-answer field is Not verified. With text, stdout is the answer.
- Exit codes: Not verified. Treat non-zero exit or unparseable lines as failure.

## 7. Stop and report to the user when
- Copilot login is missing or the subscription lacks CLI access.
- Only the interactive UI is available, or only the launcher was found.
- The JSON output cannot be parsed.
- It asks for tool or URL approval interactively.
- It would consume Copilot quota or paid requests the user has not approved.

This CLI speaks ACP, and Harness ships a descriptor for it: the user can make it a member with **Harness: Add a member**, which checks it first. The descriptor Harness ships for it has no `restricted` entry, so it works with full access only: its documentation doesn't name the ACP mode in which it always asks, or a way to leave a project's hooks out.
