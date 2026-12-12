# mcode-workbuddy-connect

把 WorkBuddy 的模型接入 **MiniMax Code** 的 model access extension。

上游协议移植自 [masknull/dsh-workbuddy-connect](https://github.com/masknull/dsh-workbuddy-connect)（MIT）——那个项目把 WorkBuddy 接入 DeepSeek Harness；本项目换了个宿主，协议部分保持一致。

```
mcode-workbuddy-connect/
├── extension/          ← 模型接入扩展（model access extension）
│   ├── model-access.json
│   ├── index.mjs
│   ├── lib/{protocol,upstream,login,credential,catalog,identity,store}.mjs
│   ├── assets/icon.png
│   └── README.md
├── plugin/             ← MiniMax Code 插件（面板 + MCP server + 自动签到）
│   ├── .minimax-plugin/plugin.json
│   ├── hooks/{register.tsx,state.ts,hooks.json}
│   ├── workbuddy.mcp.json + workbuddy-server.mjs
│   ├── lib/{…共享模块…,checkin,probe,tools}.mjs
│   └── README.md
├── tests/              ← node:test 用例
├── tools/              ← 宿主模拟器、连通性检查、同步、打包脚本
└── package.json

两个包是分开的：扩展负责「把模型接进来」，插件负责「账号、额度、模型开关、档位检测、每日签到」。它们共享一份状态目录 `~/.minimax/workbuddy-connect/`，所以在哪一边登录、开关模型，另一边都立刻看得到。
```

## 安装到 MiniMax Code

### 1. 模型接入扩展（模型本身）

在 MiniMax Code 的对话里让 Agent 执行（`model_access_extension` 工具）：

```
preview      /绝对路径/mcode-workbuddy-connect/extension
start_dev    /绝对路径/mcode-workbuddy-connect/extension
```

`start_dev` 会在 Desktop 里弹出授权卡片，需要你点「运行」。跑通后：

```
probe        /绝对路径/mcode-workbuddy-connect/extension
keep         /绝对路径/mcode-workbuddy-connect/extension
```

`keep` 之后扩展会常驻，重启仍在。

### 2. 插件（面板、开关、检测、签到）

在 MiniMax Code 的对话里让 Agent 执行 `extension` 工具：

```
init         workbuddy-connect
preview      workbuddy-connect
```

确认后会写入 `{{DATA_DIR}}/plugins/workbuddy-connect/`；也可以直接用打包好的 zip：

```sh
node tools/pack.mjs             # 打包两个 zip
```

### 3. 登录

装好后在 **Agent → 模型接入** 里选 WorkBuddy 或 WorkBuddy AI 登录即可；也可以在插件面板里登录，两边通用。登录后模型出现在模型选择器里。

## 开发

无外部依赖，Node ≥ 22 即可。

```sh
node --test tests/*.test.mjs   # 145 项协议、契约、插件与端到端用例
node tools/host-sim.mjs         # 用 MiniMax Code 自带的 SDK 校验，并跑通一次完整会话
node tools/live-check.mjs       # 对真实上游做匿名连通性检查（需要网络）
node tools/sync-lib.mjs         # 把 extension/lib 同步到 plugin/lib
node tools/make-icon.mjs        # 重新生成图标
node tools/pack.mjs             # 打包两个 zip
```

插件的 hooks 是 TypeScript，用宿主自己写的类型声明检查：

```sh
npx tsc -p .minimax-plugin/types      # 宿主 init/preview 时会写这声明
```

`tools/host-sim.mjs`（29 项检查，也会作为一条用例跑在测试里）会从已安装的 MiniMax Code.app 里取出宿主的 model-access SDK，用**宿主自己的解析器**校验 `model-access.json`，再用宿主自己的校验器检查处理器表，然后用假的上游跑一遍：登录 → 目录 → 绑定传输 → 发消息 → 读额度 → 续期。

## 移植对照表

| DeepSeek Harness 侧 | MiniMax Code 侧 |
|---|---|
| cordis 插件 `index.ts` | `index.mjs` 的 `providers` / `sources` 导出 |
| pi-ai provider（`adapter.ts`） | `models()` / `bindTransport()` |
| DSH host LLM seam | 宿主自带的 openai-completions 传输 |
| 客户端 React 设置卡片 | 无对应物（MiniMax Code 只有模型接入面板与模型选择器） |
| `dsh-host-webserver` 路由 | 删除；登录走 `sources[id].login` |
| `dsh-atomic-write` / `dsh-home-paths` | `node:fs` + `ctx.dataDir` |
| 模型开关（开/关某模型） | 从 `models()` 返回值里去掉该模型 |
| 倍率展示 `· x0.79` | 模型名后缀 + `creditMultiplier` 字段 |
| 推理档位主动探测 | 插件面板里的「检测档位」，结果写进共享状态 |
| 每日签到调度器 | 插件的 MCP server 定时器（带补签） |
| 设置卡片 / 侧栏额度卡 | 插件面板 + 消息框上方的状态带 |

## 上游协议要点（已移植）

- **聊天**：OpenAI 兼容的 `POST /v2/chat/completions`（国内 `copilot.tencent.com`）、`POST /console/chat/completions`（国际 `www.workbuddy.ai`），SSE 流式。国际路径 404/405 或被 WAF 拦截时自动回落到共享路径。
- **请求头**：`X-User-Id`、`X-No-Enterprise-Id`、`X-Domain`、`X-IDE-Name/Type/Version`、`X-Product`、`X-Agent-Purpose`、每账号稳定的 `X-Machine-ID` / `X-Session-ID`；聊天请求绝不携带 refresh token。
- **请求体规整**：强制 `stream:true`、`max_completion_tokens → max_tokens`、`stream_options.include_usage`、`developer → system`、扁平化 `tool_choice`、删除 OpenAI 专属的 `store`、按账号与会话生成 `prompt_cache_key`。
- **登录**：`/v2/plugin/auth/state` 取 state 与授权 URL，`/v2/plugin/auth/token?state=` 轮询（业务码 11217 表示未完成），`/v2/plugin/login/account` 取账号身份；每个登录尝试一个 cookie jar。
- **续期**：`/v2/plugin/auth/token/refresh`（`X-Refresh-Token` 只出现在这条路径上）。
- **模型目录**：国内 `/console/enterprises/personal/models`，国际 `/v3/config`（带 App 形态的 User-Agent）。
- **额度**：国内 `/v2/billing/meter/get-user-resource`，国内企业账号走 `/v2/billing/meter/get-enterprise-user-usage`。
- **错误分类**：402 与明确额度耗尽措辞 → 额度终止；429 里的 `14018` → 额度终止，其余 429 → 限流可重试；会话失效标记 → 凭据失效（宿主会续期后重试）。

## 两半的分工

| 能力 | 在哪 |
|---|---|
| 模型出现在模型选择器、流式对话、发图、工具调用 | 模型接入扩展 |
| 账号卡片、余额、套餐到期 | 插件面板（MCP server 读取上游） |
| 模型开关（逐个/批量）、搜索 | 插件面板 → 共享状态 → 扩展的 `models()` |
| 推理档位检测 | 插件面板（发真实请求，需点击授权）→ 共享状态 → 扩展的档位列表 |
| 每日自动签到、签到流水 | 插件的 MCP server 定时器 |
| 额度展示 | 扩展的 `usage()`（宿主侧）与插件面板 |

## 许可

MIT。上游协议部分来自 masknull/dsh-workbuddy-connect（MIT）与 Sliverkiss/workbuddy2api（MIT）。
