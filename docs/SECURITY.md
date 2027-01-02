# 本地服务与 Worker 权限

生产入口固定绑定 IPv4 回环。Host 匹配本地服务地址或配置中许可的 localhost / 127.0.0.1 代理地址。带 Origin 的请求必须命中精确来源白名单，包括 WebSocket 握手。原生本地客户端可以省略 Origin。未授权的跨来源请求返回 403。获准来源的预检支持 `Idempotency-Key`。

设置 `PIXEL_NET_CAFE_TOKEN` 后，管理写接口使用 `Authorization: Bearer <token>`。WebSocket 握手接受相同请求头；浏览器也可使用 `/ws?token=<URL编码值>`。服务默认关闭请求日志。接入带访问日志的反向代理时需隐藏查询串。凭据不进入 SQLite、快照或事件。HTTP 状态读取保持本地可读。

## 启动配置

在仓库根目录运行 `npm run build:packages`、`npm --workspace @pixel-net-cafe/server run build`，再运行 `npm --workspace @pixel-net-cafe/server start`。开发入口为 `npm run dev:server`。

| 环境变量 | 默认值或含义 |
| --- | --- |
| PIXEL_NET_CAFE_HOST、PIXEL_NET_CAFE_PORT | 127.0.0.1，4320。其他绑定主机被配置校验拒绝 |
| PIXEL_NET_CAFE_URL | MCP stdio 与桥接的服务地址，显式 PORT 优先。stdio 仅允许 HTTP(S) 的 localhost、127.0.0.1、[::1]，禁止 URL 凭据和重定向。桥接仍优先使用请求或安装配置中的 netCafeUrl，仅向受信来源发送凭据 |
| PIXEL_NET_CAFE_DATA_DIR | 仓库根下 data/ |
| PIXEL_NET_CAFE_DB_PATH | 相对 dataDir 的 pixel-net-cafe.db，或指定绝对路径 |
| PIXEL_NET_CAFE_DEFAULT_WORKSPACE | 仓库根目录 |
| PIXEL_NET_CAFE_DEFAULT_WORKER_MODEL、PIXEL_NET_CAFE_DEFAULT_WORKER_REASONING_EFFORT | gpt-6.2-sol、xhigh，均为请求默认值 |
| PIXEL_NET_CAFE_ALLOWED_ORIGINS | 逗号分隔的 HTTP(S) Origin；缺省允许 localhost、127.0.0.1 的服务端口、5173 和 4173 |
| PIXEL_NET_CAFE_TOKEN | 可选本地凭据 |

首次打开数据库时写入运行默认值。此后的运行设置取自 SQLite。一个数据库供单个调度服务使用。工作区目录采用主机路径规则解析，派单时校验位于配置目录内。文件访问按平台规则解析实际路径，Windows 大小写等价。单文件路径逐层检查目录联接与软链。Worktree、Git 分支和初始提交记录在任务中，完成后保留；调用 `TaskManager.cleanupWorktree(taskId)` 可清理已结束且干净的任务树。Windows 实现先回收任务目录，再注销该 Worktree；分支保留。

## 运行时配置

