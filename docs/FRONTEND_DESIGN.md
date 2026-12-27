# PIXEL NET CAFE · 前端详细设计书（V1.1）

**版本：** V1.1（前后端文档拆分版 · 前端开发设计卷）  
**日期：** 2026-11-23  
**项目状态：** 设计定稿，待后端 P1/P3 契约落地后进入 P4 实施  
**技术栈：** React + TypeScript + Phaser 3 + Tailwind CSS + Zustand + HTTP / WebSocket  
**配套文档：** [后端与总架构设计](ARCHITECTURE.md)（后端运行时、进程管理、数据库与安全策略独立成卷，前端开发按需查阅）

---

# 1. 前端设计边界与已锁定全局决策

## 1.1 不可变契约（与后端对齐）

1. **四实体分离**：`Agent`（长期身份）、`Session`（持久上下文）、`Task`（任务实例）、`Seat`（纯可视化席位）解耦管理。角色视觉外观绑定 `Agent`，不绑定 `Seat`；释放 `Seat` 不丢 `Session`；排队 `Task` 不占 `Seat`。
2. **真实态呈现**：所有运行状态、进度汇报、模型与推理强度均来自 Backend。严格区分 `requestedModel / actualModel`、`requestedReasoningEffort / actualReasoningEffort` 及 `verification: confirmed | pending | unknown`，未确认字段统一明示 `未确认 / 未知 / 暂不可用`。
3. **双层信息分离**：Commander 突出当前目标与微型总进度；Worker 严格分离结构化 `ProgressReport` 与原始 `AgentEvent` 流。
4. **渲染与运行解耦**：主题切换、页面切换、工作台开关、浏览器关闭与重连均不得影响后台常驻进程；前端严禁直接拉起 Codex / Gemini 进程。

## 1.2 已锁定视觉与交互决策

| 决策维度 | V1.1 定稿规范 |
| --- | --- |
| **界面语言规范** | **前端 UI 统一采用简体中文**（导航、顶栏指标、按钮、悬停摘要卡、工作台、任务/历史/审批/设置页及全部状态与错误提示均使用自然简体中文）；仅品牌标识（`PIXEL NET CAFE`）、模型名称（如 `gpt-5.3-codex`）、文件路径、命令输出与代码 Diff 保留原始技术原文。概念图中的英文标注仅用于排版示意，实现时一律落地为中文 UI。 |
| **美学路线** | **Pixel-Hybrid**：画布内为 Crisp `2:1` 等距像素网吧，画布外 HUD 与工作台采用高可读现代开发界面（正文与代码区禁用低可读像素字体）。 |
| **白天全界面主题** | 暖色白天场景下，顶栏、侧栏、悬停摘要卡与工作台**同步切换为暖象牙浅色主题**；黄昏与夜晚自动平滑过渡至深色主题。 |
| **昼夜切换默认策略** | 默认开启**跟随本机时间（北京时间）在白天 / 黄昏 / 夜晚间自动平滑渐变**；顶栏保留三态手动覆盖开关与 `AUTO` 标记。 |
| **空闲席位槽（`free`）** | 按后端当前配置的最大并发数，在地板上渲染对应数量的**齐平嵌入式淡电源节点**（不摆空桌）。 |
| **Commander 目标牌** | 展示当前核心目标，并**附加微型子任务总进度条**（如 `2/4`）。 |
| **角色形象体系** | 参考 **ZipZipPipe 风格 AI 娘化视觉特征**像素化适配：Gemini 店长为**四芒星紫蓝渐变猫娘**；Codex/GPT Worker 为**银发白紫小龙娘家族**（按 `Agent` 区分个体发饰/丝带配色）。 |

---

# 2. 页面结构与导航体系

前端采用**“常驻场景底图 + 轻量全局框架 + 按需滑出分屏工作台 / 管理视图”**结构。切离网吧总览页时不销毁 Phaser 实例，仅暂停渲染循环以节省资源，切回零延迟恢复。

