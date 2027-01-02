# 后端事件与 HTTP 契约

默认地址为 `http://127.0.0.1:4320`。HTTP 成功响应直接返回对象或数组，错误响应为 `{code, message, details?}`。时间使用 Unix 毫秒。实体字段与枚举以 [shared](../packages/shared/src/index.ts) 为准，线上的 JSON 形状以 [protocol](../packages/protocol/src/index.ts) 为准。

## API-01 至 API-07

| 编号 | 入口 | 读取或写入语义 |
| --- | --- | --- |
| API-01 | `GET /api/snapshot`、WS 首帧 | 在同一 SQLite 读事务中取事件水位、Commander 和当前目标、非离线 Agent、活跃 Session、未结束 Task、席位、排队数、待审批、活跃任务进度与运行设置。Commander 的调度会话用于记录尚未绑定 Worker 的系统事件。 |
| API-02 | `snapshot.seats` | 缺省四席，按 `slotIndex` 升序。缩容保留越界的在用席位直至释放，扩容补齐缺少的槽。Agent 重用或换座时保留其头像。 |
| API-03 | WS `seat_change`、`queue_change` | 每条变更占用一个持久化序号。席位 reason 依次可为 `created / allocated / active / releasing / free / removed`。收到 `removed` 后按 seat.id 移除；排队帧给出当前有序 ID 列表及长度。 |
| API-04 | `GET /api/tasks/:taskId/events`、`GET /api/sessions/:sessionId/events` | `types=message,progress` 为逗号分隔枚举。历史页按 sequence 降序，`beforeSeq` 为排他上界。默认 100 条，每页 1–500 条。`hasMore=true` 时使用 `nextBeforeSeq` 继续。 |
| API-05 | `GET /api/tasks/:taskId/diff/summary`、`GET /api/tasks/:taskId/diff/file?path=…` | 摘要列出相对路径、状态、增删行数、总数与比较基准。单文件返回 Unified Diff；超过 128 KiB 时返回前缀和 `truncated=true`。 |
| API-06 | `POST /api/approvals/:id/decision` | 发送 decision、idempotencyKey，可带 note、decidedBy。key 范围为 1–128 字符，空白无效。同一审批、同一 key 返回首次落库的完整回执；已决审批的新 key 返回 409 `APPROVAL_ALREADY_DECIDED`。 |
| API-07 | `GET /api/settings/runtime`、`PUT /api/settings/runtime` | 更新并发数（1–32）、默认工作区、模型、推理档位、Worktree 开关和工作代理预算。并发调整立即重新调度，其他默认值在派单时保存。Worktree 开关在排队任务实际启动时生效。 |

API-07 支持按房间部分更新 `workerTurnBudget`、`workerInputTokenBudget` 和 `workerRepeatLimit`，分别表示阶段 CLI 轮数、阶段输入 Token（含缓存）和连续相同操作与结果的次数。参数为非负安全整数，0 关闭该项。快照和 `status_change.payload.runtimeSettings` 返回最新值，已运行的托管工作代理在下次续接前读取。

## HTTP 操作

| 方法与路径 | 输入和结果 |
| --- | --- |
| GET /api/health | 服务状态、serverVersion |
| GET /api/agents、/api/agents/:agentId | 全部长期身份或单个 Agent |
| GET /api/sessions、/api/sessions/:sessionId | 包含已结束和归档会话的列表或单个 Session |
| GET /api/tasks、/api/tasks/:taskId | 全部任务或单个 Task，包含已结束任务 |
| GET /api/tasks/:taskId/usage、/api/sessions/:sessionId/usage | 读取所属房间内的本地用量，字段由 UsageSummarySchema 定义，缺失值为 null |
| POST /api/tasks、/api/commander/dispatch | CreateTaskRequestSchema，返回 Task。相同优先级按照创建时间及插入顺序执行；指定 Worker 忙时，其任务继续排队。 |
| POST /api/tasks/:taskId/steer | SteerTaskRequestSchema，将 instruction 交给运行句柄，成功后落消息事件 |
| POST /api/tasks/:taskId/interrupt | 可带 reason。取消排队任务，或等待执行句柄确认停止再释放席位 |
| POST /api/tasks/:taskId/retry | 空对象或空请求体。为失败或已取消的任务创建新 Task，沿用调度选项与已有会话，历史保留 |
| GET /api/approvals、POST /api/approvals | 读取全部审批或按 CreateApprovalRequestSchema 创建与执行身份匹配的审批。多个审批全部决定后恢复 running；任务终止时未决审批变为 expired |
| POST /api/commander/goal | UpdateCommanderGoalRequestSchema，返回当前目标、子任务数和历史。新目标开始独立计数，父任务所属目标传给子任务。显式上报的计数可覆盖按任务统计的数值 |
| POST /api/commander/command | CommanderCommandRequestSchema，转交注入的 Gemini Adapter |

