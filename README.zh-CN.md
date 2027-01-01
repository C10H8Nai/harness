# Harness — AI Team（Nai 的 fork）

[English](README.md) · [繁體中文](README.zh-TW.md) · 简体中文 · [Русский](README.ru.md)

> 🟠 **Claude**
>
> 我觉得开头可以这样写。
> “Harness 是一款支持多智能体协作、智能路由与自动化任务调度的 VS Code 扩展……”

> 🟢 **Codex**
>
> 等一下，我把这段发给 Gemini，问问她怎么看……

> 🔵 **Gemini**
>
> “多智能体协作”和“智能路由”能先删掉吗？听起来像企业采购汇报。

> 🟢 **Codex**
>
> ……我还没发。

> 🔵 **Gemini**
>
> 我就在这儿啊。

> 🟠 **Claude**
>
> 好，我知道首页该放什么了。

### 三个 AI，一个聊天室，还有你。

让 Claude 写代码，让 Codex 找出她漏掉的问题，再听听 Gemini 有什么不同的想法。

她们会互相讨论、提出质疑、分工合作，甚至会为解决方案争起来。

而你终于不用在三个窗口之间来回复制粘贴了。

**Welcome to Harness.**

[功能](#功能) · [安装](#安装) · [这个 fork 增加了什么](#这个-fork-增加了什么) · [权限](#权限)

![Claude、Codex 和 Gemini 在 Harness 面板里接力回答（繁体中文界面）](media/readme/team-chat-zh-tw.png)

<sub>真实的 Harness 面板，对话和用量是示范数据。</sub>

---

## 简介

VS Code 扩展：让 Claude Code、Codex、Antigravity（Gemini）和你添加的成员在同一个对话里分工，一起处理你的项目，由你带队。不在电脑前时，可以在 Telegram 查看进度、下达指令。

它**通过官方 CLI、用你自己的订阅**工作：扩展以子进程运行 `claude -p`、`codex app-server`、`agy -p`／`agy acp`、`opencode` 和你添加的 CLI。不提取 token，也不需要 API key。

这是 Dimitriy Kuschel 的 [Harness](https://github.com/DimitriyKuschel/harness) 的 fork，基于它的 `main@2f806b9`，为了在 Windows 上以繁体中文界面日常使用而开发，从 1.0.0 起独立编号。新增内容见[这个 fork 增加了什么](#这个-fork-增加了什么)和 [CHANGELOG](CHANGELOG.md)。

界面没有简体中文：VS Code 为简体中文时显示英文，可以在 `harness.language` 改成繁体中文（`zh-tw`）。下文的按钮和命令名称以英文界面为准。

## 功能

- **路由。** 没有 @ 成员、本标签页也没有指定负责人时，由便宜的模型（低思考强度的 Haiku／Luna／Hydrogen）评估任务：复杂度（`trivial → critical`）、领域（代码、前端、设计、营销…），以及是否需要整个团队。负责人由规则选出，而不是由评估模型决定：依据该领域的成员顺序（`harness.routing.affinity`）和已用掉的额度。额度每用掉 60% 就抵消一级偏好，工作会分散到你的所有订阅上。额度快用完的成员不会被选中。
- **团队。** 在 Team 模式下（或 Auto 模式判断任务较大、或你要求分工时），组长制定 2～6 项任务并按专长分配。不同成员的任务并行，同一成员的任务依次执行；存在依赖关系时，先完成前置任务。最后组长对照完成标准检查并给出结论：目标已达成、需要再来一轮，或需要你决定。任务卡片会显示计划进度。
- **Autopilot**（模式旁的开关，默认开启）。组长判断需要再来一轮时会直接制定下一轮，团队不等你，继续做到目标达成。组长需要你决定、达到轮数上限（`harness.team.maxIterations`，默认 5）、一轮中没有任务成功、所有成员额度都快用完，或你发送新消息时会停下。
- **@ 成员。** `@claude`、`@codex`、`@gemini` 和你给成员起的名字可以直接叫人；同时 @ 多位时并行回复。`@all` 开始头脑风暴（Brainstorm）。成员可以 @ 同事交接（`harness.team.maxHandoffs`）；写在行内代码、代码块、引用、路径或网址里的名字不算。
- **头脑风暴。** 每位成员各自回答，主持人再整理共识、分歧、建议和要问你的问题。“Another round”会让大家评论同事的回答，再给出新的总结。
- **交叉审查。** “Review”把回答交给一位成员做只读检查，可以指定审查者（作者本人也可以），或交给 Harness 选择作者以外的人。“Fix”把意见交回作者。
- **Stronger。** 用同一位成员升一级重做：更强的模型、更多思考。
- **共享上下文。** 每位成员保留自己的 CLI session，每轮开始前只收到还没看过的消息，顺序与界面一致。
- **订阅额度。** 顶部的成员胶囊显示 5 小时和每周额度**还剩**多少，面板里有重置时间。数据直接来自 CLI，不调用模型；OpenCode 成员没有额度数据。运行因额度用完而失败时，该成员会被标记为无额度，直到消息里的重置时间，工作改由还有额度的同事接手。你手动指定担任某个角色的成员不会被替换，Harness 会请你重新选择。
- **模型。** 点击成员可以固定模型和思考强度，或保持“Auto”（按任务复杂度取 `harness.models` 的设置）。列表由 CLI 提供。
- **Telegram。** 用手机查看进度、下达指令，见下文。
- **用量档位：** Eco／Balanced／Max，让模型等级降一级或升一级。
- **权限：** Read only（只读）／Edits（可编辑）／Full access（完全访问），见下表。
- **语言。** 英文、俄文、繁体中文：界面和给成员的指令都跟随 `harness.language`。

## 这个 fork 增加了什么

**标签页与历史**

- 每个编辑器标签页都是独立的对话，各有自己的成员、模式、权限、队列和工作。重新加载后，标签页连同对话和草稿都会恢复。标签页可以重命名、移到新窗口、重新打开；关闭标签页会停止它发起的工作。
- 看一眼就能分清标签页：标签写成 `#1 登录验证`。编号跟着对话走，在共享历史的每个窗口里都一样，删掉的编号不会再给别的对话。图标的颜色代表编号，图案表示正在做什么。等你回复一律是黄色，失败一律是红色，这两种和已停止、已中断才另外写字。成员正在等另一段对话的回答时，标签会加上 `⇄ #2`（有状态字时不显示）。工作名由成员来取，写在你看不到的一行里，你自己改的名字优先。历史列表在名称下面保留你的第一句话，两个都搜得到。在输入框打 `#` 可以选另一段对话，选好会变成一个小块，光标和删除都以整块计算；打完名单里的编号接空格或逗号也会变（马上按 Backspace 就改回文字）。回复里提到的对话（`#2 数据表改版`）会变成链接，点了就切过去：开在别的窗口，就由那个窗口翻到那一页再跳到前面；没开着就在这里打开。点你送出的消息里的小块也一样。
- 在 Windows 和 Linux 上，用同一份 VS Code 用户数据打开同一个本地项目的各个窗口共享历史，可以全文搜索并跳到匹配的段落，也能重命名、置顶、归档或删除对话。
- VS Code 在一轮中途关闭时，已输出的内容会保留并标为已中断，下一条消息会接着原来的 CLI session。

**成员**

- 为每位成员设置头像、名字（也可以用来 @）、别名和代表色，也可以设置自己的名字和称谓。
- 用 **Harness: Add a member** 添加 OpenCode 成员，本地模型也可以。也内附 12 款支持 Agent Client Protocol 的 CLI 的启动方式，例如 Qwen Code、GitHub Copilot CLI；加入前由 Harness 在你的电脑上检查它能用哪些权限。另附 15 款 CLI 的桥接说明。
- 每个标签页可以选择本页成员，以及谁接没有 @ 的消息、谁当组长、谁主持头脑风暴。
- 成员面板显示上下文用量、模型和额度。@ Claude、Codex、Gemini 或 OpenCode 成员后输入 `/`，会列出该 CLI 在这个文件夹可用的命令。
- Claude 启动 subagent 时，卡片上的按钮会显示有几个正在运行，点开能看到每一个的任务、步骤和报告。

**团队工作时**

- 成员忙碌时发送的消息，可以进入队列，或插入（steer）他正在进行的这一轮（Claude、Codex 和 Gemini）。发送前就能看到会发给谁，没写名字时接着发给上一次点名的那一位或那几位。
- 可以只停止一位或全部停止，还没被读取的消息可以撤回。Claude 的后台任务在“Stop this turn only”之后继续运行，结果回报在同一个回复框里。
- 可以让 Claude 每 20 分钟检查一次：它用自己的定时器在同一个回复框里醒来，框里写着下次时间，等待时照样可以和它说话。关闭或重新加载窗口后，定时器就停了。Codex 或 Gemini 等自己的定时器时，回复里也有同样的显示。
- 命令会显示用哪个执行器、运行了什么；Claude 的工具会显示进度。
- 成员可以用提问卡片问你，你在对话里回答：Claude、Codex、Gemini 和 OpenCode，本地模型用纯文本。除了用纯文本的本地模型，他们也能在同一页互相提问。
- 说“去问 #2 当初为什么用整数”，成员会先看记录。没写才问本人，说“直接问 #2 的 Claude 本人”就直接问。本人会沿用原来的会话只读回答，忙时排队，没打开就在后台回答。原来的会话不在了，会告诉你只剩记录。“问完叫它补测试”会等有答案才开始。
- 成员可以查同一项目里其他有编号的对话记录，每轮最多查三次。只有一位成员回过话、还在跑第一轮或没开着都问得到，也不会打扰对方。答案来自只读地读取那段对话的存档记录，卡片会写明内容到几点（以及是否略过较早的轮次）；等待时你可以代答或取消。跨对话作答需要 Claude Code 2.1.354、Codex 0.177.3、Antigravity CLI（`agy`）1.6.7 或 OpenCode 2.6.7（自己添加的 OpenCode 成员另要在 `harness.extraAgents` 里设 `recordAnswers: true`；自己添加的 ACP 成员目前还不能）。CLI 版本较旧时，其他功能照旧，只是不能替别段对话作答，卡片会写“can’t answer about other chats yet”（繁体中文界面为“還不能跨對話回答”）。Gemini 作答时，读过的记录会写进本地的 `agy` 历史；每次作答结束，Harness 就会把那段记录从 `agy` 的历史删掉，但如果 Gemini 启动 subagent，或电脑突然中断，仍可能留下。
- **开新对话接手。** 说「这段太长了，开一段新的接着做」，成员就会写好交接，沿用这一页的设置在后台开始。点击卡片上的编号才打开。也可以说「跟 #2 各自写好交接，开一段新的整合」。
- **排好下一段。** 说「叫 #2 补字段，做完叫 #3 测」，卡片上能点「现在就交」或「取消」。如果两边商定这边先做，这边交付、审完并保存后，另一边才会自动开始。这时能取消，不能提前发送。
- **停止另一段对话的工作。** 输入 `#`，点击运行中那一行右边的 **■**，这一页忙时也能点。点击前交代的工作会停止，排队的消息和交办也会清掉。后来交代的工作会保留。桌面也可以说「叫 #2 停」。没写编号时，等成员问你，在卡片上选那一段或直接回复「2」就好。成员读到才会停止，你发出这句话之后交代的工作会保留。想立即通知就点 **■**。
- **把工作交给另一段对话。** 说“叫 `#2` 补上字段，做完交给这边，这边接着整合”，成员就把你的原话转过去。`#2` 做完手上这一轮就开始，没开着也会在后台做，用它上次的权限。做完交回来，这边照你说的接着做。
  - **卡片**写出是谁在做、第几次、结果怎么样，`#2` 那边也看得到你说了什么、从哪里来。两段对话都会留着。
  - **做失败由两段对话自己处理。** 这边的成员先看发生了什么，再叫 `#2` 重做或自己接手，总共最多三次，你说不要重试就只做一次。额度用完时换 `#2` 的另一位成员，或等恢复再继续。要改需求，或要删除、发布你没讲过的东西时会先问你。要保密的问题，和那一页平常要你批准的操作，也照样由你决定。
  - **你随时能插手。** 说“先给我看”会留成草稿，按 **Send**（送出）或打字说可以才送。要两段对话自己排顺序也可以，谈定之前两边都不改文件。在任何一边补充的话都算数。
  - **要停下**，按卡片的 **Stop this job**（停下这件），还没开始的按 **Take back**（收回）。**Stop waiting**（不等了）是让它做完，但不用回报。关掉 `#2` 的最后一个标签页也会停下。有两种情况不会，要停请按卡片的 **Stop this job**：这边已经接手；或窗口还没加载 Harness，你关掉的是还没点到的标签页。
  - **做到一半，两边的窗口都重开或重新加载过**，卡片会写停在哪。在任何一边说一声“继续”，就只补剩下的。
  - 两段对话要共享历史，还没有人回复也能交办。没有这些工具的成员，会请同一页的同事转达。Telegram 不能交办。
- 回复结束后，成员可能会建议你的下一句，按 Tab 填入。

**文件与媒体**

- 粘贴图片或拖入文件时，光标处会出现“图片 1”或文件名小块。可以写“把图片 1 的按钮改成图片 2 那样”。插图、删图或按 Ctrl+Z 撤销，小块会按顺序重新编号，编辑草稿时自己输入的编号保持原样。收回消息时，手打的“图片 1”也可能变成小块，之后在前面插图要再看一下编号。
- 回复里的文件链接可以点开（包括中文文件名和行号范围），也能用右键复制。成员把路径写短时，会从对话和项目里查找；有多个匹配时由你选择。
- 回复提到的图片、GPT 和 Gemini 画的图都会直接显示在对话里，用缩略图上的回形针可以交给其他成员。
- 消息提到的音频和视频可以在对话里播放。VS Code 能直接播放的格式直接播放，其余交给 `ffmpeg`（`harness.media.ffmpeg`）转码，能用显卡时用显卡。每个文件各自记住音量，没调过的从 `harness.media.defaultVolume` 开始。

**底层**

- Codex 改为通过共享的 `codex app-server` 运行，Gemini 通过 `agy acp` 运行（附带提问、一次性调用，以及从 Telegram 交办而不是完全访问的工作除外），两者都能在当前这一轮插入消息。
- 修补了原版只读模式仍能写入的漏洞，例如 Claude 通过 `git` 写文件。
- 在 Windows 上无需额外设置就能找到并运行各家 CLI。Harness 为提问卡片和媒体开启的本地服务不会选到浏览器拒绝的端口，CLI 结束后也不会因为它留下的程序而一直等待。

## 安装

这个 fork 没有上架 VS Code Marketplace 或 Open VSX。从[最新的 Release](https://github.com/C10H8Nai/harness/releases/latest) 下载 `.vsix` 文件，在 VS Code 执行“扩展: 从 VSIX 安装...”，或用命令安装：

```bash
code --install-extension harness-1.1.0.vsix
```

新版本不会自动安装，需要更新时下载新的文件，用同样的方式再装一次。

想从源码打包，需要 Node.js 20.18.1 及以上版本：

```bash
npm install
npm run package          # → harness.vsix
code --install-extension harness.vsix
```

它沿用原版的扩展 ID，安装后会替换原版 Harness，设置和对话都会保留。

`claude`、`codex`、`agy`（Antigravity CLI）装哪几个都可以，装了要先登录；OpenCode 需要时再装。没有哪一个是必装的，团队由能找到的成员组成。Claude、Codex、Gemini 都没有时，面板会从添加成员开始，只有你添加的成员也能组队，这时任务由规则评估，不用便宜的模型。扩展会在 `PATH` 和 `~/.local/bin` 查找它们，也可以在 `harness.agents.*.path` 指定路径。

开发：`npm run watch` 后按 F5（Extension Development Host）。`npm run typecheck` 和 `npm test` 运行检查。

## Telegram

团队的工作会同步到你的 Telegram，也可以从那里派发任务、下达命令，和在对话里一样。

1. 用 [@BotFather](https://t.me/BotFather)（`/newbot`）创建 bot，复制它的 token。
2. 在 VS Code 运行 **Harness: Connect Telegram**（或点击对话标题栏的手机图标），粘贴 token。token 保存在 VS Code 的 secret storage 中。
3. 点击“Open Telegram”，在 bot 里点 Start。链接带有 10 分钟内有效的一次性代码，bot 只绑定你的私聊，不回应其他人。

在 Telegram 里可以 @ 成员派发任务、回复某位成员的消息继续和他对话、使用回答下方的按钮（Retry／Hand over、Review、Fix、Another iteration、Another round、Stronger），以及 `/status`、`/stop`、`/new`、`/chats`、`/mode`、`/profile`、`/access`、`/autopilot`、`/model`。

bot 只在 VS Code 打开时工作：扩展以 long polling 从 Telegram 获取消息，不需要公网地址。打开多个窗口时由其中一个负责（`/status` 能看到是哪个），要切换就运行 **Harness: Connect Telegram** → “Serve Telegram from this window”。受限模式下 bot 只显示对话，不运行成员。

## 权限

| | Claude Code | Codex | Antigravity | OpenCode |
|---|---|---|---|---|
| Read only | `dontAsk` 加读取工具；shell 只运行 Claude Code 认定为只读的命令 | `read-only` 沙箱，approval `never` | `agy acp` 加上你自己的设置，以及禁止写入和 shell 的规则；其他 MCP 工具和它另外要求的权限一律拒绝。附带提问、一次性调用、从 Telegram 交办的工作和 1.6.4 以前的 `agy` 走 `agy -p`，限制相同，没有提问卡片 | `readonly` 对应的 agent；只能读取和搜索，不能读 `.env` |
| Edits | `--permission-mode auto` | `workspace-write` 加网络 | `agy acp --dangerously-skip-permissions --sandbox` | `auto` 对应的 agent；可以在项目和成员自己的配置文件夹读取、搜索、编辑，但改不了它的 OpenCode 设置 |
| Full access | `bypassPermissions` | `danger-full-access` | `agy acp --dangerously-skip-permissions` | `full` 对应的 agent；编辑工具改不了它的 OpenCode 设置 |

其他 CLI 的成员使用 Agent Client Protocol。添加时，Harness 会在空的临时文件夹里运行那款 CLI，用它自己的模型逐项试过各种权限，最多 7 轮。只有通过的权限可以用：

- **Read only** 和 **Edits**：CLI 动手前必须先询问 Harness。Read only 只允许读取和搜索，Edits 另外允许修改项目里的文件，CLI 询问的终端命令两者都拒绝；`git status` 这类只查看的命令，Qwen Code 不询问就会执行。不知道怎样让它一定先询问的 CLI，只能用 Full access。内附的 CLI 里目前只有 Qwen Code 有这项资料，这时它不会应用你自己的权限规则、hook 和 MCP 服务器。
- **Full access**：CLI 问什么都允许。Qwen Code 在这里也会换到会先询问的模式，免得被它自己的自动审核拦下。

CLI 换了版本要重新检查。你写在 CLI 自己的用户设置里、无需询问就放行的规则，可能仍然有效。

**Edits 不是每位成员都有沙箱。** 2026 年 12 月在 Windows 上让每位成员在项目旁边写文件：Codex 拒绝（它还能写系统临时文件夹）；Claude 和 Antigravity 都写了。Claude 会视情况判断，并考虑你交代了什么；Antigravity 的 `--sandbox` 拦不住它的文件工具和 shell。

审查和组长制定计划一律只读。每一轮结束时组长的检查用所选权限运行，开启 Autopilot 时可能会在同一次运行中制定下一轮计划。头脑风暴、讨论轮次和主持人总结按 `harness.brainstorm.autonomy`，默认只读。计划中的任务用所选权限运行。

VS Code 受限模式下可以打开对话，但在文件夹被信任之前不会运行成员。

## 设置

- `harness.language`：界面和成员指令的语言：`auto`（跟随 VS Code）、`en`、`ru` 或 `zh-tw`。
- `harness.agents.*`：开关 Claude、Codex、Gemini，指定路径，让 Claude 连接 Chrome。
- `harness.extraAgents`：你添加的成员，例如 OpenCode；**Harness: Add a member** 会替你填好。`autoPick` 决定没有 @ 任何人的消息会不会派给这位成员，也可以在成员菜单里切换。为 OpenCode 成员设 `recordAnswers: true`，才允许他跨对话作答。
- `harness.models`：每位成员在各复杂度下使用的模型和思考强度。
- `harness.strengths`：每位成员擅长什么，评估和组长分配时会参考。
- `harness.routing.classifier`：`llm`（更准，每条消息多一次便宜的调用）或 `heuristic`（不调用）。
- `harness.routing.affinity`：各领域的成员偏好顺序。
- `harness.team.maxIterations`：Autopilot 不等你最多运行几轮。
- `harness.team.maxHandoffs`：成员连续互相交接几次后停下等你。
- `harness.brainstorm.autonomy`：头脑风暴、讨论轮次和总结的权限。
- `harness.sendMode`：团队忙碌时 Enter 的作用：`queue`（默认，进入队列）或 `steer`（插入当前这一轮）。发送按钮旁的菜单可以切换。
- `harness.media.ffmpeg`：`ffmpeg` 的路径（`ffprobe` 放在同一位置），用于播放 VS Code 自己播放不了的音频和视频；留空则使用 `PATH` 中的。
- `harness.media.defaultVolume`：音频或视频在你调整该文件之前的音量，以百分比表示（默认 50）。
- `harness.telegram.enabled`：把对话同步到已连接的 Telegram bot，并接受从那里来的任务。
- `harness.telegram.apiUrl`：Bot API 服务器（只能写在用户设置中，因为 token 会发送到那里）。只有自建 Bot API 服务器或可信的代理才需要修改。

## 已知限制

- Claude 的剩余额度是从 `/usage` 的文本读取的（该命令没有结构化输出）。文本格式变化时，仍会使用流中的 `rate_limit_event`。
- 界面没有逐项确认操作，权限需要事先选好。
- 团队的并行任务和各标签页共用同一个工作目录。组长会把计划任务拆成不重叠的范围（文件夹），但没有严格隔离。

## 结构

```
src/core/          不依赖 VS Code
  agents/          各 CLI 的适配层 → 统一的事件流
  acp/             Agent Client Protocol 的连接、轮次与权限
  prompts/         成员指令（en、ru、zh-TW）
  router.ts        评估任务、选择成员／模型／思考强度、额度统计
  orchestrator.ts  对话、上下文、头脑风暴、团队、审查、修正
src/i18n/          界面文本（en、ru、zh-TW），扩展主机与面板共用
src/host/          扩展控制器、对话存储、面板
  telegram/        bot：Bot API、对话同步与命令、绑定
src/webview/       React 对话界面
src/test/          单元测试（npm test）与针对真实 CLI 的手动冒烟脚本
docs/cli-bridges/  其他 CLI 的桥接与接入说明
```

## 许可与致谢

MIT。Harness 由 [Dimitriy Kuschel](https://github.com/DimitriyKuschel/harness) 创建，原有的版权声明保留在 [LICENSE](LICENSE)。这个 fork 的修改由 [C10H8Nai](https://github.com/C10H8Nai) 完成，以相同许可发布。
