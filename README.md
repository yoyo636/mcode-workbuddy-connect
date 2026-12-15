# WorkBuddy 连接器 · MiniMax Code

把 WorkBuddy（国内版 / 国际版）的模型接入 **MiniMax Code**，并管住账号、额度、模型开关、推理档位与每日签到。

仓库根目录就是 **MiniMax Code 插件包**（`.minimax-plugin/plugin.json` 在根），所以在 MiniMax Code 的「插件 → 创建 → 导入插件」里直接填仓库地址即可：

```
https://github.com/yoyo636/mcode-workbuddy-connect
```

模型接入扩展（model access extension）在 `model-access-extension/` 目录里，由 `model_access_extension` 工具从本地路径安装。

上游协议移植自 [masknull/dsh-workbuddy-connect](https://github.com/masknull/dsh-workbuddy-connect)（MIT）——那个项目把 WorkBuddy 接入 DeepSeek Harness；本项目换了个宿主，协议部分保持一致。

```
.
├── .minimax-plugin/plugin.json   ← 插件清单
├── hooks/{register.tsx,state.ts,hooks.json}
├── lib/                          ← 共享模块 + 签到/检测/工具
├── workbuddy-server.mjs          ← 插件的 MCP server
├── workbuddy.mcp.json
├── icon.png
├── model-access-extension/       ← 模型接入扩展
│   ├── model-access.json
│   ├── index.mjs
│   ├── lib/
│   └── README.md
├── tests/                        ← node:test 用例
└── tools/                        ← 宿主模拟器、连通性检查、同步、打包
```

## 安装

### 插件（面板、开关、检测、签到）

MiniMax Code → 插件 · 技能 → 创建 → 导入插件，仓库地址填：

```
https://github.com/yoyo636/mcode-workbuddy-connect
```

也可以直接下载 zip 拖进去：

- [mcode-workbuddy-connect-plugin.zip](https://github.com/yoyo636/mcode-workbuddy-connect/releases) —— 插件
- [mcode-workbuddy-connect.zip](https://github.com/yoyo636/mcode-workbuddy-connect/releases) —— 模型接入扩展

### 模型接入扩展（模型本身）

在 MiniMax Code 的对话里让 Agent 执行（`model_access_extension` 工具）：

```
preview      /绝对路径/mcode-workbuddy-connect/model-access-extension
start_dev    /绝对路径/mcode-workbuddy-connect/model-access-extension
```

`start_dev` 会在 Desktop 里弹出授权卡片，需要你点「运行」。跑通后：

```
probe        /绝对路径/mcode-workbuddy-connect/model-access-extension
keep         /绝对路径/mcode-workbuddy-connect/model-access-extension
```

`keep` 之后扩展会常驻，重启仍在。

### 登录

装好后在 **Agent → 模型接入** 里选 WorkBuddy 或 WorkBuddy AI 登录即可；也可以在插件面板里登录，两边通用。登录后模型出现在模型选择器里。

## 面板里有什么

- **账号**：昵称、域名、令牌到期时间、剩余积分、每个资源包的余量与到期时间；未登录时提供「浏览器登录」与「粘贴 workbuddy.json」两条路径。
- **模型**：搜索框（按名称或 ID）、逐模型开关、「全部启用 / 全部关闭」、逐模型「检测档位」与「批量检测」。开关写进共享状态，模型接入扩展读同一份状态，被关闭的模型立刻从模型选择器里消失。
- **每日签到**：自动签到开关、签到时刻（UTC+8，默认 10:00）、「立即签到」、签到流水。

消息框上方还有一条状态带：剩余积分、今日签到状态、一个打开面板的按钮。`/workbuddy` 命令也会打开面板。

## 两条接入路径

| 路径 | 依赖 | 适用 |
|---|---|---|
| **A. 模型接入扩展** | MiniMax Code 的「模型接入扩展」功能（服务端开关） | 官方支持，模型以扩展身份出现 |
| **B. 本地代理 + 自定义 provider** | 只需要插件 | 服务端不开 A 时的替代：WorkBuddy 变成 MiniMax Code 的原生 provider |

路径 B 的原理：MiniMax Code 的 provider 表里，任何 `npm: '@ai-sdk/openai-compatible'` 且 `options.baseURL` 指向一个 OpenAI 兼容端点的条目，都会被宿主用 OpenAI 协议直接调用——这和你自己配的 `custom_provider` 是同一条路。

插件的 MCP server 因此在回环端口上起了一个本地代理：

```
GET  /v1/models           → 上游模型目录（OpenAI 形状）
POST /v1/chat/completions → 转发到 WorkBuddy，流式原样返回
GET  /healthz             → 存活与端口
```

代理再把 provider 条目写进 `~/.minimax/config.yaml`（按行编辑，保留宿主自己的键与注释；宿主读到后会把它迁进 `custom_provider`，和手配的 provider 并列）。

两个细节：

- **端口跟随宿主配置**：宿主接管 provider 后会用自己的状态回写 `config.yaml`，外部改 baseURL 会被回滚，所以代理去监听配置里已经记着的那个端口。
- **代理随插件活着**：插件的 MCP server 在，代理就在；应用关掉就没了。需要长期在线可以把 `lib/proxy.mjs` 单独跑成守护进程。

## 每日自动签到

签到由插件自带的 MCP server 定时执行：

- 服务启动 5 秒后跑一次「补签」检查；
- 之后每分钟检查一次，到了设定时刻且今天还没签过时，就签一次；
- 机器在时刻睡着了也不要紧：开机后第一次检查就是补签，当天只签一次；
- 签到不消耗积分，因此可以自动跑；而「检测档位」会发真实请求、可能消耗积分，所以只在你点了按钮时才跑。

## 检测档位是什么

对上游没有声明档位的模型，检测会依次发三种请求：

1. **基线**：不带 `reasoning_effort`，先证明请求本身是通的；
2. **哨兵**：一个随机的不可能值。上游如果连它都接受，说明它根本不校验这个参数，那么逐档位的结果就全是假阳性；
3. **逐档位**：只有哨兵被拒绝之后才进行。

结果是「上游接受了这些拼写」，不是「这些拼写一定改变模型的思考方式」。

## 凭据放在哪

- **共享状态目录**：`~/.minimax/workbuddy-connect/`（可用 `WORKBUDDY_CONNECT_HOME` 覆盖）。
  - `credentials.json` — 凭据（0600）；
  - `settings.json` — 模型开关、签到时刻；
  - `probe.json` — 档位检测记录；
  - `checkin-log.json` — 签到流水；
  - `catalog.json` — 最近一次拉到的模型目录。
- 模型接入扩展会把自己的凭据也写进这份共享状态，所以**在哪一边登录，另一边都认**。

## 开发

无外部依赖，Node ≥ 22 即可。

```sh
node --test tests/*.test.mjs   # 145 项协议、契约、插件与端到端用例
node tools/host-sim.mjs         # 用 MiniMax Code 自带的 SDK 校验，并跑通一次完整会话
node tools/live-check.mjs       # 对真实上游做匿名连通性检查（需要网络）
node tools/sync-lib.mjs         # 把 model-access-extension/lib 同步到 lib
node tools/make-icon.mjs        # 重新生成图标
node tools/pack.mjs             # 打包两个 zip
```

插件的 hooks 是 TypeScript，用宿主自己写的类型声明检查：

```sh
npx tsc -p .minimax-plugin/types      # 宿主 init/preview 时会写这声明
```

`tools/host-sim.mjs`（29 项检查，也会作为一条用例跑在测试里）会从已安装的 MiniMax Code.app 里取出宿主的 model-access SDK，用**宿主自己的解析器**校验 `model-access.json`，再用宿主自己的校验器检查处理器表，然后用假的上游跑一遍：登录 → 目录 → 绑定传输 → 发消息 → 读额度 → 续期。

## 两半的分工

| 能力 | 在哪 |
|---|---|
| 模型出现在模型选择器、流式对话、发图、工具调用 | 模型接入扩展 |
| 账号卡片、余额、套餐到期 | 插件面板（MCP server 读取上游） |
| 模型开关（逐个/批量）、搜索 | 插件面板 → 共享状态 → 扩展的 `models()` |
| 推理档位检测 | 插件面板（发真实请求，需点击授权）→ 共享状态 → 扩展的档位列表 |
| 每日自动签到、签到流水 | 插件的 MCP server 定时器 |
| 额度展示 | 扩展的 `usage()`（宿主侧）与插件面板 |

## 安全边界

两个包都是原生代码，以用户权限运行：访问 WorkBuddy 上游接口、写入 `~/.minimax/workbuddy-connect/`。它们不读取 WorkBuddy 桌面 App 的任何文件，也不需要安装它；访问的上游只有 `copilot.tencent.com`、`www.codebuddy.cn`（国内版）与 `www.workbuddy.ai`（国际版）。

## 许可

MIT。上游协议部分来自 masknull/dsh-workbuddy-connect（MIT）与 Sliverkiss/workbuddy2api（MIT）。
