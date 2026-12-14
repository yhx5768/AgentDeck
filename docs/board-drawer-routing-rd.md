# 看板抽屉消息的路由方式研究（2026-12-14）

> 相关实现：§15 看板（`web/app.js` 抽屉 composer / `internal/server/boardreply.go` / `internal/runner/boardreply.go`）、
> §16 主 Agent 协调运行时、`a2a-rd.md`（A2A 总线）。
> 本文是研究结论。**显式「直接问 worker」通道已按混合方案第一阶段落地（2026-12-14）**：
> 抽屉与 Personal Agent 右栏的「发往」两段式切换（主 Agent / 直接问 worker）+ `POST /api/agent-board/tasks/{id}/messages` + `worker 回复` 回写；
> 自动分类、无显式选择的直投、主 Agent 抄送均未实现（见 §5 / §7）。

## TL;DR

- **现状（B：一律进主 Agent 对话）不是多余的转发层**：主 Agent 在 78% 的转发里改写了用户原话，补全任务上下文、当前进度、派工要求；它还承担结单/验收、状态流转、改派、新建 worker 等**只有主 Agent 能做**的看板操作。
- 历史 370 条抽屉消息（146 张卡，2026-11-03 → 12-14）的实际走向：
  **51% 转给绑定 worker、39% 主 Agent 自己处理、5% 改派到其他会话、4% 新建 worker、0.8% 无输出**。
- **直接投给绑定 worker（A）会误路由近一半场景**：结单/验收（53 条里 43 条由主 Agent 消化）、待人工决策、改派、开新单、无 worker/worker 已删。A 还会绕开主 Agent 的上下文与改写能力，并需要额外解决回写、附件、worker 离线等工程问题。
- **建议：保留 B 为默认，增加「直接问 worker」的显式通道（混合方案）**。第一阶段只做显式选择 + 失败回退，不做自动分类；`待人工` 卡、结单/验收/改派/建卡类消息仍走主 Agent。

## 1. 现状机制（代码事实）

1. 抽屉 composer（`boardSendToMain`）把 `boardTaskContext(task)` + 用户正文拼成一条消息，`POST /api/sessions/{mainAgent}/messages`，并带结构化 `board_task_id`。
2. 服务端只允许**主 Agent 会话**携带 `board_task_id`（`boardTaskForMessage`），校验卡存在后把 `BoardTaskID` 写进 runner.Message；`runner.Enqueue` 把它持久化到 user 事件（`data.board_task_id`）。
3. 主 Agent 是一个常驻 claude 会话；抽屉消息就是它的一个普通用户回合。主 Agent 通过 agentdeck MCP 的 `send_message` 转给 worker，或用 `board_comment` / `board_update` / `board_create` / `new_session` 做协调。
4. 回合干净结束后，`internal/runner/boardreply.go` 捕获最终 assistant 文本，`internal/server/boardreply.go` 以 `kind=主 Agent 回复`、`source=turn` 自动写回卡时间线（幂等键 `turn-reply:<turn_id>`）。默认提示词第 9 条要求主 Agent 不要重复 `board_comment` 同一段回复。
5. 抽屉附件上传到**主 Agent 会话**的 `data/uploads/<sid>/`，worker 会话的消息校验不接受这个目录（`handlePostMessage` 要求文件路径在该会话 uploads 下）。
6. 看板工具（`board_*`）只对 `main_agent` 会话暴露；worker 没有改卡能力。worker 的注入规则要求它完成任务/卡住时 `send_message` 回报主 Agent。
7. A2A 直投技术上可行：`deliverA2A` → `resolveAddress` 支持会话 id / 地址名 → `runner.Enqueue`；目标会话不在线也可排队一轮（引擎中立）。

## 2. 研究方法与口径

- 数据源：当前主 Agent 会话 transcript（cc-webui session `a2e0bbba…` → claude session `d4c1d982…`，cwd `/home/soar/Projects/reading`），2026-11-03 起至 2026-12-14。同一份数据也经 AgentDeck 的 `search_session_history` / `read_session_messages` 交叉验证（FTS 命中上限 100 条，只能验证样本一致性，总计数以 transcript 扫描为准）。
- 提取：`type=user`、非 `isMeta`、正文以 `【来自看板任务抽屉】` / `【来自 worker 卡片详情】` 开头的记录，共 **370 条**（364 抽屉 + 6 worker 卡片详情），覆盖 **146 张卡**。
- 回合窗口：从该用户记录到下一条真实用户/peer 记录；窗口内收集 assistant 的 `tool_use`（`send_message` / `SendMessage` / `new_session` / `board_*` / 相关 Bash）和最终文本。
- 分类：
  - `转发给绑定 worker`：`send_message` 的收件人命中卡上的 worker 名或会话 id；
  - `转发给其他会话`：只发给了别的会话（没命中卡上 worker）；
  - `派新 worker`：窗口内调用 `new_session`（通常同时 `board_create` + `board_update`）；
  - `主 Agent 自己处理`：没有转发，有工具动作或最终文本（接受结单、回答问题、改项目/状态等）；
  - `无输出`：窗口内没有任何 assistant 产出（实际多为中断/边界伪影）。
