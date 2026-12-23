# Grok Build CLI (formerly Cursor CLI)

| Field | Value |
|---|---|
| Type ID | `grok-build` |
| Executable | `grok` (new; npm `@xai-official/grok`). Older compatible names: `cursor-agent`, `agent` |
| Verified version | 1.0.107 (ACP Registry `grok-build`); the older `cursor-agent` entry is 2026.12.04. Not run locally |
| Verified on | 2026-12-08 (documentation review; not run on a machine) |
| Confidence | Official docs for all behavior and the proprietary license |
| Sources | [Terminal UI](https://docs.grok.com/build/getting-started/terminal-ui.md), [CLI reference](https://docs.grok.com/build/cli/reference.md), [Headless and scripting](https://docs.grok.com/build/cli/headless-scripting.md), [Permissions](https://docs.grok.com/build/features/permissions.md), [Grok Build docs](https://docs.grok.com/build), [ACP Registry](https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json) |
| Harness tier | 2 — can join as a member once the user's check in **Harness: Add a member** has passed; until then, bridge it |
| ACP | Yes: `grok agent stdio` (older: `cursor-agent acp`) |

Read [README.md](README.md) first: it holds the bridging rules every caller must follow.

Warning: on 2026-12-08 the Cursor docs redirect to docs.grok.com. The CLI is in a transition from `cursor-agent` to `grok`; flags and names may shift.

## 1. Find it
- `grok version` (older: `cursor-agent --version`). It does not call a model.
- Install: `curl -fsSL https://x.ai/cli/unified/install.sh | bash`, or PowerShell `irm https://x.ai/cli/unified/install.ps1 | iex`.
- Output shape: Not verified. Look for `grok` first, then `cursor-agent` and `agent`.

## 2. List its agents
- Command: `grok inspect --json` prints the rules, skills, plugins, hooks and MCP servers found in the current directory. The sources above do not say it lists named agents; Harness offers the CLI default. See the [CLI reference](https://docs.grok.com/build/cli/reference.md).
- Built-in modes: Agent, Plan, Ask. Config: project `.grok/`, global `~/.grok/config.toml`; legacy `.cursor/rules/`.
- Default: pass no mode or agent flag.

## 3. One-shot call
`-p` (`--single`) takes the prompt on argv; stdin input is Not verified. Read the prompt from a file.

```sh
# POSIX shell
grok -p "$(cat prompt.txt)" --output-format streaming-json --tools Read,Grep --no-auto-update
```
```powershell
# PowerShell
grok -p (Get-Content -Raw -Encoding UTF8 prompt.txt) --output-format streaming-json --tools Read,Grep --no-auto-update
```

- Output: `--output-format plain | json | streaming-json` (NDJSON).
- Other flags: `--cwd <path>`, `-m/--model`, `--effort`, `--max-turns`, `--system-prompt-override`, `--rules`. `grok models` lists models.
- Time limit: 10 minutes; the caller kills the process if exceeded.

## 4. Permissions and where data goes
- Read-only: `--tools <list>` / `--disallowed-tools <list>`, or `--allow` / `--deny` rules (`deny` always wins), plus `--sandbox <profile>` for file and network isolation. A project `.grok/config.toml` cannot raise the `permission_mode` set in `~/.grok/config.toml`, but it can add `allow` rules.
- Editable: `auto` classifier or `ask` mode with `--allow` / `--deny`; headless `dontAsk` mode.
- Full access: `--always-approve` (aliases `--yolo`, `--dangerously-skip-permissions`; still obeys `deny` and `PreToolUse` hooks).
- Needs a SpaceXSI account or `XAI_API_KEY` (proprietary). Billing: Not verified.

## 5. Stop and resume
- Stop: kill the process (no documented signal).
- Resume: `-r/--resume [<id>]`, `-c/--continue`, `-s/--session-id <uuid>`, `--fork-session`; `grok sessions list|search|delete`.

## 6. Read the result back
- `streaming-json` events; the final-answer field is Not verified. With `plain`, stdout is the answer. Exit codes: Not verified.

## 7. Stop and report to the user when
- No account login and no `XAI_API_KEY`.
- Only the interactive UI is available, or `grok` is missing and only `cursor-agent` exists with different flags.
- The output cannot be parsed.
- It asks for permission interactively.
- It would use a paid account the user has not approved.

This CLI speaks ACP, and Harness ships a descriptor for it: the user can make it a member with **Harness: Add a member**, which checks it first. The descriptor Harness ships for it has no `restricted` entry, so it works with full access only: a project's `.grok/config.toml` can add `allow` rules, and no option leaves them out.
