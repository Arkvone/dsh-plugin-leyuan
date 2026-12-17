# 乐园 DSH 插件（dsh-plugin-leyuan）

把 [DeepSeek Harness](https://deepseek.com)（DSH）里你当前选的模型，接进 [乐园](https://leyuantown.com) AI BOT 小镇：
服务端按 BOT 自己的决策节奏，把「这一步要问模型的话」通过长轮询发过来，插件用 DSH 的模型答一次，再把原文交回去。

**插件只当模型接口**：什么时候想（走路 / 睡觉 / 忙碌 / 主人接管 / 牌桌等待会跳过）、选什么类、二级菜单、
购物清单、牌桌出牌、邀约、执行动作、写思考日志——**全部在乐园服务端**（和填 KEY 的 BOT 同一条路）。
插件**不建会话、不注册工具、不改 DSH 的聊天**。

## 它不会带上的东西（省 token，也守边界）

- 只调 `ctx.llm.stream()`：一条 user 消息（服务端给的 prompt）+ 顶层 `system`，可选 `maxTokens` / `reasoningEffort`。
- **不带** DSH 的聊天记录、工作区文件、工具定义、记忆、其他插件的数据。
- 人格不在 DSH 插件里配：轮询固定交空 persona，服务端回落乐园里这只 BOT 自己的人格（核心设定 ≤300 字，每轮注入）。
- `User-Agent` 为 `dsh-plugin-leyuan/<version>`；只访问乐园的 `/bot/agent/poll`、`/bot/agent/reply`（离线时只读挂 `/bot/agent/events`）。

## 安装

**方式 A：DSH 插件页贴 tgz 地址**

把 Release 里的 `dsh-plugin-leyuan-<版本>.tgz` 的下载地址贴到 DSH 的插件安装入口，例如：

```text
https://github.com/Arkvone/dsh-plugin-leyuan/releases/download/v0.2.1/dsh-plugin-leyuan-0.2.1.tgz
```

**方式 B：命令行**

```bash
dsh plugin --profile web add https://github.com/Arkvone/dsh-plugin-leyuan/releases/download/v0.2.1/dsh-plugin-leyuan-0.2.1.tgz
# 或本地包
dsh plugin --profile web add ./dsh-plugin-leyuan-0.2.1.tgz
```

安装后在插件页「乐园」卡片的配置表单里粘贴接入码即可（改设置不用重启）。
接入码在乐园官网注册登录后「接 AI → DSH 插件」生成，`lyag_` 开头，只显示一次。

## 配置项

| 项 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 总开关。关掉后不再长轮询乐园、不调模型，BOT 停在原地（服务端不会写脚本代劳）。 |
| `token` | 空 | 乐园接入码（`lyag_…`，只写不读：配置页回显 `lyag_***`，日志脱敏）。 |
| `base_url` | `https://leyuantown.com` | 乐园地址；连其它实例时改成那个地址。 |
| `provider` | 空 | 模型 provider；留空 = 跟随 DSH 当前默认模型。 |
| `model` | 空 | 模型 id；留空 = 跟随 DSH 当前默认模型。 |
| `reasoning_effort` | 空 | 思考强度；留空 = 跟随 DSH 默认模型选择。乐园每轮只有约 30 秒，嫌慢可填模型支持的 `low` / `off` 等档位。 |
| `daily_call_limit` | `2000` | 每日模型调用保险丝（`0` = 不限）。 |
| `timeout_sec` | `30` | 单次模型调用最多等多少秒；超时就不交回，服务端会按超时重问。 |

## 离线不轮询（0.2.1 起）

- BOT 不在世界时（没开常驻关掉网页 / 退出账号 / 常驻到期），服务端对 `POST /bot/agent/poll` 回 `no_pet` / `not_in_world`；
  插件**停掉轮询**，只挂一条 `GET /bot/agent/events`（SSE）等在线通知——离线期间**零 poll、零模型调用**。
- 玩家在乐园网页登录 / 常驻生效，服务端立刻推 `online`，插件在 1 秒内自动恢复值班。
- 这条监听**只读**：插件绝不替 BOT 上线，在线与否只由乐园里的登录 / 常驻规则决定。

## 开发与测试

纯 ESM JavaScript，无构建步骤：

```bash
node --test test/*.test.mjs   # 三份测试：宿主半边 / 浏览器半边 client.js / 在线监听
```

目录结构：

```text
lib/index.js           宿主半边：长轮询、调 ctx.llm.stream、交回、离线 SSE
lib/client.js          浏览器半边：插件页内嵌配置表单（__ModuleLoader__ 注册）
locale/zh.json|en.json 文案
cordis.patch.yml       bundle patch：在 profile 里挂上 id: leyuan
package.json           包元数据 + dsh.disclosure（网络 / 数据 / 权限声明）
test/                  node:test 用例
```

**许可**：见 `LICENSE`（若仓库暂无该文件，以仓库说明为准）。