- 意图关键词是启发式（结单、询问、指令、其他），只用于看趋势，不当精确标签。
- 局限：只有一个主 Agent 会话的历史；worker 在线状态无法回溯，用当前 store 的会话存在性近似；`send_message` 后的实际执行结果不在本分析范围内。

## 3. 统计结果

### 3.1 走向分布

| 走向 | 条数 | 占比 |
|---|---:|---:|
| 转发给绑定 worker | 189 | 51.1% |
| 主 Agent 自己处理 | 143 | 38.6% |
| 转发给其他会话（改派） | 19 | 5.1% |
| 派新 worker | 16 | 4.3% |
| 无输出（中断/边界伪影） | 3 | 0.8% |

- 362/370（97.8%）的消息来自**有 worker 的卡**；真正无 worker 的只有 8 条（其中 2 条卡上 worker 就是「主Agent」本身）。
- 平均每卡 **2.5 条**消息，最多的卡收到 **31 条**（`20261208-evolution-15.88-94classify`）；15 条与同卡上一条间隔 ≤120 秒（连续追问/补充）。

### 3.2 卡片状态与意图

| 状态 | 条数 | 主 Agent 自处理 | 转发绑定 worker |
|---|---:|---:|---:|
| 待验收 | 247 | 82 (33%) | 136 (55%) |
| 待人工 | 66 | 35 (53%) | 27 (41%) |
| 进行中 | 52 | 23 (44%) | 25 (48%) |
| 已完成 | 5 | 3 | 1 |

| 意图（启发式） | 条数 | 主 Agent 自处理 | 转发绑定 worker |
|---|---:|---:|---:|
| 询问/进度 | 114 | 37 | 61 |
| 指令/决策 | 103 | 30 | 62 |
| 其他 | 100 | 33 | 60 |
| 结单/验收 | 53 | **43 (81%)** | 6 |

### 3.3 关键结论

1. **主 Agent 是路由器，不是复读机。** 189 条转发里，只有 41 条（22%）的 `send_message` 正文包含用户原话；其余 148 条（78%）被改写成结构化派工：任务号、worker 会话 id、当前状态、用户原话引用、具体动作清单。典型：
   - 用户「我们如果要做优化, 怎么做验证」→ 派工：「基于现有 239 任务/阶段数据，写一份验证方案…」
   - 用户「这么快就100%了？应该有几百个子仓库吧?」→ 派工·复核：「用户质疑…进度页显示 31…请核实分母和扫描范围」
   - 用户「合回master」→ 派工·合并：「请在 `/home/soar/Projects/cc-webui` 本地把 `f…` 合回…」
   直接投递原始正文会丢掉这层上下文与动作拆解。
2. **结单/验收几乎全是主 Agent 的活。** 53 条结单类消息里 43 条主 Agent 自处理（另有 6 条转 worker 做收尾核对）；这些动作包含 `board_update` 状态、iCafe 同步、项目迁移、关联卡归拢——worker 没有看板工具，A 方案要么把这些权限下放（违背 §15 的设计），要么把抽屉消息拆成「一部分给 worker、一部分给主 Agent」，复杂度高于收益。
3. **改派与新建 worker 是真实需求。** 19 条被主 Agent 转给了**不是卡上绑定 worker**的会话（如把 case 快照类的追问转给「AIQA-server-case数据」、把设计沉淀转给「进化设计补章」；3 条卡上绑定的还是「风险识别-后端上线」但实际转给「AgentDeck-卡片自动化」）。16 条由主 Agent 新建 worker 并 `board_create` 新卡（「再开个单子」「用 minimax m4 重新设计」）。A 的「绑定 worker 直投」在这 35 条（9.5%）上从定义上就不成立。
4. **待人工卡更需要主 Agent。** 66 条待人工消息里 53% 主 Agent 自处理（拍板、解释、状态流转），41% 转 worker 执行；A 会把拍板类消息发给一个不能改卡、也不掌握全局面貌的 worker。
5. **无 worker 场景很少但不为零。** 8 条；其中 2 条主 Agent 主动改派给其他会话，6 条自己处理。A 必须为这 8 条准备回退。
6. **worker 会死。** 370 条里 8 条卡上的 worker 会话 id 在当前 store 已找不到（被删/归档），历史时点可能更多；A 必须把「worker 不在线/已删除」当常规分支而不是异常。
7. **批量与节奏。** 同一张卡连发 31 条、15 次 ≤2 分钟的连续追问。主 Agent 串行处理天然合并上下文；直投 worker 会把每条都排成一个独立回合（向一个可能正忙的 worker 反复排队），需要额外的合并/去重策略。

