<p align="center">
  <b>中文</b> · <a href="README.en.md">English</a>
</p>

<p align="center">
  <img src="docs/images/readme/app-icon.png" width="88" alt="AgentDeck">
</p>

<h1 align="center">AgentDeck</h1>

<p align="center">
  <b>五个编码 CLI，一个能在手机浏览器里用的控制台</b>
</p>

<p align="center">
  Claude Code · opencode · MiniMax Code · Qoder · Codex —— 同一套会话、工具卡、回滚与协作
</p>

<p align="center">
  <a href="https://github.com/yhx5768/AgentDeck/releases/latest"><img alt="Release" src="https://img.shields.io/github/v/release/yhx5768/AgentDeck?color=blue&label=release"></a>
  <a href="https://github.com/yhx5768/AgentDeck"><img alt="Engines" src="https://img.shields.io/badge/engines-5-brightgreen"></a>
  <a href="https://github.com/yhx5768/AgentDeck"><img alt="Platform" src="https://img.shields.io/badge/platform-macOS%20%7C%20Linux-lightgrey"></a>
  <a href="https://github.com/yhx5768/AgentDeck"><img alt="Single binary" src="https://img.shields.io/badge/deploy-single%20binary-informational"></a>
</p>

<p align="center">
  <a href="#核心能力">核心能力</a> ·
  <a href="#界面">界面</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#配置">配置</a> ·
  <a href="#工作原理">工作原理</a> ·
  <a href="#api-概览">API</a> ·
  <a href="#安全边界">安全</a> ·
  <a href="#faq">FAQ</a>
</p>

<p align="center">
  <a href="docs/images/readme/readme-pa-overview.png"><img src="docs/images/readme/readme-pa-overview.png" width="1000" alt="Personal Agent 工作台：左栏主 Agent 与 worker，中栏主 Agent 会话，右栏卡片详情"></a>
</p>

<p align="center">
  <sub>Personal Agent 工作台 · 左栏主 Agent 与运行中的 worker，中栏按轮折叠的回报，右栏就地处理权限门、提问与验收</sub>
</p>

---

## 核心能力

AgentDeck 是一个跑在本机或远程服务器上的单文件 Go 服务：它调用你已经装好的编码 CLI，把每一轮的流式回复、工具调用、审批和提问搬进浏览器。前端资源用 `go:embed` 打进二进制，没有 Node 构建步骤——拷一个可执行文件和一份 `config.yaml` 过去就能跑。

典型用法：在远程开发机、跳板机或容器里跑 AgentDeck，笔记本和手机打开浏览器继续跟进；同一台机器上并行维护多个项目的会话；或者让一个主 Agent 统一派工、worker 各自干活并回报验收。

### 七个引擎，一套界面

`config.yaml` 里 cli / provider 的 `kind` 决定会话用哪个引擎：`claude`（缺省，Claude Code 及同协议的厂商封装）、`opencode`、`mcode`（MiniMax Code）、`qoder`（Qoder CLI CN）、`codex`（Codex CLI 及同协议的厂商封装）、`dsh`（DeepSeek Harness）、`pi`（Pi coding agent）。会话绑定单一引擎，创建时 cli 与 provider 的 kind 必须一致；之后换模型、档位、权限模式都不丢上下文，只是不跨引擎迁移。

opencode / mcode / qoder / codex / pi 五个引擎的模型清单由各 CLI 自己提供，配置里留空才是对的：opencode 读 `opencode models`（登录过的 provider 还会被自动发现），mcode 读它自己的运行时配置，qoder 读 `qoderclicn --list-models`，codex 优先读账号级 live `debug models`（失败时回退离线 `--bundled`），封装版则读它自己的 wrapper 模型目录，pi 读 `pi --offline --list-models`（每个模型的 thinking / images 能力也在里面；登录过的 provider 同样会自动发现为 `pi-<id>`）。写死模型名一定会过期。**dsh 例外**：它没有列模型的 CLI 面，`models` 在 config 里静态声明（DeepSeek 官方目录：`deepseek-v4-pro` / `deepseek-v4-flash` / `deepseek-flash`）。