Worker 入口不可用时，派单返回 HTTP 503、`RUNTIME_UNAVAILABLE` 和 `details.taskId`，可按此 ID 获取已落库的失败任务。店长 CLI 不可用时，只有店长命令返回 503。异常运行保留错误和会话历史。生产服务重启后，失联的在用任务标记失败并释放席位；排队任务保留，接入 Runner 后继续。正常关闭会中断在用任务。

## WebSocket

连接 `/ws`，或携带上次持久化的 `?lastSequence=N`。首帧总是 snapshot。服务器读取快照、排入补发帧并订阅实时广播的步骤在同一个同步调用中完成。缺失的历史只覆盖 `N < sequence <= snapshot.latestSequence`，新的实时帧从快照水位之后继续。

| 方向 | 帧 | 行为 |
| --- | --- | --- |
| 服务端 → 客户端 | `{kind:"snapshot",data:SystemSnapshot}` | 原子基线，整份替换实体状态 |
| 服务端 → 客户端 | `{kind:"events_batch",data:AgentEvent[]}` | 每批最多 250 条，补发按全局 sequence 升序，包含标准化 payload 与 rawPayload |
| 服务端 → 客户端 | `{kind:"event",data:AgentEvent}` | 普通实时事件。状态变化含 task、agent、session；progress 的 payload 为 ProgressReport；审批含 approval、task、agent |
| 服务端 → 客户端 | `{kind:"seat_change",sequence,seat,reason,timestamp}` | 有序的实时席位事件 |
| 服务端 → 客户端 | `{kind:"queue_change",sequence,queuedTaskCount,queuedTaskIds,timestamp}` | 有序的实时队列事件 |
| 客户端 → 服务端 | `{kind:"resume",lastSequence:N}` | 在已建立的连接上请求补发。重复相同游标不会重复下发已覆盖记录。实时流可能已先到达，按 sequence 合并历史 |
| 客户端 → 服务端 | `{kind:"ping",clientTime:毫秒数}` | 立即返回 heartbeat。兼容仅含 kind 的 ping |
| 服务端 → 客户端 | `{kind:"heartbeat",serverTime,latestSequence}` | 15 秒一次，也响应 ping |
| 服务端 → 客户端 | `{kind:"error",code,message}` | 帧校验失败或游标超前 |

实时席位和排队变更各发送一帧，对应的 AgentEvent 可从 HTTP 或重放批次读取。重放水位以内的记录用于补历史。若只需要实体的当前值，直接采用首帧快照。服务端在 SQLite 提交后才广播，回滚的事件不占用客户端序号。

## 适配器接入

[Codex 接口](../apps/server/src/adapters/codex/index.ts) 的 start 返回 done、steer、interrupt 句柄。resolve 表示完成，reject 携带真实错误。上下文支持原始与归一化事件、可选去重 ID、模型实测值、结构化进度，以及可等待决定的审批。适配器须等批准后执行对应动作；拒绝或过期时结束该动作。模型观测缺失时保留 null，申请新一轮执行会重置核验状态。[Gemini 接口](../apps/server/src/adapters/gemini/index.ts) 接收经过校验的店长命令。有效回复含 `response`、真实 CLI `sessionId`（缺失时为 `unavailable`）、Worker 列表，以及可选的后端工具执行结果 `result`。相同店长会话的并发命令返回 409。

### Codex 事件与续做

`thread.started.thread_id` 关联内部 Session。进程启动和退出各发一条 `status_change`，分别带 `runtime=process.started / process.exited`、PID 和可用的退出码。运行时消息含 `text`；命令或 MCP 工具开始和结束时含工具名；原生文件变更记录含 `changes`，后端执行的单文件操作含 `path`。原始 JSONL 对象保存在 `rawPayload`。进度上报同时更新 API-01 的任务进度。前端以含有 `task` 对象的后端状态事件更新任务生命周期。

Steer 成功表示指令进入当前执行句柄的队列。当前 CLI 轮次结束后，后端在同一工作目录以 `exec resume` 顺序交付追加指令。每一轮开始时模型核验为 `pending`。明确的实际模型回执触发 `model_change`，只回报模型时推理强度仍为 null。最后一轮结束时尚无实际回执则发布 `unknown`。成功需要退出码 0、会话标识和 `turn.completed`。异常退出、缺失结束回执与 `turn.failed` 都会使任务失败。

### API-05 工作区与补丁

Worktree 从创建时的 HEAD 分出任务分支。尚无提交的仓库使用独立的初始分支，以空树为比较基准。摘要的 `baseRef` 是该提交 ID，因此会包含 Worker 后续提交，以及尚未提交的索引、工作目录和未跟踪文件。关闭隔离时在授权工作目录比较当前 HEAD；非 Git 项目返回空摘要。文件状态为 `added / modified / deleted / renamed`，重命名带 `oldPath`，Git 判断为二进制的文件以 0 计行数。单文件路径采用摘要中的相对路径并做 URL 编码。合法但没有改动的路径沿用第一阶段的空 patch 响应，清单以摘要为准。越界路径、绝对路径、父目录分量及联接返回 403。