## 4. 方案 A / B 对比

### A) 抽屉消息直接投给卡片绑定的 worker（主 Agent 只记录/旁路）

优点：
- 少一跳：省掉主 Agent 的转发回合，延迟与 token 成本下降；worker 拿到的是用户原话，不存在转述失真。
- 主 Agent 忙时（长回合、多卡协调）不阻塞 worker 的追问。
- worker 本来就是执行者，指令直达符合直觉。

缺点/风险：
- **上下文缺失**：worker 只看得到自己的会话；用户消息常引用主 Agent 的跨卡结论、历史决策、其他 worker 的进展（样本里大量「这个图里怎么还在用…」「转 X 卡继续跟进」「从定时巡检里刨掉」）。直投会让 worker 答非所问或重复劳动。
- **不能改卡**：worker 没有 `board_*` 工具，结单/验收/改项目/建新卡/改派都做不了；抽屉当前「已回复」判定只认 `主 Agent 回复`，worker 回复需要新 kind + UI 改造。
- **绑定可能过期**：9.5% 的实际走向是改派或新建 worker；卡上的 `worker/session` 不是权威路由目标。
- **worker 不在线/已删除**：`resolveAddress` 找不到就 404；需要常规回退，回退时还要避免重复投递（幂等）。
- **附件走不通**：抽屉附件落在主 Agent 的 uploads 目录，worker 会话的 `handlePostMessage` 路径校验会拒绝；需要服务端搬运/复制或放开边界（后者不能随便做，§安全边界）。
- **回报噪声**：worker 的注入规则要求完成任务后 `send_message` 回报主 Agent——直投后主 Agent 仍会被唤醒一次，省不掉整条链路。
- **回合绑定/回写**：`board_task_id` 目前只允许主 Agent 会话携带；要让 worker 回合自动回写，需要内部投递路径设置 `BoardTaskID`（`deliverA2A` 不经过 `boardTaskForMessage`，技术可行）并区分回复 kind（`onBoardTurnFinal` 目前硬编码 `主 Agent 回复`）。
- **多消息合并**：同卡 31 条消息会变成 31 个 worker 回合；主 Agent 当前的串行回合天然做了节流与合并。

### B) 仍走主 Agent 对话（现状）

优点：
- 主 Agent 掌握全局：看板、所有 worker、用户历史、角色提示；能判断「这该转给谁 / 该不该结单 / 是否要新建卡」。
- 派工消息被改写成高质量任务简报（含任务号、会话 id、当前状态、动作清单），这是实际效果的一部分。
- 结单/验收/状态/改派/建卡/无 worker 全部有着落；worker 挂了也有人兜底。
- 自动回写、已回复判定、附件、幂等、`send_message{task_id}` 记账全部现成。
- 不需要改 worker 权限边界。

缺点：
- 多一跳：每条抽屉消息都消耗一次主 Agent 回合（含长上下文），延迟与成本高；主 Agent 忙时抽屉消息会排队（前端还会 hold 到轮次结束）。
- 主 Agent 可能把消息「吞」进自己的回合或与并行 peer 回合交错（最近 `a6bc1d2` 才修了看板回复串卡）。
- 用户想直接指挥某个 worker 时，意图要经过一次自然语言转述。

## 5. 推荐：混合方案（B 为默认，显式直投为补充）

**第一阶段（低风险、可观测）——已实现**