各引擎的实况通道与历史来源见 [工作原理](#工作原理)。

### Personal Agent：一个主 Agent 带多个 worker

打开「设置 → 界面形态 → Personal Agent」，控制台从会话瀑布流切换成三栏：

- **左栏**：主 Agent 头像簇 + 运行中的 worker；三个入口——需要你、主 Agent 会话、看板任务。
- **中栏**：需要你队列 / 主 Agent 会话 / 看板任务。会话里连续的 worker 回报按人类轮次折叠成「N 条 worker 回报」，主 Agent 自己的看板工具调用折成「N 次看板操作」；人类消息和最终回复不折。
- **右栏**：卡片优先详情——概览、动态、产物、等你处理，底部是常驻的 composer；打开 worker 会话时整栏收起。

主 Agent 和 worker 都是**真实会话**，没有前端 mock：`/api/needs-you`、`/api/agent-board(+events)`、`/api/sessions/{id}/permissions/pending`、`/api/a2a/send` 一一对应，worker 的每一步工具调用都能点开看，也能单独打开它的回放。

### A2A 总线：引擎中立，不要求常驻

主 Agent 用 Claude Code、支付 worker 用 opencode、迁移 worker 用 codex，完全没问题。每个会话可以设一个 `peer_name`（地址名），`POST /api/a2a/send {from,to,message,send_id?}` 按 session id 或地址名找到目标，把消息排成它的一轮——和用户发消息走同一条 `Enqueue` 路径，接收方**不需要常驻**。

入站消息落成一条 `source:"a2a"` 的 user 事件，前端渲染成紫色 peer 气泡，回放与实况一致。每个引擎都会注入 agentdeck MCP：会话管理（`list_sessions` / `new_session` / `get_session` / `stop_session`）、A2A（`send_message`，支持 `send_id` 幂等）、读写 transcript（`read_session_messages` / `search_messages`），主 Agent 另有看板工具（`board_*`）。绑了看板卡的 worker 异常结束、卡住或停在人工门上时，runtime 会代它向主 Agent 发通知——出事的那个进程通常已经发不出消息了。

```mermaid
flowchart TB
  MAIN["mainAgent（任意引擎）"]
  W1["worker·支付（opencode）"]
  W2["worker·迁移（codex）"]
  W3["worker·登录（claude）"]
  BOARD[("看板 SQLite")]
  QUEUE["需要你队列"]
  MAIN -->|"A2A send_message"| W1
  MAIN -->|"A2A send_message"| W2
  MAIN -->|"A2A send_message"| W3
  W1 -->|"回报（source:a2a）"| MAIN
  W2 -->|"回报（source:a2a）"| MAIN
  W3 -->|"回报（source:a2a）"| MAIN
  W1 & W2 & W3 -->|"board_* 工具"| BOARD
  MAIN -->|"board_* 工具"| BOARD
  BOARD -->|"待人工 / 待验收"| QUEUE
  MAIN -->|"权限门 / 提问"| QUEUE
```

设计细节见 [a2a-rd.md](a2a-rd.md)，派工与回报的写法见 [docs/main-agent-best-practices.md](docs/main-agent-best-practices.md)。

### 需要你：只在需要人时打断你

权限门、AskUserQuestion、看板里的「待人工 / 待验收」合并成一条按紧急度排序的队列。门有 **55 秒**硬超时——到点自动拒绝，模型收到的是「拒绝」，不会被假装成通过；已经处理过的条目会留下如实回执。

因为 SSE 只订阅当前会话，模型在别的会话里提问时你可能完全收不到。所以提问还有三条兜底：**顶部居中横幅**（整条可点，直达那张卡）、侧栏**整行底色脉动**、工作区栏的「待回答 N」徽标。轮询 diff 是唯一能看见跨会话提问的通道，不刷新也不会漏。

作答就是发真实请求：权限与提问直达 worker；拍板 / 打回先送达 worker，再记时间线、改看板状态；A2A 回执带操作级幂等键，重试不会吞掉第二次决定。

### 每一轮都看得见

- **流式对话**：SSE 推送，Markdown、代码高亮、工具调用折叠块、token 与花费统计、排队与停止。CLI 开 `partial_messages` 后是逐 token 的打字机效果。
- **工具卡片**：Bash 终端视图、Read/Write/Edit 的 diff、TodoWrite 检查清单、thinking 折叠块、子代理折叠卡片。
- **轨迹视图**：把同一份事件流投影成按轮分组的台账，按角色筛选、关键词搜索，点开单条看 summary / preview / raw 三档。
- **工作区面板（多标签页 / 分屏）**：右侧统一面板，右上角只留「搜索 / 工作区」两个图标（浏览器入口收进面板）。默认空态是开始页（工作区文件 / 新建终端 / 浏览器三个入口），**点 `+` 也回到同一个开始页**，选卡片后开始页被对应标签替换；文件树入口本身不算内容（关掉它或只剩它时回到开始页），文件 / 终端 / 浏览器标签都可新建、切换、关闭。右上角支持**左右分屏**（两栏各有自己的标签组，终端进程不重启，分屏状态按会话记住）和**全屏**；手机/平板的终端底部还有一排**特殊键**（Esc / Tab / Ctrl / Alt / 方向键 / Home / End / PgUp / PgDn / 常用符号，Ctrl/Alt 可粘滞），按输入能力自动显示、桌面不出现。文件标签各自记住预览位置，终端在刷新和切会话后能接回同一个 shell。路径严格限制在**当前会话的工作区**内。
- **使用统计**：七个引擎的会话合并计数，8 个指标 + GitHub 式热力图，增量缓存。

### 回滚、分叉、回到 TUI

每条带文件 checkpoint 的用户消息都能 ⏪ 回滚。claude 先 `--rewind-files` 恢复文件、删除期间新建的文件，再截断 transcript 与事件日志，消息文本回填输入框；opencode 走它自己的 `revert/stage` + `commit`。Bash 改的文件不在 checkpoint 内——这一点不打算假装能兜住。

claude / qoder 还能把当前 transcript 复制成新会话，codex 则走它自己的 `codex exec fork <thread-id>`，pi 走 Pi 的 session-format fork（新 JSONL + `parentSession`），都能从同一上下文另开一条分支；pi 会话还可从会话菜单「Pi 分支…」查看 `/tree` 产生的多条分支并切换 active branch（只追加隐藏 leaf 标记，旧分支保留可随时切回）。每个会话都保留引擎自己的 session id，点「resume」复制命令就能回到 TUI 继续，Web 里做的一切状态都在：claude/qoder 带 `--model` 与档位，opencode 是 `-s <sid>`，mcode 是 `--session <mvs_…>`，codex 是 `resume <sid>`，dsh 是 `--session-id <sid>`，pi 是 `--session-id <sid>`。

### 输出：HTML 图表、Mermaid 与产物

模型回复里的 `html` 围栏可以点「渲染」变成沙箱 iframe——小型图表、交互页面都行；`mermaid` 围栏点一下画成图，并跟随深浅主题重绘。iframe 只给 `allow-scripts`，**不给 `allow-same-origin`**，页面碰不到宿主的 localStorage、DOM 和带凭据的同源接口。

完整报告 / 仪表盘 / 多图表分析优先发布成会话或看板的 **HTML 产物**（`artifact_publish`），聊天里只回产物链接和 3–5 条关键结论。产物可以签一个免登录的公开链接给人看，PV / UV 按分享统计，随时可撤销——服务端只存 token 的哈希。

浏览器直接打开产物链接会进到查看器：顶部显示绑定的看板卡片胶囊（标题 + 卡片 id）——点一下在当前查看页内直接展开这张卡的详情 / 时间线与留言框，可直接投送给主 Agent 或绑定的 worker，不用跳回看板；中键 / 新标签打开胶囊仍走看板深链 `/?view=board&task=<id>`。查看器顶部还可创建 / 复制 / 取消公开分享、看到真实 PV / UV 与有效期；Markdown 产物按渲染后的正文展示。公开 `/s/` 链接只渲染内容，不显示分享管理栏，也不显示卡片关联。程序化取原始字节用 `?raw=1`（iframe / 预览也走这个旁路），下载用 `?download=1`；HTML 产物在查看器和分享页里仍是沙箱渲染。

### 挂一条目标，让它自己跑完

给会话挂一条「一直干到这条条件成立为止」：每轮干净结束后模型自评，未达标自动再排一轮。判定者是模型自己，所以条件写得越可验证越稳（`go test ./... 全绿` 好过「功能完成」）。`max_turns`（默认 20）与 `max_hours`（默认 4h）双熔断，随时可停；rewind 会清空目标。

---

## 界面

以下为 Personal Agent 的主要界面（截图使用示例会话）。

<table>
  <tr>
    <td width="50%" align="center">
      <a href="docs/images/readme/readme-created-mainagent.png"><img src="docs/images/readme/readme-created-mainagent.png" alt="创建主 Agent 后的对话"></a><br>
      <sub><b>创建主 Agent</b> · 选 CLI / provider / 模型 / 工作目录，中栏直接提需求</sub>
    </td>
    <td width="50%" align="center">
      <a href="docs/images/readme/readme-pa-a2a.png"><img src="docs/images/readme/readme-pa-a2a.png" alt="主 Agent 会话中的 A2A 派工与回报"></a><br>
      <sub><b>A2A</b> · 派工卡片与 worker 回报按轮折叠</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <a href="docs/images/readme/readme-pa-board.png"><img src="docs/images/readme/readme-pa-board.png" alt="看板任务按状态分列"></a><br>
      <sub><b>看板</b> · 按状态分列，点卡片在右栏看详情</sub>
    </td>
    <td width="50%" align="center">
      <a href="docs/images/readme/readme-pa-needs-you.png"><img src="docs/images/readme/readme-pa-needs-you.png" alt="需要你队列"></a><br>
      <sub><b>需要你</b> · 权限门、提问、阻塞与待验收汇成一条队列</sub>
    </td>
  </tr>
</table>

<p align="center">
  <a href="docs/images/readme/readme-created-mainagent-mobile.png"><img src="docs/images/readme/readme-created-mainagent-mobile.png" width="300" alt="手机端对话"></a><br>
  <sub>手机端：单栏对话，底部切换「需要你 / 对话 / 看板」，iOS 独立 PWA 会避开状态栏安全区</sub>
</p>

<details>
<summary>更多界面（深色主题）</summary>

<table>
  <tr>
    <td width="50%" align="center">
      <a href="docs/images/readme/en/readme-ask-banner.png"><img src="docs/images/readme/en/readme-ask-banner.png" alt="跨会话的提问强提示"></a><br>
      <sub><b>提问提示</b> · 顶部横幅、侧栏脉动与倒计时，跨会话也不漏</sub>
    </td>
    <td width="50%" align="center">
      <a href="docs/images/readme/en/readme-workspace.png"><img src="docs/images/readme/en/readme-workspace.png" alt="工作区面板的文件树与预览"></a><br>
      <sub><b>工作区</b> · 文件树、服务端整树搜索、diff 与预览</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <a href="docs/images/readme/en/readme-stats.png"><img src="docs/images/readme/en/readme-stats.png" alt="七引擎合并的使用统计"></a><br>
      <sub><b>统计</b> · 七引擎合并计数，按日按模型看 tokens</sub>
    </td>
    <td width="50%" align="center">
      <a href="docs/images/readme/en/readme-trajectory.png"><img src="docs/images/readme/en/readme-trajectory.png" alt="轨迹视图按轮分组的台账"></a><br>
      <sub><b>轨迹</b> · 同一份事件流的另一种审阅视角</sub>
    </td>
  </tr>
</table>

</details>

> **浏览器 PoC（实验分支）**：设置页可开启本地 Chrome，Claude 通过 MCP 使用 `browser_*` 工具，Web 面板能看实时画面并人工接管。默认关闭；Claude / Qoder / Codex / OpenCode 已接，mcode 受项目 `.mcp.json` 限制未接。能力边界见 [docs/browser-poc.md](docs/browser-poc.md)。

---

## 快速开始

### 安装

Linux / macOS 用安装脚本，已装过的旧版本会迁移到 `agentdeck`（原文件保留为 `cc-webui.bak-<版本>`）：

```bash
curl -fsSL https://raw.githubusercontent.com/yhx5768/AgentDeck/master/scripts/install-agentdeck.sh | bash
```

脚本源码就在仓库里：[scripts/install-agentdeck.sh](scripts/install-agentdeck.sh)。上面的命令始终取 master 上的最新版；配置模板（[`config.example.yaml`](config.example.yaml)）也是从仓库 raw 下载，与二进制同源。

安装时脚本会自动探测本机的 `claude` / `codex` / `opencode` 并写进 `config.yaml`；没装的那些保留命令名占位，之后装上就能直接用，不用改配置。引擎是 CLI 提供的，装几个用几个。

也可以直接从 [Releases](https://github.com/yhx5768/AgentDeck/releases/latest) 下载对应平台的二进制，解压即用。旧名 `cc-webui` 仍可继续运行，Release 会同时提供 `agentdeck-*` 与兼容用的 `cc-webui-*` asset。

### 从源码构建

```bash
# 构建：产出单个二进制，前端已内嵌
go build -o agentdeck .

# 配置
cp config.example.yaml config.yaml

# 运行
./agentdeck
# 浏览器打开 http://<host>:8321，输入 gateway_token 登录
```

目标机器需要至少一个可用的受支持 CLI，与 `config.yaml` 里声明的路径一致。

### 首次启动

首次启动进入 Personal Agent，没有主 Agent 时会显示创建引导：选 CLI、provider、模型（可留空用 CLI 默认）、工作目录和显示名即可。

想跳过引导、启动时就自动创建，可以在设置页打开「首次启动自动创建主 Agent」，或在 `config.yaml` 里写 `main_agent.autocreate: true`（默认关闭）。

### 命令行参数与环境变量

| 参数 / 变量 | 说明 |
|---|---|
| `-config <path>` | 配置文件路径，默认 `./config.yaml` |
| `-listen <addr>` | 覆盖监听地址，例如 `0.0.0.0:8321` |
| `-version` | 打印版本后退出 |
| `GATEWAY_TOKEN` | 覆盖配置里的 `gateway_token`；不配则首次启动生成 |
| `CC_WEBUI_LISTEN` / `CC_WEBUI_DATA_DIR` | 覆盖监听地址 / 数据目录 |

```bash
GATEWAY_TOKEN=xxx ./agentdeck -listen 0.0.0.0:8321
```

---

## 配置

三层正交结构：`clis[]`（一个 CLI 安装）× `providers[]`（一个 API 后端）× `providers[].models[]`（可选模型）。生效 env 按 `cli.env → provider.env → model.env` 合并，后者覆盖前者。

```yaml
listen: "0.0.0.0:8321"
gateway_token: "change-me-to-a-long-random-string"
data_dir: "./data"      # 会话元数据 + 事件流
default_cwd: "~"        # 新建会话默认工作目录

clis:
  - name: "official-claude"
    kind: "claude"               # 缺省；Claude Code 及兼容 CLI（stream-json 协议）
    path: "claude"
    permission_mode: "default"   # 默认走 Web 审批卡；bypassPermissions 才全放行
    partial_messages: true       # 打字机式逐 token 流式渲染（需新版 Claude Code）
    args: []
    env: {}

  - name: "opencode"
    kind: "opencode"             # 实况走 opencode serve；凭据在 opencode 自己的 auth.json
    path: "/home/you/.opencode/bin/opencode"
    permission_mode: "default"
    args: []
    env: {}

providers:
  - name: "anthropic"
    env: {}
    models:
      - name: "claude-sonnet-4-5"
        input: [text, image]

  - name: "kimi"                 # 任意 Anthropic / OpenAI 兼容端点
    env:
      ANTHROPIC_BASE_URL: "http://127.0.0.1:3456"
      ANTHROPIC_AUTH_TOKEN: "..."
    models:
      - name: "kimi-k3"
        input: [text, image]

  - name: "kimi-for-coding"      # opencode 的 provider 名必须等于它的 providerID
    kind: "opencode"
    env: {}                      # 凭据走 opencode 登录态
    models: []                   # 留空：模型清单由 CLI 动态提供
```

其余引擎的 cli 片段：

<details>
<summary>展开 mcode / qoder / codex / dsh / pi</summary>

```yaml
clis:
  # 厂商封装的 claude 启动器：用 models_command 让它自己的命令提供模型清单，
  # config 里的静态 models 就只作输入模态提示。
  - name: "claude-wrapper"
    kind: "claude"
    path: "/path/to/your/claude-wrapper"
    permission_mode: "default"
    models_command: ["models"]
    args: []
    env: {}

  - name: "mcode"
    kind: "mcode"                # MiniMax Code；permission_mode 映射为 full / smart
    path: "mcode"
    env:
      NODE_OPTIONS: "--max-old-space-size=4096"   # 大 compaction 会话避免 node 默认堆 OOM

  - name: "qoder"
    kind: "qoder"                # Qoder CLI CN（Claude Code 的 fork）
    path: "qoderclicn"
    permission_mode: "default"
    args: []
    env: {}

  - name: "codex"
    kind: "codex"                # Codex CLI（封装版同协议），需 home + model_provider
    path: "codex"
    permission_mode: "default"   # default → workspace-write 沙箱；bypassPermissions 才放行
    args: []
    env: {}

  - name: "dsh"
    kind: "dsh"                  # DeepSeek Harness（headless --json）
    path: "/abs/path/to/dsh"     # 0.2.x 需要 node >= 24.9；建议写绝对路径
    permission_mode: "default"   # default → workspace-write；bypassPermissions → danger-full-access
    args: []
    env: {}

  - name: "pi"
    kind: "pi"                   # Pi coding agent（pi --mode json，prompt 走 stdin）
    path: "/abs/path/to/pi"      # 官方安装脚本装到 ~/.local/bin 或 ~/bin
    permission_mode: "bypassPermissions"  # plan/readOnly 只开放 read/grep/find/ls
    args: []
    env: {}
```

```yaml
providers:
  - name: "codex"
    kind: "codex"
    env: {}
    models: []                   # 留空：来自 CLI 自己的模型目录

  # dsh：provider 名必须等于 dsh 自己的 provider id（内置的官方路由是
  # deepseek-official）。headless 模式**禁用凭据库**，key 必须由 env 传进去。
  - name: "deepseek-official"
    kind: "dsh"
    env:
      DEEPSEEK_API_KEY: "sk-…"
      # DEEPSEEK_BASE_URL: "https://api.deepseek.com"
    models:
      - name: "deepseek-v4-pro"
        input: [text]
      - name: "deepseek-v4-flash"
        input: [text]
      - name: "deepseek-flash"
        input: [text]

  # pi：凭据走 pi 自己的 ~/.pi/agent/auth.json（/login 或 pi auth login）。
  # AgentDeck 的 provider 名是全局的；与已有 opencode provider 重名时用
  # provider_id 指向 pi 自己的 provider id。models 留空 = CLI 动态目录。
  - name: "pi-opencode-go"
    kind: "pi"
    provider_id: "opencode-go"
    env: {}
    models: []
```

</details>

完整字段见 `config.example.yaml`。`html_render_hint: false` 可关掉每轮向模型注入的报告 / 可视化输出约定。

### 给 CLI 配代理

需要走代理的 CLI 在 `cli`（或 `provider` / `model`）上加 `proxy`，不用改系统环境：

```yaml
clis:
  - name: "codex"
    kind: "codex"
    path: "codex"
    proxy: "http://127.0.0.1:7890"        # 简写：http/https/all 都用这个地址
```

也可以按协议分别指定（等价于 `export https_proxy=http://127.0.0.1:7890 http_proxy=http://127.0.0.1:7890 all_proxy=socks5://127.0.0.1:7890`）：

```yaml
    proxy:
      http: "http://127.0.0.1:7890"
      https: "http://127.0.0.1:7890"
      all: "socks5://127.0.0.1:7890"
      no_proxy: "localhost,127.0.0.1,::1"
```

`proxy` 会展开成 `http_proxy` / `HTTP_PROXY`、`https_proxy` / `HTTPS_PROXY`、`all_proxy` / `ALL_PROXY`、`no_proxy` / `NO_PROXY` 两套大小写变量（不同 CLI 和子工具读的大小写不一致）。除了每轮 CLI 进程及其子进程，模型清单、会话读取、opencode serve 等辅助调用也会带上同一份环境。层间仍按 `cli → provider → model` 覆盖，同层显式 `env` 里的同名键优先于 `proxy`；也可以直接在 `env` 里写这些变量。常驻 Claude 进程在启动时固定环境，改完配置后需重启常驻（关掉再开）生效。

### 引擎差异

| `kind` | 典型二进制 | 差异要点 |
|---|---|---|
| `claude` | `claude` 及同协议的厂商封装 | 功能最全：常驻进程、claude 原生 `SendMessage`、文件 checkpoint 回滚、分叉。 |
| `opencode` | `opencode` | 走 `opencode serve`，有权限卡与提问卡；回滚走它自己的 revert 快照；模型深度叫 variant。 |
| `mcode` | `mcode` | `exec --output-format stream-json`；没有审批面，`--permission full/smart`；无 rewind / fork / 常驻。 |
| `qoder` | `qoderclicn` | 协议与 claude 同构，但没有 `--verbose`，档位 flag 是 `--reasoning-effort`；token 不上报。 |
| `codex` | `codex` 及同协议的厂商封装 | `exec --json` + rollout 回放；沙箱代替审批；图片降级为文件附件；分叉走 `exec fork`。 |

### 热加载

运行中的进程每 3 秒检查一次 `config.yaml`，发现改动即热加载：clis / providers / models 的增删改立即生效，已开启的会话也能在模型列表里看到新模型（后端推送 `config_changed`，前端自动重拉并保留已选值）。解析失败时保持旧配置并在日志里报错，修好自动恢复。

`listen` 与 `data_dir` 是启动时固化的字段，改动需重启；`gateway_token` 会随热加载生效，但现有客户端登录态随之失效。

---

## 工作原理

```mermaid
flowchart LR
  CLI["五个编码 CLI<br/>claude · opencode · mcode · qoder · codex"]
  RUN["AgentDeck Runner<br/>每轮进程 / 共享 serve"]
  EV["统一 canonical 事件<br/>SSE 回放 + 实时"]
  WEB["Web 控制台<br/>会话 · 工具卡 · 轨迹 · 工作区"]
  PA["Personal Agent<br/>需要你 · 主 Agent · 看板"]
  BROWSER["浏览器 / 手机 PWA"]
  A2A["A2A 总线<br/>+ agentdeck MCP"]
  CLI --> RUN --> EV --> WEB --> BROWSER
  EV --> PA --> BROWSER
  A2A <--> RUN
  A2A <--> PA
```

| 引擎 | 实况通道 | 会话 id | 原生历史来源 |
|---|---|---|---|
| `claude` | 每条消息一个 `claude -p --output-format stream-json --verbose [--resume <sid>] [--model <m>]` 进程，prompt 走 stdin | uuid | `~/.claude/projects/**/<sid>.jsonl` |
| `opencode` | 共享长驻 `opencode serve`：HTTP 建会话 / 发 prompt，`/event` SSE 取事件（**不是** `opencode run`） | `ses_…` | `opencode export <sid>` |
| `mcode` | `mcode exec --output-format stream-json [--session <mvs_…>] [--model <p/m>] [--effort <l>]` | `mvs_…` | `~/.minimax/v2/sessions/**/messages.jsonl` |
| `qoder` | `qoderclicn -p --output-format stream-json [--resume <sid>] [--model <m>] [--reasoning-effort <l>]`（没有 `--verbose`） | uuid | `~/.qoder-cn/projects/**/<sid>.jsonl` |
| `codex` | `codex exec --json [resume <sid>] [-m <m>] [-c model_reasoning_effort=<l>]`，prompt 走 stdin | thread uuid | `$CODEX_HOME/sessions/**/rollout-*-<sid>.jsonl` |

各引擎的事件格式各不相同，但都经各自的适配层转成同一套 canonical 事件再渲染，所以工具卡片、轨迹视图、回放与实时的一致性在前端是共用一套逻辑。`qoder` 是 Claude Code 的 fork，事件格式与 transcript 布局都与 `claude` 同构（历史放在 `~/.qoder-cn` 下），因此两者共用适配层。`pi` 的 `pi --mode json` 事件流与 `~/.pi/agent/sessions` JSONL 由 `internal/pihist` 统一适配，MCP 通过每轮生成的 Pi 扩展注册。

- **回放来源**：会话完成历史转换后，AgentDeck 将控制事件（用户输入、状态、回滚等）与 `canonical-events.db` 中的对话事件合并回放。流式增量只实时广播。引擎自己的 transcript 仍用于续接、旧历史导入及无可用转换结果时的回退。
- **主 Agent 长会话**：最近 `main_agent.history_rounds` 轮（默认 100）是热窗口。窗口很大时，聊天页先取最新一页（包含最近一次用户输入）和少量预读页，其余部分只取统计、未读和任务面板所需信息。点「加载更多」或进入「轨迹」再补齐正文。首次打开会构建内存索引，后续追加只索引新增行，回滚后重建；不截断历史，不改变模型上下文。
- **续接**：claude / qoder 首轮从 `system/init` 捕获 session id，之后 `--resume`；opencode 建会话时拿到 `ses_…`，每轮在 prompt body 里带上当前 model / variant；mcode 用 `--session`；codex 用 `exec resume`。
- **停止**：claude / qoder / mcode / codex 杀掉当前进程组（启动时 `Setpgid`，杀整棵树）；opencode 调 serve 的 `interrupt` 接口。
- **轮次边界**：前四者以子进程结束或 `result` / `turn.completed` 为准；opencode 是共享长驻进程，靠 `/event` 的 `session.status`（busy → idle）关闭轮次，并有定时回查兜底。
- **回滚**：claude 默认注入 `CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING=true`，每轮结束扫描 transcript 捕获该用户消息的 uuid（= 文件 checkpoint）写回事件；⏪ 时先 `--rewind-files` 恢复文件，再备份并截断 transcript 与事件日志。opencode 用自己的 revert 快照。回滚第一条消息后 transcript 变空，下一轮自动开新 session。
- **分叉**：claude / qoder 复制当前 transcript 成新会话；codex 调 `codex exec fork <thread-id>`（新 rollout 的 `session_meta.history_base` 指回源 rollout，回放按它拼出继承前缀）；其余引擎没有分叉面，入口隐藏。

### 定时任务（schedules）

Personal Agent 左栏「看板任务」下面是「定时任务」：列表、新建/编辑弹窗、启停、立即执行、删除。到点后把 prompt 经 A2A 总线投给目标会话（默认 `mainAgent`），收件方看到的是普通紫色 peer 气泡，发件人显示「定时任务 · <任务名>」。

**调度与存储**：任务存在 `<data_dir>/schedules.json`（原子写），调度器跑在 AgentDeck 服务进程内（15s tick），**不是系统 crontab，也不是 harness 的 CronCreate**——三个系统都是独立机制，这里不调用 `crontab`/`launchd`/计划任务，所以 Windows / macOS / Linux 行为一致。停机期间错过的触发点不补跑；一次触发在投递前就推进 `next_run_at`，不会重复执行。

**自然语言创建**：弹窗默认「自然语言」模式。输入「每天9点进行看板巡检」后点「解析」，服务端内置规则产出 cron、建议名称和下次执行时间；多个具体时间（如「每天9点和18点」）会列成候选让用户选，不会瞎猜。也可切到「cron」模式手写。解析走规则而不是模型：AgentDeck 服务端没有自己的模型客户端（它只负责拉起 CLI），而 cron 必须精确可复现；规则覆盖每天/工作日/每周X/每月X号/每小时/每N分钟 + `9:00`/`上午9点`/`晚上8点半` 等写法，解析结果仍经同一套 cron 校验与 next-run 计算。解析成功后描述会**填入 prompt**（仅解析时填一次，输入过程中不会自动跟随；可编辑，清空则到点回退描述），弹窗底部实时显示「到点实际发送」的最终 prompt。

**AI 解析（能读 memory / tracking）**：描述里带「按上周周报口径」「参考 tracking 里的巡检项」这类上下文时，可切到「AI 解析」。它会在 **mainAgent 工作区**用主 Agent 的 CLI/provider 起一个隐藏的一次性只读会话（不占用主 Agent 对话、结束后删除会话与 transcript），服务端先预读 `work/tracking` 与最新周报摘要，agent 只输出 `{name,cron,prompt,questions,rationale}` JSON；结果仍由现有 cron 解析器校验并计算 next-run，**必须在弹窗里确认后才会保存**。默认超时 120 秒、同一时间只允许 1 个解析任务；超时/非 JSON/cron 非法/并发冲突会自动回退规则解析并在界面标注原因。可用 `CC_WEBUI_SCHEDULE_AI_TIMEOUT` 调整超时（如 `180s`）。

**一次性任务**：任务可带 `max_runs`（导入 harness 的一次性任务时自动为 1）。执行一次后自动停用、清空下次执行；点「启用」会重置次数重新排期。

**harness（CLI）任务（多 workspace）**：页面下半部分按 **workspace** 分组列出各工作目录的 `.claude/scheduled_tasks.json`（source=harness，组头显示 workspace 路径与任务数）。扫描来源：`CC_WEBUI_HARNESS_TASKS`（可用路径列表）、进程 cwd、mainAgent cwd、所有会话 cwd、`~/.claude`，以及已导入任务的来源路径；空文件显示空态而非报错，坏 JSON 只标该文件。支持「手动添加路径」（只接受名为 `scheduled_tasks.json` 的文件）和「移除/恢复显示」（只影响本机）。「导入到 AgentDeck」把一条 harness 任务复制成 **默认停用** 的 AgentDeck 任务，记录 `source/source_id/source_path`，重复判定按 **(路径 + id)**（不同项目可复用同一个短 id），不修改、不删除 harness 文件；一条 harness 任务只能在同一路径导入一次。

### 环境变量与推理档位

Claude Code 的 `~/.claude/settings.json` 的 `env` 段会覆盖进程继承的环境变量，所以只往进程注入 `ANTHROPIC_BASE_URL` 并不生效。AgentDeck 的做法：

1. 合并当前会话的生效 env（cli → provider → model，后者覆盖前者）。
2. 合并结果非空时，物化为 `data/settings/<cli>__<provider>__<model>.json`（0600），以 `--settings <绝对路径>` 传给 claude / qoder——命令行 settings 优先级最高。env 为空的 provider（端点由 CLI 自己提供）不物化也不传这个文件，否则命令会钉死在本机 data 目录的绝对路径上。
3. 同时把生效 env 注入进程环境，供其他 CLI 的兼容层使用。
4. **推理档位**：`CLAUDE_CODE_EFFORT_LEVEL` 会压过 `--effort`，所以会话指定的档位还会写进物化 settings 的 env（文件名带 `__effort-<level>`，不同档位不共用文件）。codex 走 `-c model_reasoning_effort`；opencode 走模型自身的 variant；qoder 走 `--reasoning-effort`；mcode 走 `--effort`。
5. opencode / mcode / qoder / codex 的凭据来自各自 CLI 的登录态或 `auth.json`，`config.yaml` 的 env 对它们不生效。codex 的封装版例外：一旦传了 `-c`，必须同时钉住 `model_provider`，否则它会退回官方端点。

### 可视化输出约定

服务端每轮向 system prompt 注入一段输出约定：完整报告 / 仪表盘优先发布成产物，聊天里只回链接和结论；小型图表才用 `html` 围栏；流程图 / 时序图仍用 `mermaid`。注入路径按引擎而异——claude / qoder / mcode 走 `--append-system-prompt`，codex 走 `-c instructions=<TOML 字符串>`，opencode 走它自己的 `instructions` 配置（AgentDeck 维护隔离的 OpenCode 配置目录，不碰用户全局规则）。`html_render_hint: false` 可整体关闭。

---

## 完整特性清单

<details>
<summary>展开全部 26 项能力</summary>

| 特性 | 说明 |
|---|---|
| 单二进制部署 | `go build` 生成一个可执行文件，前端资源已用 `go:embed` 打包，无需 Node 构建。 |
| 五引擎 | cli/provider 的 `kind` 选 `claude`（缺省）、`opencode`、`mcode`、`qoder` 或 `codex`，同一套界面里管理不同引擎的会话。会话绑定单一引擎，创建/修改/导入时 cli 与 provider 的 kind 必须一致。 |
| 多 CLI / Provider / Model | 配置文件定义多个 CLI 与 API 后端；会话内一键热切换 CLI、Provider、Model、权限模式与推理档位（opencode 的对应概念是 variant）。opencode / mcode / qoder / codex 的模型清单由各自 CLI 动态提供；opencode 里登录的 provider 还会被自动发现。 |
| Personal Agent | 设置 → 界面形态切到 Personal Agent：左栏主 Agent 头像 + worker，中栏需要你队列 / 主 Agent 会话 / 任务看板，右栏卡片优先详情与常驻 composer。权限门 / 提问 / 待人工 / 待验收统一成队列，worker 回报与看板工具调用自动折叠。 |
| 多 CLI 协作与 A2A | 七个引擎都能当主 Agent 或 worker，可以混用；`POST /api/a2a/send` 引擎中立，接收方不需要常驻。agentdeck MCP 给所有引擎注入 `send_message`、`new_session`、`read_session_messages`、`search_messages` 与看板工具；A2A 在对话流和轨迹里归入 A2A 角色。 |
| 导入已有会话 | 扫描各引擎自己的历史目录（`~/.claude/projects`、`~/.qoder-cn/projects`、opencode / mcode 的会话库、codex 的 rollout 目录），把本地历史会话一键接进 Web UI 继续聊。 |
| 回滚（rewind） | 每条带文件 checkpoint 的用户消息可 ⏪ 回滚。claude：CLI 恢复 Write/Edit 改过的文件、删除期间新建的文件，对话与 transcript 一并截断，消息文本回填输入框。opencode：走它自己的 revert 快照。Bash 改的文件不在 checkpoint 内。其余引擎隐藏入口。 |
| 流式实时对话 | SSE 推送，Markdown 渲染、代码高亮、工具调用折叠块、token 与花费统计、排队与停止。开 `partial_messages` 后支持打字机式逐 token 增量渲染。会话信息条显示轮数、步数、累计耗时与最近一轮 tok/s。 |
| 权限审批卡 | 非 bypass 的 claude/qoder 会话在工具调用前弹审批卡：允许本次 / 本次会话都允许（同名工具）/ 拒绝（可附理由），55s 超时自动拒绝。经 `--settings` 的 `PermissionRequest` hook 实现。opencode 的 `permission.asked` 与 `question.asked` 也映射到同一张卡；mcode 与 codex 没有审批面。 |
| 提问强提示 | 提问有 55s 硬超时，而卡片只停在当前会话。所以提问时另有顶部居中横幅、侧栏整行脉动、工作区栏「待回答 N」徽标——跨会话也能看见，点一下直达那张卡。 |
| 多 agent 群聊 | 一个群拉多个成员（各引擎通用），`@成员` 定向、`@all` 或空群发并行跑；成员是隐藏影子会话（点名直接打开看单独回放），群有独立 transcript 与时间线，审批卡照常弹。 |
| 常驻与跨会话消息 | A2A 总线对所有引擎可用；claude 还可选择常驻（streaming-input 进程跨轮次保持在线）并兼容 claude 原生 `SendMessage`。入站 A2A 以紫色 peer 气泡显示。 |
| 自动续跑目标 | 给会话挂一条达成条件，每轮干净结束后模型自评，未达标就自动再跑一轮，直到达标或触发轮数/时限熔断。条件可随时停止或清除；rewind 会清空目标。 |
| 定时任务 | Personal Agent 左栏「定时任务」：用一句自然语言（规则解析，或能读 memory/tracking 的 AI 解析）或 cron 表达式创建，到点把 prompt 作为 A2A 消息投给指定会话；支持启停、立即执行、编辑、删除、一次性任务，以及按 workspace 只读查看 / 一键导入 Claude Code harness（`.claude/scheduled_tasks.json`）里的任务（多工作目录扫描、按路径+id 去重）。调度器是 AgentDeck 进程内置的 Go 实现，**不依赖系统 crontab**，Windows / macOS / Linux 通用。 |
| 工具调用可视化 | Bash 终端视图、Read/Write/Edit diff、TodoWrite 检查清单、thinking 折叠块、子代理折叠卡片。 |
| HTML / Mermaid 可视化 | `html` 围栏点「渲染」成沙箱 iframe，`mermaid` 围栏画成图并跟随深浅主题。iframe 不给 `allow-same-origin`，页面完全自包含。完整报告优先发布成产物，聊天里只回链接与结论。 |
| 会话分叉 | claude / qoder 可把当前 transcript 复制成新会话，codex 走官方 `codex exec fork`，pi 走 Pi session-format fork；从同一上下文另开一条分支（不动原会话）。pi 会话还可在会话菜单「Pi 分支…」里查看并切换 `/tree` 的多条分支。 |
| 轨迹视图 | 会话内「轨迹」tab 把同一份事件流投影成按轮分组的台账：折叠/展开轮次、按角色筛选、关键词搜索，点开单条记录看 summary / preview / raw 三档详情。 |
| 历史检索（主 Agent） | 长会话默认只加载最近 N 轮（`main_agent.history_rounds`，缺省 100），更早的按「加载更多」从归档翻页；本地 SQLite FTS5 全文索引（BM25，无模型/embedding 依赖）支持按角色、时间范围检索 user/assistant/peer 文本与工具名/命令摘要，结果带 snippet/轮次并可跳转定位。索引可随时删了重建，也可由主 Agent 通过 `search_session_history` MCP 工具查询。 |
| 使用统计 | 七个引擎的会话合并计数（页面上标出各自的会话数）：8 个指标 + GitHub 式热力图，按日按模型看 tokens 构成。增量缓存——首次全量扫描较慢，之后秒回。qoder 的 `usage` 不上报 token（计费走 credits），所以它的 token 类指标无意义，消息数/工具数/活跃天数仍准。 |
| 本地文件与图片预览 | 点击消息里的本地文件链接（如 `/path/to/file.md:12`）直接开右侧工作区面板并定位到那一行（工作区外退回旧的预览浮层）。模型回复里的 `![](/abs/path.png)` 经 `/api/image` 代理显示，同样限制在会话工作区内。 |
| 工作区面板 | 右侧统一面板，多标签页 + 左右分屏 + 全屏。默认空态是开始页（工作区文件 / 新建终端 / 浏览器三个入口），点右上角 `+` 也回到同一个开始页，选卡片后开始页被对应标签替换；文件树入口本身可关闭，只剩它时回到开始页；右上角聊天栏只保留搜索与工作区两个图标。文件树 + 文件预览（Markdown、代码高亮、图片，带面包屑与「显示更改 / 查看源代码 / 刷新 / 用系统默认程序打开」）、终端（每标签一个 PTY，跑在会话工作区里；刷新 / 切会话后能接回原来的 shell 与输出；手机/平板上底部自带一排特殊键——Esc / Tab / Ctrl / Alt / 方向键 / Home / End / PgUp / PgDn / 常用符号，Ctrl/Alt 可粘滞，按输入能力自动显示、桌面不出现）、浏览器实时画面。分屏后两栏各有自己的标签组（终端独立、进程不重启，文件/浏览器视图跟随当前栏），分屏状态按会话记住。文件树懒加载、可筛选、可只看有改动的文件；标签可新建、切换、关闭。全部文件路径严格限制在当前会话的工作区内。 |
| 全局待办备忘 | 与单个会话无关的 checklist，存在服务端 `data/notes.json`，换设备 / 重启都不丢。 |
| 任务完成通知 | 任务跑完（或出错）时弹系统横幅 + 提示音，点击直达对应会话。可在侧栏「设置」里分别开关，配置跟着浏览器走。 |
| 字体大小 | 侧栏「设置 → 字体大小」可把文字放大到 100%–160%（步进 5%，默认 100%）。只缩放字号、不放大按钮/间距/侧栏宽度（`--fs-scale`），小屏上不会像浏览器缩放那样挤掉聊天区；存 localStorage，仅当前浏览器生效，工作区终端字号同步跟随。 |
| TUI 与 Web 自由切换 | 每个会话都有 session id，点「resume」复制命令即可回到 TUI 继续跟进。 |
| 移动优先 PWA | 抽屉导航、底部操作面板、响应式布局、深浅主题切换，iOS 独立 PWA 避开状态栏安全区。 |
| 安全网关 | 单一 `gateway_token` 鉴权；文件、图片与工作区接口严格限制在会话工作区内。 |

</details>

---

## API 概览

<details>
<summary>展开接口列表</summary>

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/login` / `/api/logout` | `{token}` 登录 / 退出 |
| GET | `/api/me` | 当前登录信息 |
| GET | `/api/clis` / `/api/providers` / `/api/profiles` / `/api/config` | 下拉与运行时配置（env 值不下发） |
| GET / POST | `/api/sessions` | 会话列表（含状态、待回答提问、resume 命令）/ 创建 |
| GET | `/api/needs-you` | Personal Agent「需要你」队列（权限 / 提问 / 待人工 / 待验收及计数） |
| GET | `/api/agent-board` / `/api/agent-board/events` | 看板快照 / 变更 SSE |
| POST | `/api/agent-board/tasks/{id}/events` | 追加看板任务时间线 |
| POST | `/api/a2a/send` | 引擎中立跨会话消息 `{from,to,message,send_id?}` |
| GET / PATCH / DELETE | `/api/sessions/{id}` | 详情 / 改名·换 profile·model·档位·权限·常驻·地址名 / 删除 |
| POST | `/api/sessions/{id}/messages` | 发送消息 `{text, images, files}` |
| POST | `/api/sessions/{id}/uploads?name=` | 上传附件（落盘后经消息文本引用，同名文件不覆盖） |
| POST | `/api/sessions/{id}/stop` | 中断当前轮 |
| PUT / DELETE | `/api/sessions/{id}/goal` | 设置自动续跑目标 / 清除 |
| GET / POST | `/api/schedules` | 定时任务列表 / 创建 |
| PUT / DELETE | `/api/schedules/{id}` | 编辑 / 删除定时任务 |
| POST | `/api/schedules/{id}/enable` | 启停 `{enabled}`（重新启用一次性任务会重置次数） |
| POST | `/api/schedules/{id}/run` | 立即执行一次（不移动 cron 排期） |
| POST | `/api/schedules/preview` | 校验 cron 并返回下次执行时间 `{cron}` |
| POST | `/api/schedules/parse` | 自然语言 → cron 候选 `{text}`（规则解析） |
| POST | `/api/schedules/parse-ai` | 自然语言 → AI 解析建议 `{text}`（一次性只读 agent，失败回退规则） |
| POST | `/api/sessions/{id}/fork` | 分叉会话（claude / qoder / codex / pi） |
| GET | `/api/sessions/{id}/pi-tree` | Pi 会话树分支列表（active leaf / 各分支标题、预览、消息数） |
| POST | `/api/sessions/{id}/pi-tree/switch` | 切换 Pi 会话 active 分支 `{leaf}`（追加隐形 custom leaf，重建本段回放） |
| POST | `/api/sessions/{id}/rewind` | 回滚到某条用户消息 `{checkpoint}`（claude / opencode） |
| GET | `/api/pi-models` / `/api/pi-auth` / `/api/pi-sessions` / `/api/pi-sessions/preview` | pi 动态模型目录（stale-while-revalidate）/ 登录状态检查 / 导入列表 / 预览（`?cli=&provider=` / `?cli=&cwd=`） |
| POST | `/api/sessions/{id}/permissions/request` | 审批 helper 上报工具调用（阻塞等决策） |
| POST | `/api/sessions/{id}/permissions/{pid}` | 审批决策 `{behavior: allow\|allow_tool_session\|deny, message?}` |
| GET | `/api/sessions/{id}/permissions/pending` | 未决审批列表（重连补卡） |
| GET | `/api/sessions/{id}/events` | SSE：历史回放 + 实时事件 |
| GET | `/api/sessions/{id}/history?before=&limit=` | 更早事件的历史分页（「加载更多」/检索跳转） |
| GET | `/api/history-search?q=&session=&role=&since=&until=&limit=&wait=` | 本地全文索引检索（SQLite FTS5 + BM25；返回 snippet/时间/角色/round） |
| GET | `/api/history-index/status` | 索引大小、文档数、每会话指纹与查询延迟 |
| GET / POST | `/api/groups` | 群列表 / 建群 `{name, cwd, members[]}` |
| GET / DELETE | `/api/groups/{id}` | 群详情＋transcript / 解散群聊 |
| PATCH | `/api/groups/{id}/members/{memberId}` | 改单个成员档案（下轮生效） |
| POST | `/api/groups/{id}/messages` | 群发消息（`@成员` / `@all`，忙时 409） |
| POST | `/api/groups/{id}/stop` | 停本轮（全员） |
| GET | `/api/groups/{id}/events` | SSE：群回放＋实时事件 |
| GET | `/api/claude-sessions(+preview)?cwd=` | 扫描本机 `~/.claude/projects` |
| GET | `/api/qoder-sessions(+preview)?cwd=` | 扫描本机 `~/.qoder-cn/projects` |
| GET | `/api/opencode-sessions(+preview)?cli=&cwd=` | 扫描 opencode 会话（cwd 空 = 跨项目枚举） |
| GET | `/api/mcode-sessions(+preview)?cli=&cwd=` | 扫描 mcode 会话 |
| GET | `/api/codex-sessions(+preview)?cli=&cwd=` | 扫描 codex 的 rollout 目录 |
| GET | `/api/opencode-models?cli=&provider=` | opencode 可用模型 + 输入模态（10 分钟缓存，后台刷新） |
| GET | `/api/opencode-model-variants?cli=&provider=` | opencode 每个模型可用的 variant（与上一项共用一次 CLI 调用） |
| GET | `/api/mcode-models?fresh=` | mcode 可用模型 + 推理档位 + 输入模态 |
| GET | `/api/qoder-models?cli=&provider=` | qoder 可用模型 + 推理档位（10 分钟缓存） |
| GET | `/api/codex-models?cli=&provider=` | codex 可用模型 + 推理档位 + 输入模态（10 分钟缓存） |
| POST | `/api/sessions/import` | 导入已有 session（按 cli 的 kind 决定读哪个引擎的历史） |
| GET | `/api/stats?fresh=1` | 五引擎合并使用统计（默认走增量缓存） |
| GET / PUT | `/api/notes` | 全局待办备忘（前端全量覆盖写） |
| GET | `/api/files?path=` | 读取本地文件（限会话工作区内） |
| GET | `/api/image?path=` | 读取本地图片（限会话工作区内） |
| GET | `/api/sessions/{id}/workspace/tree?path=` | 工作区面板：列一层目录（`path` 相对会话 cwd） |
| GET | `/api/sessions/{id}/workspace/file?path=` | 工作区面板：读一个文件 |
| GET | `/api/sessions/{id}/workspace/status` | 工作区面板：git 改动清单（给文件树打标记） |
| GET | `/api/sessions/{id}/workspace/diff?path=` | 工作区面板：某个文件的 git diff（未跟踪文件按新增返回） |
| POST | `/api/sessions/{id}/workspace/open` | 工作区面板：用系统默认程序打开文件 `{path}` |
| POST | `/api/sessions/{id}/terminal` | 工作区终端：在会话工作区里起一个 shell，返回 `{id,title,shell,cwd}` |
| GET | `/api/sessions/{id}/terminals` | 工作区终端：列本会话还活着的终端（刷新后重连用） |
| GET | `/api/sessions/{id}/terminal/{tid}/stream` | 工作区终端：SSE 输出（回放 ring buffer + 增量，退出发 `exit`） |
| POST | `/api/sessions/{id}/terminal/{tid}/input` | 工作区终端：键盘输入 `{data}` |
| POST | `/api/sessions/{id}/terminal/{tid}/resize` | 工作区终端：窗口尺寸 `{cols,rows}` |
| DELETE | `/api/sessions/{id}/terminal/{tid}` | 工作区终端：结束 shell 及其子进程 |

</details>

---

## 安全边界

- **鉴权**：所有 API 与 SSE 接口都需要 `gateway_token`，支持 `Authorization: Bearer <token>` 或 `?token=` 查询参数；比较用常量时间算法。
- **文件与图片**：`/api/files` 只允许读**位于任一会话工作区（cwd）内**的文件，并 `EvalSymlinks` 解析真实路径，防软链接与 `..` 穿越；只读、上限 2 MiB、拒二进制。`/api/image` 是它的孪生口子，额外要求扩展名在图片白名单（不含 svg）、≤10 MiB、带 `nosniff`。
- **工作区面板**：比 `/api/files` 更严——锚在**当前会话**的 cwd，只收相对路径，`..` 段、绝对路径与符号链接逃逸一律拒绝。`open` 是唯一有副作用的接口，只由用户点按钮触发。
- **工作区终端**：`/api/sessions/{id}/terminal*` 全部在 `gateway_token` 鉴权之后，终端只能操作**本会话**的 PTY（终端 id 与 session id 绑定，跨会话一律 404）。shell 以服务端进程用户的权限、在会话工作区里运行，**不做额外沙箱**——它和 Agent 自己的 Bash 工具是同一层信任。**别把端口直接暴露在公网**；终端标签页是给人用的，不是给外部访客的。
- **上传图片**：`/api/sessions/{id}/uploads/{name}` 只服务**本会话**的上传目录，文件名去分隔符、`EvalSymlinks` 后仍须在目录内，同样走图片白名单与 10 MiB 上限。
- **HTML 沙箱**：渲染 iframe 不带 `allow-same-origin`，页面碰不到宿主 DOM、localStorage 或带凭据的同源接口。
- **凭据**：`data/settings/*.json` 含端点凭据，权限 0600，env 值不下发前端；公开分享的产物只存 token 哈希。
- **提醒**：`gateway_token` 请设成强随机字符串，别把端口直接暴露在公网，建议通过反向代理或 VPN 访问。

---

## 部署到其他机器

```bash
# 交叉编译（例如在 macOS 上编给 Linux）
GOOS=linux GOARCH=amd64 go build -o agentdeck .

# 拷二进制 + 一份 config.yaml 过去即可，无运行时依赖
scp agentdeck config.yaml user@remote:~/
ssh user@remote 'GATEWAY_TOKEN=xxx ./agentdeck'
```

---

## FAQ

<details>
<summary>需要先装哪些 CLI？</summary>

至少一个受支持的 CLI（claude / opencode / mcode / qoder / codex / dsh / pi），AgentDeck 是这些 CLI 的控制层，不代替它们，也不需要额外的运行时。装几个就能用几个引擎，`config.yaml` 里没声明的不会出现在下拉里。

</details>

<details>
<summary>能在公网或手机流量下用吗？</summary>

可以，但请走反向代理或 VPN。鉴权只有单一 `gateway_token`，没有账号体系，直接把端口暴露在公网，等于把机器上的文件和 CLI 权限一起交出去。移动端本身没问题：PWA 加到主屏后是独立窗口，会避开状态栏安全区。

</details>

<details>
<summary>和我在终端里的 TUI 会打架吗？</summary>

它们共用同一份会话与 transcript：Web 里跑过的轮次，回 TUI `--resume` 就能看到，反之亦然。但不要在两边同时对**同一个会话**发消息——两轮并发写同一份 transcript，历史会错乱。并行请开不同会话。

</details>

<details>
<summary>主 Agent 和 worker 必须用同一个引擎吗？</summary>

不必。A2A 是引擎中立的：地址名与投递走 `/api/a2a/send`，接收方不需要常驻，也不依赖 claude 的 `SendMessage`。独有能力分别是：常驻进程与原生 peer 消息只属于 claude；文件 checkpoint 回滚是 claude / opencode；分叉是 claude / qoder / codex / pi；pi 不支持 rewind / 常驻，但支持内嵌图片、MCP（agentdeck / browser）与角色提示。

</details>

<details>
<summary>为什么 qoder 的 token 统计是 0？</summary>

qoder 的 `usage` 各字段恒为 0，计费走 `credits` / `billable` 字段（`billable:false` 即免费模型）。所以它的消息数、工具数、活跃天数都准，token 类指标对它没有意义。要按额度统计得另开一个维度。

</details>

<details>
<summary>模型列表为什么是空的？</summary>

非 claude 引擎的模型由 CLI 现问，配置里 `models: []` 是**正确写法**。下拉为空通常是 CLI 没登录、二进制路径不对，或该 provider 没有可用模型——直接在终端跑一次对应命令（如 `opencode models`、`qoderclicn --list-models`）就能定位。

</details>

---

## 文档

- 使用与开发约定：[AGENTS.md](AGENTS.md)
- 主 Agent 派工与 worker 回报：[docs/main-agent-best-practices.md](docs/main-agent-best-practices.md)
- Personal Agent「需要你」队列：[docs/needs-you-rd.md](docs/needs-you-rd.md)
- A2A 总线与 agentdeck MCP：[a2a-rd.md](a2a-rd.md)
- 常驻与 peer messaging：[peer-rd.md](peer-rd.md)
- rewind 设计与实施：[rewind-rd.md](rewind-rd.md)
- 浏览器 PoC：[docs/browser-poc.md](docs/browser-poc.md)
- 版本变更：[CHANGELOG.md](CHANGELOG.md)、[Releases](https://github.com/yhx5768/AgentDeck/releases)

---

## 项目结构

<details>
<summary>展开目录说明</summary>

```
main.go                  # 入口 + go:embed
internal/config/         # 配置加载 + 热加载
internal/store/          # 会话元数据、事件日志、目标、备忘持久化
internal/runner/         # CLI 进程管理：队列、流解析、事件广播、停止、常驻、目标
internal/server/         # HTTP 路由、鉴权、SSE、群聊、统计、文件/图片、看板
internal/claudehist/     # ~/.claude 与 ~/.qoder-cn 的 projects 扫描、导入转换、统计
internal/opencodehist/   # opencode 引擎适配：事件转换、export 回放、模型变体、统计
internal/opencodeapi/    # opencode serve 客户端：HTTP + SSE、权限/提问回复、revert
internal/opencodev2/     # OpenCode 2 的读取层与实况客户端
internal/opencodever/    # opencode 二进制主版本探测（v1 / v2 分派）
internal/mcodehist/      # mcode 引擎适配：stream-json 事件转换、transcript 回放、模型目录、统计
internal/codexhist/      # codex 引擎适配：exec --json 事件转换、rollout 回放、模型目录、统计
internal/browser/        # 浏览器 PoC：本地 Chrome 生命周期、CDP 动作与 MCP 工具面
internal/statsagg/       # 五引擎共用的统计聚合核心
internal/a2a/            # 引擎无关注跨会话消息：信封、agentdeck MCP 工具面、A2A 投递
internal/boarddb/        # SQLite 看板：任务、时间线、产物、worker 绑定、公开分享
scripts/                 # 一键安装脚本（README 的 curl | bash 指向 install-agentdeck.sh）、前端 jsdom 测试
docs/needs-you-rd.md     # Personal Agent「需要你」队列设计
web/                     # 免构建前端（vanilla JS + vendor 的 marked/DOMPurify/highlight.js/mermaid）
web/agent*.js            # Personal Agent：队列、右栏、折叠、作答路径
```

</details>

---

## 反馈与贡献

遇到问题或有新功能建议，欢迎提交 Issue 或 PR。改动前建议先读 [AGENTS.md](AGENTS.md)，里面记了各引擎的协议差异、几个容易踩回去的坑，以及测试怎么跑：

```bash
go test ./... && go vet ./...
./scripts/frontend-tests/run.sh
```

---

*AgentDeck 是一个社区驱动的多引擎 AI 编码 Web 控制层，不是 Anthropic 官方产品。*
