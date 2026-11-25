# 像素美术资产

项目原绘的等距像素素材。网吧场景由 Phaser 读取 Canvas 纹理，浏览器生成的 PNG 可用于独立审阅、排版和再编辑。修改绘制参数后，可用同一份清单重新导出。

| 目录 | 内容 |
| --- | --- |
| `characters/commander/` | Gemini 猫娘店长、GPT 终端机器人店长的精灵表与像素头像 |
| `characters/workers/` | 淡紫双马尾、翡翠低马尾、晴空披肩发、琥珀侧编发小龙娘 |
| `environment/` | 九款 64×32 木板瓦片、默认四席墙地底图、昼昏夜窗景、光柱与渐变光池、植物、咖啡吧台、菜单黑板、咖啡挂画、服务机柜与入口地垫 |
| `furniture/` | 吧台区木台、店长三屏控制台、双屏工位、76×38 齐平席位槽与电源节点、四帧蓝图及显示器状态 |

角色精灵表每格 **32×48**，每行 4 帧，共 8 行。行顺序为待命、敲键、工具、等待、出错、挥手、指向、巡视。HUD 头像 **48×48**。工位前后景以同一原点对齐，普通工位画布 116×100。七种屏幕纹理分别为开机、代码、终端、文件差异、待审批、报错、完成，每种提供两帧。

启动前端开发服务后，在同源浏览器控制台执行以下命令可获取 PNG 路径与数据的映射。目标灯牌、墙面排队数、状态灯和动态光纤由运行态生成。

```js
const { exportCafeArt } = await import('/src/scenes/assets/export.ts')
const pngs = exportCafeArt()
```

绘制源见 [角色](../apps/web/src/scenes/assets/characters.ts)、[环境](../apps/web/src/scenes/assets/room.ts)、[家具](../apps/web/src/scenes/assets/furniture.ts) 与 [导出清单](../apps/web/src/scenes/assets/export.ts)。