| 环境变量 | 行为 |
| --- | --- |
| PIXEL_NET_CAFE_WORKER_TURN_BUDGET、PIXEL_NET_CAFE_WORKER_INPUT_TOKEN_BUDGET、PIXEL_NET_CAFE_WORKER_REPEAT_LIMIT | 初始值为 0、0、3。旧库首次补列读取环境配置，以后在系统设置中按房间调整，详见[托管工作代理预算](COORDINATION.md#托管工作代理预算) |
| PIXEL_NET_CAFE_WORKER_MODE | 默认 cli；disabled 停用生产 Runner。测试可注入 WorkerRunner |
| PIXEL_NET_CAFE_CODEX_ENTRY | Codex 原生程序或 JS 入口；Windows 默认当前用户 npm 的 @openai/codex/bin/codex.js |
| PIXEL_NET_CAFE_CODEX_HOME | 缺省沿用 CODEX_HOME 或 CLI 当前用户默认目录，使用已有 ChatGPT 登录 |
| PIXEL_NET_CAFE_PREFER_MXC | 默认 true。Windows 设为 false 时，新会话和续跑显式指定 windows.sandbox="elevated"，沿用 pnc 只读规则及后端操作审批。 |
| PIXEL_NET_CAFE_WINDOWS_DESKTOP | 默认沿用当前进程桌面；Windows 配置启动器后默认使用 WinSta0\Default，inherit 仍使用当前进程桌面 |
| PIXEL_NET_CAFE_DESKTOP_LAUNCHER | 可选，指定桌面时使用的本机 PowerShell 启动器脚本路径 |
| PIXEL_NET_CAFE_GEMINI_ENTRY | Gemini 原生程序或 JS 入口；Windows 默认当前用户 npm 安装位置 |

Worker 清除 API Key、管理令牌与桌面专属冲突变量。Codex 原生工具采用项目内只读权限配置，禁用原生 shell、插件和子代理工具。文件写入、删除、测试与发布由 CLI 的结构化操作请求交回后端。后端返回实际结果，再用原外部会话续做。CLI 没有操作请求时，保存实际回复。受控测试运行项目的 npm test，系统命令和项目测试使用 Codex 的无网络、只读项目沙箱。需要写入项目产物的测试可能因此失败，任务保留失败记录。

| 操作 | 后端处理 |
| --- | --- |
| 状态、项目文件读取、项目内测试 | 允许；读取和测试限定任务目录。read 只读不超过 2 MiB 的普通文件，结束事件仅记录目标、长度和是否还有下一页 |
| 修改独立 Worktree 当前任务分支 | change 任务允许；review 任务拒绝写入 |
| delete_file | 挂起并按具体路径审批，批准后移入 Windows 回收站 |
| modify_main_branch | 在原项目或其他分支写入时提交路径和内容预览，等待决定 |
| system_command | 提交实际 argv，批准后在项目沙箱执行 |
| external_publish | 提交 git push origin HEAD，批准后执行该次推送 |
| outside_workspace | 403 FORBIDDEN；越界目标无法通过审批放行 |

操作级审批绑定 Worker、Task、Session 和本次待执行操作。拒绝或过期会终止该操作；批准只唤醒对应等待者。中断任务会使未决单过期并释放席位。店长可以请求审批，决定由老板的 API-06 入口提交。Gemini CLI 使用禁用原生工具的策略，仅可将结构化调度请求交给后端。访问策略见 [Gemini CLI 官方文档](https://geminicli.com/docs/reference/policy-engine/)。

后端以独立监督进程持有 CLI 启动器句柄并监听父进程 IPC。正常中断或主服务意外退出都会终止整棵进程树。Windows 使用 taskkill 的 /T /F，POSIX 使用独立进程组。服务重开后将上次失联的任务落为 failed；真实错误、会话 ID 和已提交事件可追溯。

## Windows 常驻

`scripts/start-all.ps1` 在后端健康检查通过后写入 `server-port.pid` 和 `server.pid`，前端代理用 `web-backend-port.pid` 核对目标。自动发现要求进程仍存活。启动器会检查后端及共享包 dist 下的 JS 更新时间。

先执行上述两条构建命令。手动后台启动时使用 `pwsh -File apps/server/scripts/start-daemon.ps1`。脚本返回管理进程 PID；后端 stdout/stderr 追加到 data/server.log，设置 DATA_DIR 时随数据目录移动。访问 GET /api/health 检查启动结果。

需要开机自启时，由管理员运行 `apps/server/scripts/install-scheduled-task.ps1`，按提示提供持有 CLI 登录信息的 Windows 账号。任务在开机时以普通权限运行，最长运行时间不限，异常退出后重试。未登录的计划任务运行在非交互会话。计划启动器缺省使用 inherit，显式设置的桌面配置优先。交互桌面使用 WinSta0\Default。计划任务和手动守护进程应使用同一数据库的单个后端实例。

停止计划任务使用 `Stop-ScheduledTask -TaskName 'Pixel Net Cafe Backend'`。移除开机启动使用 `apps/server/scripts/uninstall-scheduled-task.ps1`。