```text
┌──────────────────────────────────────────────────────────────────────────────┐
│ TopBar (48px): Logo | Local连接态 | 席位 X/Max | 排队 N | 审批红点 | 昼/昏/夜(AUTO) │
├──────┬───────────────────────────────────────────────────────────────────────┤
│ Rail │                                                                       │
│(56px)│                       Main Viewport (弹性主区)                         │
│      │                                                                       │
│ 网吧 │   [模式 A] 网吧总览：全幅 Phaser 2.5D 画布 + 浮动悬停卡 + 底部静默条     │
│ 任务 │   [模式 B] 分屏工作台：左 42%~44% 聚焦画布 + 右 56%~58% 滑出工作台      │
│ 历史 │   [模式 C] 管理视图：任务中心 / 历史记录 / 审批中心 / 系统设置          │
│ 审批 │                                                                       │
│ 设置 │                                                                       │
└──────┴───────────────────────────────────────────────────────────────────────┘
```

| 视图 | 形态 | 核心职责与数据来源 |
| --- | --- | --- |
| **网吧总览** | 默认全幅画布 | 2.5D 像素网吧、Commander 高台、动态 Worker 席位、地板空闲节点、墙面排队数、悬停卡片、相机缩放控制 |
| **Commander 工作台** | 点击店长高台 / 顶栏入口（右侧分屏抽屉） | 当前目标卡片 + 微型总进度、目标变更史、子任务树与 Worker 概览、下达/追加指令、模型核验条 |
| **Worker 工作台** | 点击 Worker 席位 / 任务跳转（右侧分屏抽屉，可最大化） | 角色像素头像/Seat/模型核验头 + 顶部固定 `ProgressReport` 卡 + 多 Tab（`Timeline` / `Diff` / `Tools` / `Session`）+ 底部 `Steer` 指令框 |
| **任务中心** | 左侧导航全视图 | 父子任务树、状态筛选、排队队列（明确标识“排队中 · 未占席位”）、创建/重试/中断与跳转工作台 |
| **历史记录** | 左侧导航全视图 | 历史与归档 `Session` 列表、按时间/项目/Agent 检索、只读会话时间线回放（Session Replay） |
| **审批中心** | 左侧导航 + 顶栏琥珀入口 | 删文件/改主分支/系统命令/对外发布等高风险操作审批队列、路径/命令/Diff 预览、批准/拒绝及审计日志 |
| **系统设置** | 左侧导航全视图 | 严格分区：**后端运行设置**（最大并发数、本地服务状态）与**前端显示偏好**（自动/手动昼夜、安静模式、像素缩放） |

---

# 3. 组件体系与前端状态架构

## 3.1 React + Phaser 3 + Zustand 单向数据流

```mermaid
flowchart LR
    WS["WebSocket / HTTP Client"] --> NORM["Event Normalizer & Coalescer (去重/按sequence排序/100ms合批)"]
    NORM --> DOMAIN["Zustand Domain Stores (agents/sessions/tasks/seats/approvals/progress)"]
    NORM --> EVBUF["useEventStore (按taskId分桶环形缓冲)"]
    DOMAIN --> REACT["React UI Layer (HUD / HoverCard / Workbench / Pages)"]
    EVBUF --> REACT
    DOMAIN --> BRIDGE["Scene Sync Bridge (只读订阅与差量同步)"]
    BRIDGE --> PHASER["Phaser 3 CafeScene (Tilemap / Sprites / Lighting / Camera)"]
    PHASER --> UISTORE["Zustand UI Store (hover / selection / themeTime / layout)"]
    UISTORE --> REACT
```

- **Store 职责边界**：
  - `useConnectionStore`：连接态（`connected / reconnecting / offline`）、`lastSequence`、本地服务心跳。
  - `useEntityStore`：完整镜像后端 `agents / sessions / tasks / queuedTaskCount / seats / progressByTaskId / approvals`。
  - `useEventStore`：高频 `AgentEvent` 隔离环形缓冲（单任务内存上限 2000 条，更早记录通过 `API-04` 分页拉取），不触发全局重渲染。
  - `useUiStore`：纯前端状态（当前路由、选中对象、分屏/最大化态、悬停投影坐标、`themeMode / timeValue`、`quietVisuals`）。
- **Phaser 约束**：`CafeScene` 只读订阅 `Scene Sync Bridge`，绝不直接发起 HTTP/WS 请求，也不维护业务真源。

