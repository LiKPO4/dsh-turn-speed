# dsh-turn-speed

给 [DeepSeek Harness](https://github.com/deepseek-ai) 桌面版加一枚**「本轮解码速度」** pill：每条回复的操作行显示这一轮的 tok/s 和产出它的模型。

![DSH](https://img.shields.io/badge/DSH-%E2%89%A50.2.2--0-blue) ![license](https://img.shields.io/badge/license-MIT-green)

```
⚡ 171 tok/s · from deepseek-v4.1-flash
```

悬停可看明细：`输出 62602 tok · 解码 364.7 秒`。

## 安装

### 从「发现」安装（可一键更新）

1. 侧栏 → **插件** → **发现** → **添加索引源**
2. 填入本仓库的索引地址：
   ```
   https://raw.githubusercontent.com/LiKPO4/dsh-turn-speed/main/market/index.json
   ```
3. 找到 **Turn Speed** → **安装** → 重启 DeepSeek Harness

之后有新版本时，同一张卡片会显示**更新**，点一下即可。

### 手动安装

侧栏 → **插件** → **添加插件**，填本仓库（或已解压目录）的路径：

- 本地目录：`D:/path/to/dsh-turn-speed`
- Git 地址：`https://github.com/LiKPO4/dsh-turn-speed.git`

装完重启应用生效。

> 依赖 `zod`，从 Git/注册表安装时由 pnpm 自动拉取；若手动复制目录，请一并带上 `node_modules`。


## 回合结束桌面通知（v1.3.0 起）

插件详情页新增一个开关（默认关闭）：

1. 打开侧栏 **插件 → 已安装 → 本轮速度**，在描述下方找到 **「回合结束时发送桌面通知」**；
2. 把开关切到开启——开启瞬间会立即弹出一条示例通知，方便确认系统没拦截；
3. 之后任意会话一轮跑完时都会弹一条 Windows 桌面通知：
   - 标题：`DSH · 回合完成`
   - 正文：`183 tok/s · 来自 k3.2-flash`（该轮速度与所用模型，不带闪电符号）
   - 点击通知会还原（若已最小化）并把 DSH 窗口切到前台（通过插件自带的本地接口 `/turn-speed/focus` 调 Windows 窗口置前，不依赖可能被系统忽略的 window.focus()）；开关关闭期间不会发任何通知。另有 **「轮次结束仍显示上轮速度」** 开关（默认开启）：让输入框下方的速度指示在回合结束后保留最后一轮的速度，不空位。另有 **「应用处于前台时不弹出」** 开关（默认关闭）：开启后仅当窗口最小化、在后台或无焦点时才通知。

设置面板里另有 **「发送测试通知」** 按钮，随时可以测。若没收到弹窗，检查 Windows「设置 → 系统 → 通知」里 DeepSeek Harness 是否允许通知，以及「专注助手 / 免打扰」是否开启。

## 它是怎么算的

**Host 半侧**注册一个 `turnSpeed` 会话投影（`ctx.sessionProjections.register`），把会话日志折叠成**每轮**的解码窗口：

| 事件 | 作用 |
| --- | --- |
| `step/start` | 开启一步，清空该步首 token 边界 |
| `assistant/attempt` | 失败重试仍携带流；首个非空 delta 定为该步首 token |
| `assistant/message` | `event.time - 首token时间` 累加进该轮 `decodeMs`，`usage.outputTokens` 累加进 `decodeTokens`；同时记录 `message.source` 的 `{provider, model}` |
| `turn/end` | 该轮定稿，写入 `turns[]` |

首 token 的定义与宿主自己的 `sessionStats` **逐字段一致**（首个非空 delta，packed run 用 `dt` 还原成员时间），所以数字与 composer 底部那枚官方 tok/s 同源。按轮求和后与官方 pooled 折叠**逐毫秒相等**（`test/replay.mjs` 可复现）。

**Client 半侧**只渲染，不折叠日志：

- `conversation.chat.turnTail` → 每轮结算速度 + 模型名
- `conversation.composer.dock` → 运行中该轮的实时估值

### 实时估值为什么要设上限

持久化日志里没有「正在输出的那一步」的 token 数（usage 成稿才上报），所以流式阶段按 `字符数 × 标定比例` 估算，标定优先用本轮已结算步骤、回退整个会话、再回退常数 0.34。

估算**只能微调结算值**，不会自己跑飞：

- 有结算值时，估值超过结算值的 1.5 倍即退回结算值；
- 没有结算值时，需流式窗口满 4 秒且结果 ≤600 tok/s 才显示；
- 所有投影字段先过有限性校验，`undefined`/`NaN` 当 0 处理。

早期版本在 `open.decodeMs` 读到 0 时分母塌缩，出现过 `14067 tok/s`。这几道上限就是为此加的。

## 主题与样式

只用 DSH 主题的真实别名 token（`--dsw-alias-state-business-primary`、`--dsw-alias-label-tertiary`），带兜底链；不 require 任何 Harness 客户端包，只依赖平台基座的 `react`。

## 开发

```bash
node --test test/          # 或 npm test
```

| 测试 | 覆盖 |
| --- | --- |
| `test/replay.mjs` | 真实会话日志重放，断言按轮求和 == 官方 `sessionStats` 折叠 |
| `test/live-speed.test.mjs` | 估算不爆炸：健康值、零窗口、`NaN`、跨轮 partial |
| `test/turn-tail.test.mjs` | slot 组件渲染，`TurnLocation` 对象与裸数字两种 `turn` 形态 |
| `test/model-suffix.test.mjs` | 模型名后缀，含空/缺失 route |

改完文件后重启应用即生效（profile 以 `link:` 引用源目录）。

## 兼容性

- DSH Desktop **0.2.2+**，预发布版也算（`engines.dsh` 为 `>=0.2.2-0`；纯 `>=0.2.2` 不匹配 `0.2.2-rc.*`，这是 SemVer 预发布规则）
- 不修改 `resources/app.asar`，官方升级不影响本插件

## License

MIT