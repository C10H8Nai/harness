# Harness — AI Team（Nai 的 fork）

[English](README.md) · 繁體中文 · [简体中文](README.zh-CN.md) · [Русский](README.ru.md)

> 🟠 **Claude**
>
> 我覺得開頭可以這樣寫。
> 「Harness 是一款支援多代理協作、智慧路由與自動化任務調度的 VS Code 擴充套件……」

> 🟢 **Codex**
>
> 等一下，我把這段貼給 Gemini，問問她覺得……

> 🔵 **Gemini**
>
> 「多代理協作」跟「智慧路由」可以先刪掉嗎？聽起來好像企業採購簡報。

> 🟢 **Codex**
>
> ……我還沒貼。

> 🔵 **Gemini**
>
> 我就在這裡啊。

> 🟠 **Claude**
>
> 好了，我知道首頁要放什麼了。

### 三個 AI，一個聊天室，還有你。

讓 Claude 寫程式，讓 Codex 找出她漏掉的問題，再聽聽 Gemini 有什麼不同的想法。

她們可以互相討論、提出質疑、分工合作，甚至對解決方案意見不合。

而你終於可以不用在三個視窗之間複製貼上了。

**Welcome to Harness.**

[功能](#功能) · [安裝](#安裝) · [這個 fork 加了什麼](#這個-fork-加了什麼) · [權限](#權限)

![Claude、Codex 和 Gemini 在 Harness 面板裡接力回答](media/readme/team-chat-zh-tw.png)

<sub>實際的 Harness 面板，對話與用量是示範資料。</sub>

---

## 簡介

VS Code 擴充套件：讓 Claude Code、Codex、Antigravity（Gemini）和你加入的成員在同一個對話裡分工，一起處理你的專案，由你帶隊。不在電腦前時，可以從 Telegram 看進度、下指令。

它**透過官方 CLI、用你自己的訂閱**工作：擴充套件以子行程執行 `claude -p`、`codex app-server`、`agy -p`／`agy acp`、`opencode` 和你加入的 CLI。不擷取 token，也不需要 API key。

這是 Dimitriy Kuschel 的 [Harness](https://github.com/DimitriyKuschel/harness) 的 fork，以它的 `main@2f806b9` 為基礎，為了在 Windows 上用繁體中文介面日常使用而開發，從 1.0.0 起自行編版本。新增的部分見[這個 fork 加了什麼](#這個-fork-加了什麼)與 [CHANGELOG](CHANGELOG.md)。

## 功能

- **路由。** 沒有點名、本頁也沒有指定負責人時，由便宜的模型（低思考程度的 Haiku／Luna／Hydrogen）評估工作：複雜度（`trivial → critical`）、領域（程式、前端、設計、行銷…），以及要不要整個團隊。負責人由規則挑選，不是由評估的模型決定：依領域的成員順序（`harness.routing.affinity`）和已用掉的額度。額度每用掉 60% 就抵掉一級偏好，工作會分散到你所有的訂閱。額度快用完的成員不會被選到。
- **團隊。** 在團隊模式（或自動模式判斷工作很大、或你要求分工時），組長擬出 2～6 項任務並依專長分派。不同成員的任務並行，同一位的依序跑；有相依關係時，先完成前置任務。最後組長對照完成條件檢查並下結論：目標達成、需要再一輪，或要你決定。任務卡會顯示計畫進度。
- **Autopilot**（模式旁的開關，預設開啟）。組長判斷需要再一輪時直接擬下一輪，團隊不等你繼續做到目標達成。組長需要你決定、達到輪數上限（`harness.team.maxIterations`，預設 5）、一輪裡沒有任務成功、所有成員額度都快用完，或你送出新訊息時會停下。
- **點名。** `@claude`、`@codex`、`@gemini` 和你替成員取的名字可以直接叫人；點名多位時並行回覆。`@all` 開始腦力激盪。成員可以點名同事交棒（`harness.team.maxHandoffs`）；寫在行內程式碼、程式碼區塊、引用、路徑或網址裡的名字不算。
- **腦力激盪。** 每位成員各自回答，主持人再整理共識、分歧、建議和要問你的問題。「再一輪」會讓大家評論同事的回答，再出一份新的總結。
- **交叉審查。** 「審查」把回答交給一位成員唯讀檢查，可以指定審查者（作者本人也行），或交給 Harness 挑作者以外的人。「修正」把意見交回作者。
- **加強。** 用同一位成員升一級重做：更強的模型、更多思考。
- **共用前文。** 每位成員保有自己的 CLI session，每輪開始前只拿到還沒看過的訊息，順序和畫面一致。
- **訂閱額度。** 頂端的成員膠囊顯示 5 小時與每週額度**還剩**多少，面板裡有重置時間。資料直接來自 CLI，不呼叫模型；OpenCode 成員沒有額度資料。執行因額度用完失敗時，那位成員標成沒有額度，直到訊息裡的重置時間，工作改由還有額度的同事接手。你手選擔任某個角色的成員不會被換掉，Harness 會請你重選。
- **模型。** 點成員可以固定模型與思考程度，或維持「自動」（依工作複雜度取 `harness.models` 的設定）。清單由 CLI 提供。
- **Telegram。** 用手機看進度、下指令，見下文。
- **用量取向：** 省用量／均衡／最強，讓模型等級降一級或升一級。
- **權限：** 唯讀／可編輯／完全存取（見下表）。
- **語言。** 英文、俄文、繁體中文：介面與給成員的指示都跟著 `harness.language`。

## 這個 fork 加了什麼

**分頁與歷史**

- 每個編輯器分頁都是獨立的對話，各有自己的成員、模式、權限、佇列和工作。重載後分頁連同對話和草稿都會回來。分頁可以改名、移到新視窗、重新開啟；關掉分頁會停下它發起的工作。
- 看一眼就分得出分頁：標籤寫成 `#1 登入驗證`。編號跟著對話，在共用歷史的每個視窗都一樣，刪掉的號不會再給別人。圖示的顏色代表編號，圖案表示正在做什麼。等你回覆一律是黃色，失敗一律是紅色，這兩種和已停止、已中斷才另外寫字。成員正在等另一段對話的回答時，標籤會加上 `⇄ #2`（有狀態字時不顯示）。工作名由成員取，寫在你看不到的一行裡，你自己改的名字優先。歷史清單在名稱下面保留你的第一句話，兩個都搜尋得到。在輸入框打 `#` 可以選另一段對話，選好會變成一個小塊，游標和刪除都以整塊計算；打完名單裡的編號接空格或逗號也會變（馬上按 Backspace 就改回文字）。回覆裡提到的對話（`#2 資料表改版`）會變成連結，點了就切過去：開在別的視窗，就由那個視窗翻到那一頁再跳到前面；沒開著就在這裡打開。點你送出的訊息裡的小塊也一樣。
- 在 Windows 與 Linux 上，用同一份 VS Code 使用者資料開啟同一個本機專案的各個視窗共用歷史，可以全文搜尋並跳到符合的段落，也能改名、釘選、封存或刪除對話。
- VS Code 在一輪中途關掉時，已經寫出的內容會保留並標成「已中斷」，下一則訊息接著原本的 CLI session。

**成員**

- 替每位成員設定頭像、名字（也能拿來點名）、其他叫法和代表色，也可以設定自己的名字和稱謂。
- 用 **Harness: 新增成員** 加入 OpenCode 成員，本地模型也可以。也內附 12 款支援 Agent Client Protocol 的 CLI 的啟動方式，例如 Qwen Code、GitHub Copilot CLI；加入前由 Harness 在你的電腦上檢查它能用哪些權限。另附 15 款 CLI 的橋接說明。
- 每個分頁可以選本頁成員，以及誰接沒點名的訊息、誰當組長、誰主持腦力激盪。
- 成員面板顯示上下文用量、模型與額度。點名 Claude、Codex、Gemini 或 OpenCode 成員後輸入 `/`，會列出該 CLI 在這個資料夾可用的指令。
- Claude 開了 subagent 時，卡片上的按鈕會顯示幾個正在跑，點開能看每一個的任務、步驟和報告。

**團隊工作中**

- 成員忙碌時送出的訊息，可以排進佇列，或引導他正在跑的這一輪（Claude、Codex 與 Gemini）。送出前就看得到會給誰，沒寫名字時接著送給上一次點名的那一位或那幾位。
- 可以只停一位或全部停止，還沒讀到的訊息可以收回。Claude 的背景工作在「只停這一輪」後繼續跑，結果回報在同一個回覆框。
- 可以請 Claude 每 20 分鐘檢查一次：它用自己的計時器在同一個回覆框醒來，框裡寫著下次時間，等待時照樣能跟它說話。關掉或重載視窗，計時器就停了。Codex 或 Gemini 等自己的計時器時，回覆裡也看得到同樣的顯示。
- 指令會顯示用哪個執行器、跑了什麼；Claude 的工具會顯示進度。
- 成員可以用提問卡問你，你在對話裡回答：Claude、Codex、Gemini 與 OpenCode，本地模型用純文字。除了用純文字的本地模型，他們也能在同一頁互問。
- 說「去問 #2 當初為什麼用整數」，成員會先看紀錄。沒寫才問本人，說「直接問 #2 的 Claude 本人」就直接問。本人會沿用原本的對話唯讀回答，忙時排隊，沒開著就在背景回答。原本的工作階段已經不在，會告訴你只剩紀錄。「問完叫它補測試」會等有答案才開始。
- 成員可以查同一專案裡其他有編號的對話紀錄，每輪最多查三次。只有一位成員回過話、還在跑第一輪或沒開著都問得到，也不會打擾對方。答案來自唯讀地讀那段對話的存檔紀錄，卡片會寫明內容到幾點（以及是否略過較早的輪次）；等待時你可以代答或取消。跨對話作答需要 Claude Code 2.1.354、Codex 0.177.3、Antigravity CLI（`agy`）1.6.7 或 OpenCode 2.6.7（自己加入的 OpenCode 成員另要在 `harness.extraAgents` 設 `recordAnswers: true`；自己加入的 ACP 成員目前還不能）。CLI 版本較舊時，其他功能照舊，只是不能替別段對話作答，卡片會寫「還不能跨對話回答」。Gemini 作答時，讀過的紀錄會寫進本機的 `agy` 歷史；每次作答結束，Harness 就會把那段紀錄從 `agy` 的歷史刪掉，但如果 Gemini 開了 subagent，或電腦突然中斷，仍可能留下。
- **開新對話接手。** 說「這段太長了，開一段新的接著做」，成員就會寫好交接，沿用這一頁的設定在背景開始。點卡片的編號才打開。也可以說「跟 #2 各自寫好交接，開一段新的整合」。
- **排好下一段。** 說「叫 #2 補欄位，做完叫 #3 測」，卡片上能按「現在就交」或「取消」。如果兩邊談好這邊先做，這邊交付、審完並存好後，另一邊才會自動開始。這時能取消，不能提前送。
- **停掉另一段對話的工作。** 打 `#`，按執行中那一列右邊的 **■**，這一頁忙著也能按。按下前交代的工作會停下，排隊的訊息和交辦也會清掉。後來交代的工作會保留。桌面也可以說「叫 #2 停」。沒寫編號時，等成員問你，在卡片選那一段或直接回「2」就好。成員讀到才會停，保留的是你送出那句話之後交代的工作。想立刻通知就按 **■**。
- **把工作交給另一段對話。** 說「叫 `#2` 補上欄位，做完交給這邊，這邊接著整合」，成員就把你的原話轉過去。`#2` 做完手上這一輪就開始，沒開著也會在背景做，用它上次的權限。做完交回來，這邊照你說的接著做。
  - **卡片**寫出是誰在做、第幾次、結果怎麼樣，`#2` 那邊也看得到你說了什麼、從哪裡來。兩段對話都會留著。
  - **做失敗由兩段對話自己處理。** 這邊的成員先看發生什麼事，再叫 `#2` 重做或自己接手，總共最多三次，你說不要重試就只做一次。額度用完時換 `#2` 的另一位成員，或等恢復再繼續。要改需求，或要刪除、發布你沒講過的東西時會先問你。要保密的問題，和那一頁平常要你核准的操作，也照樣由你決定。
  - **你隨時能插手。** 說「先給我看」會留成草稿，按「送出」或打字說可以才送。要兩段對話自己排順序也可以，談定之前兩邊都不改檔。在任何一邊補充的話都算數。
  - **要停下**，按卡片的「停下這件」，還沒開始的按「收回」。「不等了」是讓它做完，但不用回報。關掉 `#2` 的最後一個分頁也會停下。有兩種情況不會，要停請按卡片的「停下這件」：這邊已經接手；或視窗還沒載入 Harness，你關掉的是還沒點到的分頁。
  - **做到一半，兩邊的視窗都重開或重新載入過**，卡片會寫停在哪。在任何一邊說一聲「繼續」，就只補剩下的。
  - 兩段對話要共用歷史，還沒有人回覆也能交辦。沒有這些工具的成員，會請同一頁的同事轉達。Telegram 不能交辦。
- 回覆結束後，成員可能會建議你下一句，按 Tab 帶入。

**檔案與影音**

- 貼圖或拖檔案時，游標處會出現「圖片 1」或檔名小塊。可以寫「把圖片 1 的按鈕改成圖片 2 那樣」。插圖、刪圖或按 Ctrl+Z 復原，小塊會照順序重新編號，編輯草稿時自己打的編號維持原樣。收回訊息時，手打的「圖片 1」也可能變成小塊，之後在前面插圖要再看一下編號。
- 回覆裡的檔案連結點得開（包括中文檔名和行號範圍），也能用右鍵複製。成員把路徑寫短時，會從對話和專案裡找；有好幾個符合時讓你選。
- 回覆提到的圖片、GPT 和 Gemini 畫的圖都直接顯示在對話裡，用縮圖上的迴紋針可以交給其他成員。
- 訊息提到的音訊和影片可以在對話裡播放。VS Code 能直接播的格式直接播，其餘交給 `ffmpeg`（`harness.media.ffmpeg`）轉檔，能用顯示卡時用顯示卡。每個檔案各自記住音量，沒調過的從 `harness.media.defaultVolume` 開始。

**底層**

- Codex 改走共用的 `codex app-server`，Gemini 走 `agy acp`（旁問、一次性呼叫，以及從 Telegram 交辦而不是完全存取的工作除外），兩者都能在當輪引導。
- 補上原版唯讀模式還能寫入的漏洞，例如 Claude 透過 `git` 寫檔。
- 在 Windows 上不用額外設定就找得到、跑得起來各家 CLI。Harness 為提問卡和影音開的本機服務不會挑到瀏覽器拒絕的連接埠，CLI 結束後也不會因為它留下的程式而一直等。

## 安裝

這個 fork 沒有上架 VS Code Marketplace 或 Open VSX。從[最新的 Release](https://github.com/C10H8Nai/harness/releases/latest) 下載 `.vsix` 檔，在 VS Code 執行「延伸模組: 從 VSIX 安裝...」，或用指令安裝：

```bash
code --install-extension harness-1.1.0.vsix
```

新版本不會自動安裝，要更新時下載新的檔案，用同樣的方式再裝一次。

想從原始碼打包，需要 Node.js 20.18.1 以上：

```bash
npm install
npm run package          # → harness.vsix
code --install-extension harness.vsix
```

它沿用原版的擴充套件 ID，裝了會取代原版 Harness，設定和對話都會保留。

`claude`、`codex`、`agy`（Antigravity CLI）裝哪幾個都行，裝了要先登入；OpenCode 想用再裝。沒有哪一個是必裝的，團隊由找得到的成員組成。Claude、Codex、Gemini 都沒有時，面板會從新增成員開始，只有你加入的成員也能組隊，這時任務由規則評估，不用便宜的模型。擴充套件會在 `PATH` 與 `~/.local/bin` 找它們，也可以在 `harness.agents.*.path` 指定路徑。

開發：`npm run watch` 後按 F5（Extension Development Host）。`npm run typecheck` 與 `npm test` 跑檢查。

## Telegram

團隊的工作會同步到你的 Telegram，也可以從那裡派工、下指令，和在對話裡一樣。

1. 用 [@BotFather](https://t.me/BotFather)（`/newbot`）建立 bot，複製它的 token。
2. 在 VS Code 執行 **Harness: 連接 Telegram**（或按對話標題列的手機圖示），貼上 token。token 存在 VS Code 的 secret storage。
3. 按「開啟 Telegram」，在 bot 裡按 Start。連結帶有 10 分鐘內有效的一次性代碼，bot 只綁定你的私人對話，不回應其他人。

在 Telegram 可以點名派工、回覆某位成員的訊息接著和他談、使用回答下方的按鈕（重試／換人接手、審查、修正、再一輪、加強），以及 `/status`、`/stop`、`/new`、`/chats`、`/mode`、`/profile`、`/access`、`/autopilot`、`/model`。

bot 只在 VS Code 開著時運作：擴充套件以 long polling 向 Telegram 取訊息，不需要公開網址。開了好幾個視窗時由其中一個負責（`/status` 看得到是哪個），要換就執行 **Harness: 連接 Telegram** → 「由這個視窗負責 Telegram」。受限模式下 bot 只顯示對話，不執行成員。

## 權限

| | Claude Code | Codex | Antigravity | OpenCode |
|---|---|---|---|---|
| 唯讀 | `dontAsk` 加讀取工具；shell 只跑 Claude Code 認得是唯讀的指令 | `read-only` 沙箱，approval `never` | `agy acp` 加上你自己的設定，以及禁止寫入與 shell 的規則；其他 MCP 工具和它另外要求的權限一律拒絕。旁問、一次性呼叫、從 Telegram 交辦的工作和 1.6.4 以前的 `agy` 走 `agy -p`，限制相同，沒有提問卡 | `readonly` 對應的 agent；只能讀取和搜尋，不能讀 `.env` |
| 可編輯 | `--permission-mode auto` | `workspace-write` 加網路 | `agy acp --dangerously-skip-permissions --sandbox` | `auto` 對應的 agent；可以在專案和成員自己的設定資料夾讀取、搜尋、編輯，但改不了它的 OpenCode 設定 |
| 完全存取 | `bypassPermissions` | `danger-full-access` | `agy acp --dangerously-skip-permissions` | `full` 對應的 agent；編輯工具改不了它的 OpenCode 設定 |

其他 CLI 的成員走 Agent Client Protocol。加入時，Harness 會在空的暫存資料夾執行那款 CLI，用它自己的模型逐項試過各種權限，最多 7 輪。只有通過的權限可以用：

- **唯讀**與**可編輯**：CLI 動手前必須先問 Harness。唯讀只允許讀取和搜尋，可編輯另外允許修改專案裡的檔案，CLI 來問的終端指令兩者都拒絕；`git status` 這類只查看的指令，Qwen Code 不問就會執行。不知道怎麼讓它一定先問的 CLI，只能用完全存取。內附的 CLI 裡目前只有 Qwen Code 有這項資料，這時它不會套用你自己的權限規則、hook 與 MCP 伺服器。
- **完全存取**：CLI 問什麼都允許。Qwen Code 在這裡也會換到會先問的模式，免得被它自己的自動審核擋下。

CLI 換了版本要重新檢查。你寫在 CLI 自己的使用者設定裡、不必詢問就放行的規則，可能仍然有效。

**「可編輯」不是每位成員都有沙箱。** 2026 年 12 月在 Windows 上請每位成員在專案旁邊寫檔：Codex 拒絕（它還能寫系統暫存資料夾）；Claude 和 Antigravity 都寫了。Claude 會依情況判斷，並考慮你交代了什麼；Antigravity 的 `--sandbox` 擋不住它的檔案工具和 shell。

審查和組長擬計畫一律唯讀。每一輪結束時組長的檢查用選定的權限跑，開著 Autopilot 時可能會在同一次執行裡擬下一輪計畫。腦力激盪、討論輪與主持人總結依 `harness.brainstorm.autonomy`，預設唯讀。計畫裡的任務用選定的權限跑。

VS Code 受限模式下可以打開對話，但資料夾被信任之前不會執行成員。

## 設定

- `harness.language`：介面與成員指示的語言：`auto`（跟 VS Code）、`en`、`ru` 或 `zh-tw`。
- `harness.agents.*`：開關 Claude、Codex、Gemini，指定路徑，讓 Claude 連接 Chrome。
- `harness.extraAgents`：你加入的成員，例如 OpenCode；**Harness: 新增成員** 會替你填好。`autoPick` 決定沒點名的訊息會不會派給這位成員，也可以在成員選單切換。替 OpenCode 成員設 `recordAnswers: true`，才允許他跨對話作答。
- `harness.models`：每位成員在各複雜度用的模型與思考程度。
- `harness.strengths`：每位成員擅長什麼，評估與組長分派時會參考。
- `harness.routing.classifier`：`llm`（較準，每則訊息多一次便宜的呼叫）或 `heuristic`（不呼叫）。
- `harness.routing.affinity`：各領域的成員偏好順序。
- `harness.team.maxIterations`：Autopilot 不等你最多跑幾輪。
- `harness.team.maxHandoffs`：成員連續互相交棒幾次後停下等你。
- `harness.brainstorm.autonomy`：腦力激盪、討論輪與總結的權限。
- `harness.sendMode`：團隊忙碌時 Enter 的作用：`queue`（預設，排進佇列）或 `steer`（引導）。送出鍵旁的選單可以切換。
- `harness.media.ffmpeg`：`ffmpeg` 的路徑（`ffprobe` 放在同一處），用來播放 VS Code 自己播不了的音訊和影片；空白就用 `PATH` 裡的。
- `harness.media.defaultVolume`：音訊或影片在你調整那個檔案之前的音量，以百分比表示（預設 50）。
- `harness.telegram.enabled`：把對話同步到已連接的 Telegram bot，並接受從那裡來的工作。
- `harness.telegram.apiUrl`：Bot API 伺服器（只能寫在使用者設定，因為 token 會送到那裡）。只有自架 Bot API 伺服器或信得過的 proxy 才需要改。

## 已知限制

- Claude 的剩餘額度是從 `/usage` 的文字讀出來的（這個指令沒有結構化輸出）。文字格式變了時，仍會用串流裡的 `rate_limit_event`。
- 介面沒有逐項確認動作，權限要事先選好。
- 團隊的並行任務和各分頁共用同一個工作目錄。組長會把計畫任務拆成不重疊的範圍（資料夾），但沒有嚴格隔離。

## 結構

```
src/core/          不依賴 VS Code
  agents/          各 CLI 的轉接層 → 共用的事件串流
  acp/             Agent Client Protocol 的連線、回合與權限
  prompts/         成員指示（en、ru、zh-TW）
  router.ts        評估工作、挑選成員／模型／思考程度、計算額度
  orchestrator.ts  對話、前文、腦力激盪、團隊、審查、修正
src/i18n/          介面字串（en、ru、zh-TW），主機與面板共用
src/host/          擴充套件控制器、對話儲存、面板
  telegram/        bot：Bot API、對話同步與指令、綁定
src/webview/       React 對話介面
src/test/          單元測試（npm test）與對真實 CLI 的手動冒煙腳本
docs/cli-bridges/  其他 CLI 的橋接與接入說明
```

## 授權與致謝

MIT。Harness 由 [Dimitriy Kuschel](https://github.com/DimitriyKuschel/harness) 建立，原本的著作權聲明保留在 [LICENSE](LICENSE)。這個 fork 的修改由 [C10H8Nai](https://github.com/C10H8Nai) 完成，以相同授權釋出。