- 入口做成输入框上方的两段式切换「发往 [主 Agent | <worker>]」：一张卡只绑定一个 worker，收件人本质是二选一，两个选项常驻可见、单击直达（比"点开菜单再选"少一步，也比勾选框多显示收件人是谁）；不与测试用的「模拟忙碌」开关挤在提示行；选中按卡保持，连续追问不用每条重选。
- 抽屉 composer 在有可用 worker 时显示收件人切换：
  - `主 Agent`——默认，现状行为；
  - `直接问 worker: <名字>`——单击直达（worker 不可用时置灰 + title 原因）。
- 直投路径建议新增服务端入口（复用 A2A 内核，不要在客户端拼两次请求）：
  - `POST /api/agent-board/tasks/{id}/messages`（已实现，`internal/server/agentboard_message.go`）；
  - 服务端解析卡 → 优先 `task.session`（会话 id 直投，`resolveAddress` 已支持），其次 `task.worker` 地址；排除主 Agent、归档、无 cwd 的会话；
  - 投递时给 `runner.Message` 带上 `BoardTaskID`、`Source:"board"`、`From:"看板任务抽屉"`，正文用 `boardTaskContext()` 同款上下文块（前端拼，与服务端同口径），**不**注入 `board_task_id` 到普通 HTTP 路径；
  - 卡时间线由服务端原子追加 `用户消息`（source=drawer）+ `路由事件`（抽屉 → worker），不依赖客户端第二步（当前客户端 `boardAppendUserEvent` 在发送失败时会漏记）；
  - worker 回合干净结束后由现有 `onBoardTurnFinal` 自动回写，kind 为 **`worker 回复`**（`TurnFinal.Source=="board"`；data 带 `sender:"worker"`），前端「已回复」判定与时间线高亮同时认 `主 Agent 回复` / `worker 回复`；
  - 投递失败/会话不存在/已归档/无 cwd → 返回 409，前端把收件人复位为主 Agent 并立即回退到当前主 Agent 路径，状态行明示「worker 直投失败，已转交主 Agent（原因）」；
  - 附件：图片按 worker 会话重新落盘，文件从发送方（主 Agent）uploads 校验前缀后复制到 worker uploads；时间线链接指向 worker 的 uploads 接口。
- 主 Agent 感知（已实现）：直投成功与 worker 回复写回时，各向所有活跃主 Agent 注入一条 `from=runtime` 的 A2A 系统回执（复用 worker 异常通知 / needs-you 回执的 `deliverA2A` 路径，渲染为 peer 气泡）：含卡片标题、task_id、worker、摘要（200 字）、时间、卡片深链，并注明「系统回执，无需回复」。深链用 `artifactBaseURL` 铸成**绝对 URL**（public_base_url → trusted_origins → 请求 host → listen）：`md()` 会把站点相对 href（`/?view=...`）当本地文件交给文件预览，点开不是看板。**历史回执不回写**，所以前端 `parseFileLink` 同时兜底：path 为空（`/?…`/`/#…`）或指向 index/login 的站内深链不转成 file-link；看板深链（同源 + `/` 或 `/index.html` + `view=board` + `task`）由 `md()` 标记 `data-board-task`，点击委托在**当前页**开右侧卡片（PA → `agentOpenCard`，普通模式 → 看板 tab + 抽屉），不整页跳转；卡片不存在/归档只 toast。回执只在 worker 写回事件 `created` 时发一次，重复 TurnFinal 回调不会重复注入；SSE 重绘不经过服务端；失败/回退路径不注入（主 Agent 本来就会收到那条消息）。代价是每个直投往返会给主 Agent 排两条轻量回合，用「无需回复」抑制其展开行动。
- 已实现的默认保持 B 场景（明确规则，不做模型分类）：卡上没有存活 worker 时菜单里的直投项置灰并写原因；`待人工` 卡、结单/验收/改派/新建卡等仍可按用户选择走主 Agent（当前 UI 未做意图拦截，靠用户显式选择）。
- Personal Agent 右栏留言框提供同款两段式切换；由于右栏可能没有「打开中的会话」，直投用主 Agent 会话 id 作为 `source_session`。

**第二阶段（可选，自动化）**

- 只在「明确指令/追问 + worker 在线 + 主 Agent 当前忙」时自动直投，其余仍走主 Agent；自动直投仍抄送卡时间线，并保留一键「转给主 Agent」。
- 不建议做全量自动分类：本数据的意图与归属交叉严重（指令类 41% 由主 Agent 自处理），错分的代价（worker 乱动、卡状态不一致）高于省下的一跳。

## 6. 若落地 A/混合，需要的代码改动点