## 3.2 目录与模块划分（`apps/web/src/`）

```text
apps/web/src/
├── api/            # HTTP 客户端、WebSocket 管理、断线快照与增量合批器
├── stores/         # useConnectionStore / useEntityStore / useEventStore / useUiStore
├── scenes/         # Phaser 3: BootScene / CafeScene / IsoGridLayout / SeatController / CharacterAnimator / LightingController / DispatchPulse
├── components/
│   ├── layout/     # AppShell / TopStatusBar / LeftNavRail / ConnectionBanner / BottomEventTicker
│   ├── cafe/       # PhaserCanvasHost / HoverSummaryCard / CanvasControlCluster / CompactRosterFallback
│   ├── workbench/  # WorkbenchDrawer / WorkbenchHeader / ModelVerificationStrip / ProgressReportCard / ActivityTimeline / DiffViewerPanel / ToolOutputPanel / SteerInputBar / CommanderGoalBoard
│   └── approvals/  # ApprovalBadge / ApprovalActionCard / ApprovalAuditTable
├── pages/          # OverviewPage / TasksPage / HistoryPage / ApprovalsPage / SettingsPage
└── themes/         # day/dusk/night 光照配置 JSON 与 CSS Variables Token
```

---

# 4. 等距 2.5D 像素网吧空间布局

## 4.1 网格与渲染基准

- **等距投影**：标准 `2:1` 像素网格，基准地砖 `64×32 px`，角色精灵 `32×48 px`，工位单元 `96×96 px`，HUD 角色头像 `48×48 px`。
- **渲染质量**：启用 `pixelArt: true` / `antialias: false` / `roundPixels: true`，保持像素边缘锐利；缩放优先使用离散阶梯（`1x / 1.5x / 2x / 3x`）防锯齿闪烁。
- **深度排序**：所有实体按 `depth = (isoX + isoY) * 100 + layerOffset` 排序：
  - `0` 地板与淡电源节点层
  - `10` 地毯与地板派单光纤层
  - `20` 桌椅后景与椅背层
  - `30` 人物角色精灵层
  - `40` 桌前桌面、显示器与状态信标层（确保人物入座后自然被桌面遮挡下身）
  - `80` 环境染色层与自发光光池层（Lightmap）
  - `95` 选中高亮框与 P0 常驻徽章（审批盾牌 / 错误红标）

## 4.2 四大空间分区与弹性扩容

1. **店长高台区（左后抬高 1 阶）**：永久常驻，放置 Gemini 猫娘店长的 L 型三屏总控台，上方悬浮**当前目标与微型总进度条（如 `2/4`）灯牌**。
2. **动态工位大厅（中央弹性网格）**：
   - 根据后端配置的最大并发数渲染对应数量的齐平地板淡电源节点（`slotIndex: 0 .. maxConcurrency - 1`）。
   - 默认并发 4 为 `2×2` 宽过道排布（工位间距留 `1.5` 格防止热区重叠）；调高并发（`6/8/12`）时按确定性算法向东南方向增排并平滑扩展地板与 `Camera Bounds`。
3. **窗景与状态墙（北/东墙）**：北墙大落地窗承载昼/昏/夜天色、日光柱与雨夜城市窗景；墙面配置挂墙排队牌（`QUEUE: N`，点击跳转任务中心排队列表）；角落本地服务机柜呼吸灯同步反映 Local Backend 心跳。
4. **入口动线区（右下角）**：收口空间层次，承载轻量化进出视觉引导。

---

# 5. 动态席位动画状态机

严格绑定后端 `SeatStatus`（`free | allocated | active | releasing`），动效短促（`≤ 650ms`）、可中断、快照恢复直接跳过入场动画。

```mermaid
stateDiagram-v2
    [*] --> free
    free --> allocated: "Seat 分配 (600ms: 节点脉冲→线框实体化→入座)"
    allocated --> active: "Worker 进入 running (屏幕与信标激活)"
    active --> releasing: "任务结束释放 (650ms: 结算微光→起身淡出→收回节点)"
    releasing --> free: "收回完成 (还原淡电源节点)"
    releasing --> allocated: "快速复用中断 (跳过拆桌, 300ms 换人交接)"
    free --> active: "首屏/重连快照恢复 (跳过动画直达终态)"
```

