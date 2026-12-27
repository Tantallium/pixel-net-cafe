# PIXEL NET CAFE · 后端与总架构设计书（V1.1）

**版本：** V1.1（前后端文档拆分版 · 后端与总体架构卷）  
**日期：** 2026-11-23  
**项目状态：** 前后端设计对齐完成，可进入 P1 实施阶段  
**运行环境：** Windows 11 / Local Web Application  
**项目性质：** 全新独立 Git 仓库  
**配套文档：** [前端详细设计](FRONTEND_DESIGN.md)（前端交互、2.5D 像素场景、AI 娘化角色与 UI 规范独立成卷，后端开发按需查阅）

> **V1.0 → V1.1 变更摘要**：不改变后端架构，不改变 `Agent`、`Session`、`Task`、`Seat` 四个实体的职责与生命周期；拆分前后端文档以降低单文档阅读负担；在 §10 收口已确认的前端对接边界与 `API-01` ~ `API-07` 接口契约清单，并同步对应实施阶段（P1/P3/P4/P5）。

---

# 1. 项目概述

## 1.1 产品定位

Pixel Net Cafe 是一个以像素网吧为视觉载体的本地多智能体管理系统。

用户作为网吧老板，通过一个本地网页界面管理多个真实运行的 AI Agent。系统采用 Gemini 作为 Commander（主代理），负责任务拆解、调度、协调和结果汇总；Codex 作为 Worker（执行代理），负责实际的编码、文件处理、命令执行和测试。

产品不是模拟聊天机器人，而是对真实 Agent 运行状态进行实时可视化。

## 1.2 核心目标

1. 支持一个 Gemini Commander 管理多个 GPT/Codex Worker。
2. 支持 Worker 动态创建、暂停、恢复和释放。
3. 实时展示 Agent 的真实模型、推理强度和执行活动。
4. 支持主代理与子代理之间自由切换。
5. 支持子代理持续汇报进度，主代理聚焦当前目标与总进度。
6. 提供完整的事件历史、会话恢复和执行记录。
7. 采用等距 2.5D 像素网吧视觉与昼/昏/夜自动平滑切换。
8. 后台服务独立常驻，关闭浏览器不影响正在执行的任务。

## 1.3 已验证条件

- Gemini 在本地 PC 上指挥 Codex 的执行链路已经跑通。
- 通过现有运行方式可以完成真实任务执行。
- 项目采用本地网页应用，不采用 Electron/Tauri。
- 后端在 Windows 本地常驻。
- 建立全新独立 Git 仓库。

开发过程中应优先复用现有 Gemini → Codex 链路，并通过 Adapter 接入新系统。

---

# 2. 产品角色与核心实体

## 2.1 三种角色

- **Owner（老板）**：最高权限用户。负责创建项目和任务、查看所有 Agent 及执行详情、追加任务指令、中断任务、审批高风险操作、审核代码改动。
- **Commander（店长，Gemini）**：负责理解目标、拆解任务、创建子任务、分配 Worker、获取 Worker 进度、调整计划、汇总结果、更新当前目标、向老板请求必要审批。Commander 不直接绕过 Backend 操作 Worker 进程。
- **Worker（员工，Codex/GPT）**：负责执行分配的任务、读取授权项目文件、修改代码、执行测试、汇报阶段进度、返回执行结果。每个 Worker 可拥有独立会话与独立工作目录（Git Worktree）。

## 2.2 四个必须独立管理生命周期的实体

| 实体 | 职责定义 | 生命周期约束 |
| --- | --- | --- |
| **Agent** | 长期存在的代理身份（如 Gemini Commander、GPT Worker、GPT Researcher） | 不等于正在运行的进程 |
| **Session** | Agent 的一段持续对话上下文（创建 / 恢复 / 暂停 / 结束 / 归档） | 历史不因释放 Seat 而丢失 |
| **Task** | 明确的一次执行任务实例，支持父子任务与排队 | 排队任务不创建进程、不占 Seat |
| **Seat** | Agent 在像素网吧中的纯可视化位置（动态分配 / 释放 / 重排 / 扩展） | 不拥有 Agent，也不拥有 Session |

---

