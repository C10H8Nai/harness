# Calling and connecting other agent CLIs

Harness runs Claude, Codex and Antigravity as built-in members, and OpenCode as a member you add. Other agent CLIs can still help in two ways:

- **Bridging** (part 1): a current member calls the CLI from its shell for one task, when the user asks.
- **Onboarding** (part 2): the CLI is prepared so that Harness can offer it as a member.

Each known CLI has its own page next to this one (`<type id>.md`). It says how to find the CLI, list its agents, make a one-shot call, keep it read-only, stop it and read the result. A CLI without a page follows this file alone.

## Part 1 — Bridging

### When a member may bridge

All of these must hold. If one does not, say which and stop; never raise your own permissions.

1. The user asked for it in this turn, naming the CLI or this guide. A guide being available is not a request.
2. This turn runs with full access, so you have a shell. Editable and read-only turns cannot bridge.
3. This turn is not a side question and not a review. Those never bridge, whatever their access.

### How to call

- Use the one-shot call from the CLI's page. Pass the prompt on stdin or from a file, not as a long command-line argument: shells mangle quotes and newlines.
- Run it in the current workspace unless the user said otherwise. Use the read-only mode from the CLI's page when the task only reads.
- Give it a time limit (10 minutes unless the page says otherwise). Stop it when the limit passes, and leave no process running when you are done.
- Never start its interactive interface: you cannot answer its prompts.
- In Windows PowerShell 5.1, read prompt files with `Get-Content -Raw -Encoding UTF8` and, before piping text to a program, run `$OutputEncoding = [System.Text.UTF8Encoding]::new($false)`. Without both, any non-ASCII text arrives as `?`.
- Never put API keys or tokens on the command line or in files. The CLI reads them from its own login or from the environment.

### What to report

- The command you ran, without secrets.
- The result, read back as the CLI's page describes, and whether the run succeeded.
- Whose model and account the CLI used, and whether the call may have cost money. A bridged CLI uses its own model, account and billing, not yours.
- What you sent to it: the prompt and any files it could read.

### Stop and ask the user when

- The CLI needs a login, an API key or a paid plan that is not set up.
- It only offers an interactive interface for what was asked.
- Its output cannot be read back.
- It asks for permission interactively, or the task would need more access than the user granted.
- The call may cost money the user has not approved.

### A CLI without a page

Before calling it, find out from its own `--help` and official documentation:

1. How to print its version without calling a model.
2. Whether it has a non-interactive mode, and how that mode takes a prompt.
3. Whether it can produce JSON or another parseable output.
4. How to run it read-only, and whether read-only is enforced or only requested.
5. Which model and account it uses, and how it is billed.

If any of 2–4 is missing, stop and report it to the user instead of guessing.

## Part 2 — Onboarding

### Three routes

| What the CLI offers | What to deliver | When the user can pick it as a member |
|---|---|---|
| ACP (Agent Client Protocol) | A JSON descriptor in the user's descriptor folder (below) | When Harness has read the descriptor and its check has passed |
| Its own protocol, no ACP | A Harness adapter: written, reviewed, merged and installed as a new VSIX | When a VSIX with that adapter is installed |
| Neither | A bridge page for it, written as in "A bridge page" below | Never as a member; members bridge it from the page |

**Status in this version:** Harness does not read descriptors yet. A descriptor written now is kept and will be checked once a version that reads them is installed. Until then, ACP CLIs are reached by bridging.

### The descriptor

A descriptor is one JSON file per CLI in the user's descriptor folder. Harness only reads that folder; it never loads descriptors from a workspace, even a trusted one. The command "Harness: Open descriptor folder" opens it, and "Harness: Copy onboarding instructions" includes its path on this machine.

```json
{
  "schemaVersion": 1,
  "id": "example-agent",
  "label": "Example Agent",
  "command": "example-agent",
  "args": ["--acp"],
  "agentDiscovery": { "source": "default" },
  "envNames": []
}
```

| Field | Meaning |
|---|---|
| `schemaVersion` | Always `1` for this format. |
| `id` | A stable type id in lowercase, for example `qwen-code`. Do not change it once used. |
| `label` | The name shown to the user. |
| `command` | The executable's name on `PATH`, or its absolute path. |
| `args` | The arguments that start its ACP server over stdio, as an array, checked against the CLI's documentation. |
| `agentDiscovery.source` | `default` uses the CLI's default agent only. `acp` reads the agents or modes the CLI announces in an ACP session. |
| `envNames` | Names of environment variables the CLI needs, such as an API key's name. Names only: never values. |

### The Harness check

Harness checks a descriptor itself; a file being present, a descriptor claiming a capability, or an agent reporting success does not count. The user starts the check, and any step that calls a model shows the model and the test prompt first. A result belongs to that descriptor, CLI path and version; when any of them changes, the check runs again.

| Check | Passes when | When it fails |
|---|---|---|
| Executable and version | The CLI is found where the descriptor says and reports a version. | The reason is shown; existing members are untouched. |
| ACP handshake and options | The handshake succeeds with the given arguments, and the agents or modes the CLI reports are listed as what they are. | It cannot be added. With no list, "use the CLI default" stays. |
| Read-only | In a scratch folder, a test model is asked to create a file. Harness receives the permission request, refuses it, and the file does not exist afterwards. | Read-only work is disabled for this CLI, with the reason. A model that only says no, or no permission request, counts as not verified. |
| Stop | A running test is stopped, and the CLI and every process it started end. | Not offered for work until it passes. |

The CLI is offered as a member once version, handshake, stop and at least one access level have passed. A failed read-only check leaves the other verified access levels usable.

### A bridge page

For a CLI that can't be a member, the deliverable is one Markdown page that a member can follow alone. Hand it to the user: they keep it where members can read it and point a member at it ("Following `<path of the page>`, call <CLI> through the shell to: …", which "Ask a member to call a CLI" drafts with "Another CLI"), or send it to Harness to ship with the extension.

Start with a table of these fields:

| Field | Value |
|---|---|
| Type ID | A stable lowercase id, as for a descriptor |
| Executable | Its name, and other names it goes by |
| Verified version | The version the page was checked against, or "Not verified" |
| Verified on | The date, and whether it was run on a machine or read from documentation |
| Confidence | Which facts come from running it, official docs, source code or third parties |
| Sources | Links to each source |

Then these sections, each saying "Not verified" where nothing confirms it:

1. **Find it**: a command that prints its version without calling a model, and what it prints.
2. **List its agents**: where its agents or personas come from, and what using its default means.
3. **One-shot call**: a non-interactive run that takes the prompt on stdin or from a file, its output format, how to pick an agent or model, and a time limit. Give a POSIX shell and a PowerShell example; in PowerShell, read the file with `-Encoding UTF8` and set `$OutputEncoding` before piping.
4. **Permissions and where data goes**: how to keep it read-only, or that it can't be; whose model and account it uses; whether it can cost money.
5. **Stop and resume**: how to stop a run, and whether a session can be resumed non-interactively.
6. **Read the result back**: where the answer is in its output, and how success and failure show.
7. **Stop and report to the user when**: login or key missing, interactive only, unreadable output, a permission prompt, unapproved cost.

Whoever calls it from the page follows the bridging rules: only when the user asks for it in that turn, only in a full-access turn that is not a side question or a review, never raising its own permissions, and reporting the command, the result, whose model and account it used, possible cost and what it sent.