| 状态 | 耗时 | 视觉细节与边界处理 |
| --- | --- | --- |
| **`free`** | 常态 | 齐平地板嵌入式淡电源节点，悬停仅提示 `空闲席位槽` |
| **`allocated`** | `600ms` | `0–200ms` 节点亮青色脉冲 → `200–450ms` 双屏编程舱从蓝图线框垂直实体化 + 少量像素光粒 → `450–600ms` 开机条纹屏点亮、小龙娘淡入落座；若启动耗时较长保持自检帧 + 白色呼吸信标 |
| **`active`** | 持续 | 实体工位常驻；角色姿态、屏幕纹理与桌角信标灯由真实 `Task` 状态与 `AgentEvent` 驱动 |
| **`releasing`** | `650ms` | `0–250ms` 按任务终态闪现单帧微光（`completed` 绿勾 / `failed` 或 `cancelled` 暗橙红关机），小龙娘合上终端起身挥手淡出（代表归档离席而非销毁）→ `250–650ms` 桌椅线框化平缓收回为地板淡电源节点；期间若被新任务复用，直接取消收回并切 `300ms` 换人交接 |

---

# 6. 白天、黄昏、夜晚三态与全界面联动过渡

## 6.1 单一连续光照参数驱动

由 `timeValue ∈ [0.0, 1.0]`（`0.0 = Day`、`0.5 = Dusk`、`1.0 = Night`）统一驱动：
- **默认自动模式**：按本机北京时间平滑映射（`07:00–16:30` 白天，`16:30–19:30` 经黄昏过渡至夜晚，`19:30–06:00` 夜晚，`06:00–07:00` 晨光过渡），每 5 分钟微步插值。
- **手动覆盖**：顶栏三态切换按钮触发 `1200ms easeInOutCubic` 补间，可随时一键切回 `AUTO`。
- **四层零重载渲染**：`Base Diffuse` + `Window Sky & Sunbeam` + `Ambient Multiply Tint` + `Emissive Lightmap（ADD 混合）`，仅插值着色/透明度与 CSS 变量，零贴图重载。

## 6.2 三态全栈配色表

| 视觉层 | 白天 Day (`0.0`) | 黄昏 Dusk (`0.5`) | 夜晚 Night (`1.0`) |
| --- | --- | --- | --- |
| **场景环境染色** | `#FFFDF8`（暖木日光） | `#E4B39A`（落日暮影） | `#475888`（深靛冷夜） |
| **窗外天空与光柱** | 浅蓝晴空 + 斜射暖金日光柱（`alpha 0.22`） | 珊瑚橙→暮紫夕阳 + 拉长光束（`alpha 0.28`） | 深夜像素城市窗景 + 可选微雨丝 |
| **屏幕与灯具发光** | 屏幕微光（`0.15`），台灯/霓虹关 | 屏幕与暖台灯渐亮至 `0.55`，霓虹半亮 | 青/紫屏幕光池、暖钨丝台灯、`NET CAFE` 霓虹全亮（`1.0`） |
| **HUD / 悬停卡 / 工作台** | **暖象牙浅色**：顶栏 `#F6F3EC`、工作台 `#FAF8F3`、卡片 `#FFFFFF`、边框 `#E4DED3`、文字 `#1E2430` | 深暖灰过渡态：`#1E1B24` 底 + 暖琥珀描边 | 深冷石板暗色：`#0E131F` 底 + 青/翡翠高对比语义色 |

---

# 7. AI 娘化角色体系与状态视觉区分

参考 **ZipZipPipe 风格 AI 娘化设计特征**进行像素化转译，确保角色物种轮廓一眼区分主从、发饰配色一眼区分多 Worker、硬件信标一眼区分运行态。

## 7.1 Commander 与 Worker 角色及工位规格

