# CodeBuddy Code CLI

| Field | Value |
|---|---|
| Type ID | `codebuddy` |
| Executable | `codebuddy` (also `cbc`, `codebuddy-code`; the npm package also registers `codebuddy-acp-server`) |
| Verified version | 2.190.0 (latest published version on 2026-12-08; not run locally) |
| Verified on | 2026-12-08 (documentation review; not run on a machine) |
| Confidence | Official docs only (CNB page, npm, ACP Registry). Many items are Not verified |
| Sources | [CNB page](https://cnb.cool/codebuddy/codebuddy-code), [npm](https://www.npmjs.com/package/@tencent-ai/codebuddy-code), [ACP Registry](https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json) |
| Harness tier | 2 — can join as a member once the user's check in **Harness: Add a member** has passed; until then, bridge it |
| ACP | Yes: `codebuddy --acp` |

Read [README.md](README.md) first: it holds the bridging rules every caller must follow.

The public documentation is thin. Run `codebuddy --help` on the target machine before trusting anything below that is marked Not verified.

## 1. Find it
- `codebuddy -V` or `codebuddy --version`; `codebuddy doctor` also exists. Neither calls a model.
- Install: `npm install -g @tencent-ai/codebuddy-code` (Node.js 18+), or `codebuddy install stable`.
- Output shape: Not verified.

## 2. List its agents
- Not verified: the sources above found no command and no documented local agent folder. Harness keeps only "use the CLI default" for it.
- Use the CLI default: pass no agent selection.

## 3. One-shot call
`-p` / `--print` prints the response and exits. It takes argv; stdin input is Not verified. Read the prompt from a file.

```sh
# POSIX shell
codebuddy -p "$(cat prompt.txt)"
```
```powershell
# PowerShell
codebuddy -p (Get-Content -Raw -Encoding UTF8 prompt.txt)
```

- Output format: only plain `-p` output is documented. A `stream-json` format in non-interactive mode is Not verified (the sources above suggest ACP for structured events).
- Model: `--model <model>`; no model-listing command (Not verified).
- Time limit: 10 minutes; the caller kills the process if exceeded.

## 4. Permissions and where data goes
- Tool calls go through a chain: `PreToolUse` hooks, `deny` rules, trusted `allow` (such as `--allowedTools`), command safety checks, then the permission mode. In a non-interactive environment, an unapproved `ask` is downgraded to `deny`.
- Whether read-only, editable and full access can each be enforced from the command line is Not verified (the full flag list needs `codebuddy --help`). Do not assume read-only.
- Account: Tencent Cloud / CodeBuddy account (proprietary license). Billing: Not verified.

## 5. Stop and resume
- Stop: kill the process (no documented signal).
- Resume: `codebuddy -c` (continue) or `codebuddy -r [session-id]`.

## 6. Read the result back
- Plain `-p`: stdout is the answer.
- Exit codes and error fields: Not verified. Treat a non-zero exit or empty stdout as failure.

## 7. Stop and report to the user when
- A login is required and not done.
- Only the interactive UI is available.
- The caller needs structured output and `-p` gives only text.
- It asks for permission (it may silently deny instead, so a refused tool call can look like an empty result).
- The task requires read-only and you cannot confirm it from `--help`.
- It would cost money the user has not approved.

This CLI speaks ACP, and Harness ships a descriptor for it: the user can make it a member with **Harness: Add a member**, which checks it first. The descriptor Harness ships for it has no `restricted` entry, so it works with full access only: its documentation doesn't name the ACP mode in which it always asks. `--setting-sources user --strict-mcp-config` may leave a project's settings out under `--acp` (Not verified).
