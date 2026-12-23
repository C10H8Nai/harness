# Factory Droid CLI

| Field | Value |
|---|---|
| Type ID | `factory-droid` |
| Executable | `droid` (Windows: npm shim `droid.cmd` or a native executable) |
| Verified version | 1.28.0 (latest published version on 2026-12-08; not run locally) |
| Verified on | 2026-12-08 (documentation review; not run on a machine) |
| Confidence | Official docs for all behavior and the proprietary license (npm: `UNLICENSED`) |
| Sources | [npm](https://www.npmjs.com/package/droid), [droid exec overview](https://docs.factory.ai/cli/droid-exec/overview.md), [Custom droids](https://docs.factory.ai/cli/configuration/custom-droids.md), [ACP Registry](https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json) |
| Harness tier | 2 — can join as a member once the user's check in **Harness: Add a member** has passed; until then, bridge it |
| ACP | Yes: `droid exec --output-format acp-daemon` (single-process variant: `--output-format acp`) |

Read [README.md](README.md) first: it holds the bridging rules every caller must follow.

## 1. Find it
- `droid --version`. It does not call a model.
- Install: `npm i -g droid` or the official install scripts.
- Output shape: Not verified.

## 2. List its agents
- No list command (Not verified: none found). Scan project `.factory/droids/*.md` and user `~/.factory/droids/*.md`.
- Frontmatter: `name`, `description`, `model`, `reasoningEffort`, `tools` (an array or categories such as `read-only`, `edit`, `execute`). Built-in droids include `worker` and `explorer`.
- A flag to select a droid for `droid exec`: Not verified. Default: pass none.

## 3. One-shot call
`droid exec` takes the prompt as an argument, from a file with `-f`, or from stdin. Prefer the file.

```sh
# POSIX shell
droid exec -f prompt.txt -o stream-json
```
```powershell
# PowerShell
droid exec -f prompt.txt -o stream-json
```

- Output: `-o` / `--output-format` `text | json | debug | stream-json | stream-jsonrpc | acp | acp-daemon`; `--input-format stream-jsonrpc` allows multi-turn two-way JSON-RPC.
- Other flags: `--cwd`, `-m/--model`, `-r/--reasoning-effort`, `--settings <path>`. No model-listing command (Not verified).
- Time limit: 10 minutes; the caller kills the process if exceeded.

## 4. Permissions and where data goes
- Read-only is the default: `droid exec` without `--auto` cannot write files or run commands with side effects. Trim tools further with `--only-tools` / `--remove-tools`.
- Editable: `--auto low` (file edits and safe tools), `--auto medium` (adds local development and non-destructive commands).
- Full access: `--auto high` (includes git push and similar) or `--skip-permissions-unsafe`.
- Uses the user's Factory account (proprietary service). Billing: Not verified.

## 5. Stop and resume
- Stop: kill the process (no documented signal).
- Resume: `droid exec -s <session-id> "follow up"` (`--session-id`); `--fork` branches a session.

## 6. Read the result back
- `stream-json` is a stream of events; `json` is a single result. The field with the final answer and the exit codes are Not verified.

## 7. Stop and report to the user when
- A Factory login is missing.
- Only the interactive UI is available.
- The output cannot be parsed.
- The task needs a write but only the default read-only mode is approved.
- You would need `--auto high` or `--skip-permissions-unsafe`.
- It would use a plan or credits the user has not approved.

This CLI speaks ACP, and Harness ships a descriptor for it: the user can make it a member with **Harness: Add a member**, which checks it first. The descriptor Harness ships for it has no `restricted` entry, so it works with full access only: its documentation doesn't name the ACP setting in which it always asks, and it runs a project's hooks even in an untrusted folder.
