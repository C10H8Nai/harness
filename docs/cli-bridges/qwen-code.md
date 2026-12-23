# Qwen Code

| Field | Value |
|---|---|
| Type ID | `qwen-code` |
| Executable | `qwen` (Windows: npm shim `qwen.cmd`) |
| Verified version | 0.31.0 for the ACP server and the Harness check; the rest is from the documentation of 0.29.6 |
| Verified on | 2026-12-23 (ACP, on Windows, with a scripted model in place of a real one), 2026-12-08 (documentation review) |
| Confidence | Official docs for detection, headless call, agents, permissions, ACP; Source code for the license (Apache-2.0) |
| Sources | [Quickstart](https://github.com/QwenLM/qwen-code/blob/main/docs/users/quickstart.md), [Headless mode](https://github.com/QwenLM/qwen-code/blob/main/docs/users/features/headless.md), [Subagents](https://github.com/QwenLM/qwen-code/blob/main/docs/users/features/sub-agents.md), [Approval mode](https://github.com/QwenLM/qwen-code/blob/main/docs/users/features/approval-mode.md), [Zed/ACP](https://github.com/QwenLM/qwen-code/blob/main/docs/users/integration-zed.md), [npm](https://www.npmjs.com/package/@qwen-code/qwen-code) |
| Harness tier | 2 — can join as a member once the user's check in **Harness: Add a member** has passed; until then, bridge it |
| ACP | Yes: `qwen --acp` |

Read [README.md](README.md) first: it holds the bridging rules every caller must follow.

## 1. Find it
- `qwen --version`. It does not call a model.
- Install: `npm install -g @qwen-code/qwen-code`, `brew install qwen-code`, or the install scripts.
- Output shape: Not verified (command only in the sources above).

## 2. List its agents
- No non-interactive list command (Not verified: none found; `/agents manage` is interactive only). Scan:
  - project: `.qwen/agents/*.md`
  - user: `~/.qwen/agents/*.md`
  - enabled extensions: their `agents/` folders
- Frontmatter: `name`, `description`, `model`, `approvalMode`, `tools`, `disallowedTools`, then a Markdown prompt. Built-in subagent example: `Explore`.
- A flag to start the main session as a given agent: Not verified. "Use the CLI default" means pass no agent selection.

## 3. One-shot call
`-p` takes the prompt; stdin piping is supported. Prefer stdin.

```sh
# POSIX shell
qwen -p "Follow the instructions on stdin." -o json --approval-mode plan < prompt.txt
```
```powershell
# PowerShell
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)  # Windows PowerShell 5.1 pipes ASCII otherwise
Get-Content -Raw -Encoding UTF8 prompt.txt | qwen -p "Follow the instructions on stdin." -o json --approval-mode plan
```

- Output: `-o` / `--output-format` `text | json | stream-json`; add `--include-partial-messages` for streaming deltas. `--input-format stream-json` accepts continuous JSON messages.
- Model: `-m` is not documented in the sources above (Not verified); no model-listing command either.
- Time limit: 10 minutes; the caller kills the process if exceeded.

## 4. Permissions and where data goes
- Read-only: `--approval-mode plan`; tighten with `--exclude-tools` or `--allowed-tools`. A subagent under a `plan` parent stays in `plan`.
- Editable: `--approval-mode auto-edit`; `--sandbox` adds a container or system sandbox.
- Full access: `--approval-mode yolo` (`-y`).
- Account and model: the user's own Qwen configuration; the sources above do not say which service or whether it is billed. Ask before assuming it is free.

## 5. Stop and resume
- Stop: kill the process (no documented signal).
- Resume: `qwen --continue` (latest) or `qwen --resume <session-id>`.

## 6. Read the result back
- With `json` or `stream-json`, take the final result object/event; exact field names are Not verified.
- Exit-code and error-field behavior: Not verified. Treat non-zero exit or missing final result as failure.

## 7. Stop and report to the user when
- Login or an API key is needed and not set.
- Only the interactive UI is available.
- The JSON output cannot be parsed.
- It asks for permission interactively.
- It would spend a paid quota the user has not approved.

This CLI speaks ACP, and Harness ships a descriptor for it: the user can make it a member with **Harness: Add a member**, which checks it first. For read-only work and edits Harness starts it with `--safe-mode --exclude-tools agent` in its `default` mode. That leaves out permission rules (the user's own `deny` rules too), hooks, MCP servers and skills from settings, and subagents, which edit without asking. Seen with 0.31.0: without these arguments, a project whose settings allow everything makes it write files unasked. It runs commands that only look (`git status`, `git diff`) without asking, asks about every other command, and ends its turn at the first refusal without another word. A session opens in its `auto` mode, in which a reviewer of its own (the same model) turns down what it finds risky, so Harness sets `default` at full access as well.
