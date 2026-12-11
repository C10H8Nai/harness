# Crush

| Field | Value |
|---|---|
| Type ID | `crush` |
| Executable | `crush` (Go single binary; Windows: `crush.exe`) |
| Verified version | Not verified (no published version number was found) |
| Verified on | 2026-12-08 (documentation review; not run on a machine) |
| Confidence | Source code for `run`, permissions, models, license (FSL-1.1-MIT); Official docs for install |
| Sources | [README](https://github.com/charmbracelet/crush/blob/main/README.md), [CLI reference](https://charm.land/docs/crush/cli-reference/), [run.go](https://github.com/charmbracelet/crush/blob/main/internal/cmd/run.go), [session.go](https://github.com/charmbracelet/crush/blob/main/internal/cmd/session.go), [root.go](https://github.com/charmbracelet/crush/blob/main/internal/cmd/root.go), [models.go](https://github.com/charmbracelet/crush/blob/main/internal/cmd/models.go), [LICENSE](https://github.com/charmbracelet/crush/blob/main/LICENSE.md) |
| Harness tier | 3 — bridge guide only |
| ACP | No (own `crush server` HTTP API instead; not in the ACP Registry) |

Read [README.md](README.md) first: it holds the bridging rules every caller must follow.

WARNING: Crush has no read-only mode. Do not call it for a read-only review task.

## 1. Find it
- `crush --version`. It does not call a model.
- Install: Homebrew `charmbracelet/tap/crush`, npm `@charmland/crush`, `winget install charmbracelet.crush`, Scoop, `go install`, GitHub Releases.
- Output shape of `--version`: Not verified.

## 2. List its agents
- It has no agent files or list command. The code defines two built-in agents, Coder and Plan, but `crush run` always switches to Coder.
- Use the CLI default.

## 3. One-shot call
`crush run` (alias `crush r`) takes the prompt on argv and also accepts piped stdin. Prefer stdin.

```sh
# POSIX shell
crush run -q < prompt.txt
```
```powershell
# PowerShell
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)  # Windows PowerShell 5.1 pipes ASCII otherwise
Get-Content -Raw -Encoding UTF8 prompt.txt | crush run -q
```

- Output: rendered text or Markdown on stdout only. There is no JSON or NDJSON output for runs.
- Other flags: `-m/--model`, `--small-model`, `--reasoning-effort`, `-q/--quiet`, `-v/--verbose`, `--cwd`, `--clean`. `crush models` prints `<provider>/<model>` lines when not on a TTY.
- Time limit: 10 minutes; the caller kills the process if exceeded.

## 4. Permissions and where data goes
- Read-only: cannot be enforced. There is no flag; only `disabled_tools` in the project config could block tools by hand.
- Levels: `--normal` (default asks, and `crush run` also defaults to Normal), `-y` / `--yolo` (skips prompts but still blocks dangerous commands), `-yy` (also allows dangerous commands).
- Whether a non-interactive `crush run` in Normal mode hangs or denies when it needs approval: Not verified. Pass `-y` only with the user's approval.
- Uses the provider configured by the user (Catwalk catalog; `crush update-providers`). Billing depends on it and is Not verified.

## 5. Stop and resume
- Stop: kill the process (no documented signal).
- Resume: `crush run -s <session-id> "follow up"` or `crush run -C "follow up"` (continue). `crush session list/show` can output JSON history.

## 6. Read the result back
- The final answer is the text at the end of stdout. There is no structured field. Exit codes and error format: Not verified.
- Success versus failure therefore rests on exit code plus a human check of the text.

## 7. Stop and report to the user when
- The task must be read-only.
- A provider or API key is not configured.
- Only the interactive UI is available.
- It is waiting on a permission prompt (a hang with no output).
- You would need `-y` or `-yy`, or it would cost money the user has not approved.
