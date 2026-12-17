<p align="center">
  <a href="README.md">中文</a> · <b>English</b>
</p>

<p align="center">
  <img src="docs/images/readme/app-icon.png" width="88" alt="AgentDeck">
</p>

<h1 align="center">AgentDeck</h1>

<p align="center">
  <b>Five coding CLIs. One console you can use from a phone browser.</b>
</p>

<p align="center">
  Claude Code · opencode · MiniMax Code · Qoder · Codex — one set of sessions, tool cards, rewind and collaboration
</p>

<p align="center">
  <a href="https://github.com/yhx5768/AgentDeck/releases/latest"><img alt="Release" src="https://img.shields.io/github/v/release/yhx5768/AgentDeck?color=blue&label=release"></a>
  <a href="https://github.com/yhx5768/AgentDeck"><img alt="Engines" src="https://img.shields.io/badge/engines-5-brightgreen"></a>
  <a href="https://github.com/yhx5768/AgentDeck"><img alt="Platform" src="https://img.shields.io/badge/platform-macOS%20%7C%20Linux-lightgrey"></a>
  <a href="https://github.com/yhx5768/AgentDeck"><img alt="Single binary" src="https://img.shields.io/badge/deploy-single%20binary-informational"></a>
</p>

<p align="center">
  <a href="#core-capabilities">Core capabilities</a> ·
  <a href="#interface">Interface</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#configuration">Configuration</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#api-overview">API</a> ·
  <a href="#security-boundaries">Security</a> ·
  <a href="#faq">FAQ</a>
</p>

<p align="center">
  <a href="docs/images/readme/en/readme-pa-overview.png"><img src="docs/images/readme/en/readme-pa-overview.png" width="1000" alt="Personal Agent workspace: main agent and workers on the left, the main conversation in the middle, card details on the right"></a>
</p>

<p align="center">
  <sub>Personal Agent workspace · main agent and running workers on the left, a turn folded into worker reports in the middle, permission gates, questions and reviews handled in place on the right</sub>
</p>

---

## Core capabilities

AgentDeck is a single-file Go service that runs on your laptop or a remote server: it drives the coding CLIs you already have and brings each turn's streaming reply, tool calls, approvals and questions into the browser. The frontend is embedded with `go:embed`; there is no Node build step — copy one executable and a `config.yaml` and it runs.

Typical setups: run AgentDeck on a remote dev box, jump host or container and keep following along from a laptop or phone; keep sessions for several projects in parallel on the same machine; or have one main agent dispatch work while workers report back for review.

### Five engines, one UI

The `kind` of a cli / provider in `config.yaml` decides a session's engine: `claude` (the default; Claude Code and vendor wrappers speaking the same protocol), `opencode`, `mcode` (MiniMax Code), `qoder` (Qoder CLI CN) and `codex` (Codex CLI and compatible wrappers). A session is bound to one engine; cli and provider kinds must match at creation time. Switching model, effort or permission mode later keeps the context — only cross-engine migration is off the table.

The four non-Claude engines get their model list from the CLI itself, so leaving `models` empty in config is correct: opencode reads `opencode models` (providers you have logged into are also discovered automatically), mcode reads its own runtime config, qoder reads `qoderclicn --list-models`, codex reads `debug models --bundled` (wrappers read their own catalog). Hard-coded model names are guaranteed to go stale.