| 层 | 改动 |
|---|---|
| `internal/server` | 新增 `POST /api/agent-board/tasks/{id}/messages`（已实现 `agentboard_message.go`）；解析目标会话；投递带 `BoardTaskID` + `Source:"board"`；卡时间线原子记账；附件从发送方 uploads 复制到 worker uploads（已实现） |
| `internal/server/boardreply.go` | 回复 kind 区分 worker/主 Agent（已实现：`TurnFinal.Source=="board"` → `worker 回复`）；幂等键沿用 turn 绑定（`a6bc1d2`） |
| `internal/runner` | `Message.BoardTaskID` 已有；`TurnFinal` 增加 `Source` 透传（已实现） |
| `web/app.js` / `web/agent-aside.js` | 抽屉 + PA 右栏的「发往」两段式切换（可用性/置灰/换卡复位）、直投状态行与失败回退、`boardReplyKind` 同时认两种回复（已实现） |
| `internal/server/mainagent.go` | 默认提示补一条路由约定（直投消息也会在卡时间线留痕；不要重复派工）——**未实现**，第一阶段靠卡时间线 + SSE 旁路感知 |
| 测试 | `agentboard_message_test.go`（目标解析/409/附件/回写 kind）、`board_direct_worker.test.js`、`needs_aside.test.js`（收件人切换/直投/回退）、`board_reply_sync.test.js` 回归 |

## 7. 明确不做

- 不给 worker 开放 `board_*` 工具（权限边界不放宽）。
- 不做「所有抽屉消息一律直投」：数据不支持，且会破坏结单/验收/改派/建卡链路。
- 不改消息存储格式：直投只是给同一条 user 事件多带一个 `board_task_id`（已有字段）。

## 8. UI 入口方案对比（2026-12-14）

「直接问 worker」的入口经历过两版：初版是 composer 提示行的勾选框；第二版改成输入框上方的
「发往」chip + 菜单；用户指出卡片只绑一个 worker、二选一不该要两步，最终定为两段式切换。
对比（✅ 好 / ⚠️ 中 / ❌ 差）：

| 方案 | 可发现性 | 误触风险 | 状态感知 | 连续追问 | 与现有入口一致性 | 实现成本 |
|---|---|---|---|---|---|---|
| A composer 勾选（初版） | ❌ 10.5px 提示行、与「模拟忙碌（测试）」并排 | ✅ | ⚠️ 只有勾选态+worker 名 | ✅ 按卡 sticky | ❌ 像测试开关 | ✅ 已实现 |
| B 发送按钮分体/长按 | ⚠️ caret 可见，长按不可发现 | ⚠️ | ❌ 默认态看不出收件人；长按移动端不稳 | ⚠️ 若记住上次选择又成隐藏模式 | ⚠️ 发送按钮语义变重 | ⚠️ 中高（菜单/长按/a11y） |
| C 头部「问 worker」按钮 + 独立输入框 | ✅ | ✅ | ✅ 可置灰 | ❌ 每次重开、打断连续追问，两个输入入口 | ⚠️ 消息入口分裂 | ⚠️ |
| D 气泡「改投给 worker」 | ❌ 事后才出现 | ✅ | ⚠️ | ❌ 不是入口 | ❌ 无先例 | ❌ 主 Agent 回合已启动，改投/停止/幂等语义复杂 |
| E Ctrl/Cmd+Enter 直投 | ❌ 不可发现 | ❌ 易发错对象 | ❌ | ✅ 学会后 | ❌ Enter/Shift+Enter 已占两档 | ✅ |
| **G「发往」两段式切换（最终实现）** | ✅ 两个选项常驻可见 | ✅ 单击即选、选中态明显 | ✅ 两段直接标出收件人与 worker；不可用段置灰 + title | ✅ 按卡保持、换卡复位 | ✅ 邮件/IM 的收件人隐喻，与「在对话查看」同层 | ✅ 低（两个按钮） |

选择 G 的理由：收件人是「每条消息都成立」的状态，放在输入框正上方最贴近决策点。**一张卡只绑定
一个 worker（`assignee` / `session_id` 单列，`BindWorker` 覆盖式绑定），所以收件人是二选一**——
最初实现的 chip + 菜单被用户指出"多一步"：既然只有两个选项，直接把两段都摆出来一键切换更快，
也避免菜单/勾选框隐藏另一侧语义。菜单只在未来一张卡绑定多个 worker 时才需要。D 可作为后续
安全网（需明确「主 Agent 回合已开始」的语义），不纳入本阶段。