| 维度 | Commander · Gemini（四芒星猫娘店长） | Worker · Codex / GPT（银发小龙娘员工家族） |
| --- | --- | --- |
| **头饰与物种特征** | 猫耳 + 猫尾、弯曲呆毛、紫蓝至粉渐变双丸子头长发、左侧闪亮双四芒星发卡、异色瞳（右洋红 / 左琥珀金） | 银白色长发、一对白紫色小龙角、椅后露出的小龙尾 |
| **岗位服饰** | 深蓝×纯白分离袖上衣 + 四芒星店长小马甲 + 星芒通讯耳麦 | 白紫基调机能开发外套/连帽披肩 + 紫色内搭 + 头戴式开发耳机 |
| **多 Worker 区分** | 唯一常驻，无需变体 | 共享银发龙角龙尾家族基因，按 **`Agent` 长期身份**分配个体发饰/丝带色与发型变体（换 Seat 不换装）：<br>• `Variant A`：淡紫双马尾<br>• `Variant B`：翡翠绿低马尾<br>• `Variant C`：晴空蓝披肩发<br>• `Variant D`：琥珀金侧编发<br>*(并发超 4 时循环扩展低饱和配饰色)* |
| **工位与电脑** | 左后抬高 1 阶木台 + L 型三屏总控台 + 紫金边灯 + 上方**目标与微型进度条灯牌** | 平层双屏编程舱 + 工位号牌（`#01`）+ 右前角**物理状态信标灯柱** |
| **工作台头像** | `48×48` 像素精绘店长头像 | 对应个体变体的 `48×48` 像素精绘小龙娘头像 |

## 7.2 真实事件到角色与屏幕动画映射

| 真实状态 / 事件 | 角色动画与表情 | 电脑屏幕帧 | 桌角信标灯 | 画布徽章 |
| --- | --- | --- | --- | --- |
| `Task: starting` | 戴好耳机、准备敲键 | 开机自检条纹帧 | 白色慢呼吸 | 无 |
| `Task: running`（常规） | 平稳敲键、龙尾轻摆 | 代码滚动帧 | 翡翠绿常亮 | 无 |
| `Event: tool_start` | 身体微前倾加速敲键 | 青蓝终端命令帧 | 天青轻脉冲 | 无 |
| `Event: file_change` | 单次轻点头 | 红绿 Diff 条纹闪 `500ms` | 主态微闪 | 无 |
| `Task: waiting / approval` | 停手举手抬头望向老板 | 琥珀锁定等待屏 | **琥珀黄呼吸** | **常驻琥珀盾牌（直点审批）** |
| `Task: failed / error` | 停手扶额 / 眩晕小圈 | 暗红报错帧 | **珊瑚红常亮** | **常驻红感叹号** |
| `Task: completed` | 开心挥手后起身 | 绿勾微光帧 | 绿光渐灭 | 无（转 `releasing`） |
| `Commander` 派单 / 待命 | 派单指向目标 + `400ms` 地板光纤脉动；待命轻呷咖啡 | 全景波纹待机屏 | 紫金常亮 | 上方保留当前目标与微型进度条 |

---

# 8. 悬停摘要卡片与分屏工作台规范

## 8.1 L1 悬停摘要卡片

- **交互防抖**：悬停 `180ms` 淡入、移开 `120ms` 消失，鼠标移入卡片保持展开；基于投影坐标执行四边碰撞翻转（Flip & Clamp），不遮挡人物本体。
- **Commander 卡片**：像素头像 + 运行圆点 + **当前目标** + 微型总进度条 + 辖下运行/排队/待审批计数 + 模型核验态 + `点击打开店长工作台`。
- **Worker 卡片**：对应小龙娘像素头像 + `Agent 名称 / Seat #N / Task 状态` + **真实模型核验行**（已确认示绿勾；路由变化标 `Req → Act`；未确认明示 `未确认 / 未知`）+ 任务标题与耗时 + `ProgressReport` 单行目标与进行中（有阻塞置顶高亮）+ 最近 1 条节流活动 + `点击打开工作台`（待审批时并列显示 `去审批`）。

## 8.2 L2 点击进入分屏工作台