### Commander MCP

`GET /api/mcp/tools` 返回 `{tools:[{name, description, inputSchema}]}`。将参数对象直接 POST 到 `/api/mcp/tools/<name>`，成功体为工具结果。独立进程 `node apps/server/dist/mcp/stdioServer.js` 通过同一回环服务调用工具。stdin/stdout 每行一个 JSON-RPC 2.0 消息，支持 `initialize`、`ping`、`tools/list` 和 `tools/call`。调用参数为 `{name,arguments}`。结果写入 `content[0].text`；业务错误带 `isError=true`。设置本地凭据时，应为该进程提供与服务相同的端口和令牌环境变量。

| 工具 | 参数与返回 |
| --- | --- |
| list_agents | 空对象，返回长期身份列表 |
| get_agent_status | agentId，返回 Agent |
| get_agent_events | agentId 或 taskId，可选 beforeSeq、limit、types 数组。默认以倒序返回 12 条摘要，每页最多 20 条，省略 rawPayload。显式指定 `detail=full` 可读原记录，默认 1 条 |
| get_agent_progress | agentId 或 taskId。最近进度的每个列表默认最多 3 项，文本最多 320 字符。可传 `detail=full`，尚未汇报时返回 unavailable |
| wait_for_tasks | taskIds 必填，可选 mode、timeoutMs。返回 timedOut、pendingTaskIds、results，有待确认任务时附带 unconfirmedTaskIds |
| dispatch_task | 与 POST /api/tasks 相同，返回 Task。可传 idempotencyKey 防止网络重试重复派单 |
| steer_agent | agentId 或 taskId，另传 instruction，仅运行中可追加 |
| interrupt_agent | agentId 或 taskId，可选 reason，返回取消后的 Task |
| get_agent_diff | agentId 或 taskId，可选 path，分别返回摘要或单文件补丁 |
| report_commander_goal | goal，可选 completedSubtasks、totalSubtasks。默认返回当前目标、计数、history[0] 和 moreHistory，显式传 `detail=full` 可取全部历史 |
| request_approval | 与 POST /api/approvals 相同，返回 pending 审批单；老板通过 API-06 决定 |

通过 agentId 定位任务时采用其当前任务。读取历史任务、指定排队任务时使用 taskId。审批依赖 taskId 和实际执行的 agentId。

### 批量等待和重试

派单可选 `idempotencyKey`，去除首尾空格后为 1–128 字符。HTTP 派单也接受 `Idempotency-Key` 请求头。跨域预检允许此请求头。重复、空值、含逗号或超长的请求头返回 400 `VALIDATION_ERROR`。两处都传时必须一致。同一房间内用同一键重发相同派单返回原任务，内容冲突返回 409。启动前检查未通过时，503 `RUNTIME_UNAVAILABLE` 的 `details.taskId` 指向失败审计记录，原键可重试。新任务使用新键。外部桥仍以 `runKey` 去重。

向 `POST /api/mcp/tools/wait_for_tasks?roomId=room-gemini` 发送同房间 1–32 个不同编号。将示例编号换为派单结果中的 `id` 或桥接返回的 `taskId`。

```json
{"taskIds":["worker-task-1","worker-task-2"],"mode":"all","timeoutMs":180000}
```

`all` 为默认，等待全部任务都有结果或待确认标记。`any` 在任一任务有结果或待确认标记时返回。超时范围为 30,000–240,000 毫秒，默认 180,000 毫秒。调用方的传输超时需要留出余量。每次等待只设置一个超时定时器，状态变化通过已提交的事件送达。审批和进度不结束等待。超时返回已有结果和剩余编号，后台不重新派单或再次调用模型。取消 HTTP、发送 stdio `notifications/cancelled`、关闭 stdin 和关闭房间或服务会清理等待监听。单独取消等待不会取消任务。

回执用 `taskId`、`sessionId`、可用的 `turnId` 和事件 `sequence` 对齐。升级前结束的任务可由旧记录生成结果，此时没有回执序号。新回执是店长会话中的 `source=backend`、`type=message`、`payload.role=worker_result`，外层 taskId 为空，原任务编号在 payload 中。重放按房间和 sequence 去重。状态包括 `completed`、`failed`、`cancelled`、`unconfirmed`。原始任务表沿用原生命周期，`resultUnconfirmed=true` 时界面和回执优先显示「结果待确认」。后续监听到同一轮的真实结果时，采用序号更新的回执。

stdio 优先使用 `PIXEL_NET_CAFE_PORT`，其次使用 `PIXEL_NET_CAFE_URL`（仅回环 HTTP(S)，拒绝内嵌凭据和重定向）。两者均未设置时校验 `server.pid` 存活，再依次读取 `server-port.pid` 和 `web-backend-port.pid` 的 1–65535 端口，最后回退到 4320。需要凭据时与服务使用同一令牌。
