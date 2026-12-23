# Kimi Code CLI

| Field | Value |
|---|---|
| Type ID | `kimi-code` |
| Executable | `kimi` (Windows: `kimi.exe` or npm shim `kimi.cmd`) |
| Verified version | 2.9.1 (latest published version on 2026-12-08; not run locally) |
| Verified on | 2026-12-08 (documentation review; not run on a machine) |
| Confidence | Official docs for everything except the MIT license (Source code) |
| Sources | [README](https://github.com/MoonshotAI/kimi-code/blob/main/README.md), [kimi command](https://github.com/MoonshotAI/kimi-code/blob/main/docs/en/reference/kimi-command.md), [agents](https://github.com/MoonshotAI/kimi-code/blob/main/docs/en/customization/agents.md), [interaction](https://github.com/MoonshotAI/kimi-code/blob/main/docs/en/guides/interaction.md), [ACP](https://github.com/MoonshotAI/kimi-code/blob/main/docs/en/reference/kimi-acp.md), [npm](https://www.npmjs.com/package/@moonshot-ai/kimi-code) |
| Harness tier | 2 — can join as a member once the user's check in **Harness: Add a member** has passed; until then, bridge it |
| ACP | Yes: `kimi acp` |

Read [README.md](README.md) first: it holds the bridging rules every caller must follow.

Note: this is the current `MoonshotAI/kimi-code`, not the archived `kimi-cli`.

## 1. Find it
- `kimi --version` (also `-V`); `kimi doctor` validates the config. Neither calls a model.
- On Windows, Git for Windows must be installed; set `KIMI_SHELL_PATH` if needed.
- Output shape: Not verified.

## 2. List its agents
- No `agents list` command. Passing a non-existent `--agent <name>` fails and prints the available agents (the sources above say so; do not rely on it for parsing).
- Scan, highest priority first: `--agent-file`, project `.kimi-code/agents/` and `.agents/agents/`, `extra_agent_dirs` in `config.toml`, user `$KIMI_CODE_HOME/agents/` (default `~/.kimi-code/agents/`) and `~/.agents/agents/`, plugin `agents/`, built-in.
- Built-in: `coder`, `explore` (read-only), `plan` (no shell). Files are Markdown with YAML frontmatter.
- Default: pass no `--agent`.

## 3. One-shot call
`-p` takes the prompt on argv only; stdin input is Not verified. Read the prompt from a file.

```sh
# POSIX shell
kimi -p "$(cat prompt.txt)" --output-format stream-json --agent-file ./readonly-agent.md
```
```powershell
# PowerShell
kimi -p (Get-Content -Raw -Encoding UTF8 prompt.txt) --output-format stream-json --agent-file .\readonly-agent.md
```

- Output: `--output-format text | stream-json`. JSON lines go to stdout; thinking and tool progress go to stderr.
- Time limit: 10 minutes; the caller kills the process if exceeded.

## 4. Permissions and where data goes
- Important: `-p` cannot be combined with `--yolo`, `--auto` or `--plan`, and runs auto-approved, obeying only `deny` rules in config.
- Read-only over `-p` therefore needs an `--agent-file` with limited tools (for example `tools: [Read, Grep, Glob]`, `disallowedTools: [Bash]`) or config `deny` rules. Over `kimi acp`, the client can use `session/set_mode` and `session/request_permission`.
- Permission modes (interactive/ACP): Always Ask (default), Ask When Needed (`--yolo`/`-y`), Never Ask (`--auto`).
- Uses the user's Kimi account or configured providers (`kimi provider list --json`); billing is Not verified.

## 5. Stop and resume
- Stop: kill the process (no documented signal); ACP has `session/cancel`.
- Resume: `kimi -c -p "..."` (continue) or `kimi -S <session-id> -p "..."`. The stream-json output ends with `session.resume_hint` holding the `session_id`.

## 6. Read the result back
- Final answer: the last assistant output in the stdout JSON stream; exact field names are Not verified. `session.resume_hint` carries the session id.
- Exit codes: Not verified. Treat non-zero exit or unparseable stdout as failure.

## 7. Stop and report to the user when
- A login or provider key is not configured.
- Only the interactive UI is available.
- Output cannot be parsed.
- The task must be read-only but no restricted `--agent-file` or `deny` rule is in place, because `-p` auto-approves.
- It would use a paid account the user has not approved.

This CLI speaks ACP, and Harness ships a descriptor for it: the user can make it a member with **Harness: Add a member**, which checks it first. The descriptor Harness ships for it has no `restricted` entry, so it works with full access only: no option leaves out a project's allow rules once its folder is trusted, and on macOS and Linux it edits files of a Git repository without asking.
