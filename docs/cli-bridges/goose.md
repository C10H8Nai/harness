# Goose

| Field | Value |
|---|---|
| Type ID | `goose` |
| Executable | `goose` (Windows: `goose.exe`) |
| Verified version | 1.62.0 (latest published version on 2026-12-08; not run locally) |
| Verified on | 2026-12-08 (documentation review; not run on a machine) |
| Confidence | Official docs for CLI behavior; Source code for permission modes and license (Apache-2.0) |
| Sources | [Installation](https://github.com/aaif-goose/goose/blob/main/documentation/docs/getting-started/installation.md), [CLI commands](https://github.com/aaif-goose/goose/blob/main/documentation/docs/guides/goose-cli-commands.md), [cli.rs](https://github.com/aaif-goose/goose/blob/main/crates/goose-cli/src/cli.rs), [ACP Registry](https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json) |
| Harness tier | 2 — can join as a member once the user's check in **Harness: Add a member** has passed; until then, bridge it |
| ACP | Yes: `goose acp` (stdio) and `goose serve` (HTTP + WebSocket, default `127.0.0.1:3284`) |

Read [README.md](README.md) first: it holds the bridging rules every caller must follow.

## 1. Find it
- `goose --version` (or `goose version`); `goose info` also exists. None calls a model.
- Install: script to `~/.local/bin/goose`, Homebrew `block-goose-cli`, or on Windows `download_cli.ps1` to `%USERPROFILE%\.local\bin\goose.exe`.
- Output shape: Not verified.

## 2. List its agents
- Goose uses recipes (YAML task and role templates) and extensions instead of agents.
- Command: `goose recipe list --format json` lists recipes from local folders and configured repositories. `goose skills list` lists skills.
- Use the CLI default: run without `--recipe`.

## 3. One-shot call
`goose run -i <file>` reads instructions from a file, or from stdin with `-`. Prefer that.

```sh
# POSIX shell
GOOSE_MODE=chat GOOSE_DISABLE_KEYRING=1 goose run -i - --output-format stream-json --no-session < prompt.txt
```
```powershell
# PowerShell
$env:GOOSE_MODE = "chat"; $env:GOOSE_DISABLE_KEYRING = "1"
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)  # Windows PowerShell 5.1 pipes ASCII otherwise
Get-Content -Raw -Encoding UTF8 prompt.txt | goose run -i - --output-format stream-json --no-session
```

- Other forms: `goose run -t "text"`, `goose run --recipe <file> --params K=V`.
- Output: `--output-format text | json | stream-json`; `-q` prints only the final response.
- Models: `GOOSE_PROVIDER` / `GOOSE_MODEL` env vars; `goose local-models list` only covers local inference. A general model list command is Not verified.
- Time limit: 10 minutes; the caller kills the process if exceeded.

Note: unattended runs need `GOOSE_DISABLE_KEYRING=1` and API keys passed through environment variables; otherwise a system keyring prompt can hang the process.

## 4. Permissions and where data goes
- `GOOSE_MODE`: `chat` (no tools run), `approve` (ask each time), `smart_approve`, `auto` (full access).
- Read-only: `GOOSE_MODE=chat`, or intercept write tools via ACP `session/request_permission`. Full access: `GOOSE_MODE=auto`.
- Workspace-only editing is not natively enforced; use tool-level limits (`--with-builtin <list>`), `--container <docker_id>` or ACP approvals.
- Uses whichever provider the user configured; billing is Not verified.

## 5. Stop and resume
- Stop: kill the process (no documented signal).
- Resume: `goose run -r -n <name>` (named session) or `--path`; also `goose session list`, `--session-id`, `--fork`, `--no-session`.

## 6. Read the result back
- `stream-json` emits structured events; `-q` gives just the final response. Exact final-answer field and exit codes are Not verified.

## 7. Stop and report to the user when
- No provider or API key is set (or the keyring would prompt).
- Only the interactive UI is available.
- The output cannot be parsed.
- `GOOSE_MODE` is `approve` and it waits for approval.
- The task is read-only but `GOOSE_MODE=chat` cannot be applied.
- It would cost money the user has not approved.

This CLI speaks ACP, and Harness ships a descriptor for it: the user can make it a member with **Harness: Add a member**, which checks it first. The descriptor Harness ships for it has no `restricted` entry, so it works with full access only: a project's plugins run their hooks without asking, and no option turns them off.