# 3. 开源项目审计与复用决策（2026-11-23）

| 系统模块 | 参考项目 | 许可证 | 处理方式与复用重点 |
| --- | --- | --- | --- |
| Gemini 控制链路 | 本机已有实现 | — | 直接通过 Adapter 复用，不假设 Gemini CLI MCP Host 可用 |
| Codex 执行链路 | 本机已有实现 | — | 优先复用已跑通链路；支持 App Server 时优先 Thread/Turn/Item 体系 |
| Windows 进程管理 | [ReevesAgents](https://github.com/mertkayacs/reevesagents) | Apache-2.0 | 不整体引入；参考 Winmux/ConPTY 生命周期、注册状态与孤儿进程清理 |
| 任务调度 | [Cezar](https://github.com/open-mercato/cezar) | MIT | 不整体引入；参考动态调度、队列、父子任务、Worktree 与结果回传 |
| 事件持久化 | [CCManager](https://github.com/luyi256/CCManager) | MIT | 不引入多机器架构；参考事件版本、断线重放、快照恢复、去重与幂等 |
| 像素场景引擎 | [Agent Mission Control](https://github.com/glglak/agent-mission-control) | MIT | 不直接 Fork；参考状态引擎与场景分离、事件到动画映射、Session Replay |
| Worktree 管理 | [dmux](https://github.com/standardagents/dmux) | MIT | 不作为核心依赖；参考独立工作目录生命周期与完成后 Diff 审查 |
| 动态席位 / UI 交互 | 自主开发 | — | 完全按本项目前后端契约自研 |

禁止在未经审计的情况下直接复制其他项目代码；引入第三方代码前必须核对许可证、版权声明、依赖许可证和版本。

---

# 4. 总体技术架构

## 4.1 分层结构

```text
                  OWNER
                    |
                    v
          PIXEL NET CAFE WEB UI
           React + Phaser 3
                    |
             HTTP / WebSocket
                    |
                    v
             LOCAL BACKEND
                    |
       +------------+-------------+
       |            |             |
       v            v             v
  Agent Manager  Task Manager  Seat Manager
       |            |             |
       +------------+-------------+
                    |
              Event Engine
                    |
           +--------+--------+
           |                 |
           v                 v
     Gemini Adapter     Codex Adapter
           |                 |
           v                 v
       COMMANDER           WORKERS
           |                 |
           +--------+--------+
                    |
                    v
            SQLite / Logs
```

## 4.2 技术栈

| 模块 | 技术选型 |
| --- | --- |
| 前端 | React + TypeScript + Phaser 3 + Tailwind CSS + Zustand |
| 后端 | Node.js + TypeScript + Fastify + WebSocket + Zod |
| 存储 | SQLite + Drizzle ORM |
| 测试与版本 | Vitest + Playwright + Git |
| 仓库形态 | Monorepo，不采用微服务 |

## 4.3 运行方式

Windows 本地常驻服务（第一版采用 Windows 任务计划程序开机自启，后续可评估 Windows Service）：
- 监听 `http://127.0.0.1:PORT`，独立于浏览器运行。
- 提供本地 HTTP API 与 WebSocket，管理 Agent 进程并持久化任务与事件。
- 浏览器关闭后持续执行，重开后基于快照与 `sequence` 恢复现场。

---

# 5. Agent Runtime 设计

## 5.1 Commander Adapter（Gemini）

不重新实现 Gemini → Codex 底层执行机制，向统一 Backend 提供：
- Commander Session ID、当前运行状态、当前目标、Agent 派单结果、Worker 状态查询、任务中断结果、进度汇总。
- 若当前实现未提供某字段，必须明确标记为 `unavailable`，禁止伪造数据。

## 5.2 Worker Adapter（Codex）

- 优先复用已跑通的启动和执行方式；若支持 Codex App Server，则优先使用 Thread / Turn / Item 事件体系，否则通过现有进程输出与事件接口适配。
- 禁止为引入新协议而破坏当前稳定执行链路。

## 5.3 模型元数据契约

```ts
interface ModelMetadata {
  requestedModel: string | null;
  actualModel: string | null;

  requestedReasoningEffort: string | null;
  actualReasoningEffort: string | null;

  verification: "confirmed" | "pending" | "unknown";
  lastVerifiedAt: number | null;
}
```

- 请求值不能直接冒充实际值；模型发生路由变化时必须记录 `model_change` 事件。
- 推理强度无可靠来源时标记为 `unknown`；禁止读取或展示隐藏的模型内部思维链作为监控数据。

---

# 6. 动态席位系统（Seat Manager）

- **核心原则**：不设固定数量 GPT Seat，按需创建、任务结束释放。默认最大并发数为 `4`（可在设置中调整，仅作资源保护，无硬性 8 席上限）。
- **Seat 状态**：`type SeatStatus = "free" | "allocated" | "active" | "releasing";`
- **Seat Manager 职责**：分配空闲 Seat、必要时动态创建 Seat、任务结束释放 Seat、管理 Seat 确定性布局槽位（提供稳定 `slotIndex`）、关联 Seat 与 Agent、保留历史任务记录。
- **执行与排队链路**：

```text
Gemini Dispatch -> Task Scheduler -> Concurrency Check
  ├─ No Capacity -> Task Queue（不启进程、不占 Seat）
  └─ Available   -> Allocate Seat -> Start Worker -> Execute Task
                 -> Report Result -> Release Seat -> Save Session
```

---

# 7. 任务管理（Task Manager）

```ts
interface Task {
  id: string;
  parentTaskId: string | null;

  commanderId: string;
  workerId: string | null;
  sessionId: string | null;

  title: string;
  description: string;

  status:
    | "queued"
    | "starting"
    | "running"
    | "waiting"
    | "completed"
    | "failed"
    | "cancelled";

  priority: number;

  createdAt: number;
  startedAt: number | null;
  completedAt: number | null;
}
```

- 支持创建、排队、派发、追加指令（Steer）、中断（Interrupt）、失败重试、恢复、完成与结果审阅。
- 一个 Worker 可拥有长期 Session，每次执行任务必须拥有唯一 `Task.id`；跨 Task 是否复用 Session 由 Commander 与任务策略决定。

---

# 8. 进度与事件系统（Event Engine）

## 8.1 双层信息分离存储

1. **实时活动（原始事件流）**：命令启停、工具调用、文件修改、模型变化、消息输出、异常。
2. **进度汇报（结构化快照）**：当前目标、已完成、正在处理、阻塞原因、下一步计划。由子代理在关键阶段主动汇报，不因单次工具调用额外触发模型总结。

```ts
interface ProgressReport {
  taskId: string;
  agentId: string;

  currentGoal: string;
  completed: string[];
  inProgress: string[];
  blockers: string[];
  nextSteps: string[];

  updatedAt: number;
}
```

## 8.2 统一事件协议

```ts
interface AgentEvent {
  id: string;
  sequence: number;

  agentId: string;
  sessionId: string;
  taskId: string | null;

  source: "gemini" | "codex" | "backend";

  type:
    | "message"
    | "tool_start"
    | "tool_end"
    | "file_change"
    | "plan_update"
    | "progress"
    | "model_change"
    | "status_change"
    | "approval"
    | "error";

  timestamp: number;
  payload: unknown;
}
```

要求：全局唯一 ID、单一来源可追踪、全局单调递增 `sequence`、支持幂等去重、同时保留原始载荷与前端标准化载荷。

## 8.3 断线恢复机制

浏览器断开 WebSocket 时后端继续运行并持久化事件；浏览器重连后先获取最新原子快照，再按 `lastSequence` 补发增量事件。严禁依赖浏览器内存保存 Agent 真实运行状态。

---

# 9. Commander MCP 工具接口

Gemini 和 Codex 店长共用后端工具。后端检查权限与任务状态，店长不直接执行系统级命令。任务状态与回执在同一事务中写入，提交后才通知等待者和 WebSocket。详见[调度与用量](COORDINATION.md)。

| 工具 | 作用 |
| --- | --- |
| `list_agents` | 获取代理列表 |
| `get_agent_status` | 获取代理状态 |
| `get_agent_events` | 获取活动记录 |
| `get_agent_progress` | 获取进度摘要 |
| `wait_for_tasks` | 一次等候同房间的一个或多个任务，返回简短结果 |
| `dispatch_task` | 派发任务 |
| `steer_agent` | 追加指令 |
| `interrupt_agent` | 中断任务 |
| `get_agent_diff` | 获取文件改动 |
| `report_commander_goal` | 更新主代理目标 |
| `request_approval` | 请求人工审批 |

---

# 10. 前后端对接契约与前端接口需求（V1.1 已对齐）

前端视觉、2.5D 像素网吧场景、AI 娘化角色体系及交互细节已独立归档至 [前端详细设计](FRONTEND_DESIGN.md)。后端只需保障以下契约与接口能力：

## 10.1 前后端不可变边界

1. `Seat` 仅表示视觉位置，不承载 `Agent` 或 `Session` 归属。
2. 所有运行态、进度、模型核验与审批结果均由 Backend 权威裁决下发。
3. 前端主题切换、页面切换或断开连接不得影响后台任务执行。
4. 前端不直接拉起任何 Codex / Gemini 进程。
5. **前端 UI 统一为简体中文**：后端接口的状态、事件类型、审批原因与错误返回统一使用结构化枚举/错误码，由前端映射为清晰的简体中文界面文案。

## 10.2 已确认的前端对接接口清单（`API-01` ~ `API-07`）

以下需求均在现有实体模型与架构边界内实现：

| 编号 | 接口 / 推送契约 | 对接目的与约束 | 归属阶段 |
| --- | --- | --- | --- |
| **API-01** | **原子全量快照**（`GET /api/snapshot` 或 WS 首帧 `snapshot`）：返回 `latestSequence`、Commander（含当前目标与子任务进度统计 `completedSubtasks / totalSubtasks`）、活跃 `agents / sessions / tasks`、`queuedTaskCount`、`seats`、`pendingApprovals`、`progressByTaskId`、`runtimeSettings` | 支撑首屏加载与断线重连原子恢复，防止多接口并发拉取导致状态错位或误播入场动画 | P1 / P3 |
| **API-02** | **`Seat` 稳定槽位序号**：`Seat` 对象提供确定性 `slotIndex: number` | 确保刷新或重连后同一 Worker 固定落在原等距网格坐标，不发生座位跳变 | P1 |
| **API-03** | **席位与排队实时推送**：WS 推送 `seat_change` 与 `queue_change` 轻量化系统事件（独立事件类型或 `status_change` 明确子类型） | 排队任务无 `workerId/seatId`，实时推送可消除前端轮询，精准触发席位生灭与排队数更新 | P3 |
| **API-04** | **事件历史分页与筛选**：`GET /api/tasks/:taskId/events?beforeSeq=&limit=&types=` | 支持长任务万级事件的分页回溯与类型筛选，避免单次下发撑爆浏览器 | P3 |
| **API-05** | **Diff 摘要与单文件按需拉取**：`GET /api/tasks/:taskId/diff/summary`（文件清单与增删行数）+ `GET /api/tasks/:taskId/diff/file?path=`（单文件 Diff） | 避免大 Worktree 改动阻塞前端工作台打开与切换 | P2 / P5 |
| **API-06** | **审批决策幂等与回执**：`POST /api/approvals/:id/decision`（支持 `idempotencyKey` 并返回最终审计状态） | 防止双击重复提交，保证审批结果以 Backend 落库为准 | P5 |
| **API-07** | **设置边界划分**：最大并发数等运行配置走 `GET / PUT /api/settings/runtime`；昼夜/安静模式等纯视觉偏好由前端存 `localStorage` | 避免视觉偏好污染后端 SQLite，确保主题变化与后端解耦 | P1 / P4 |

---

# 11. 安全与权限

| 操作 | 默认策略 |
| --- | --- |
| 查看状态 / 授权目录 / 修改独立 Worktree / 项目内测试 | 允许 |
| 删除文件 / 修改主分支 / 系统级命令 / 对外发布 | 审批 |
| 项目外目录访问 | 默认拒绝 |

补充基线：
- Backend 默认仅监听 `127.0.0.1`，校验 `Host` 与 `Origin`，管理 API 具备本地访问凭据或等效保护。
- API Key 不进入前端；Session 凭据不进入普通日志；子代理权限独立；审批操作全程留痕。
- 进程异常退出必须落库真实失败状态；明确 Git Worktree 不等同于安全沙箱。

---

# 12. Monorepo 目录结构

```text
pixel-net-cafe/
├── apps/
│   ├── web/src/          # 前端 React + Phaser 3（详见前端详细设计 V1.1）
│   └── server/src/
│       ├── agents/
│       ├── adapters/     # gemini/ 与 codex/
│       ├── mcp/
│       ├── tasks/
│       ├── seats/
│       ├── events/
│       ├── approvals/
│       ├── persistence/
│       ├── websocket/
│       └── security/
├── packages/
│   ├── shared/           # 公共类型定义
│   ├── protocol/         # HTTP/WS 协议与 Zod Schema（含 API-01~07）
│   ├── database/         # SQLite + Drizzle Schema
│   └── config/
├── assets/               # 前端像素资产（详见前端详细设计 V1.1）
├── docs/
│   ├── ARCHITECTURE.md       # 本文档（V1.1）
│   ├── FRONTEND_DESIGN.md    # 配套前端详细设计（V1.1）
│   ├── OPEN_SOURCE_AUDIT.md
│   ├── EVENT_PROTOCOL.md
│   ├── SECURITY.md
│   └── ACCEPTANCE.md
├── data/
├── package.json
└── README.md
```

---

# 13. 实施计划与验收标准

## 13.1 分阶段实施计划

- **P0：开源项目技术审计** — `OPEN_SOURCE_AUDIT.md`、许可证核对、Windows 适配结论、依赖清单。
- **P1：Backend 基础设施** — `Agent / Session / Seat(含 slotIndex) / Task Scheduler`、SQLite、本地常驻服务、`API-01` 基础快照与 `API-07` 运行设置。
- **P2：真实 Agent 接入** — Gemini Adapter、Codex Adapter、多 Worker 管理、模型元数据真实核验、真实事件采集、`API-05` Diff 读取能力。
- **P3：实时系统** — WebSocket、事件持久化、`ProgressReport`、断线重放、`API-01` 完整快照、`API-03` 席位/排队推送、`API-04` 事件分页与历史回放。
- **P4：前端与视觉** — 按 [前端详细设计](FRONTEND_DESIGN.md) 实现等距像素网吧、AI 娘化角色、动态 Seat、昼/昏/夜联动主题、悬停摘要卡与分屏工作台。
- **P5：安全与稳定性** — `API-06` 权限审批闭环、Worktree 隔离、异常恢复、Windows 常驻运行、完整测试报告。

## 13.2 核心验收标准

1. **核心功能**：动态创建/释放多 Codex Worker；排队不占 Seat；释放 Seat 保留 Session 历史；Gemini 可查询、派发、调整、中断任务；切换视图不中断后台任务。
2. **模型信息**：真实展示请求值与实际确认值（含推理档位），未知时明确标未知，记录模型路由变化。
3. **实时监控**：捕获工具调用、文件改动、命令输出与进度汇报；主代理聚焦当前目标与微型进度；子代理具备双层结构与完整时间线。
4. **稳定性**：关闭/重开浏览器恢复现场；后端重启恢复可恢复会话；异常退出不伪造完成态；多 Worker 工作区隔离；短暂断线事件不丢失。
5. **前端视觉**：符合配套前端详细设计 V1.1 的等距像素场景、动态席位、三态昼夜联动、悬停摘要、分屏工作台及真实事件驱动动画要求。

---

# 14. 十大架构原则

1. **Local-first**：本地运行优先。
2. **Runtime-first**：真实 Agent 优先于视觉模拟。
3. **Reuse-first**：优先复用已验证的运行链路。
4. **Dynamic Seats**：席位动态分配。
5. **Persistent Sessions**：会话和历史持久化。
6. **Event-driven**：事件驱动状态与动画。
7. **Separation of Concerns**：前端、调度、运行时分离。
8. **Human Approval**：高风险操作需要人工审批。
9. **Truthful Monitoring**：不虚构运行状态和模型信息。
10. **Extensible Architecture**：为未来其他 Agent 留出适配空间。
