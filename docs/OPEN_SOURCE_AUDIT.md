# 开源审计

第二阶段延用第一阶段的依赖清单。Git Worktree / Diff、JSONL 解析、MCP stdio 与 HTTP 桥接使用 Git CLI、Node.js 标准库及项目已有依赖。Windows 默认沿用当前进程桌面；指定桌面时使用 `PIXEL_NET_CAFE_DESKTOP_LAUNCHER` 配置的本机 PowerShell 启动器。仓库内实现进程监督与常驻脚本，未打包本机启动器、Codex CLI 或 Gemini CLI。

## 第一阶段记录

审计日期为 2026-11-23。五个参考项目用于核对设计思路。本阶段的数据库、调度器、适配接口与事件引擎由本仓库实现，运行依赖见下表。

## 参考项目与 Windows 适配

| 参考项目 | 上游许可 | 本项目的复用边界与 Windows 决策 |
| --- | --- | --- |
| ReevesAgents | Apache-2.0 | 参考注册状态与终端生命周期。P2 将进程所有权交给 Windows Runner，统一处理退出、终止与孤儿进程。第一阶段没有引入 Winmux 或 ConPTY。 [上游](https://github.com/mertkayacs/reevesagents) |
| Cezar | MIT | 借鉴任务队列、父子关系和工作目录生命周期。以 SQLite 事务领取本机席位，优先级高者先执行。 [上游](https://github.com/open-mercato/cezar) |
| CCManager | MIT | 参考追加事件、快照与游标重放。单机 SQLite 的全局序号直接用于浏览器恢复，数据库关闭与进程退出独立于浏览器连接。 [上游](https://github.com/luyi256/CCManager) |
| Agent Mission Control | README 的 License 段声明 MIT | 借鉴事件、状态归约与场景展示分层。后端输出跨平台 JSON，像素图像和场景代码由前端维护。本阶段未复制其代码或美术资源。 [上游声明](https://github.com/glglak/agent-mission-control#license) |
| dmux | MIT | 参考 Worktree 的创建、独立目录和 Diff 审阅。Windows 的盘符、空格及进程退出后的文件占用由 P2 的 Git 适配实现处理。P1 不要求 tmux。 [上游](https://github.com/standardagents/dmux) |

本机已有的 Gemini → Codex 链路在第二阶段通过 Adapter 接入。本阶段默认无 Runner，派单或店长命令返回 HTTP 503。Windows 实测环境为 Node.js 24.13.0、better-sqlite3 12.11.1、SQLite 3.53.2。原生扩展随目标 Node ABI 安装，数据路径相对仓库根目录解析。

## 工作区直接依赖

按根目录及六个工作区的 `package.json` 枚举，版本来自 `package-lock.json`，并与已安装包的版本核对。许可取自已安装包元数据。dev 表示开发依赖。

| 依赖 | 声明范围 | 锁定版本 | 许可 | 使用位置 |
| --- | --- | --- | --- | --- |
| @fastify/cors | ^10.0.2 | 10.1.0 | MIT | server |
| @fastify/websocket | ^11.0.2 | 11.3.7 | MIT | server |
| @tailwindcss/vite | ^4.0.14 | 4.3.5 | MIT | web (dev) |
| @tanstack/react-virtual | ^3.13.0 | 3.14.28 | MIT | web |
| @types/better-sqlite3 | ^7.6.13 | 7.6.13 | MIT | database (dev) |
| @types/node | ^22.15.0 | 22.20.5 | MIT | root (dev) |
| @types/react | ^19.0.10 | 19.3.0 | MIT | web (dev) |
| @types/react-dom | ^19.0.4 | 19.3.0 | MIT | web (dev) |
| @types/ws | ^8.5.14 | 8.18.2 | MIT | server (dev) |
| @vitejs/plugin-react | ^4.3.4 | 4.7.0 | MIT | web (dev) |
| better-sqlite3 | ^12.4.1 | 12.11.1 | MIT | database |
| drizzle-orm | ^0.41.0 | 0.41.0 | Apache-2.0 | database |
| fastify | ^5.2.1 | 5.12.8 | MIT | server |
| lucide-react | ^0.483.0 | 0.483.0 | ISC | web |
| phaser | ^3.88.2 | 3.90.0 | MIT | web |
| react | ^19.0.0 | 19.3.1 | MIT | web |
| react-dom | ^19.0.0 | 19.3.1 | MIT | web |
| tailwindcss | ^4.0.14 | 4.3.5 | MIT | web (dev) |
| tsx | ^4.19.3 | 4.23.15 | MIT | root (dev) |
| typescript | ^5.8.2 | 5.9.3 | Apache-2.0 | root (dev) |
| vite | ^6.2.2 | 6.4.6 | MIT | web (dev) |
| vitest | ^3.1.1 | 3.2.7 | MIT | root (dev) |
| ws | ^8.18.1 | 8.23.0 | MIT | server (dev) |
| zod | ^3.24.2 | 3.25.76 | MIT | server、web、config、protocol |
| zustand | ^5.0.3 | 5.1.0 | MIT | web |

Lucide 的包清单标注 ISC，随包 LICENSE 另列出早期 Feather 图标的 MIT 版权声明。分发时保留该文件。TypeScript、Drizzle 的包采用 Apache-2.0，随包许可证与适用的 NOTICE 随分发保留。

内部包均为私有工作区，版本 `0.1.0`。server 依赖 config、database、protocol、shared，web 依赖 protocol、shared，database 和 protocol 依赖 shared。根工作区、shared 等清单未声明本项目对外许可。
