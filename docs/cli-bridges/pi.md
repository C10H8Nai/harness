# Pi

| Field | Value |
|---|---|
| Type ID | `pi` |
| Executable | `pi` (Windows: npm shim `pi.cmd`) |
| Verified version | v0.73.1 (latest published version on 2026-12-08; not run locally) |
| Verified on | 2026-12-08 (documentation review; not run on a machine) |
| Confidence | Official docs for all behavior; Source code for the license (MIT); the ACP bridge is Third-party |
| Sources | [CLI reference](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/cli.md), [JSON stream](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/json.md), [RPC](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/rpc.md), [Security](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/security.md), [Windows](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/windows.md), [README](https://github.com/earendil-works/pi/blob/main/README.md) |
| Harness tier | 2 — bridge only for now; Harness is to detect it and list its agents, not dispatch work to it |
| ACP | No native ACP. Third-party bridge in the ACP Registry: `npx pi-acp@0.0.35` (svkozak/pi-acp). Native `pi --mode rpc` exists |

Read [README.md](README.md) first: it holds the bridging rules every caller must follow.

## 1. Find it
- `pi --version` (also `-v`). It does not call a model.
- Install: npm global `@earendil-works/pi-coding-agent` (old scope `@mariozechner/pi-coding-agent` also works). On Windows it uses Git Bash by default or native PowerShell tools.
- Output shape: Not verified.

## 2. List its agents
- Pi has no agent or persona concept by design. Use the CLI default only.
- `pi list` lists installed packages, not agents.
- Behavior is shaped with `--system-prompt <text|path>`, `--append-system-prompt`, `-e` extensions, `--skill`, `--prompt-template`. `--agent-dir <dir>` isolates the config folder.

## 3. One-shot call
`pi -p` takes plain-text one-shot input and supports piped stdin. `--mode json` gives structured events but takes the prompt on argv.

```sh
# POSIX shell
pi -p --tools read,grep,find,ls --no-mcp --no-extensions -na < prompt.txt
pi --mode json --tools read,grep,find,ls --no-mcp --no-extensions -na "$(cat prompt.txt)"
```
```powershell
# PowerShell
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)  # Windows PowerShell 5.1 pipes ASCII otherwise
Get-Content -Raw -Encoding UTF8 prompt.txt | pi -p --tools read,grep,find,ls --no-mcp --no-extensions -na
pi --mode json --tools read,grep,find,ls --no-mcp --no-extensions -na (Get-Content -Raw -Encoding UTF8 prompt.txt)
```

- Models: `pi --list-models [search]` lists them and exits.
- Time limit: 10 minutes; the caller kills the process if exceeded.

## 4. Permissions and where data goes
- There is no approval system and no sandbox. Pi runs with the OS account that started it; the docs say the security boundary must come from a container, VM or external sandbox.
- Read-only at tool level: `--tools read,grep,find,ls --no-mcp --no-extensions` (or `--no-tools`), plus `-na` / `--no-approve` to refuse untrusted project `.pi/` content.
- Editable limited to the workspace cannot be enforced natively; the default is full access at process level.
- Model and account: whichever provider the user configured; billing depends on it and is Not verified.

## 5. Stop and resume
- Stop: kill the process. In `--mode rpc`, send an `abort` command (RPC also has `steer` and `follow_up`).
- Resume: `-c` / `--continue`, `--session <path|id>`, `--session-id <id>`, `--fork <path|id>`; `--no-session` disables saving.

## 6. Read the result back
- `-p`: stdout is the answer. `--mode json`: strict JSONL with events such as `text_delta`, `thinking_delta`, `tool_execution_start/update/end`, `agent_settled`. Frame on `\n` only (the docs warn against Node `readline`).
- The field holding the final answer and the exit codes are Not verified.

## 7. Stop and report to the user when
- No provider or API key is configured.
- Only the interactive UI is available.
- JSONL output cannot be parsed.
- The task is read-only but the tool restrictions above were not applied.
- It would use a paid provider the user has not approved.
