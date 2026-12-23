# Mistral Vibe

| Field | Value |
|---|---|
| Type ID | `mistral-vibe` |
| Executable | `vibe` (also `vibe-acp`, a separate ACP binary; Windows ships `vibe-acp.exe`) |
| Verified version | 3.2.1 (latest published version on 2026-12-08; not run locally) |
| Verified on | 2026-12-08 (documentation review; not run on a machine) |
| Confidence | Official docs for behavior; Source code for the license (Apache-2.0) |
| Sources | [README](https://github.com/mistralai/mistral-vibe/blob/main/README.md), [Programmatic mode](https://github.com/mistralai/mistral-vibe/blob/main/docs/programmatic-mode.md), [Configuration](https://github.com/mistralai/mistral-vibe/blob/main/docs/reference/configuration.md), [ACP setup](https://github.com/mistralai/mistral-vibe/blob/main/docs/acp-setup.md), [ACP Registry](https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json) |
| Harness tier | 2 — can join as a member once the user's check in **Harness: Add a member** has passed; until then, bridge it |
| ACP | Yes: `vibe-acp` |

Read [README.md](README.md) first: it holds the bridging rules every caller must follow.

## 1. Find it
- `vibe --version`. It does not call a model. Also check for `vibe-acp` on PATH.
- Install: `uv tool install mistral-vibe`, `pip install mistral-vibe`, the install scripts, or GitHub Releases. Config lives in `~/.vibe/` (override with `VIBE_HOME`).
- Output shape: Not verified.

## 2. List its agents
- No `agents list` command (Not verified: none found). Scan `~/.vibe/agents/*.toml` and the project's `.vibe/` config.
- A profile can set tool permissions, a system prompt and a model alias. Select one with `vibe --agent <name>`.
- Default: pass no `--agent`.

## 3. One-shot call
Three ways to pass the prompt: `-p` (argv), `--prompt-file <path>`, or stdin. Prefer the file.

```sh
# POSIX shell
vibe --prompt-file prompt.txt --output streaming --max-turns 20 --time-limit 600
```
```powershell
# PowerShell
vibe --prompt-file prompt.txt --output streaming --max-turns 20 --time-limit 600
```

- Output: `--output text | json | streaming` (`streaming` is NDJSON).
- Other flags from the docs: `--model <alias>`, `--thinking <level>`. Units for `--time-limit` are Not verified; the caller still enforces 10 minutes.
- No model-listing command (Not verified); models are in `~/.vibe/config.toml` under `[[models]]`.

## 4. Permissions and where data goes
- Read-only: enable only read and search tools with `--enabled-tools` / `--disabled-tools`, or use a read-only agent profile.
- Editable: `--approval-policy accept-edits` or `smart-approve` (or `ask`).
- Full access: `--approval-policy auto-approve`, `--auto-approve` or `--yolo`.
- Uses the user's Mistral account or configured models; billing is Not verified.

## 5. Stop and resume
- Stop: kill the process (no documented signal).
- Resume: `vibe --resume <session-id>` or `--continue`.

## 6. Read the result back
- `text`: stdout is the answer. `json` / `streaming`: parse the output; exact final-answer field is Not verified.
- Exit codes and error fields: Not verified. Treat non-zero exit or unparseable output as failure.

## 7. Stop and report to the user when
- A Mistral API key or login is missing.
- Only the interactive UI is available.
- The output cannot be parsed.
- It asks for approval interactively (`--approval-policy ask`).
- It would cost money the user has not approved.

This CLI speaks ACP, and Harness ships a descriptor for it: the user can make it a member with **Harness: Add a member**, which checks it first. The descriptor Harness ships for it has no `restricted` entry, so it works with full access only: no option leaves out a project's settings once its folder is trusted.
