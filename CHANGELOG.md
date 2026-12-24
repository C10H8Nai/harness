# Changelog

## Unreleased

- **Keep talking to several members.** Name two or more members once and the messages after it that name nobody go to all of them, until you name someone else, press × above the input, or press Backspace in an empty one. Before, only a single member was kept and naming two sent your next message to the owner alone. Each of them is told who else got the message, also when it is read in the middle of a turn. When one has left the chat before a waiting message goes out, the others get it and the chat says who missed it, also when you steer with it instead. Sending the other way with Alt+Enter goes to those who can take it that way.

## 1.1.0 (2026-12-24)

The first version with a package to download: get `harness-1.1.0.vsix` from [Releases](https://github.com/C10H8Nai/harness/releases). Any CLI that speaks ACP can join the team, Claude's timers work, and file links find what a reply only half names.

- **File links find shortened paths.** When a reply names a file without its full path, the chat itself is read for it: whole paths written elsewhere in it, then the folders it named, then a search of the project. Pictures and players show for such paths too. A search that takes a while says so and can be cancelled, clicking again doesn't start another, and when several files fit you choose. Windows paths, spaces below the first folder and folders that start with a digit are clickable in code. A file opens beside the chat you clicked in, and members are asked to write the full path every time.
- **Other CLIs can join the team.** **Harness: Add a member** now takes any CLI that speaks the Agent Client Protocol. Start instructions for 12 ship (Qwen Code, Gemini CLI, GitHub Copilot CLI, Kimi Code, Cline, CodeBuddy, Goose, Kiro, Grok Build, Mistral Vibe, Factory Droid, DeepSeek Harness), and a JSON file in your descriptor folder adds another or replaces one of them. Before one joins, you press start and Harness tries it in an empty scratch folder with its own model: does it ask before it acts, take no for an answer, remember a session and stop when told. It can then only be given the access that passed, its menu shows the result and checks again, and a new version of the CLI is not used until it has been. None of the 12 is promised to pass. Work goes only to members who can use the access it needs; when nobody can, the chat says who lacks what instead of starting.
- **Team and Brainstorm say so above the input.** Pick Team and a filled label above the input reads "Team" with its lead, or Auto; Brainstorm shows its moderator. Name several members and they are listed, and a lead who can't take this message has a warning. Before, only the small mode menu below told you, and the team started when you meant to ask one member.
- **A team without Claude, Codex or Gemini.** The panel lists only the built-in members this computer has, or had, and with nobody there it starts from **Add a member**. When no member here takes unnamed messages by default, one added before without saying either way now answers them, so your first question gets a reply. Adding a member asks whether it takes unnamed messages or works only when named, and its menu changes that later. When everyone in the tab waits to be named, the chat says so and how to reach them.
- **Codex and Gemini show what they wait for too.** When Codex sleeps or Gemini sets a timer, the reply lists it like Claude's: when it goes off, how many minutes are left, and the time it woke them. Woken early or cancelled, it just goes. How they wait, and what Stop does, hasn't changed. At read-only access Gemini's CLI sends what it wrote meanwhile only once the timer is over.
- **Claude's own timers go off.** Ask Claude to look at something every 20 minutes and it does: a timer it sets keeps its run open, wakes it in the same reply with the time, and is listed with when it goes off next. Before, the timer was set and died with the turn. Steer Claude while it waits, for a timer or a background task, and it answers at once. Stop asks about timers too, and a schedule you stopped does not come back with your next message. Timers end when the window closes or reloads.
- **Slash commands for Gemini and OpenCode members too.** Name one and type `/` to see what its CLI offers at the access this tab shows; the command runs in this tab's own conversation, and `/compact` shortens only that one. Commands that cannot run from here are listed with the reason. Command names in other scripts, such as `/摘要`, work for every member.
- **Stopping one member moved to its menu.** The see-through stop at the end of a member's card is gone: a click there could stop the member when you meant to open its menu. Stop it from the last item of that menu, shown while it works.
- **Claude's subagents on the member card.** When Claude starts subagents, a button on its card counts those running; open it to see each one's task, steps, text and final report, nested ones under the one that started them. The latest batch stays after a reload and until Claude starts another; stopping only the turn leaves background subagents running.
- OpenCode Desktop's own CLI is found on Windows again after its installer moved it.
- The README opens with a short scene of the team talking and a screenshot of the panel, and also comes in Simplified Chinese; the Russian one now describes this fork.

## 1.0.0 (2026-12-21)

The first release of this fork, built on the original Harness at `main@2f806b9` (0.1.0 and the changes listed under it as unreleased). See [What this fork adds](README.md#what-this-fork-adds) for the whole picture; the main points:

- **Traditional Chinese** interface and agent instructions (`harness.language`: `zh-tw`).
- **Tabs and history.** Each editor tab is its own chat with its own members, mode, access and work, restored after a reload; rename, move to a new window, reopen. On Windows and Linux, windows of one local project share a history you can search, rename, pin, archive and delete. A turn cut off by a closed window is kept and resumed.
- **Members.** Avatars, names, other names, colours and your own title. OpenCode members, local models included, from **Harness: Add a member**, and guides for bridging 15 more CLIs. Per-tab members, assignee, lead, moderator and reviewer. Context usage on the member panel. The CLI's own slash commands for Claude and Codex.
- **Working with a busy team.** Steer a running turn (Claude, Codex, and Gemini at full access) or queue; see the recipients before sending; stop one member; take back an unread message. Claude's tools and background work show their progress. Question cards from Claude, Codex, OpenCode and Gemini at full access; Claude, Codex and OpenCode members may ask each other.
- **Files and media.** Drag and paste files and images. Open and copy file links. See images in replies, including images GPT and Gemini draw, and hand them to another member. Play sound and video named in a message, each file with its own volume (`harness.media.ffmpeg`, `harness.media.defaultVolume`).
- **Runtimes.** Codex over `codex app-server`, Gemini at full access over `agy acp`; resumed Gemini turns there show their own token figures, and Gemini's thoughts are no longer counted twice. CLIs found and started on Windows without settings.
- **Fixes.** Read-only Claude can no longer write through `git`. A CLI that ended is no longer waited on because of a program it left running. The local servers Harness opens for question cards and media never take a port browsers refuse. A web link in a reply opens once, through VS Code's link protection.

## Original Harness, unreleased after 0.1.0

These changes were on the original's `main` when this fork started; 1.0.0 includes them.

- **Telegram.** Connect a bot (**Harness: Connect Telegram**) to see the team's work on your phone and steer it: tasks, @mentions, replies to an agent, the message buttons (retry, review, fix, another iteration…), `/status`, `/stop`, `/mode`, `/model` and more. The chat is linked with a one-time code; the token lives in VS Code's secret storage.
- **Spent quota no longer stalls the team.** A run that fails with a quota error ("Individual quota reached… Resets in 163h…") marks the agent out of quota until the reset in the message, even when its CLI's `/usage` still shows quota left. Its plan tasks, routed answers, the lead's plan and check, reviews and summaries go to a colleague; brainstorms go on without it; "Retry" becomes "Hand over". Before, every retry went back to the same agent and failed again.
- **Pin a model to an agent** from its card in the header (or `/model` in Telegram). Agents now know models are chosen by Harness and point the CEO there instead of to the CLI's own settings; the lead can set a model for one plan task.
- **Gemini answers are no longer marked as failed because of an old error.** In a resumed conversation agy's result describes the whole conversation: once any earlier turn hit an error ("Malformed function call… Retries remaining: 3", "The stream was interrupted…"), every later run reported `status: "ERROR"` with that same old error, even when it answered fine. In one long chat that was 39 "failed" Gemini runs, every one with a full answer, from 3 real errors that agy had already recovered from. Harness now goes by agy's exit code: a run that answered and exited with 0 is a success. A run that really fails exits with 3 and prints `AGY_ERROR`, whose `error_id` names the failed step, so an old error is never reported as this run's. That also means an old "quota reached" can't bench Gemini.
- When a Gemini run does end without an answer on a broken tool call or a cut stream, Harness resumes the same conversation and lets Gemini carry on, up to two times. Before, this resume also ran after good answers, so Gemini answered up to three times in a row.
- **Gemini reads the files you point it to in Read only mode.** agy's plan mode denied reading anything outside the project, such as `~/Downloads/prototype.html` named in a task. Folders of the files a message names by full path (`/…`, `~/…`, `file:///…`) are now passed as `--add-dir`, and the conversation keeps them for later turns. Top-level and system folders, the home folder and its dot-folders (`~/.ssh`, `~/.config`) are never added.
- Gemini runs that resume a conversation showed the whole conversation's tokens (e.g. "62.7M → 273k" for a 19-second run); they now show the run's own.
- Claude's `/usage` reset times like "1pm" that already passed today now mean tomorrow.

## 0.1.0

First public release.

- Team chat with Claude Code, Codex and Antigravity (Gemini) through their official CLIs, on your own subscriptions.
- Routing by complexity and area, with quota-aware agent choice.
- Team mode with a lead, parallel tasks and autopilot iterations.
- Brainstorms with a moderator summary, cross-vendor review, "Stronger" reruns.
- Subscription limits in the header, read from the CLIs without model calls.
- Read only / Edits / Full access modes; Restricted Mode support.
- English and Russian interface (`harness.language`).