See [How it works](#how-it-works) for each engine's live channel and history source.

### Personal Agent: one main agent, many workers

Turn on “Settings → Interface → Personal Agent” and the console turns from a session waterfall into three columns:

- **Left**: the main agent's avatar cluster plus running workers; three entries — Needs you, Main agent, Board.
- **Middle**: the Needs you queue / main agent conversation / task board. Consecutive worker reports in a conversation fold into “N worker reports”, and the main agent's own board tool calls fold into “N board operations”; human messages and final replies are never folded.
- **Right**: card-first details — overview, activity, artifacts, what is waiting for you — with a persistent composer at the bottom. It collapses entirely when you open a worker session.

The main agent and workers are **real sessions**, with no frontend mock: `/api/needs-you`, `/api/agent-board(+events)`, `/api/sessions/{id}/permissions/pending` and `/api/a2a/send` all map to real state. Every tool call a worker makes can be opened, and its replay can be opened on its own.

### A2A bus: engine-neutral, no residency required

The main agent can run Claude Code while the payments worker runs opencode and the migration worker runs codex. Every session can have a `peer_name` (address); `POST /api/a2a/send {from,to,message,send_id?}` resolves the target by session id or address and queues the message as one of its turns — the same `Enqueue` path as a user message, and the receiver **does not need to be resident**.

Inbound messages become a `source:"a2a"` user event and render as a purple peer bubble; replay and live look the same. Every engine gets the agentdeck MCP: session management (`list_sessions` / `new_session` / `get_session` / `stop_session`), A2A (`send_message`, with `send_id` for idempotency), transcript reads (`read_session_messages` / `search_messages`), and the board tools (`board_*`) for the main agent. When a worker bound to a board card ends in an error, stalls, or stops at a human gate, the runtime notifies the main agent on its behalf — the process in trouble usually cannot send a message itself.

```mermaid
flowchart TB
  MAIN["mainAgent (any engine)"]
  W1["worker·payments (opencode)"]
  W2["worker·migration (codex)"]
  W3["worker·login (claude)"]
  BOARD[("Board SQLite")]
  QUEUE["Needs you queue"]
  MAIN -->|"A2A send_message"| W1
  MAIN -->|"A2A send_message"| W2
  MAIN -->|"A2A send_message"| W3
  W1 -->|"report (source:a2a)"| MAIN
  W2 -->|"report (source:a2a)"| MAIN
  W3 -->|"report (source:a2a)"| MAIN
  W1 & W2 & W3 -->|"board_* tools"| BOARD
  MAIN -->|"board_* tools"| BOARD
  BOARD -->|"Needs human / Review"| QUEUE
  MAIN -->|"permission / question"| QUEUE
```

Design notes: [a2a-rd.md](a2a-rd.md); dispatch and reporting conventions: [docs/main-agent-best-practices.md](docs/main-agent-best-practices.md) (both in Chinese).

### Needs you: interrupt only when a human is actually needed

Permission gates, AskUserQuestion and board cards in “Needs human / Review” merge into one queue ordered by urgency. A gate has a hard **55-second** timeout: it is denied automatically, and the model is told it was denied rather than being led to believe it passed; handled items leave an honest receipt.

Because SSE only subscribes to the open session, a question in another session can be completely silent. Questions therefore have three fallbacks: a **top-center banner** (the whole banner is clickable and jumps to the card), a **pulsing row background in the sidebar**, and a “Needs answer N” badge in the workspace bar. The polling diff is the only channel that can see another session's question — no refresh required.

Answering sends real requests: permissions and questions go straight to the worker; decisions and review verdicts are delivered to the worker first, then recorded on the board timeline; A2A receipts carry an operation-level idempotency key so retries cannot swallow a second decision.

### Every turn is visible

- **Streaming conversation**: SSE push, Markdown, syntax highlighting, collapsible tool calls, token and cost stats, queueing and stop. With `partial_messages` enabled, replies type out token by token.
- **Tool cards**: Bash terminal view, Read/Write/Edit diffs, TodoWrite checklists, collapsed thinking blocks, collapsed subagent cards.
- **Trajectory view**: projects the same event stream into a per-turn ledger, filterable by role, searchable, with summary / preview / raw detail for each record.
- **Workspace panel (tabs)**: one panel on the right; the chat header keeps only Search and Workspace (the browser entry moved into the panel). The empty state is a start page with three cards — workspace files / new terminal / browser — and **`+` returns to the same start page**; picking a card replaces the start page with that tab. The file-tree entry is not content by itself (closing it, or leaving only it, returns to the start page); file / terminal / browser tabs can be opened, switched and closed; each file tab remembers its preview position, and a terminal reconnects to the same shell after a refresh or session switch. Paths are strictly limited to the **current session's workspace**.
- **Usage stats**: five engines merged, 8 tiles plus a GitHub-style heatmap, incrementally cached.

### Rewind, fork, back to the TUI

Every user message with a file checkpoint can be rewound with ⏪. For Claude, AgentDeck first runs `--rewind-files` to restore files and delete files created during the turn, then truncates the transcript and event log and puts the message text back in the composer; opencode uses its own `revert/stage` + `commit`. Files changed by Bash are outside the checkpoint — we do not pretend otherwise.

Claude and qoder can also copy the current transcript into a new session, branching from the same context. Every session keeps its engine session id; “resume” copies a command that takes you back to the TUI with all the state created in the Web UI: `--model` and effort for Claude/qoder, `-s <sid>` for opencode, `--session <mvs_…>` for mcode, `resume <sid>` for codex.

### Output: HTML charts, Mermaid and artifacts

An `html` fence in a reply can be rendered into a sandboxed iframe — small charts and interactive pages work; a `mermaid` fence renders into a diagram and repaints with light/dark theme. The iframe only gets `allow-scripts`, **never `allow-same-origin`**, so the page cannot touch the host's localStorage, DOM or credentialed same-origin APIs.

Full reports / dashboards / multi-chart analyses are published as **HTML artifacts** (`artifact_publish`), and the chat only gets the artifact link plus 3–5 key conclusions. Artifacts can be shared as public, login-free links with PV/UV stats and revocation at any time — the server only stores a hash of the token.

Opening an artifact link in a browser lands on the viewer: the top bar can create / copy / revoke public shares and shows the real PV / UV and expiry, and Markdown artifacts render as formatted prose; a public `/s/` link only renders the content and hides the share management bar. Use `?raw=1` for the original bytes (iframes and previews use the same bypass) and `?download=1` to download; HTML artifacts stay sandboxed in both the viewer and the public share page.

### Pin a goal and let it run

Give a session a “keep going until this is true” contract: after every clean turn the model evaluates it, and queues another turn if it is not met. The judge is the model itself, so the more verifiable the condition the better (`go test ./...` green beats “feature complete”). `max_turns` (default 20) and `max_hours` (default 4h) are independent circuit breakers, and you can stop at any time; a rewind clears the goal.

---

## Interface

The screenshots below show the main Personal Agent surfaces. They are rendered from the real UI against an English demo fixture; the interface itself currently ships in Chinese.

<table>
  <tr>
    <td width="50%" align="center">
      <a href="docs/images/readme/en/readme-created-mainagent.png"><img src="docs/images/readme/en/readme-created-mainagent.png" alt="A conversation after creating the main agent"></a><br>
      <sub><b>Create a main agent</b> · pick CLI / provider / model / working directory, then ask for work in the middle column</sub>
    </td>
    <td width="50%" align="center">
      <a href="docs/images/readme/en/readme-pa-a2a.png"><img src="docs/images/readme/en/readme-pa-a2a.png" alt="A2A dispatch and reports in the main agent conversation"></a><br>
      <sub><b>A2A</b> · dispatch cards and worker reports folded by turn</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <a href="docs/images/readme/en/readme-pa-board.png"><img src="docs/images/readme/en/readme-pa-board.png" alt="Board cards grouped by status"></a><br>
      <sub><b>Board</b> · cards by status; open one for details in the right rail</sub>
    </td>
    <td width="50%" align="center">
      <a href="docs/images/readme/en/readme-pa-needs-you.png"><img src="docs/images/readme/en/readme-pa-needs-you.png" alt="The Needs you queue"></a><br>
      <sub><b>Needs you</b> · permission gates, questions, blockers and reviews in one queue</sub>
    </td>
  </tr>
</table>

<p align="center">
  <a href="docs/images/readme/en/readme-created-mainagent-mobile.png"><img src="docs/images/readme/en/readme-created-mainagent-mobile.png" width="300" alt="Conversation on a phone"></a><br>
  <sub>Mobile: single-column chat, bottom tabs for “Needs you / Chat / Board”, and standalone iOS PWAs avoid the status bar safe area</sub>
</p>

<details>
<summary>More screens (dark theme)</summary>

<table>
  <tr>
    <td width="50%" align="center">
      <a href="docs/images/readme/en/readme-ask-banner.png"><img src="docs/images/readme/en/readme-ask-banner.png" alt="Cross-session question banner"></a><br>
      <sub><b>Question alerts</b> · top banner, sidebar pulse and countdown — visible across sessions</sub>
    </td>
    <td width="50%" align="center">
      <a href="docs/images/readme/en/readme-workspace.png"><img src="docs/images/readme/en/readme-workspace.png" alt="Workspace panel with a file tree and preview"></a><br>
      <sub><b>Workspace</b> · file tree, server-side whole-tree search, diffs and preview</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <a href="docs/images/readme/en/readme-stats.png"><img src="docs/images/readme/en/readme-stats.png" alt="Usage stats across five engines"></a><br>
      <sub><b>Stats</b> · five engines merged; tokens by day and by model</sub>
    </td>
    <td width="50%" align="center">
      <a href="docs/images/readme/en/readme-trajectory.png"><img src="docs/images/readme/en/readme-trajectory.png" alt="The trajectory view as a per-turn ledger"></a><br>
      <sub><b>Trajectory</b> · another way to read the same event stream</sub>
    </td>
  </tr>
</table>

</details>

> **Browser PoC (experimental branch)**: the settings page can start a local Chrome; Claude uses `browser_*` tools through MCP, and the Web panel shows the live view and lets you take over. Off by default. Claude / Qoder / Codex / OpenCode are wired; mcode is blocked by its project `.mcp.json`. Boundaries: [docs/browser-poc.md](docs/browser-poc.md) (Chinese).

---

## Quick start

### Install

On Linux / macOS use the install script; an existing older install is migrated to `agentdeck` (the old file is kept as `cc-webui.bak-<version>`):

```bash
curl -fsSL https://raw.githubusercontent.com/yhx5768/AgentDeck/master/scripts/install-agentdeck.sh | bash
```

The script lives in the repo: [scripts/install-agentdeck.sh](scripts/install-agentdeck.sh). The command above always uses the latest master; the config template ([`config.example.yaml`](config.example.yaml)) is fetched from the same raw source as the binary.

The installer probes the local `claude` / `codex` / `opencode` and writes them into `config.yaml`; missing ones keep a placeholder command, so installing them later needs no config change. Engines come from the CLIs — use as many as you have.

You can also download the binary for your platform from [Releases](https://github.com/yhx5768/AgentDeck/releases/latest) and run it after unpacking. The old `cc-webui` name still works; releases ship both `agentdeck-*` and compatibility `cc-webui-*` assets.

### Build from source

```bash
# Build: one binary, frontend already embedded
go build -o agentdeck .

# Config
cp config.example.yaml config.yaml
# Or the trimmed example (Claude Code / Codex only; the CLI supplies the models):
#   cp du_int.config.example.yaml config.yaml

# Run
./agentdeck
# Open http://<host>:8321 and sign in with gateway_token
```

The target machine needs at least one supported CLI, at the path declared in `config.yaml`.

### First run

The first launch opens Personal Agent; when there is no main agent, you get a creation guide: pick CLI, provider, model (optional — the CLI default is fine), working directory and a display name.

To skip the guide and create one at startup, turn on “auto-create main agent on first run” in Settings, or set `main_agent.autocreate: true` in `config.yaml` (off by default).

### CLI flags and environment variables

| Flag / variable | Meaning |
|---|---|
| `-config <path>` | Config file path, default `./config.yaml` |
| `-listen <addr>` | Override the listen address, e.g. `0.0.0.0:8321` |
| `-version` | Print the version and exit |
| `GATEWAY_TOKEN` | Override `gateway_token` from config; generated on first run if unset |
| `CC_WEBUI_LISTEN` / `CC_WEBUI_DATA_DIR` | Override listen address / data directory |

```bash
GATEWAY_TOKEN=xxx ./agentdeck -listen 0.0.0.0:8321
```

---

## Configuration

Three orthogonal layers: `clis[]` (one CLI install) × `providers[]` (one API backend) × `providers[].models[]` (optional models). The effective env is merged as `cli.env → provider.env → model.env`, later layers winning.

```yaml
listen: "0.0.0.0:8321"
gateway_token: "change-me-to-a-long-random-string"
data_dir: "./data"      # session metadata + event streams
default_cwd: "~"        # default working directory for new sessions

clis:
  - name: "official-claude"
    kind: "claude"               # default; Claude Code and compatible CLIs (stream-json protocol)
    path: "claude"
    permission_mode: "default"   # default = Web approval cards; bypassPermissions allows everything
    partial_messages: true       # typewriter token streaming (needs a recent Claude Code)
    args: []
    env: {}

  - name: "opencode"
    kind: "opencode"             # live turns go through opencode serve; credentials live in its own auth.json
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

  - name: "kimi"                 # any Anthropic / OpenAI-compatible endpoint
    env:
      ANTHROPIC_BASE_URL: "http://127.0.0.1:3456"
      ANTHROPIC_AUTH_TOKEN: "..."
    models:
      - name: "kimi-k3"
        input: [text, image]

  - name: "kimi-for-coding"      # an opencode provider name must equal its providerID
    kind: "opencode"
    env: {}                      # credentials come from the opencode login
    models: []                   # empty: the CLI supplies the model list dynamically
```

cli snippets for the other engines:

<details>
<summary>Expand mcode / qoder / codex</summary>

```yaml
clis:
  # A vendor-wrapped claude launcher: models_command makes its own command
  # supply the list; static models in config only describe input modalities.
  - name: "claude-wrapper"
    kind: "claude"
    path: "/path/to/your/claude-wrapper"
    permission_mode: "default"
    models_command: ["models"]
    args: []
    env: {}

  - name: "mcode"
    kind: "mcode"                # MiniMax Code; permission_mode maps to full / smart
    path: "mcode"
    env:
      NODE_OPTIONS: "--max-old-space-size=4096"   # avoid node's default heap OOM on large compaction sessions

  - name: "qoder"
    kind: "qoder"                # Qoder CLI CN (a Claude Code fork)
    path: "qoderclicn"
    permission_mode: "default"
    args: []
    env: {}

  - name: "codex"
    kind: "codex"                # Codex CLI (wrappers speak the same protocol); needs home + model_provider
    path: "codex"
    permission_mode: "default"   # default → workspace-write sandbox; bypassPermissions opens it up
    args: []
    env: {}
```

```yaml
providers:
  - name: "codex"
    kind: "codex"
    env: {}
    models: []                   # empty: comes from the CLI's own model catalog
```

</details>

Full fields: `config.example.yaml` (the trimmed Claude Code / Codex variant is `du_int.config.example.yaml`). `html_render_hint: false` turns off the per-turn report / visualization convention injected into the model.

### Per-CLI proxy

A CLI that needs a proxy can declare `proxy` on its `cli` (or on a `provider` / `model`) instead of changing the system environment:

```yaml
clis:
  - name: "codex"
    kind: "codex"
    path: "codex"
    proxy: "http://127.0.0.1:7890"        # shorthand: http/https/all all use this URL
```

Per-protocol form (equivalent to `export https_proxy=http://127.0.0.1:7890 http_proxy=http://127.0.0.1:7890 all_proxy=socks5://127.0.0.1:7890`):

```yaml
    proxy:
      http: "http://127.0.0.1:7890"
      https: "http://127.0.0.1:7890"
      all: "socks5://127.0.0.1:7890"
      no_proxy: "localhost,127.0.0.1,::1"
```

`proxy` expands into both lowercase and uppercase spellings of `http_proxy`, `https_proxy`, `all_proxy` and `no_proxy` (CLIs and the tools they spawn disagree on case), and reaches every CLI invocation: each turn's process and its children, model-catalog queries, transcript reads and `opencode serve`. Layers still merge `cli → provider → model`; an explicit `env` entry in the same layer wins over `proxy`, and you can also write those variables directly under `env`. Resident Claude processes fix their environment at spawn — restart the resident (toggle off/on) after changing the proxy.

### Engine differences

| `kind` | Typical binary | Notes |
|---|---|---|
| `claude` | `claude` and compatible vendor wrappers | Most complete: resident process, native `SendMessage`, file-checkpoint rewind, fork. |
| `opencode` | `opencode` | Runs through `opencode serve`, with permission and question cards; rewind uses its own revert snapshots; reasoning depth is called a variant. |
| `mcode` | `mcode` | `exec --output-format stream-json`; no approval surface, `--permission full/smart`; no rewind / fork / resident. |
| `qoder` | `qoderclicn` | Same protocol as claude but without `--verbose`; the effort flag is `--reasoning-effort`; tokens are not reported. |
| `codex` | `codex` and compatible wrappers | `exec --json` + rollout replay; a sandbox replaces approvals; images degrade to file attachments. |

### Hot reload

A running process checks `config.yaml` every 3 seconds and hot-reloads on change: additions, removals and edits to clis / providers / models take effect immediately, and open sessions see new models (the backend broadcasts `config_changed`; the frontend refetches and keeps the current selection). On a parse error the old config stays active and the error is logged; it recovers automatically once fixed.

`listen` and `data_dir` are fixed at startup and need a restart; `gateway_token` hot-reloads, but existing client sessions are logged out.

---

## How it works

```mermaid
flowchart LR
  CLI["Five coding CLIs<br/>claude · opencode · mcode · qoder · codex"]
  RUN["AgentDeck Runner<br/>per-turn process / shared serve"]
  EV["Canonical events<br/>SSE replay + live"]
  WEB["Web console<br/>sessions · tool cards · trajectory · workspace"]
  PA["Personal Agent<br/>Needs you · main agent · board"]
  BROWSER["Browser / mobile PWA"]
  A2A["A2A bus<br/>+ agentdeck MCP"]
  CLI --> RUN --> EV --> WEB --> BROWSER
  EV --> PA --> BROWSER
  A2A <--> RUN
  A2A <--> PA
```

| Engine | Live channel | Session id | Replay source |
|---|---|---|---|
| `claude` | one `claude -p --output-format stream-json --verbose [--resume <sid>] [--model <m>]` process per turn; prompt on stdin | uuid | `~/.claude/projects/**/<sid>.jsonl` |
| `opencode` | a shared long-lived `opencode serve`: HTTP to create sessions / send prompts, `/event` SSE for events (**not** `opencode run`) | `ses_…` | `opencode export <sid>` |
| `mcode` | `mcode exec --output-format stream-json [--session <mvs_…>] [--model <p/m>] [--effort <l>]` | `mvs_…` | `~/.minimax/v2/sessions/**/messages.jsonl` |
| `qoder` | `qoderclicn -p --output-format stream-json [--resume <sid>] [--model <m>] [--reasoning-effort <l>]` (no `--verbose`) | uuid | `~/.qoder-cn/projects/**/<sid>.jsonl` |
| `codex` | `codex exec --json [resume <sid>] [-m <m>] [-c model_reasoning_effort=<l>]`, prompt on stdin | thread uuid | `$CODEX_HOME/sessions/**/rollout-*-<sid>.jsonl` |

The five engines all have different event formats, but each adapter converts them into the same canonical events before rendering, so tool cards, the trajectory view and replay/live consistency share one frontend implementation. `qoder` is a Claude Code fork: its event format and transcript layout match `claude` (history under `~/.qoder-cn`), so they share one adapter.

- **Persistence boundary**: AgentDeck itself only writes three event kinds — `user`, `status`, `rewind`; assistant / tool / thinking stream events are not persisted and are re-parsed live from each engine's own transcript on every SSE connection. There is exactly one authoritative copy of history (on the CLI side), so a restart loses nothing and two records can never disagree. Replay sends a tail window; older events are paged in. Main agent sessions are additionally layered hot/cold by the last N rounds (`main_agent.history_rounds`, default 100; display only, nothing is deleted). claude/qoder transcripts are parsed **incrementally by byte offset**: an append-only turn reads only the new bytes, a smaller / rotated / rewritten file falls back to a full parse, and the first open after a restart does a full parse — so a daily refresh no longer rescans hundreds of MB.
- **Continuation**: claude / qoder capture the session id from `system/init` on the first turn and then use `--resume`; opencode gets a `ses_…` at creation and sends the current model / variant in every prompt body; mcode uses `--session`; codex uses `exec resume`.
- **Stop**: claude / qoder / mcode / codex kill the current process group (`Setpgid` at spawn, killing the whole tree); opencode calls the serve `interrupt` endpoint.
- **Turn boundary**: the first four end with the child process or `result` / `turn.completed`; opencode is a shared long-lived process and closes turns on `/event`'s `session.status` (busy → idle), with a timed re-check as a backstop.
- **Rewind**: Claude injects `CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING=true` by default, scans the transcript after each turn for that user message's uuid (the file checkpoint) and writes it back onto the event; ⏪ runs `--rewind-files` first, then backs up and truncates the transcript and event log. opencode uses its own revert snapshots. Rewinding the first message leaves an empty transcript, so the next turn starts a new session.
- **Fork**: claude / qoder copy the current transcript into a new session; codex calls `codex exec fork <thread-id>` (the new rollout's `session_meta.history_base` points back to the source rollout and replay stitches the inherited prefix); the other engines have no fork surface, so the entry is hidden.

### Schedules

Under “Board” in the Personal Agent left rail is “Scheduled”: list, create/edit dialog, enable/disable, run now, delete. When due, the prompt is delivered to the target session (default `mainAgent`) over the A2A bus; the receiver sees a normal purple peer bubble whose sender reads “Scheduled · <name>”.

**Scheduling and storage**: tasks live in `<data_dir>/schedules.json` (atomic writes), and the scheduler runs inside the AgentDeck process (15s tick). It is **not** the system crontab, and not the harness's CronCreate — three independent mechanisms; we never call `crontab` / `launchd` / Task Scheduler, so behaviour is identical on Windows / macOS / Linux. Trigger points missed while the process is down are not caught up; a trigger advances `next_run_at` before delivery, so it cannot run twice.

**Natural-language creation**: the dialog defaults to “natural language”. Type “check the board every day at 9” and press Parse; the built-in rules produce a cron expression, a suggested name and the next run time. Multiple explicit times (e.g. “daily at 9 and 18”) become candidates for you to choose — it never guesses. You can switch to “cron” mode and write it by hand. Parsing is rule-based rather than model-based: the AgentDeck server has no model client of its own (it only drives CLIs), and cron must be exact and reproducible; the rules cover daily / weekdays / weekly / monthly / hourly / every N minutes plus `9:00`, `9am`, `8:30pm` and similar. The result still goes through the same cron validation and next-run calculation. On success the description is **filled into the prompt** (only at parse time; it does not auto-follow while you type; editable, and if cleared the description is used again at run time), and the dialog footer always shows the final prompt that will be sent.

**AI parsing (can read memory / tracking)**: when the description carries context such as “same criteria as last week's report” or “the checks in tracking”, switch to “AI parse”. It starts a hidden one-shot read-only session in the **mainAgent workspace** using the main agent's CLI/provider (it does not occupy the main agent's conversation, and the session and transcript are deleted afterwards); the server pre-reads `work/tracking` and the latest weekly-report summaries, and the agent only outputs `{name,cron,prompt,questions,rationale}` JSON. The existing cron parser still validates the result and computes next-run, and **nothing is saved until you confirm in the dialog**. Default timeout 120s, one parse at a time; a timeout / non-JSON / invalid cron / concurrent request falls back to rule parsing and says why in the UI. `CC_WEBUI_SCHEDULE_AI_TIMEOUT` changes the timeout (e.g. `180s`).

**One-shot tasks**: a task may carry `max_runs` (automatically 1 for one-shot harness imports). After one run it disables itself and clears the next run; pressing “enable” resets the count and reschedules.

**harness (CLI) tasks (multi-workspace)**: the lower half of the page lists `.claude/scheduled_tasks.json` per **workspace** (source=harness; the group header shows the workspace path and task count). Scan sources: `CC_WEBUI_HARNESS_TASKS` (a path list), the process cwd, mainAgent cwd, all session cwds, `~/.claude`, and the source paths of already-imported tasks. An empty file shows an empty state instead of an error; bad JSON only marks that file. “Add a path manually” (only files named `scheduled_tasks.json`) and “remove / restore display” (local only) are supported. “Import to AgentDeck” copies one harness task as a **disabled by default** AgentDeck task and records `source/source_id/source_path`; duplicates are keyed by **(path + id)** (different projects may reuse the same short id). Harness files are never modified or deleted; a harness task can be imported once per path.

### Environment and reasoning effort

Claude Code's `~/.claude/settings.json` `env` section overrides variables inherited from the process, so injecting `ANTHROPIC_BASE_URL` into the process alone does not work. AgentDeck's approach:

1. Merge the session's effective env (cli → provider → model, later wins).
2. If the merged result is non-empty, materialize it as `data/settings/<cli>__<provider>__<model>.json` (0600) and pass it as `--settings <absolute path>` to claude / qoder — command-line settings have the highest precedence. Providers with an empty env (the CLI supplies the endpoint) get no file and no flag; otherwise the command would be pinned to an absolute path under this machine's data directory.
3. Also inject the effective env into the process for the compatibility layers of other CLIs.
4. **Reasoning effort**: `CLAUDE_CODE_EFFORT_LEVEL` overrides `--effort`, so the session's effort is also written into the materialized settings env (the file name carries `__effort-<level>`; different levels never share a file). Codex uses `-c model_reasoning_effort`; opencode uses the model's own variant; qoder uses `--reasoning-effort`; mcode uses `--effort`.
5. opencode / mcode / qoder / codex credentials come from each CLI's login state or `auth.json`; `config.yaml` env does not apply to them. Codex wrappers are the exception: once you pass `-c`, you must also pin `model_provider`, otherwise it falls back to the official endpoint.

### Visualization output convention

Every turn the server injects an output convention into the system prompt: full reports / dashboards should be published as artifacts, with only links and conclusions in the chat; only small charts use an `html` fence; flowcharts / sequence diagrams still use `mermaid`. The injection path differs per engine — claude / qoder / mcode use `--append-system-prompt`, codex uses `-c instructions=<TOML string>`, opencode uses its own `instructions` config (AgentDeck maintains an isolated OpenCode config directory and never touches the user's global rules). `html_render_hint: false` turns it all off.

---

## Full feature list

<details>
<summary>Expand all 27 capabilities</summary>

| Feature | Description |
|---|---|
| Single-binary deployment | `go build` produces one executable with the frontend embedded via `go:embed`; no Node build. |
| Five engines | The cli/provider `kind` selects `claude` (default), `opencode`, `mcode`, `qoder` or `codex`, all managed in one UI. A session is bound to one engine; cli and provider kinds must match when creating / patching / importing. |
| Multiple CLIs / providers / models | Config defines several CLIs and API backends; a session can hot-switch CLI, provider, model, permission mode and reasoning effort (opencode calls it a variant). opencode / mcode / qoder / codex supply model lists dynamically; opencode providers you have logged into are discovered automatically. |
| Personal Agent | Settings → Interface → Personal Agent: main agent avatars + workers on the left, Needs you / main agent conversation / board in the middle, card-first details and a persistent composer on the right. Permission gates / questions / human decisions / reviews become one queue; worker reports and board tool calls fold automatically. |
| Multi-CLI collaboration and A2A | All five engines can be main agent or worker, mixed freely; `POST /api/a2a/send` is engine-neutral and the receiver need not be resident. The agentdeck MCP injects `send_message`, `new_session`, `read_session_messages`, `search_messages` and the board tools into every engine; A2A gets its own role in the conversation and trajectory. |
| Import existing sessions | Scans each engine's own history directory (`~/.claude/projects`, `~/.qoder-cn/projects`, opencode / mcode session stores, codex rollout dirs) and imports a local session into the Web UI to continue. |
| Rewind | Every user message with a file checkpoint can be rewound with ⏪. Claude: the CLI restores files changed by Write/Edit and deletes files created during the turn, truncates the conversation and transcript, and puts the text back in the composer. opencode: its own revert snapshots. Files changed by Bash are outside the checkpoint. Other engines hide the entry. |
| Streaming conversation | SSE push, Markdown, syntax highlighting, collapsible tool calls, token and cost stats, queueing and stop. With `partial_messages`, token-by-token typewriter rendering. The session bar shows turns, steps, total duration and the last turn's tok/s. |
| Permission cards | Non-bypass claude/qoder sessions show an approval card before a tool call: allow once / allow for this session (same tool) / deny (with an optional reason), auto-denied after 55s. Implemented through the `PermissionRequest` hook in `--settings`. opencode's `permission.asked` and `question.asked` map to the same card; mcode and codex have no approval surface. |
| Strong question alerts | Questions have a hard 55s timeout, and the card only exists in the current session. So a question also raises a top-center banner, a pulsing sidebar row and a “Needs answer N” badge in the workspace bar — visible across sessions, and clicking jumps to the card. |
| Multi-agent group chat | A group pulls in several members (any engine), `@member` targets one, `@all` or an empty message runs them in parallel; members are hidden shadow sessions (open one directly to see its own replay), the group has its own transcript and timeline, and approval cards still appear. |
| Resident and cross-session messages | The A2A bus works for all engines; claude can additionally stay resident (a streaming-input process kept alive across turns) and remains compatible with claude's native `SendMessage`. Inbound A2A renders as a purple peer bubble. |
| Auto-continue goals | Give a session a completion condition; after each clean turn the model self-evaluates and queues another turn until it is met or a turn/time circuit breaker trips. Stop or clear at any time; a rewind clears the goal. |
| Scheduled tasks | “Scheduled” in the Personal Agent left rail: create from one sentence of natural language (rule parsing, or AI parsing that can read memory/tracking) or a cron expression; at the due time the prompt is delivered as an A2A message to the target session. Supports enable/disable, run now, edit, delete, one-shot tasks, and read-only listing / one-click import of Claude Code harness tasks (`.claude/scheduled_tasks.json`) per workspace (multi-directory scan, keyed by path + id). The scheduler is a Go implementation inside the AgentDeck process and **does not depend on the system crontab**; it works on Windows / macOS / Linux. |
| Tool call visualization | Bash terminal view, Read/Write/Edit diffs, TodoWrite checklists, collapsed thinking blocks, collapsed subagent cards. |
| HTML / Mermaid visualization | An `html` fence renders into a sandboxed iframe on click; a `mermaid` fence renders into a diagram and follows the theme. The iframe gets no `allow-same-origin`; pages are fully self-contained. Full reports are published as artifacts, with only links and conclusions in the chat. |
| Session fork | claude / qoder can copy the current transcript into a new session; codex uses the official `codex exec fork`; branches from the same context without touching the original. |
| Trajectory view | The “Trajectory” tab projects the same event stream into a per-turn ledger: fold/expand turns, filter by role, keyword search, and summary / preview / raw detail for each record. |
| History search (main agent) | Long conversations load only the last N rounds by default (`main_agent.history_rounds`, default 100); older events page in from the archive via “load more”. A local SQLite FTS5 index (BM25, no model / embedding dependency) searches user / assistant / peer text plus tool names and command summaries, filterable by role and time range, with snippets / turn numbers and jump-to-position. The index can be deleted and rebuilt at any time, and the main agent can query it through the `search_session_history` MCP tool. |
| Usage stats | Five engines merged (the page shows each engine's session count): 8 tiles plus a GitHub-style heatmap, with tokens by day and by model. Incremental cache — the first full scan is slow, later loads are instant. qoder's `usage` does not report tokens (billing is in credits), so its token tiles are meaningless; message counts / tool counts / active days are still accurate. |
| Local file and image preview | Clicking a local file link in a message (e.g. `/path/to/file.md:12`) opens the workspace panel on the right and jumps to that line (outside the workspace it falls back to the old preview overlay). `![](/abs/path.png)` in a reply is proxied through `/api/image`, also restricted to the session workspace. |
| Workspace panel | One unified panel on the right, with tabs. The empty state is a start page (workspace files / new terminal / browser); `+` in the header returns to the same start page, and picking a card replaces it with that tab. The file-tree entry itself can be closed, and leaving only it returns to the start page; the chat header keeps only Search and Workspace. File tree + preview (Markdown, highlighted code, images, breadcrumbs, “show changes / view source / reload / open with the default app”), terminal (one PTY per tab, running in the session workspace; reconnects to the same shell and output after a refresh or session switch) and a live browser view. The file tree is lazy, filterable and has a changed-only view; tabs can be opened, switched and closed, remembered per session. Every file path is strictly limited to the current session's workspace. |
| Global notes | A checklist unrelated to any one session, stored server-side in `data/notes.json`; survives device changes and restarts. |
| Turn notifications | A system notification and a sound when a turn finishes (or errors), clickable to jump to the session. Each can be toggled in Settings; the preference follows the browser. |
| TUI ↔ Web | Every session keeps its session id; “resume” copies a command to continue in the TUI with all the state created in the Web UI. |
| Mobile-first PWA | Drawer navigation, bottom action sheet, responsive layout, light/dark themes; standalone iOS PWAs avoid the status bar safe area. |
| Security gateway | A single `gateway_token`; file, image and workspace endpoints are strictly limited to session workspaces. |

</details>

---

## API overview

<details>
<summary>Expand the endpoint list</summary>

| Method | Path | Description |
|---|---|---|
| POST | `/api/login` / `/api/logout` | `{token}` sign in / out |
| GET | `/api/me` | Current login info |
| GET | `/api/clis` / `/api/providers` / `/api/profiles` / `/api/config` | Dropdowns and runtime config (env values are never sent) |
| GET / POST | `/api/sessions` | Session list (status, pending questions, resume command) / create |
| GET | `/api/needs-you` | Personal Agent “Needs you” queue (permissions / questions / human decisions / reviews and counts) |
| GET | `/api/agent-board` / `/api/agent-board/events` | Board snapshot / change SSE |
| POST | `/api/agent-board/tasks/{id}/events` | Append to a board task timeline |
| POST | `/api/a2a/send` | Engine-neutral cross-session message `{from,to,message,send_id?}` |
| GET / PATCH / DELETE | `/api/sessions/{id}` | Details / rename, change profile, model, effort, permission, resident, address / delete |
| POST | `/api/sessions/{id}/messages` | Send a message `{text, images, files}` |
| POST | `/api/sessions/{id}/uploads?name=` | Upload an attachment (referenced from the message text; same-name files are not overwritten) |
| POST | `/api/sessions/{id}/stop` | Interrupt the current turn |
| PUT / DELETE | `/api/sessions/{id}/goal` | Set / clear the auto-continue goal |
| GET / POST | `/api/schedules` | List / create scheduled tasks |
| PUT / DELETE | `/api/schedules/{id}` | Edit / delete a scheduled task |
| POST | `/api/schedules/{id}/enable` | Enable / disable `{enabled}` (re-enabling a one-shot resets its count) |
| POST | `/api/schedules/{id}/run` | Run once now (does not move the cron schedule) |
| POST | `/api/schedules/preview` | Validate cron and return the next run time `{cron}` |
| POST | `/api/schedules/parse` | Natural language → cron candidates `{text}` (rule parsing) |
| POST | `/api/schedules/parse-ai` | Natural language → AI suggestion `{text}` (one-shot read-only agent, falls back to rules) |
| POST | `/api/sessions/{id}/fork` | Fork a session (claude / qoder / codex) |
| POST | `/api/sessions/{id}/rewind` | Rewind to a user message `{checkpoint}` (claude / opencode) |
| POST | `/api/sessions/{id}/permissions/request` | Approval helper reports a tool call (blocks until a decision) |
| POST | `/api/sessions/{id}/permissions/{pid}` | Decide `{behavior: allow\|allow_tool_session\|deny, message?}` |
| GET | `/api/sessions/{id}/permissions/pending` | Pending approvals (reconnect backfill) |
| GET | `/api/sessions/{id}/events` | SSE: history replay + live events |
| GET | `/api/sessions/{id}/history?before=&limit=` | Page older events (“load more” / search jump) |
| GET | `/api/history-search?q=&session=&role=&since=&until=&limit=&wait=` | Local full-text search (SQLite FTS5 + BM25; returns snippet/time/role/round) |
| GET | `/api/history-index/status` | Index size, document count, per-session fingerprints and query latency |
| GET / POST | `/api/groups` | List groups / create `{name, cwd, members[]}` |
| GET / DELETE | `/api/groups/{id}` | Group details + transcript / dissolve a group |
| PATCH | `/api/groups/{id}/members/{memberId}` | Update one member profile (next turn) |
| POST | `/api/groups/{id}/messages` | Group message (`@member` / `@all`; 409 when busy) |
| POST | `/api/groups/{id}/stop` | Stop this turn (all members) |
| GET | `/api/groups/{id}/events` | SSE: group replay + live events |
| GET | `/api/claude-sessions(+preview)?cwd=` | Scan local `~/.claude/projects` |
| GET | `/api/qoder-sessions(+preview)?cwd=` | Scan local `~/.qoder-cn/projects` |
| GET | `/api/opencode-sessions(+preview)?cli=&cwd=` | Scan opencode sessions (empty cwd = cross-project enumeration) |
| GET | `/api/mcode-sessions(+preview)?cli=&cwd=` | Scan mcode sessions |
| GET | `/api/codex-sessions(+preview)?cli=&cwd=` | Scan codex rollout directories |
| GET | `/api/opencode-models?cli=&provider=` | opencode models + input modalities (10 min cache, background refresh) |
| GET | `/api/opencode-model-variants?cli=&provider=` | Available variants per opencode model (shares one CLI call with the previous endpoint) |
| GET | `/api/mcode-models?fresh=` | mcode models + reasoning effort + input modalities |
| GET | `/api/qoder-models?cli=&provider=` | qoder models + reasoning effort (10 min cache) |
| GET | `/api/codex-models?cli=&provider=` | codex models + reasoning effort + input modalities (10 min cache) |
| POST | `/api/sessions/import` | Import an existing session (the cli kind decides which engine history is read) |
| GET | `/api/stats?fresh=1` | Five-engine usage stats (incremental by default) |
| GET / PUT | `/api/notes` | Global notes (the frontend overwrites the full document) |
| GET | `/api/files?path=` | Read a local file (inside a session workspace) |
| GET | `/api/image?path=` | Read a local image (inside a session workspace) |
| GET | `/api/sessions/{id}/workspace/tree?path=` | Workspace panel: list one directory (`path` relative to the session cwd) |
| GET | `/api/sessions/{id}/workspace/file?path=` | Workspace panel: read one file |
| GET | `/api/sessions/{id}/workspace/status` | Workspace panel: git change list (tree badges) |
| GET | `/api/sessions/{id}/workspace/diff?path=` | Workspace panel: git diff for one file (untracked files returned as additions) |
| POST | `/api/sessions/{id}/workspace/open` | Workspace panel: open a file with the default app `{path}` |
| POST | `/api/sessions/{id}/terminal` | Workspace terminal: start a shell in the session workspace, returns `{id,title,shell,cwd}` |
| GET | `/api/sessions/{id}/terminals` | Workspace terminal: list live terminals for this session (reconnect after refresh) |
| GET | `/api/sessions/{id}/terminal/{tid}/stream` | Workspace terminal: SSE output (ring-buffer replay + increments, `exit` on exit) |
| POST | `/api/sessions/{id}/terminal/{tid}/input` | Workspace terminal: keyboard input `{data}` |
| POST | `/api/sessions/{id}/terminal/{tid}/resize` | Workspace terminal: window size `{cols,rows}` |
| DELETE | `/api/sessions/{id}/terminal/{tid}` | Workspace terminal: kill the shell and its children |

</details>

---

## Security boundaries

- **Auth**: every API and SSE endpoint requires `gateway_token`, via `Authorization: Bearer <token>` or the `?token=` query parameter; comparisons are constant-time.
- **Files and images**: `/api/files` only reads files **inside any session workspace (cwd)**, resolves real paths with `EvalSymlinks` to block symlink and `..` escapes, is read-only, caps at 2 MiB and rejects binaries. `/api/image` is its twin, additionally requiring an image extension (no svg), ≤10 MiB, and `nosniff`.
- **Workspace panel**: stricter than `/api/files` — anchored on the **current session** cwd, relative paths only; `..` segments, absolute paths and symlink escapes are rejected. `open` is the only endpoint with a side effect, and only a user-clicked button calls it.
- **Workspace terminal**: every `/api/sessions/{id}/terminal*` endpoint sits behind `gateway_token`, and a terminal can only touch **this session's** PTY (the terminal id is bound to the session id; cross-session access is always 404). The shell runs with the server process user's permissions in the session workspace, with **no extra sandbox** — the same trust level as the Agent's own Bash tool. **Do not expose the port directly to the public internet**; the terminal tab is for the operator, not for external visitors.
- **Uploaded images**: `/api/sessions/{id}/uploads/{name}` serves only **this session's** upload directory; the name has separators stripped, `EvalSymlinks` must stay inside the directory, and the same image whitelist and 10 MiB cap apply.
- **HTML sandbox**: rendered iframes get no `allow-same-origin`; pages cannot touch the host DOM, localStorage or credentialed same-origin APIs.
- **Credentials**: `data/settings/*.json` contains endpoint credentials, mode 0600; env values are never sent to the frontend; public artifact shares only store a token hash.
- **Warning**: make `gateway_token` a strong random string, do not expose the port directly to the public internet, and prefer a reverse proxy or VPN.

---

## Deploying elsewhere

```bash
# Cross-compile (e.g. macOS → Linux)
GOOS=linux GOARCH=amd64 go build -o agentdeck .

# Copy the binary + a config.yaml; there are no runtime dependencies
scp agentdeck config.yaml user@remote:~/
ssh user@remote 'GATEWAY_TOKEN=xxx ./agentdeck'
```

---

## FAQ

<details>
<summary>Which CLIs do I need first?</summary>

At least one supported CLI (claude / opencode / mcode / qoder / codex). AgentDeck is a control layer for these CLIs — it does not replace them and needs no extra runtime. Install as many engines as you want; anything not declared in `config.yaml` will not appear in the dropdowns.

</details>

<details>
<summary>Can I use it over the public internet or mobile data?</summary>

Yes, but go through a reverse proxy or VPN. Auth is a single `gateway_token` with no account system; exposing the port directly to the public internet hands over the machine's files and CLI permissions. The mobile side is fine: a PWA added to the home screen opens in its own window and avoids the status bar safe area.

</details>

<details>
<summary>Will it fight with the TUI in my terminal?</summary>

They share the same sessions and transcripts: a turn run in the Web UI is visible after `--resume` in the TUI, and vice versa. But do not send messages to the **same session** from both at once — two turns writing one transcript will scramble the history. Use different sessions for parallel work.

</details>

<details>
<summary>Must the main agent and workers use the same engine?</summary>

No. A2A is engine-neutral: addresses and delivery go through `/api/a2a/send`, the receiver need not be resident, and claude's `SendMessage` is not required. Engine-only capabilities: resident process and native peer messages are claude-only; file-checkpoint rewind is claude / opencode; fork is claude / qoder / codex.

</details>

<details>
<summary>Why does qoder report 0 tokens?</summary>

Every field of qoder's `usage` is 0; billing is in `credits` / `billable` (`billable:false` means a free model). Its message count, tool count and active days are accurate, but token tiles are meaningless for it. Billing by quota would need a separate dimension.

</details>

<details>
<summary>Why is the model list empty?</summary>

Non-Claude engines ask the CLI live, and `models: []` in config is **correct**. An empty dropdown usually means the CLI is not logged in, the binary path is wrong, or the provider has no available models — run the corresponding command in a terminal (`opencode models`, `qoderclicn --list-models`, …) to diagnose.

</details>

---

## Docs

- Usage and development conventions: [AGENTS.md](AGENTS.md) (Chinese)
- Main agent dispatch and worker reporting: [docs/main-agent-best-practices.md](docs/main-agent-best-practices.md) (Chinese)
- Personal Agent “Needs you” queue: [docs/needs-you-rd.md](docs/needs-you-rd.md) (Chinese)
- A2A bus and agentdeck MCP: [a2a-rd.md](a2a-rd.md) (Chinese)
- Resident and peer messaging: [peer-rd.md](peer-rd.md) (Chinese)
- Rewind design and implementation: [rewind-rd.md](rewind-rd.md) (Chinese)
- Browser PoC: [docs/browser-poc.md](docs/browser-poc.md) (Chinese)
- Changelog: [CHANGELOG.md](CHANGELOG.md), [Releases](https://github.com/yhx5768/AgentDeck/releases)

---

## Project structure

<details>
<summary>Expand the directory guide</summary>

```
main.go                  # entry point + go:embed
internal/config/         # config loading + hot reload
internal/store/          # session metadata, event log, goals, notes persistence
internal/runner/         # CLI process management: queue, stream parsing, broadcast, stop, resident, goals
internal/server/         # HTTP routes, auth, SSE, groups, stats, file/image, board
internal/claudehist/     # ~/.claude and ~/.qoder-cn project scan, import conversion, stats
internal/opencodehist/   # opencode adapter: event conversion, export replay, model variants, stats
internal/opencodeapi/    # opencode serve client: HTTP + SSE, permission/question replies, revert
internal/opencodev2/     # OpenCode 2 read layer and live client
internal/opencodever/    # opencode major-version detection (v1 / v2 dispatch)
internal/mcodehist/      # mcode adapter: stream-json conversion, transcript replay, model catalog, stats
internal/codexhist/      # codex adapter: exec --json conversion, rollout replay, model catalog, stats
internal/browser/        # Browser PoC: local Chrome lifecycle, CDP actions, MCP tool surface
internal/statsagg/       # shared stats aggregation core for five engines
internal/a2a/            # engine-neutral cross-session messages: envelope, agentdeck MCP tools, A2A delivery
internal/boarddb/        # SQLite board: tasks, timeline, artifacts, worker bindings, public shares
scripts/                 # one-line installer (the README curl | bash target), frontend jsdom tests
docs/needs-you-rd.md     # Personal Agent "Needs you" queue design
web/                     # build-free frontend (vanilla JS + vendored marked/DOMPurify/highlight.js/mermaid)
web/agent*.js            # Personal Agent: queue, aside, folding, answer paths
```

</details>

---

## Feedback and contributing

Issues and pull requests are welcome. Before changing code, read [AGENTS.md](AGENTS.md) — it records the protocol differences between engines, the traps that are easy to fall into again, and how to run the tests (the document is in Chinese):

```bash
go test ./... && go vet ./...
./scripts/frontend-tests/run.sh
```

---

*AgentDeck is a community-driven, multi-engine web control layer for AI coding CLIs. It is not an official Anthropic product.*
