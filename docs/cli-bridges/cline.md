# Cline CLI

| Field | Value |
|---|---|
| Type ID | `cline` |
| Executable | `cline` (Windows: npm shim `cline.cmd`) |
| Verified version | 3.0.76 (latest published version on 2026-12-08; not run locally) |
| Verified on | 2026-12-08 (documentation review; not run on a machine) |
| Confidence | Official docs for behavior; Source code for the license (Apache-2.0) |
| Sources | [CLI reference](https://github.com/cline/cline/blob/main/docs/cli/cli-reference.mdx), [npm](https://www.npmjs.com/package/cline), [ACP Registry](https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json) |
| Harness tier | 2 — can join as a member once the user's check in **Harness: Add a member** has passed; until then, bridge it |
| ACP | Yes: `cline --acp` |

Read [README.md](README.md) first: it holds the bridging rules every caller must follow.

Warning: when a prompt is passed on the command line, `--auto-approve` defaults to true (yolo). Under ACP it defaults to false.

## 1. Find it
- `cline --version` (also `-V` or `cline version`); `cline doctor` also exists. None calls a model.
- Install: `npm install -g cline`. Config in `~/.cline/` (override with `CLINE_DIR` or `--config <path>`).
- Output shape: Not verified.

## 2. List its agents
- Command: `cline config agents --json` (structured output). Related targets: `workflows`, `rules`, `skills`, `plugins`, `hooks`, `mcp`, `tools`.
- Folders: project `.cline/agents/`, global `~/.cline/agents/`.
- Default: run without selecting an agent.

## 3. One-shot call
The prompt can be piped on stdin. Prefer stdin.

```sh
# POSIX shell
cline --json --auto-approve false --plan --timeout 600 < prompt.txt
```
```powershell
# PowerShell
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)  # Windows PowerShell 5.1 pipes ASCII otherwise
Get-Content -Raw -Encoding UTF8 prompt.txt | cline --json --auto-approve false --plan --timeout 600
```

- Output: `--json` prints one JSON object per line with `ts` and `type` (`agent_event`, `hook_event`, `team_event`, `run_result`, `run_aborted`). Errors are JSON on stderr.
- Other flags: `-c/--cwd <path>`, `-s/--system <prompt>`, `-m/--model <id>`, `-P/--provider <id>`, `--thinking`, `--worktree`. No model-listing command (Not verified). `--timeout` is in seconds ([CLI reference](https://github.com/cline/cline/blob/main/docs/cli/cli-reference.mdx)); the caller still enforces 10 minutes.

## 4. Permissions and where data goes
- No built-in shell command allow/deny list. Blocking commands needs a `PreToolUse` hook (`--hooks-dir`) that cancels `run_commands`.
- Read-only: `-p` / `--plan` selects Plan mode, but strictly forbidding writes and shell needs an ACP permission handler or a `PreToolUse` hook. Treat read-only as not enforced without one.
- Editable: `--auto-approve false` (approval mode). Full access: `--auto-approve true`. `CLINE_SANDBOX` and `--data-dir` isolate state.
- Uses the provider the user configured (`cline auth -p <provider> -m <modelid>`); billing is Not verified.

## 5. Stop and resume
- Stop: kill the process; an aborted run emits `run_aborted`.
- Resume: `cline --id <session-id> "follow up"`; `cline history --json --limit N` lists past sessions.

## 6. Read the result back
- The final `run_result` line is the outcome; `run_aborted` means it did not finish. Field names inside `run_result` are Not verified.
- Exit codes: Not verified. Treat a missing `run_result`, or JSON on stderr, as failure.

## 7. Stop and report to the user when
- No provider is configured or a key is missing.
- Only the interactive UI is available.
- The JSON cannot be parsed.
- The task must be read-only and no `PreToolUse` hook or ACP permission handler is in place.
- It would run shell commands under default yolo mode without the user's approval.
- It would cost money the user has not approved.

This CLI speaks ACP, and Harness ships a descriptor for it: the user can make it a member with **Harness: Add a member**, which checks it first. The descriptor Harness ships for it has no `restricted` entry, so it works with full access only: under ACP a project's hooks and plugins load without a trust check, and no option turns them off.
