# Harness — AI Team (Nai's fork)

English · [繁體中文](README.zh-TW.md) · [简体中文](README.zh-CN.md) · [Русский](README.ru.md)

> 🟠 **Claude**
>
> I think we could open with this:
> "Harness is a VS Code extension for multi-agent collaboration, intelligent routing and automated task orchestration…"

> 🟢 **Codex**
>
> Hold on, let me paste this into Gemini and see what—

> 🔵 **Gemini**
>
> Can we drop "multi-agent collaboration" and "intelligent routing"? It sounds like a sales pitch.

> 🟢 **Codex**
>
> … I haven't pasted it yet.

> 🔵 **Gemini**
>
> I'm right here.

> 🟠 **Claude**
>
> Okay. I think we have our opening.

### Three AIs, one chat, and you.

Let Claude write the code, let Codex find what Claude missed, and hear what Gemini sees differently.

They talk it over, push back, split the work, and sometimes disagree about the fix.

And you finally stop copy-pasting between three windows.

**Welcome to Harness.**

[Features](#features) · [Installation](#installation) · [What this fork adds](#what-this-fork-adds) · [Access modes](#access-modes)

![Claude, Codex and Gemini passing a question along in the Harness panel](media/readme/team-chat-en.png)

<sub>A real Harness panel; the conversation and the token figures are demo data.</sub>

---

## Overview

A VS Code extension: a team chat where Claude Code, Codex, Antigravity (Gemini) and members you add work on your project as one team, and you lead it. Away from the computer, you follow and steer the team from Telegram.

It works **through the official CLIs on your own subscriptions**: the extension runs `claude -p`, `codex app-server`, `agy -p` / `agy acp`, `opencode` and the CLIs you add as child processes. No tokens are extracted and no API keys are needed.

This is a fork of [Harness](https://github.com/DimitriyKuschel/harness) by Dimitriy Kuschel, based on its `main` at `2f806b9`. It is developed for daily use on Windows with a Traditional Chinese interface, and versioned on its own from 1.0.0. See [What this fork adds](#what-this-fork-adds) and the [changelog](CHANGELOG.md).

## Features

- **Routing.** Without an @mention or an assignee picked for the tab, a cheap model (Haiku / Luna / Hydrogen at low effort) assesses the task: complexity (`trivial → critical`), area (code, frontend, design, marketing…) and whether the whole team is needed. The assignee is picked by rules, not by the classifier: the agent order for the area (`harness.routing.affinity`) and the quota already spent. Every 60% of spent quota outweighs one step of preference, so the work spreads across all your subscriptions. The router skips an agent that has almost run out of quota.
- **Team.** In Team mode (or in Auto, when the classifier decides the work is large or you ask to split the roles), the lead makes a plan of 2–6 tasks and assigns them by strengths. Tasks of different agents run in parallel, tasks of one agent run in turn, dependencies first. At the end the lead checks the result against the done criteria and gives a verdict: the goal is reached, another iteration is needed, or you have to decide. The task card shows the plan's progress.
- **Autopilot** (a toggle next to the mode, on by default). If the lead decides another iteration is needed, it plans it right away and the team continues without you until the goal is reached. Autopilot stops when the lead needs your decision, when the iteration limit is reached (`harness.team.maxIterations`, 5 by default), when no task of an iteration succeeded, when all agents are nearly out of quota, or when you send a new message.
- **@mentions.** `@claude`, `@codex`, `@gemini` and the names you give members address them directly. With several mentions, the members reply in parallel. `@all` starts a brainstorm. A member may hand the turn to a colleague by naming them (`harness.team.maxHandoffs`); a name in inline code, a code block, a quote, a path or a URL does not.
- **Brainstorm.** Every member answers independently, then a moderator sums up the consensus, the disagreements, a recommendation and questions for you. "Another round": everyone critiques the colleagues' answers, then a new summary.
- **Cross-review.** "Review" hands an answer to a member for a read-only check: pick the reviewer, the author included, or leave it to Harness, which picks someone other than the author. "Fix" sends the remarks back to the author.
- **"Stronger".** Reruns the task with the same agent one level up: a stronger model and more reasoning.
- **Shared context.** Each member keeps its own native session. Before each turn, a member gets only the chat messages it hasn't seen yet, in the order they appear on screen.
- **Subscription limits.** The member pills in the header show how much is **left** in the 5-hour and weekly windows; the panel shows when they reset. The data comes from the CLIs themselves, without a model call; OpenCode members have none. When a run fails on a spent quota, the agent is marked out of quota until the reset time in the message and a colleague with quota takes over its work. A member you picked for a role is not replaced: Harness asks you to pick again.
- **Models.** Click a member to pin a model and a thinking level, or leave it on "Auto" (the model for the task's complexity, from `harness.models`). The lists come from the CLIs.
- **Telegram.** Watch and steer the team from your phone: see below.
- **Spend profile:** Eco / Balanced / Max shifts the model level down or up.
- **Access:** Read only / Edits / Full access (see the table below).
- **Languages.** English, Russian and Traditional Chinese: the interface and the agents' instructions follow `harness.language`.

## What this fork adds

**Tabs and history**

- Every editor tab is its own chat, with its own members, mode, access, queue and work. Tabs come back after a reload with their chat and draft. Rename a tab, move it to a new window, or reopen a closed one; closing a tab stops the work it started.
- Tell tabs apart at a glance: a tab reads `#1 Login checks`. The number stays with the chat in every window that shares its history, and a deleted chat's is never given out again. The icon has the number's color and shows what the chat is doing; one that waits for you is always yellow and a failed one red, and those, like a stopped or interrupted one, say so in words too. While a member is waiting on a question to another chat, the tab adds `⇄ #2` (unless a status word is shown). Members name the work in a line you don't see, and a name you give comes first. The history keeps your first message under the name, and search finds both. Type `#` in the input to pick another chat: it becomes a chip you move over and delete as one piece, and so does a number in the list as soon as you type a space or a comma after it (Backspace turns it back). A chat named in a reply (`#2 Login checks`) turns into a link that goes to it: in this window, in the other window that has it open (which comes to the front), or in a new tab when it is closed. A click on the chip in a message you sent does the same.
- On Windows and Linux, windows of the same local project opened with the same VS Code user data share one history. Search it, jump to the matching part, and rename, pin, archive or delete chats from it.
- If VS Code closes mid-turn, the reply so far is kept and marked interrupted; the next message resumes the same CLI session.

**Members**

- Give each member an avatar, a name (also an @name), other names and a colour; give yourself a name and a title.
- Add OpenCode members, including local models, from **Harness: Add a member**. Start instructions for 12 CLIs that speak the Agent Client Protocol ship too, Qwen Code and GitHub Copilot CLI among them: Harness checks on your computer what each can be trusted with before it joins. Guides for bridging 15 other CLIs ship with the extension.
- Choose the members of each tab, and who takes unnamed messages, leads the team or moderates a brainstorm.
- A member's panel shows its context usage, its models and its quota. Name a Claude, Codex, Gemini or OpenCode member and type `/` for the CLI's own commands in this folder.
- When Claude starts subagents, a button on its card counts them and opens each one's task, steps and report.

**While the team works**

- Messages sent while a member is busy either wait in the queue or steer the turn it is running (Claude, Codex and Gemini). The recipients show before you send, and a message that names nobody goes to whoever you named last, one member or several.
- Stop one member or everyone; take back a message that hasn't been read. Claude's background work keeps running after "Stop this turn only" and reports back in the same reply.
- Ask Claude to check something every 20 minutes: its own timers wake it in the same reply, which shows the next time, and you can talk to it meanwhile. They end when the window closes or reloads. When Codex or Gemini waits for a timer of its own, the reply shows it the same way.
- Commands show which runner they use and what they run; Claude's tools show their progress.
- Members ask you questions on a card you answer in the chat: Claude, Codex, Gemini and OpenCode, and local models in plain text. All but the local models in plain text may also ask each other in the same tab.
- Say “Ask #2 why they chose integers.” Members check the record first, then ask in person if it doesn't say. “Ask Claude in #2 directly” skips the lookup. The original member answers read-only in the same session, waiting if busy or answering in the background if closed. If the session is gone, you’ll hear that only the record remains. “Then have them add tests” waits for the answer.
- Members can also check the saved record of any other numbered chat in the same project, even on its first turn, up to three times per turn, even if that chat is busy or closed, without interrupting it. The answer comes from a read-only pass over that chat's saved transcript, and the card notes how recent the record is (and if older rounds were skipped); you can answer in place or cancel while it waits. Answering requires Claude Code 2.1.354, Codex 0.177.3, Antigravity CLI (`agy`) 1.6.7, or OpenCode 2.6.7 (added OpenCode members also need `recordAnswers: true` in `harness.extraAgents`; added ACP members cannot answer yet). With an older CLI, everything else works as before, except that member cannot answer for other chats and the card says it "can’t answer about other chats yet". When Gemini answers, the transcript it read goes into local `agy` history and Harness removes it from `agy`'s history as soon as that answer finishes; if Gemini starts subagents or the computer stops abruptly, entries may remain.
- **Continue in a new chat.** Say “This chat is too long. Start a new one and pick up where we left off.” A member writes a handoff and starts the new chat in the background with this chat’s settings. Click the number on the card to open it. You can also ask both chats to prepare handoffs and merge their work in a new chat.
- **Line up the next chat.** Say “Have #2 add the fields, then ask #3 to test.” On the card, choose “Hand over now” or “Cancel”. If two chats agree this one must finish first, the other starts automatically only after the work and any requested reviews finish and the result is saved. You can still cancel.
- **Stop another chat.** Type `#` and click **■** beside a running chat, even while this one is busy. This stops the work and clears messages and jobs queued before the click. Work requested later stays in place. You can also say `Stop #2` on desktop. If you omit the number, select the chat when asked or reply with its number. Members act when they read the request, but work assigned after you sent it is protected. For an immediate request, click **■**.
- **Hand work to another chat.** Say "have `#2` add the column and hand it back, then carry on here". A member passes it on with your words, `#2` starts when its current turn is over (or works in the background when it isn't open, with the access it last had), and this chat goes on when the result comes back.
  - **The card** says who is at work, which attempt it is and how it went, and `#2` shows what you said and where it came from. It is kept with both chats.
  - **Failures are dealt with between the two chats.** The member here looks at what happened, then has `#2` try again or takes over: three attempts in all, or one if you say not to retry. Out of quota, another member of `#2` takes over, or the job waits for the reset. You are asked first when the requirements would change, or something you never mentioned would be deleted or published. Confidential questions, and whatever that chat asks your approval for anyway, stay yours to decide.
  - **You keep a say.** Say "show me first" and it stays a draft until you press **Send** or write that it may go. Ask the two chats to settle an order and they do, without editing before it is settled. Anything you add in either chat counts.
  - **To stop it**, press **Stop this job** on the card, or **Take back** before it starts; **Stop waiting** lets it finish without a report. Closing the last tab of `#2` stops the job too. Two cases where it doesn't, so press **Stop this job** on the card: this chat has already taken over, or the window has not loaded Harness yet and you closed a tab you never opened in it.
  - **After the windows of both chats were reopened or reloaded halfway**, the card says how far it got. Say "continue" in either of them and only what is left is done.
  - Both chats need a shared history. No prior replies are required. A member without these tools asks a teammate in the same chat to pass it on. Telegram can't hand work over.
- After a reply, the member may suggest your next message: press Tab to take it.

**Files and media**

- Paste or drop an image or file at the caret. Images appear as numbered chips such as “Image 1” and files show their names. The numbers follow the order of the images, including after you delete one or undo with Ctrl+Z. Numbers you type stay as written while drafting. If you take a message back, a matching “Image 1” can become a chip too. Check the numbering after inserting a new image ahead of it.
- File links in replies open, Chinese names and line ranges included, and can be copied with the right-click menu. A path a member shortened is looked up in the chat and the project; when several files fit, you choose.
- Images named in a reply show in the chat, as do images GPT and Gemini draw. Hand an image to another member with the paper clip on its thumbnail.
- Sound and video files a message names play in the chat. VS Code plays some formats itself; the rest go through `ffmpeg` (`harness.media.ffmpeg`), converted on the graphics card where it can. Each file remembers its own volume, and new ones start at `harness.media.defaultVolume`.

**Under the hood**

- Codex runs over one shared `codex app-server`; Gemini runs over `agy acp`, except for side questions, one-off calls and, below full access, work from Telegram. Both can be steered mid-turn.
- Read-only mode closes ways to write that the original left open, such as Claude through `git`.
- The CLIs are found and started on Windows without extra settings. The local servers Harness opens for question cards and media never take a port browsers refuse, and a CLI that ended is not waited on because of a program it left running.

## Installation

This fork is not on the VS Code Marketplace or Open VSX. Download the `.vsix` file from the [latest release](https://github.com/C10H8Nai/harness/releases/latest), then run **Extensions: Install from VSIX…** in VS Code, or:

```bash
code --install-extension harness-1.1.0.vsix
```

New versions don't install themselves: download the next one and install it the same way.

To build it from source instead, use Node.js 20.18.1 or later:

```bash
npm install
npm run package          # → harness.vsix
code --install-extension harness.vsix
```

It keeps the original's extension ID, so it replaces Harness if you had it and keeps its settings and chats.

Install and sign in to any of the `claude`, `codex` and `agy` (Antigravity CLI) CLIs, and OpenCode if you want it: none is required on its own, and the team is made of the agents it finds. Without Claude, Codex and Gemini the panel starts from adding a member, and a team of only the members you add works too; rules assess its tasks instead of a cheap model. The extension looks for them on `PATH` and in `~/.local/bin`; you can set the paths in the `harness.agents.*.path` settings.

Development: `npm run watch` and F5 (Extension Development Host). `npm run typecheck` and `npm test` run the checks.

## Telegram

The team's work is mirrored to your Telegram, and you can send tasks and commands from there, as from the chat.

1. Create a bot with [@BotFather](https://t.me/BotFather) (`/newbot`) and copy its token.
2. In VS Code: **Harness: Connect Telegram** (or the phone icon in the chat header), paste the token. It is kept in VS Code's secret storage.
3. Click "Open Telegram", then Start in the bot. The link carries a one-time code valid for 10 minutes; the bot links to your private chat and answers no one else.

From Telegram you can send tasks with @mentions, reply to a member's message to continue with it, use the buttons under answers (Retry / Hand over, Review, Fix, Another iteration, Another round, Stronger), and run `/status`, `/stop`, `/new`, `/chats`, `/mode`, `/profile`, `/access`, `/autopilot` and `/model`.

The bot works while VS Code is open: the extension long-polls Telegram, so no public URL is needed. With several windows open, one serves the bot (`/status` shows which); to switch, run **Harness: Connect Telegram** → "Serve Telegram from this window". In Restricted Mode the bot shows the chat but runs no agents.

## Access modes

| | Claude Code | Codex | Antigravity | OpenCode |
|---|---|---|---|---|
| Read only | `dontAsk` + reading tools; in the shell only commands Claude Code knows to just read | `read-only` sandbox, approval `never` | `agy acp` with your settings plus rules that deny writes and the shell; other MCP tools and anything else it asks for are refused. Side questions, one-off calls, work from Telegram and `agy` before 1.6.4 use `agy -p` with the same limits, without question cards | the agent set for `readonly`; reading and searching only, no `.env` files |
| Edits | `--permission-mode auto` | `workspace-write` + network | `agy acp --dangerously-skip-permissions --sandbox` | the agent set for `auto`; reading, searching and editing in the project and the member's own config folder, except its OpenCode settings |
| Full access | `bypassPermissions` | `danger-full-access` | `agy acp --dangerously-skip-permissions` | the agent set for `full`; its edit tool can't change its OpenCode settings |

A member on any other CLI speaks the Agent Client Protocol. When you add it, Harness runs the CLI in an empty scratch folder and tries each access level with its own model, in up to 7 turns. The member can only be given what passed:

- **Read only** and **Edits**: the CLI must ask Harness before it acts. Read only allows reading and searching; Edits also allows changing files in the project. Terminal commands it asks about are refused in both; Qwen Code runs the ones that only look, such as `git status`, without asking. A CLI not known to have a way to always ask first works with full access only. Among those that ship, only Qwen Code comes with one so far; it then leaves out your own permission rules, hooks and MCP servers.
- **Full access**: whatever the CLI asks is allowed. Qwen Code is put into the mode in which it asks here too, so that its own automatic reviewer doesn't turn things down.

A new version of the CLI has to be checked again. Rules in the CLI's own user settings that allow something without asking may still apply.

**Edits is not a sandbox for every agent.** Checked on Windows in December 2026 by asking each agent to write next to the project: Codex refused (it can also write to the system's temporary folder); Claude and Antigravity wrote there. Claude decides case by case and takes what you asked for into account; Antigravity's `--sandbox` did not stop its file tool or its shell.

Reviews and the lead's plan always run read-only. The lead's check at the end of an iteration runs with the selected access level and, with autopilot on, may plan the next iteration in the same run. Brainstorms, discussion rounds and the moderator's summary follow `harness.brainstorm.autonomy`, read-only by default. Plan tasks run with the selected access level.

In VS Code's Restricted Mode the chat opens, but agents don't run until the folder is trusted.

## Settings

- `harness.language`: the language of the interface and of the agents' instructions: `auto` (follows VS Code), `en`, `ru` or `zh-tw`.
- `harness.agents.*`: turn Claude, Codex and Gemini on or off, set their paths, and connect Claude to Chrome.
- `harness.extraAgents`: members you add, such as OpenCode; **Harness: Add a member** fills it in for you. `autoPick` says whether a member takes messages that name nobody; the member's menu changes it. Set `recordAnswers: true` on an OpenCode member to let it answer questions from other chats.
- `harness.models`: the model and effort for each complexity level of each agent.
- `harness.strengths`: what each agent is good at; the classifier and the lead see it when assigning tasks.
- `harness.routing.classifier`: `llm` (more accurate, one cheap call per message) or `heuristic` (no call).
- `harness.routing.affinity`: the agent preference order per area.
- `harness.team.maxIterations`: how many iterations autopilot may run without you.
- `harness.team.maxHandoffs`: how many times in a row members may hand the turn to each other before Harness waits for you.
- `harness.brainstorm.autonomy`: the access level of brainstorms, discussion rounds and summaries.
- `harness.sendMode`: what Enter does while the team is busy: `queue` (default) or `steer`. The menu beside the send button changes it.
- `harness.media.ffmpeg`: path of `ffmpeg` (with `ffprobe` beside it) for sound and video VS Code can't play itself; empty means the ones in `PATH`.
- `harness.media.defaultVolume`: the volume, in percent, a sound or video starts at until you change it for that file (50 by default).
- `harness.telegram.enabled`: mirror the chat to the connected Telegram bot and take tasks from it.
- `harness.telegram.apiUrl`: the Bot API server (user settings only: the token is sent there). Change it only for your own Bot API server or a proxy you trust.

## Known limitations

- Claude's remaining quota is read from the text of `/usage` (the command has no structured output). If the text format changes, the data from the stream (`rate_limit_event`) is still used.
- The UI has no action confirmations: the access mode is set in advance.
- Parallel team tasks and tabs share one working tree. The lead splits plan tasks into non-overlapping scopes (folders), but there is no strict isolation.

## Structure

```
src/core/          no VS Code dependencies
  agents/          CLI adapters → a common event stream
  acp/             Agent Client Protocol connection, turns and permissions
  prompts/         agent instructions (en, ru, zh-TW)
  router.ts        task assessment, choice of agent/model/effort, quota accounting
  orchestrator.ts  chat, context, brainstorm, teamwork, review, fixes
src/i18n/          UI strings (en, ru, zh-TW), shared by the host and the webview
src/host/          extension controller, chat storage, webview
  telegram/        the bot: Bot API, chat mirror and commands, chat linking
src/webview/       React chat UI
src/test/          unit tests (npm test) and manual smoke scripts against the real CLIs
docs/cli-bridges/  guides for bridging and connecting other CLIs
```

## License and credits

MIT. Harness was created by [Dimitriy Kuschel](https://github.com/DimitriyKuschel/harness); the original copyright notice is kept in [LICENSE](LICENSE). Changes in this fork are by [C10H8Nai](https://github.com/C10H8Nai) and released under the same license.
