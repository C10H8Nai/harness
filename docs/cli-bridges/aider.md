# Aider

| Field | Value |
|---|---|
| Type ID | `aider` |
| Executable | `aider` (Python CLI; Windows: `aider.exe` under Python `Scripts\` or a `uv tool` folder) |
| Verified version | Not verified (no published version number was found) |
| Verified on | 2026-12-08 (documentation review; not run on a machine) |
| Confidence | Source code (`aider/args.py`) for flags and license (Apache-2.0); Official docs (README) for install |
| Sources | [README](https://github.com/Aider-AI/aider/blob/main/README.md), [aider/args.py](https://github.com/Aider-AI/aider/blob/main/aider/args.py), [GitHub](https://github.com/Aider-AI/aider) |
| Harness tier | 3 — bridge guide only |
| ACP | No (no native ACP, not in the ACP Registry) |

Read [README.md](README.md) first: it holds the bridging rules every caller must follow.

WARNING: Aider has no read-only mode and edits files and auto-commits by default. Do not call it for a read-only review task. The sources above also notes the project looks stalled (last push 2026-05-22).

## 1. Find it
- `aider --version`. It does not call a model.
- Install: `pip install aider-install`, `uv tool install aider-chat`, or `pipx install aider-chat`.
- Output shape: Not verified.

## 2. List its agents
- Aider has no agent or persona system. Only `--edit-format` (alias `--chat-mode`, for example `architect`) and the interactive `/ask` command change its behavior.
- Use the CLI default.

## 3. One-shot call
Aider can read the prompt from a file, which avoids shell escaping. It runs one turn and exits.

```sh
# POSIX shell
aider --message-file prompt.txt --yes-always --no-auto-commits --dry-run
```
```powershell
# PowerShell
aider --message-file prompt.txt --yes-always --no-auto-commits --dry-run
```

- Short forms: `-m` / `--message "text"`, `-f` for `--message-file`.
- Output: plain terminal text or Markdown only; there is no JSON or event stream.
- Models: `aider --list-models <pattern>` (alias `--models`); pick one with `--model <model>` ([options](https://aider.chat/docs/config/options.html#--model-model)) or in the config.
- `--yes-always` stops confirmation prompts from hanging the run, but it also auto-approves command execution. Use it only with the user's approval.
- Time limit: 10 minutes; the caller kills the process if exceeded.

## 4. Permissions and where data goes
- No tool permission engine. `--dry-run` (do not modify files) and `--no-auto-commits` are the only safeguards; the sources above do not say `--dry-run` fully prevents all side effects. Treat read-only as not enforceable.
- Editable and full access: by default it edits files added to the context and auto-commits; with `--yes-always`, command execution is approved too.
- Uses the model provider and API key the user configured; billing depends on it (Not verified).

## 5. Stop and resume
- Stop: kill the process (no documented signal).
- Resume: no session ID. Context continues through `.aider.chat.history.md` in the directory (`--restore-chat-history`).

## 6. Read the result back
- The answer is the plain text on stdout; there is no structured field. Edits show up as file changes and git commits, so check `git status` and `git log` after a run.
- Exit codes: Not verified. Success versus failure needs a human check.

## 7. Stop and report to the user when
- The task must be read-only.
- No model API key is configured.
- It waits for a confirmation prompt and you did not pass `--yes-always`.
- It changed files or made commits you did not expect.
- It would cost money the user has not approved.