- **聚焦协作**：点击席位后右侧滑出工作台（默认 `56%–58%`，支持拖动分栏与一键最大化）；左侧 `42%–44%` 画布 `350ms` 平滑居中该席位并亮起等距选中框，外围柔和压暗，直接点击左侧其他席位可零延迟切换。
- **Worker 工作台布局（双层严格分离）**：
  1. **Sticky Header**：`48×48` 角色像素头像、身份、`Seat` 绑定态（历史只读示 `席位已释放`）、`会话 ID / 任务 ID`、完整 `ModelMetadata` 核验条（含路由变更提示）、`中断` / `重试` 按钮。
  2. **顶部固定折叠卡（进度汇报）**：独立展示 `当前目标`、`已完成`、`正在处理`、`阻塞原因`、`下一步计划` 与更新时间。
  3. **主内容多 Tab**：
     - `实时活动`：虚拟滚动列表 + 连续同类事件自动折叠 + 类型筛选 + 自动滚底锁（历史翻页调用 `API-04`）。
     - `文件改动`：左文件变更树（`API-05` 摘要）+ 右语法高亮单栏/分栏 Diff 对比（按需拉取单文件）。
     - `终端与工具`：集中查看命令输入输出、退出码与耗时。
     - `会话历史`：查看同一 `Agent/Session` 下的历史任务记录。
  4. **Sticky Bottom Bar**：`追加指令` 输入框（按后端任务可接收态控制可用性）。
- **Commander 工作台布局**：顶部当前目标与总进度条 + 目标变更史 + 模型核验条 + 下达新任务输入栏；主区 Tab 包含 `调度总览（子任务树 + Worker 卡片）`、`对话与汇总`、`待审批请求`、`历史目标`。

---

# 9. 高并发视觉防噪与多窗口响应式适配

## 9.1 四道防噪防线

1. **四级事件分流**：
   - **P0（`approval / error`）**：唯一允许在画布工位上方挂出常驻浮动徽章。
   - **P1（`Seat` 生灭 / `Task` 启停 / `dispatch_task`）**：触发核心席位动画与单次 `400ms` 地板光脉。
   - **P2（`tool_start/end` / `file_change` / `progress`）**：仅静默切换角色姿态与屏幕像素帧，**绝不冒文字气泡**。
   - **P3（`message` 分片 / stdout）**：完全跳过画布层，仅入 `useEventStore` 环形缓冲，打开对应工作台时增量渲染。
2. **合批与最小停留**：WS 入口 `100ms` 节流合批与按 `sequence` 去重；角色姿态设 `500ms` 最小停留时间，杜绝高频抽搐。
3. **空间预算上限**：同屏最多 1 张悬停卡、最多 2 条派单光脉，禁止弹出遮挡画布的 Toast 堆栈（底部动态条仅保留 1 行静默摘要）。
4. **虚拟滚动 + 安静模式**：Timeline 强制虚拟列表并自动归并连续同类低级事件；提供一键**安静模式**（关闭光脉、粒子与雨丝）。

## 9.2 多窗口响应式矩阵

| 断点 | 适用场景 | 导航与顶栏 | 画布与工作台协作 | Phaser 缩放策略 |
| --- | --- | --- | --- | --- |
| **`XL` ≥ 1600px** | 2K/4K/超宽屏 | 左侧展开栏（`192px`） | 分屏 `48% / 52%`，工作台内支持 `时间线 \| Diff` 双栏并排 | 整数倍率 `2x / 3x` |
| **`LG` 1280–1599px** | 1080p 标准桌面（基线） | 左侧图标轨（`56px`） | 分屏 `42%–44% / 56%–58%`（可一键最大化） | `1.5x / 2x` + 拖拽缩放 |
| **`MD` 900–1279px** | 半屏分屏 / 笔记本 | 左侧 `52px`，次要指标折叠 | 工作台转为**右侧覆盖抽屉（`80%`）**，防止画布被压扁 | 自动 `Fit All` + 边界锁 |

布局最小宽度为 900px。更窄的窗口通过横向滚动查看桌面界面，打开的工作台单独铺满视口，便于阅读回执和用量。

Phaser 画布通过 `Phaser.Scale.RESIZE` + `ResizeObserver` 实时响应容器尺寸变化，分屏抽屉开合时平滑重算选中工位居中坐标。

---

# 10. 像素素材清单（对应 `assets/` 目录）

