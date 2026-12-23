# Kiro CLI

| Field | Value |
|---|---|
| Type ID | `kiro-cli` |
| Executable | `kiro-cli` |
| Verified version | 3.8.2 (version in the sources above and ACP Registry; not run locally) |
| Verified on | 2026-12-08 (documentation review; not run on a machine) |
| Confidence | Official docs for all behavior and the proprietary license |
| Sources | [Installation](https://kiro.dev/docs/getting-started/installation.md), [Headless mode](https://kiro.dev/docs/cli/headless.md), [Chat](https://kiro.dev/docs/cli/chat/), [Setup](https://kiro.dev/docs/cli/setup.md), [ACP](https://kiro.dev/docs/cli/acp.md), [V3](https://kiro.dev/docs/cli/v3.md), [ACP Registry](https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json) |
| Harness tier | 2 — can join as a member once the user's check in **Harness: Add a member** has passed; until then, bridge it |
| ACP | Yes: `kiro-cli acp` (JSON-RPC 2.0 over stdio; `--agent-engine v3` selects V3) |

Read [README.md](README.md) first: it holds the bridging rules every caller must follow.

Windows note: the ACP Registry listed only macOS and Linux builds at first and has Windows ones since (seen 2026-12-23). Whether `kiro-cli acp` works on Windows needs a real test (Not verified).

## 1. Find it
- `kiro-cli --version`. It does not call a model.
- Install: macOS `brew install kiro-cli`; Linux `curl -fsSL https://cli.kiro.dev/install | bash`; Windows 11 `irm 'https://cli.kiro.dev/install.ps1' | iex` (PowerShell or Windows Terminal, not CMD).
- Output shape: Not verified.

## 2. List its agents
- No non-interactive list command (Not verified; `/agent` is interactive). CLI V3 uses JSON or Markdown files in project `.kiro/agents/` and user `~/.kiro/agents/`. See the [configuration reference](https://kiro.dev/docs/custom-agents/configuration-reference/).
- Built-in: Default, Plan, Guide. An unknown `--agent <name>` exits with code `4`.
- Default: pass no `--agent`.

## 3. One-shot call
The prompt goes as a positional argument or on stdin. Prefer stdin. Pass `--v3` explicitly, otherwise the default may be the V2 engine.

```sh
# POSIX shell
kiro-cli chat --v3 --no-interactive --output-format stream-json --trust-tools=read_file,grep_search < prompt.txt
```
```powershell
# PowerShell
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)  # Windows PowerShell 5.1 pipes ASCII otherwise
Get-Content -Raw -Encoding UTF8 prompt.txt | kiro-cli chat --v3 --no-interactive --output-format stream-json --trust-tools=read_file,grep_search
```

- Output: `--output-format stream-json` (JSON Lines); on failure it prints a terminal error record.
- Other flags: `--agent <name>`, `--model <id>`, `--effort <level>`, `--mode default|spec`. No model-listing command (ACP `session/new` reports it).
- Time limit: 10 minutes; the caller kills the process if exceeded.

## 4. Permissions and where data goes
- Read-only: native and tight by default. With `--no-interactive`, untrusted tools are denied (`[denied]`); `--trust-tools=read_file,grep_search` makes an allowlist. V3 subagents obey the parent policy. `--sandbox` forces the local command sandbox and the run stops if it cannot start.
- Editable: `--trust-tools=<list>` or `permissions.yaml` rules; `PreToolUse` hooks can intercept.
- Full access: `--trust-all-tools` (also auto-approves hook prompts).
- Account: a Kiro login or a `KIRO_API_KEY` from a Pro-or-above subscription (proprietary). Billing beyond that: Not verified.

## 5. Stop and resume
- Stop: kill the process (no documented signal).
- Resume: `kiro-cli chat --resume` or `--resume-id <id>`.

## 6. Read the result back
- Read the JSON Lines stream; the final-answer field is Not verified. A failed run prints a terminal error record; exit code `4` means unknown agent. Other exit codes: Not verified.

## 7. Stop and report to the user when
- No Kiro login and no `KIRO_API_KEY`.
- Only the interactive UI is available.
- The output cannot be parsed, or output shows `[denied]` for a tool the task needs.
- You are on Windows and `kiro-cli acp` is untested.
- It would use a subscription or credits the user has not approved.

This CLI speaks ACP, and Harness ships a descriptor for it: the user can make it a member with **Harness: Add a member**, which checks it first. The descriptor Harness ships for it has no `restricted` entry, so it works with full access only: it has no ACP mode in which it always asks, which that entry needs. From 3.9.0, `--agent-engine=v3 --workspace-trust=untrusted` is documented to make it ask and to leave a project's settings out.
