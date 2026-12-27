# Pixel Net Cafe 全链路操作验收

## 2026-12-27 工作代理回执和用量

构建和六个工作区的类型检查通过。分工作区运行全部测试，公开版服务端 341 项、前端 86 项、数据库 3 项通过，共 430 项。未配置可选的 `PIXEL_NET_CAFE_DESKTOP_LAUNCHER`，跳过 1 项指定 Windows 桌面启动器测试。构建仍有既有 Phaser 分块大小提示。

通过编译后的服务、MCP stdio 和浏览器联测，使用隔离数据库和模拟 CLI。长等待期间 ping 正常，重复结束只出现一条回执。启动器退出且未交付结果时，任务中心和 MCP 均标记待确认。未重启既有服务，未使用真实订阅做压力测试。详见[用量对照和复测命令](COORDINATION.md)。

## 2026-11-23 验收记录

**最终验收通过。** 2026-11-23（北京时间）独立复验。与首轮相比，12 个变更文件全部位于 `apps/web/**`。本轮复跑全仓基线，并用真实 Edge 复测 F1～F4 及受影响闭环。调度、审批、鉴权等其余项目沿用首轮实测结果。

## 本轮全仓基线

| 命令 | 结果 |
| --- | --- |
| `npm run build` | 通过，退出 0。Vite 转换 1662 个模块，4.17 秒完成；Phaser 分块 1482.14 kB，保留既有体积告警。 |
| `npm run typecheck` | 通过，config、database、protocol、shared、server、web 六个工作区全部退出 0。 |
| `npm run test` | **56/56 通过**，database 2/2、server 33/33、web 21/21。Web 比首轮增加 4 项，覆盖席位占位、工作台恢复与历史任务读取。重连时序由更新后的 WS 单测覆盖，两种图标另经真实 HTTP 验证。 |

## 本轮 Edge 复验

Playwright 驱动全新 Microsoft Edge 155.0.4283.45 会话，直接访问 `/`。Vite 使用 14341，Fastify 使用 14340；SQLite、临时 Git 项目与 Worktree 独立于日常运行数据。通过项目的 WorkerRunner 注入接口控制任务完成时点。页面、WebSocket、快照、事件回放和调度均使用项目实现。

| 项目 | 操作与实测结果 | 判定 |
| --- | --- | --- |
| F1 满载刷新 | 三席全部占用时刷新。自新文档启动逐动画帧采样，共 36 帧，有读数的帧只出现 `-- → 3/3`，未出现 `0/4`。 | 通过 |
| F2 工作台恢复 | Worker 刷新前后均打开 Beta 的「会话历史」，页面任务编号及 Session ID 分别与服务端记录一致。Commander 在「历史目标」刷新后恢复 Gemini Commander 及原标签。两类工作台均单独执行主动关闭、刷新并等待在线及场景就绪，均保持总览。 | 通过 |
| F3 断线与同库重启 | 停止 Fastify 后 1.92 秒，页面直接显示「本地服务重连中（后台任务不受影响）」。同库重启后页面自动在线、横幅收起。重启前后 5 个会话 ID 完全一致；既有 Archive 会话全部 143 条事件的序号与 ID 逐条一致，回放可打开。断线前水位 578；浏览器补收 579～590 共 12 条任务事件，与 SQLite 逐条一致且无重复。 | 通过 |
| F4 图标、五视图及场景复用 | 干净会话从总览依次访问任务、历史、审批、设置并返回总览。两个图标均返回 HTTP 200，正常联网期间 `console.error = 0`、`pageerror = 0`。返回后原 Phaser Game 和 canvas 节点引用均相同。 | 通过 |

本轮回收 21 项测试产物；测试子进程已退出，两测试端口无监听。

## 首轮通过并沿用的项目

首轮端口为 14320、14321。下表保留该轮的操作与证据。

| 范围 | 判定 | 实测证据 |
| --- | --- | --- |
| API-01 首屏 | 通过 | 无演示参数。WS 首帧 snapshot，Gemini Commander、顶栏「本地在线」、0/4，场景四席均为 free。并发读事务一致性另有 recovery 单测通过。 |
| API-07、02、03 扩缩容 | 通过 | 设置页 4→2，SQLite 为 2，浏览器收到 slotIndex 2、3 的 removed；2→3，SQLite 为 3，收到槽 2 的 created。顶栏和场景分别恢复到 2、3 席。 |
| 派单、超额排队 | 通过 | 三个活跃任务依次占索引 0、1、2。第四个 Delta 在队列和工作台显示「排队中 · 未占席位」，顶栏 3/3、排队 1，墙牌「排队 1」。 |
| 释放与自动补位 | 通过 | Alpha 正常完成，索引 0 依次 releasing、free、allocated，Delta 自动进入原席，墙牌归零。 |
| Session 历史回放 | 通过 | Alpha 释放后在历史页进入只读回放。按 API-04 排他游标遍历该 Session，146 条，序号严格倒序且唯一，和 SQLite 中该会话总数相同。 |
| Worker 模型与固定进度 | 通过 | 从店长的 Alpha 卡进入对应工作台；请求模型 gpt-6.2-sol、极高，确认模型 isolated-runner、中，展示路由变化与核验时间。进度显示当前目标、已完成、处理中及下一步；切到文件页仍可见。 |
| API-04 实时活动 | 通过 | 产生 130 条消息，点击「消息」发出 types=message、limit=100，点击「加载更早记录」追加 beforeSeq=48。滚动前后各渲染 16 行，内容随位置变化。 |
| API-05 文件树与补丁 | 通过 | 点击 Worktree 的 proof.txt，界面显示新增文件、统一差异头及新增行 `+verified worktree`。 |
| 工具与会话 | 通过 | 「终端与工具」显示 fixture-read、退出码 0、输出 fixture-ok；「会话历史」显示与工作台任务相同的 Session ID。 |
| Steer、Interrupt、Retry | 通过 | 界面发送追加指令后，服务端事件包含 action=steer 和原文。通过工作台中断 Delta，状态 cancelled；点击重试返回 running，复用该次会话。 |
| Commander | 通过 | 在工作台提交新目标，场景灯牌实时显示「验收灯牌」。调度树中 Beta 嵌套于 Alpha；显示 3 张 Worker 卡，点击可打开对应任务。子任务用正式调度接口指定 parentTaskId。 |
| MCP、API-06 审批 | 通过 | 通过 request_approval 创建 pending，顶栏 1，实际席位图形含琥珀色且可点击，审批中心出现该单。前端拒绝后红点归零，盾牌撤除。原 key 重放得到相同 200 回执，新 key 得到 409 APPROVAL_ALREADY_DECIDED。数据库保存 rejected 和前端 key；同单审计序号 440 pending、442 rejected。 |
| 可选本地 Token | 通过 | 服务启用临时凭据后，无凭据 PUT 及 WS 升级均返回 401。在设置页输入后 sessionStorage 有值，WS 恢复在线；界面再次保存并发 2，SQLite 查询为 2。 |