| 目录 | 资产项 | 规格说明 |
| --- | --- | --- |
| `assets/environment/` | 暖木地板/墙体、大落地窗、晴/暮/夜三态窗景、雨丝、咖啡吧台、绿植、本地服务机柜、排队灯牌、`NET CAFE` 霓虹灯牌 | 2:1 等距 `64×32` 基准网格；漫反射与 `_emissive` 分层出图 |
| `assets/furniture/` | Commander 高台与 L 型三屏台、目标进度灯牌、Worker 双屏编程舱（拆前/后景两层）、地板淡电源节点、4 帧蓝图生成动画、状态信标灯柱、7 种屏幕纹理 | `96×96` 单元图集；屏幕状态纹理独立叠加 |
| `assets/characters/commander/` | Gemini 猫娘店长（紫蓝粉渐变发、猫耳猫尾、四芒星发卡、异色瞳、店长马甲） | `32×48` 精灵表（待命喝咖啡/派单/巡视/完成，各 4–6 帧）+ `48×48` HUD 像素头像 |
| `assets/characters/workers/` | Codex/GPT 银发小龙娘家族 × 4 基础变体（淡紫/翡翠/晴空蓝/琥珀金发饰丝带，共享银发+白紫龙角+龙尾） | 每套 `32×48` 精灵表（准备/常规敲键/高速工具/举手审批/出错眩晕/完成淡出，各 4–6 帧）+ 对应 `48×48` HUD 头像 |
| `assets/themes/` & `assets/ui/` | 昼/昏/夜光照 JSON、暖象牙浅色与深冷暗色 CSS Token、日光柱与光池纹理、16/24px 像素微图标集 | 参数化配置 + 清晰矢量/整数像素双备 |

---

# 11. 交互规范、快捷键与后端对接契约

## 11.1 快捷键与断线/审批闭环

- **快捷键**：`Esc` 关闭工作台/取消聚焦；`0` 聚焦店长、`1–9` 切换活跃 Worker；`F` 画布一键全览（`Fit All`）；`T` 手动切换昼/昏/夜（再次循环回 `AUTO`）。
- **断线重连**：WS 断开超 `1.5s` 时顶栏显示温和琥珀条`本地服务重连中（后台任务不受影响）`；重连后先消费 `API-01` 快照再补齐 `lastSequence` 后增量事件，无闪烁直达终态，不丢失用户当前打开的工作台 Tab。
- **审批闭环**：点击席位琥珀盾牌或顶栏红点 → 展示来源、命令/路径与风险类别 → 点击批准/拒绝带 `idempotencyKey` 提交 `API-06` 并置为`等待后端确认...` → 收到后端审计回执后撤除徽章。

## 11.2 前端消费的后端契约速查（详见后端卷 §10.2）

- **`API-01`** 原子全量快照（`GET /api/snapshot` 或 WS 首帧 `snapshot`）：含 `latestSequence`、Commander 目标与子任务进度、活跃实体、`queuedTaskCount`、`seats`、`pendingApprovals`、`progressByTaskId`、`runtimeSettings`。
- **`API-02`** `Seat.slotIndex`：确定性网格落位序号。
- **`API-03`** `seat_change` / `queue_change` WS 实时推送：驱动席位生灭与排队牌更新。
- **`API-04`** `GET /api/tasks/:taskId/events?beforeSeq=&limit=&types=`：Timeline 分页回溯与筛选。
- **`API-05`** `.../diff/summary` + `.../diff/file?path=`：Diff 目录与单文件按需拉取。
- **`API-06`** `POST /api/approvals/:id/decision`：幂等审批与后端确认回执。
- **`API-07`** `GET / PUT /api/settings/runtime`：仅持久化最大并发数等后端设置；纯前端视觉偏好存 `localStorage`。

---

# 12. 视觉概念定稿参考

可通过 [前端演示预览](../apps/web/README.md) 查看实现效果，并从 [美术资产清单](../assets/README.md) 查阅及导出场景资产。界面文案按 §1.2 使用简体中文 UI。

1. V1.1 主界面：暖色白天、AI 娘化角色、暖象牙浅色 HUD、目标进度条和空闲地板节点。
2. 冷色夜晚霓虹氛围与派单光纤脉动。
3. 分屏工作台双层结构：夜间深色，白天同步切为暖象牙浅色。
4. 昼/昏/夜三态光照渐变与动态席位四态动画。
