# DeepSeek Harness (dsh)

| Field | Value |
|---|---|
| Type ID | `deepseek-dsh` |
| Executable | `dsh` (Windows: npm shim `dsh.cmd`) |
| Verified version | v0.2.2-rc.5 (npm `@deepseek-ai/dsh`, Developer Preview; not run locally) |
| Verified on | 2026-12-08 (documentation review; not run on a machine) |
| Confidence | Official docs for detection and headless call; Source code for agents, sandbox, ACP, license (MIT) |
| Sources | [README](https://github.com/deepseek-ai/deepseek-harness/blob/master/README.md), [cli-help](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/cli-help.md), [agent-preset](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/preset/agent-preset/README.md), [persona](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/preset/persona/README.md), [sandbox](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/sandbox.md), [ACP](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/acp/acp/README.md), [npm](https://www.npmjs.com/package/@deepseek-ai/dsh) |
| Harness tier | 2 — can join as a member once the user's check in **Harness: Add a member** has passed; until then, bridge it |
| ACP | Yes: `dsh acp` (automation-only: no `session/load`, modes, fork; not in the official ACP Registry) |

Read [README.md](README.md) first: it holds the bridging rules every caller must follow.

Warning: the README says Developer Preview with compatibility-breaking changes. Re-check flags before relying on this page.

## 1. Find it
- `dsh --version` (also `-V`). It does not call a model.
- Install: npm global, or `npx @deepseek-ai/dsh`. The Desktop app ships its own CLI under `$DSH_HOME/profiles/desktop`.
- Output shape of `--version`: Not verified.

## 2. List its agents
- No `list-agents` command. Agent presets and personas come from Cordis plugin config in `$DSH_HOME/profiles/<name>/cordis.patch.yml` and `--patch <path>`.
- Command: `dsh --profile <name> --dump-config` prints the composed config tree including mounted presets. Parsing it into an agent list is Developer Preview and may change.
- If nothing usable is found, use the CLI default (no `--profile` override).

## 3. One-shot call
`dsh headless` takes the task as a positional argument or from stdin (`-` or a pipe). Prefer stdin.

```sh
# POSIX shell
dsh headless --json - < prompt.txt
```
```powershell
# PowerShell
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)  # Windows PowerShell 5.1 pipes ASCII otherwise
Get-Content -Raw -Encoding UTF8 prompt.txt | dsh headless --json -
```

- Output: final reply on stdout and diagnostics on stderr; `--json` gives NDJSON run events.
- Model: Not verified for the CLI (the sources above only found model options reported over ACP `session/new`).
- Time limit: 10 minutes; the caller kills the process if exceeded.

## 4. Permissions and where data goes
- Flags on `dsh headless`: `--permission-mode <preset>`, `--approval-policy ask|never`, `--add-dir <path>`.
- Sandbox modes in the code: `read-only`, `workspace-write`, `danger-full-access` (Linux bwrap/Landlock, macOS Seatbelt, Windows ACL restricted-token). The docs rate Windows enforcement as `partial`, with known limits such as hard links.
- Which flag value maps to which mode is Not verified; confirm with `dsh headless --help` before claiming read-only.
- Model and account: Not verified (DeepSeek service presumably; the sources above do not say). Cost: Not verified.

## 5. Stop and resume
- Stop: kill the process (no documented signal).
- Resume: `dsh headless --session-id <id> "continue"`. An unknown ID is an error and is not silently created.

## 6. Read the result back
- Without `--json`: the final reply is stdout. With `--json`: NDJSON events; the final-answer field is Not verified.
- Failure signals (exit code, error field): Not verified. Treat non-zero exit or unparseable lines as failure.

## 7. Stop and report to the user when
- A login or API key is missing or the CLI asks for one.
- Only the interactive UI responds, or `--help` differs from this page (Developer Preview drift).
- The JSON output cannot be parsed.
- It asks for approval interactively (`--approval-policy ask`).
- You cannot confirm the run is read-only, or it would cost money the user has not approved.

This CLI speaks ACP, and Harness ships a descriptor for it: the user can make it a member with **Harness: Add a member**, which checks it first. The descriptor Harness ships for it has no `restricted` entry, so it works with full access only: it has no ACP modes, and runs shell commands in its sandbox without asking.
