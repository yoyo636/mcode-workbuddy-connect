# WorkBuddy for MiniMax Code

把 WorkBuddy（国内版 / 国际版）的模型接入 MiniMax Code：登录一次，模型出现在 MiniMax Code 的模型列表里，可以直接对话、发图、调用工具、切推理档位。

## 它做什么

- **登录即用**：在 MiniMax Code 的「Agent 模型接入」里选 WorkBuddy，点「登录」，浏览器完成授权后模型立刻可用。之后访问令牌自动续期。
- **两个版本并存**：国内版与国际版各自独立登录、独立账号与积分。登录哪一版就出现哪一版。
- **模型清单来自上游**：模型名、上下文窗口、输出上限、是否支持图片、推理档位、积分倍率都按上游实时目录展示；上游不可达时回退到内置清单。
- **倍率与促销可见**：模型名后直接带倍率（如 `GLM-5.3 · x0.79`）与促销徽章。
- **额度可查**：扩展提供用量接口，MiniMax Code 可展示剩余积分与套餐到期时间。

## 登录方式

| 方式 | 说明 |
|---|---|
| 浏览器登录 | 打开 WorkBuddy 官方授权页完成登录，扩展轮询取回令牌。 |
| 粘贴凭据 | 没有浏览器时，粘贴已有的 `workbuddy.json`，或直接粘贴 `accessToken` / `refreshToken`。 |

`workbuddy.json` 格式（与 WorkBuddy 生态其他工具一致）：

```json
{
  "auth": { "accessToken": "…", "refreshToken": "…", "expiresAt": 1794051445, "domain": "copilot.tencent.com" },
  "account": { "uid": "…", "nickname": "…" },
  "region": "cn"
}
```

`expiresAt` 为**秒**。国内版的凭据只能导给国内版，国际版同理。

## 凭据放在哪

- **主副本**：由 MiniMax Code 托管（macOS 钥匙串），扩展拿不到也读不了钥匙串本身。
- **扩展自己的副本**：扩展数据目录下的 `workbuddy-credentials.json`（权限 0600），只用于记住最新令牌——上游会轮换 refresh token，丢失最新值会导致下一次续期用失效的 token。
- **共享副本**：`~/.minimax/workbuddy-connect/credentials.json`（0600）。扩展在登录与续期时把最新令牌写到这里，好让配套的 MiniMax Code 插件（面板、模型开关、每日签到）用的是同一份凭据；插件那边登录也一样会被这里读到。

扩展不会读取 WorkBuddy 桌面 App 的任何文件，也不需要安装它。

## 与参考实现的差异

上游协议移植自 [masknull/dsh-workbuddy-connect](https://github.com/masknull/dsh-workbuddy-connect)（MIT，DeepSeek Harness 插件）的 wire 行为，其协议本身又来自 [Sliverkiss/workbuddy2api](https://github.com/Sliverkiss/workbuddy2api)（MIT）。

相对该插件，本扩展**没有**移植的部分：

- DeepSeek Harness 专属的 cordis 插件装配、客户端 React 设置卡片、侧栏额度卡片、模型开关 UI；
- 推理档位的「主动探测」（发送真实请求来验证上游是否接受某个档位），改为只使用上游声明的档位；
- 每日福利自动签到调度器；
- DSH 的 host-webserver 路由与 profile 目录推断。

## 安全边界

- 扩展是原生代码，以用户权限运行：读取 WorkBuddy 上游接口、写入自己的数据目录。
- 扩展不会打印、记录或返回令牌与凭据文件内容。
- 它只访问 `copilot.tencent.com`、`www.codebuddy.cn`（国内版）与 `www.workbuddy.ai`（国际版）。
- 它读取共享状态目录里的模型开关与档位检测结果（`settings.json`、`probe.json`），并把自己的凭据写回同一目录。
