# Pixel Net Cafe

本地多智能体像素网吧管理系统（Monorepo）。

- 总架构与后端设计：[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- 前端详细设计：[docs/FRONTEND_DESIGN.md](docs/FRONTEND_DESIGN.md)

## 本地启动

安装 Node.js 和 Git，在仓库根目录运行 `npm ci`、`npm run build`。Windows 可执行 `pwsh -File scripts/start-all.ps1`，默认打开 `http://127.0.0.1:5173`；也可分别运行 `npm run dev:server` 与 `npm run dev:web`。后端默认端口为 4320。

Windows 启动器会复用当前实例，默认端口不可用时依次探测 14320–14329，也可用 `-BackendPort` 指定端口。后端就绪后，启动器在数据目录写入 `server-port.pid`，前端代理另用 `web-backend-port.pid`。MCP stdio 和桥接的环境变量优先级为 `PIXEL_NET_CAFE_PORT`、`PIXEL_NET_CAFE_URL`，未设置时按存活的 `server.pid` 读取端口记录，最后回退到 4320。stdio 只接受本机 HTTP(S) 地址。

运行配置通过进程环境变量提供，参见 [.env.example](.env.example) 和 [运行时配置](docs/SECURITY.md)。示例文件列出配置项，不会被服务自动加载。Codex CLI 和 Gemini CLI 使用本机已安装并登录的运行入口。Windows 默认沿用当前进程桌面；指定桌面时设置 `PIXEL_NET_CAFE_DESKTOP_LAUNCHER` 为本机启动器脚本路径。

## 工作区结构

- `packages/shared`：四实体、模型元数据、进度、事件与审批共享类型
- `packages/protocol`：HTTP/WS 契约与 Zod Schema（`API-01` ~ `API-07`）
- `packages/config`：后端运行配置与环境变量解析
- `packages/database`：SQLite + Drizzle ORM Schema 与迁移
- `apps/server`：本地常驻后端服务（Fastify + WebSocket + Scheduler + Adapters + MCP）
- `apps/web`：前端界面（React + TypeScript + Phaser 3 + Tailwind CSS + Zustand）

## 房间与老板

默认房间 `room-gemini` 沿用原店长、会话和历史席位。顶部房间栏可创建 GPT 或 Gemini 房间、切换工作区和归档非默认房间。每个房间单独调度工位、任务、目标和审批。浏览器会记住当前房间。

| 接口 | 用途 |
| --- | --- |
| `GET /api/rooms`、`POST /api/rooms` | 活跃房间摘要，创建房间 |
| `GET /api/rooms/:roomId`、`PATCH`、`DELETE` | 查看、调整配置、归档 |
| `POST /api/rooms/:roomId/goal`、`dispatch`、`command` | 改目标、派单、向该房间的老板发指令 |
| `GET /api/snapshot?roomId=…`、`/ws?roomId=…` | 当前房间快照、实时动态与按序回放 |
| `GET /api/codex-watcher/status`、`POST /api/codex-watcher/scan` | 查看监听状态、立即扫描 |
| `PATCH /api/codex-watcher/policy` | 提交 `{"autoRoomPolicy":"subagents"}` 或 `{"autoRoomPolicy":"all"}` 切换自动开房范围，监听运行时立即扫描并返回最新状态 |

旧 API 省略 `roomId` 时使用默认大厅。任务、会话、审批、MCP 工具和外部桥接可通过查询参数选择房间。WS 连接按房间过滤实时事件和重连回放，`rooms_update` 推送所有活跃房间的摘要。

桥接认领观察房时会检查目标历史。人工目标保留房间并返回 409。新版监听器标记自动目标的来源。旧库只留下初始标题和可由监听游标核对的最新自动改名时，允许接管。中间目标缺少来源且已被后续标题覆盖时，保留旧房间。

- MCP stdio 启动时可传 `--room-id <房间ID>`，也可设置 `PIXEL_NET_CAFE_ROOM_ID`。启动参数优先。单次 `tools/call` 可在 `params.arguments.roomId` 指定其他房间。
- run-codex 桥依次使用 `request.roomId`、`config.roomId`、`PIXEL_NET_CAFE_ROOM_ID` 中首个已设置的值。同一次运行的 start、events 和 finish 都发往该房间。两种入口均可省略房间号，继续使用默认大厅 `room-gemini`。

## 工位结束后通知店长

在「系统设置 → 后端运行设置」按房间调整托管工作代理的 CLI 轮数、输入 Token 和连续重复次数。0 关闭对应限制，保存后在下次续接前检查。已有数据库首次升级时从环境配置补入缺失值。

店长派单后可以结束本轮。网吧在任务结束或失联时将一条回执写入「店长工作台 → 对话与汇总」。点击「查看任务」可核对日志与用量。审批仍进入审批中心。进度、心跳和页面刷新都由本地服务处理，收到回执也不会单独启动模型。

外部调度器可将同一房间的任务编号一次交给 `wait_for_tasks`，也可以直接等原启动器的 `worker.result`。请保存派单编号，超时后保留任务，避免循环查询进度和重复派单。自动监听只能观察其他客户端的会话，外部主代理需要采用该等待方式才能减少自身查询。

详见[任务回执、用量和离线验收](docs/COORDINATION.md)与[接口说明](docs/EVENT_PROTOCOL.md#commander-mcp)。

## Codex 自动监听

监听器从 `PIXEL_NET_CAFE_CODEX_HOME`、`CODEX_HOME` 或 `~/.codex` 读取本地线程索引与 rollout。顶层线程对应老板，派生线程进入同一房间。Worker 超出容量时仍可查看任务，空位出现后补座。索引缺失时通过会话目录发现线程。监听游标保存在网吧数据库中。

| 环境变量 | 默认值 | 含义 |
| --- | --- | --- |
| `PIXEL_NET_CAFE_CODEX_WATCH_MODE` | `auto` | `disabled` 关闭自动和手动扫描 |
| `PIXEL_NET_CAFE_CODEX_WATCH_AUTO_ROOM_POLICY` | `subagents` | 有有效派生线程时才为顶层线程自动开房；`all` 为所有活跃顶层线程自动开房 |
| `PIXEL_NET_CAFE_CODEX_WATCH_POLL_MS` | `2000` | 轮询间隔，100 至 60000 毫秒 |
| `PIXEL_NET_CAFE_CODEX_WATCH_ACTIVE_WINDOW_MS` | `300000` | 发现窗口与静默回收间隔，1000 至 86400000 毫秒 |

房间栏可随时切换自动开房范围。切换只影响新房间，已绑定的房间继续同步；服务重启后使用环境变量指定的范围。

监听器缓存索引版本，索引变化时在私有目录查询 SQLite。读取回滚格式索引时，Python 3 在共享读锁下检查清零日志头、页记录和第一页变更计数器。监听器按线程标识和 rollout 路径分别核对旧页中的标题与工作目录。标题为空或无法核对时，优先使用匹配会话头的标题，也可沿用已核对的标题或从首条用户消息提取摘要。回滚索引与会话头的工作目录冲突时采用会话头目录。两处都缺少可靠目录时，沿用已核对目录或房间默认目录。缺少匹配日志或无法取锁时，从 rollout JSONL 发现线程。静默释放的线程在完整发现或索引更新时间变化时复查。

监听只读观察。向 GPT 老板发送指令时，执行器另行启动受监督的 `codex exec --json`，已有外部会话时使用 `resume`。

## 许可证

本仓库中由项目方持有版权或获准授权的内容采用 [MITNC-1.0（MIT + No Claude）](LICENSE)，版权署名为 `2026 Tantallium`。第三方组件和参考资料适用各自的许可条款，详见[依赖与许可记录](docs/OPEN_SOURCE_AUDIT.md)。
