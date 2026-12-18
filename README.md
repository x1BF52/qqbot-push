# qqbot-push

独立、可移植的 **QQ 官方机器人（QQ 开放平台 / q.qq.com）推送 + 一键扫码绑定** 工具包，从两个项目中抽取整理而来：

- [x1BF52/tgq](https://github.com/x1BF52/tgq)（Python 实现）
- [x1BF52/magpie-notify-qqbot](https://github.com/x1BF52/magpie-notify-qqbot)（Node.js 实现）

提供 **Python** 与 **Node.js** 两套行为一致的实现，均**零必选依赖**（Python 仅用标准库，`cryptography` 为可选、只在扫码绑定时需要；Node.js 仅用内置 `fetch` + `node:crypto`，要求 Node >= 20.3），并共享同一份 JSON 配置格式，方便直接抠进任何需要 QQ 推送的项目。

## 核心特性

- **四种场景**：单聊 `c2c` / 群聊 `group` / 频道子频道 `channel` / 频道私信 `dms`
- **原生 Markdown + 自动降级**：C2C / 群聊默认 `msg_type: 2`（原生 Markdown），无权限或被拒（`40054008`）时自动降级为纯文本 `msg_type: 0`
- **URL 过滤规避**：纯文本发送时自动在 URL 中插入零宽空格，绕过 QQ 的 `40054005` 未白名单 URL 拦截
- **Token 缓存与并发安全**：按 `tokenUrl + appId + secretHash` 缓存 `access_token`，提前刷新；401 或业务码 `11244 / 11281 / 11282` 自动刷新并重试一次；并发 401 只刷新一次（single-flight）
- **一键扫码绑定**：复刻 QQ 官方扫码绑定协议（`create_bind_task` / `poll_bind_result` + AES-256-GCM 解密 `AppSecret`），无需手动复制凭据
- **安全默认值**：全链路禁用重定向、强制 HTTPS、`token_url` / `server` / 扫码绑定域名默认仅允许官方域名（`api.bot.qq.com` / `bots.qq.com` / `sandbox.api.sgroup.qq.com` / `q.qq.com`）、配置通过同目录随机排他临时文件以 `0600` 权限原子写入、默认脱敏输出 `AppSecret`
- **错误提示**：对 IP 白名单、`target` 与 `app_id` 不匹配（`11255`）、URL 过滤、Markdown 无权限等常见错误给出中文排查建议

## 目录结构

```text
qqbot-push/
├── python/
│   ├── qqbot_push.py        # 单文件 Python 实现（推送 + 扫码绑定 + CLI）
│   └── test_qqbot_push.py   # unittest 测试
├── node/
│   ├── qqbot.mjs            # 推送 + token 缓存（零依赖）
│   ├── qqbot-qr.mjs         # 扫码绑定协议（AES-256-GCM）
│   ├── qqbot-login.mjs      # CLI：扫码绑定并写入配置（终端二维码）
│   ├── qqbot-send.mjs       # CLI：按配置发送消息 / 测试推送
│   ├── qqbot-server.mjs     # 常驻 Webhook → QQ 转发服务（零依赖 node:http）
│   ├── qr-matrix.mjs        # 零依赖二维码矩阵编码器（终端半块字符渲染）
│   ├── qqbot.test.mjs       # 核心与扫码测试
│   ├── qqbot-server.test.mjs # Webhook 转发服务测试
│   └── package.json
├── deploy/
│   ├── qqbot-push.service   # Debian / systemd 常驻服务示例
│   └── qqbot-push.openrc    # Alpine / OpenRC 常驻服务示例
├── examples/
│   ├── qqbot.json.example   # 单通道配置示例
│   ├── server.json.example  # 多通道 Webhook 服务配置示例
│   ├── python_send.py
│   └── node_send.mjs
├── install.sh               # 一键安装 / 更新 / 卸载脚本（systemd & OpenRC）
├── LICENSE
└── README.md
```

## 快速开始

### 1. 扫码绑定（Node.js，推荐）

```sh
cd node
node qqbot-login.mjs --out qqbot.json
```

终端会打印绑定链接（加 `--qr` 可同时打印终端二维码），用**手机 QQ** 打开链接确认即可。绑定成功后会自动发送一条测试消息，并把配置写入 `qqbot.json`（权限 `0600`）。

常用参数：

| 参数 | 说明 |
| --- | --- |
| `--out <file>` | 配置输出路径（默认 `qqbot.json`，自动创建父目录，已存在时合并字段） |
| `--host <host>` | 绑定接口域名（默认 `q.qq.com`，仅允许官方域名） |
| `--timeout <seconds>` | 最长等待秒数，`0` 表示不限制（默认 `300`） |
| `--qr` | 在终端打印二维码（默认仅打印绑定链接） |
| `--no-test` | 绑定后不发送测试消息 |
| `--no-save` | 只打印配置 JSON，不写文件 |
| `--show-secret` | 打印完整 `AppSecret`（默认脱敏） |

### 2. 扫码绑定（Python）

Python 版需要可选依赖 `cryptography`（用于解密绑定返回的 `AppSecret`）：

```sh
pip install cryptography
python3 python/qqbot_push.py login --out qqbot.json
```

参数与 Node 版一致（`--out` / `--host` / `--timeout` / `--no-test` / `--no-save` / `--show-secret`）。Python 版只打印绑定链接，不渲染终端二维码。

> 扫码绑定固定生成 `c2c`（单聊）配置，返回的是该用户的 `user_openid`。如需推送到群聊 / 频道，请在生成的 `qqbot.json` 中手动修改 `scene` 和 `target`（对应的 `group_openid` / `channel_id` / `guild_id`）。

### 3. 手动配置（已有 AppID / AppSecret）

复制 `examples/qqbot.json.example` 为 `qqbot.json` 并填写：

```json
{
  "app_id": "1900000001",
  "app_secret": "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
  "scene": "c2c",
  "target": "F61A60AB1B675A49ECF130A9E4AC124D",
  "markdown": true,
  "sanitize_urls": true,
  "sandbox": false
}
```

`app_id` / `app_secret` 可在 [q.qq.com](https://q.qq.com) 机器人后台获取；`target` 为接收者的 `user_openid`（单聊）、`group_openid`（群聊）、`channel_id`（频道子频道）或 `guild_id`（频道私信）。

### 4. 发送消息

Node.js CLI：

```sh
node node/qqbot-send.mjs --config qqbot.json --title "构建完成" --body "全部测试通过"
node node/qqbot-send.mjs --config qqbot.json --test --json
```

Python CLI：

```sh
python3 python/qqbot_push.py send --config qqbot.json --title "构建完成" --body "全部测试通过"
python3 python/qqbot_push.py test --config qqbot.json
```

## Webhook 转发服务（Node.js）

如果你有固定公网 IP 的 VPS，可以把 `qqbot-server.mjs` 跑成常驻转发器：所有脚本、监控或 `tgq` 只需发 HTTP POST，统一从这一台机器推到 QQ（解决 QQ IP 白名单、集中管理凭据、复用 2 小时 `access_token`）。

### 一键安装（推荐，支持 Debian/Ubuntu systemd 与 Alpine OpenRC）

```bash
# curl
bash <(curl -fsSL https://raw.githubusercontent.com/x1BF52/qqbot-push/main/install.sh)

# wget
bash <(wget -qO- https://github.com/x1BF52/qqbot-push/raw/main/install.sh)

# 极简 Alpine（默认 ash 不支持进程替换 <()，可先安装 bash 后通过 mktemp 临时文件执行）
apk add --no-cache bash curl
f="$(mktemp)" && curl -fsSL https://raw.githubusercontent.com/x1BF52/qqbot-push/main/install.sh -o "$f" && bash "$f"; rm -f "$f"
```

脚本会自动检查/安装依赖（需 Node.js >= 20.3）、安装 `qqbot-push`（管理菜单）及 `qqbot-server` / `qqbot-login` / `qqbot-send` 命令、以安全权限生成带 64 位随机 `push_token` 的初始 `server.json`，并可选立即扫码绑定、自动注册 systemd 或 OpenRC 服务。

安装完成后，随时运行 **`qqbot-push`** 即可打开彩色交互管理菜单（更新、扫码重绑、启停、看日志、发测试推送、查看 `push_token`、卸载），也支持直接传子命令：

```bash
qqbot-push bind       # 扫码绑定 / 重新绑定 QQ 官方机器人（自动启用自启并重启）
qqbot-push test       # 发送一条测试推送到 default 通道
qqbot-push status     # 查看服务状态与监听地址
qqbot-push log        # 查看最近 30 条日志
qqbot-push restart    # 启动 / 重启服务
qqbot-push token      # 查看已配置通道的 push_token（默认确认后显示）
qqbot-push tls        # 配置或关闭 HTTPS（外置证书 / 一键自签证书）
qqbot-push update     # 更新程序代码（保留配置）
qqbot-push uninstall  # 卸载（非交互需加 -y；加 --purge 一并删除已知配置文件）
```

> 如需 GitHub 加速前缀，可传 `QQBOT_GH_PROXY="https://your-proxy/gh"`（仅允许 HTTPS；注意第三方代理具备等同源码供应方的信任权限）。

### 手动启动方式

**1. 复用现有单通道 `qqbot.json`：**

```sh
export QQBOT_WEBHOOK_TOKEN="$(openssl rand -hex 32)"
node node/qqbot-server.mjs --config qqbot.json
```

**2. 多通道配置 `server.json`（推荐，参考 `examples/server.json.example`）：**

每个通道配置独立的 `push_token`，避免 `qqbot-login` 合并顶层字段时污染服务配置：

```sh
install -m 0600 examples/server.json.example server.json
# 编辑 server.json，为每个通道填入独立随机密钥（openssl rand -hex 32）及 QQ 凭据
node node/qqbot-server.mjs --config server.json
```

> 即使监听 `127.0.0.1`，缺少 `push_token` 也会拒绝启动；不支持 URL query 传 token。

### HTTP 接口

| 路由 | 方法 | 说明 |
| --- | --- | --- |
| `/health` | `GET` | 存活检查，仅返回 `{"ok":true}`（不暴露通道列表） |
| `/push` | `POST` | 推送到 `default_channel`（默认 `default`） |
| `/push/:channel` | `POST` | 推送到指定通道（未知通道与错误 token 统一返回 `401`） |

- **鉴权 Header**：`Authorization: Bearer <token>` 或 `X-Push-Token: <token>`（两者不可同时出现）
- **Content-Type**：`application/json` 或 `text/plain`（最大 64 KiB，按实际字节累计；消息合并上限 4000 字符）
- **JSON 字段提取**：仅提取 `title`（`subject`/`head`）与 `body`（`text`/`message`/`content`/`desp`/`msg`），绝不与通道配置合并；未知结构返回 `400`
- **返回码**：`200` 成功、`400` 消息非法、`401` 鉴权失败/未知通道、`413` 请求体过大、`415` 类型不支持、`429` 限流（含 `Retry-After`）、`502` QQ 上游失败、`503` 并发已满或退出中、`504` 超时

```sh
# curl 发送
curl -X POST http://127.0.0.1:7319/push \
  -H "Authorization: Bearer $QQBOT_WEBHOOK_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"title": "构建完成", "body": "全部测试通过"}'

# Uptime Kuma（通用 Webhook，默认发送 {"msg": "..."}）直接填 /push + Authorization Header 即可
```

### Debian / systemd 部署

```sh
sudo useradd --system --no-create-home --shell /usr/sbin/nologin qqbot
sudo install -d -m 0755 /opt/qqbot-push/node
sudo install -d -m 0750 -o root -g qqbot /etc/qqbot-push
sudo install -m 0644 node/qqbot.mjs /opt/qqbot-push/node/qqbot.mjs
sudo install -m 0755 node/qqbot-server.mjs /opt/qqbot-push/node/qqbot-server.mjs
# 先以 0640 创建配置文件再编辑，避免明文凭据暴露窗口
sudo install -m 0640 -o root -g qqbot examples/server.json.example /etc/qqbot-push/server.json
sudo editor /etc/qqbot-push/server.json   # 为每个通道填入独立随机 push_token（openssl rand -hex 32）及 QQ 凭据
sudo install -m 0644 deploy/qqbot-push.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now qqbot-push
sudo journalctl -u qqbot-push -f
```

> 默认仅监听 `127.0.0.1:7319`。如需跨机器调用，可通过 Caddy / Nginx / Cloudflare Tunnel 提供 HTTPS 反代；也可在 `server.json` 中直接配置外置证书 `"tls": { "cert": "...", "key": "..." }`，或运行 `qqbot-push tls`（菜单 `9`）启用已有证书 / 一键生成自签证书。

### Alpine / OpenRC 部署

```sh
apk add --no-cache nodejs
addgroup -S qqbot && adduser -S -D -H -G qqbot -s /sbin/nologin qqbot
install -d -m 0755 /opt/qqbot-push/node
install -d -m 0750 -o root -g qqbot /etc/qqbot-push
install -m 0644 node/qqbot.mjs /opt/qqbot-push/node/qqbot.mjs
install -m 0755 node/qqbot-server.mjs /opt/qqbot-push/node/qqbot-server.mjs
# 先以 0640 创建配置文件再编辑，避免明文凭据暴露窗口
install -m 0640 -o root -g qqbot examples/server.json.example /etc/qqbot-push/server.json
vi /etc/qqbot-push/server.json   # 为每个通道填入独立随机 push_token（openssl rand -hex 32）及 QQ 凭据
install -m 0755 deploy/qqbot-push.openrc /etc/init.d/qqbot-push
rc-update add qqbot-push default && rc-service qqbot-push start
tail -f /var/log/qqbot-push.log
```

> 若复用单通道 `qqbot.json`，可在 `/etc/conf.d/qqbot-push`（权限 `0600`）中设置 `cfgfile="/etc/qqbot-push/qqbot.json"` 和 `export QQBOT_WEBHOOK_TOKEN="..."`。

## 配置字段

Python 与 Node.js 均同时接受 `snake_case` 和 `camelCase` 键名，同一份 JSON 两边通用。

| 字段 | 别名 | 说明 |
| --- | --- | --- |
| `app_id` | `appId` | QQ 开放平台机器人 AppID（必填） |
| `app_secret` | `appSecret`, `clientSecret` | 机器人 AppSecret（必填） |
| `scene` | `target_type`, `targetType` | `c2c`（默认）/ `group` / `channel` / `dms` |
| `target` | `target_id`, `targetId` | 目标 OpenID / 群 OpenID / 子频道 ID / 频道 ID（必填） |
| `group_openid` | `groupOpenid` | 省略 `scene`/`target` 时自动推断为 `group` 场景 |
| `channel_id` | `channelId` | 省略 `scene`/`target` 时自动推断为 `channel` 场景 |
| `guild_id` | `guildId` | 省略 `scene`/`target` 时自动推断为 `dms` 场景 |
| `openid` | `user_openid`, `userOpenid` | 省略 `scene`/`target` 时自动推断为 `c2c` 场景 |
| `markdown` | — | C2C / 群聊使用原生 Markdown（`msg_type: 2`），默认 `true`；无权限时自动降级纯文本 |
| `sanitize_urls` | `sanitizeUrls` | C2C / 群聊纯文本中清洗 URL（插入零宽空格），默认 `true` |
| `sandbox` | — | 使用沙箱域名 `https://sandbox.api.sgroup.qq.com`，默认 `false` |
| `token_url` | `tokenUrl` | 自定义取 token 地址（仅允许 `api.bot.qq.com` / `bots.qq.com`，必须 HTTPS） |
| `server` | — | 自定义 API 基础地址（必须 HTTPS；默认仅允许 `api.bot.qq.com` / `sandbox.api.sgroup.qq.com`） |
| `allow_custom_server` | `allowCustomServer` | 设为 `true` 时允许 `server` 指向自建可信反代（注意：该地址会收到 `Authorization: QQBot <token>`），默认 `false` |
| `is_wakeup` | `isWakeup` | C2C 场景下附带 `is_wakeup: true`（主动唤醒），默认 `false` |

## API 用法

### Python

把 `python/qqbot_push.py` 拷进项目即可（单文件、无相对导入）：

```python
import qqbot_push

channel = {
    "app_id": "1900000001",
    "app_secret": "xxxxxxxx",
    "scene": "c2c",
    "target": "USER_OPENID",
    "markdown": True,
    "sanitize_urls": True,
}

# 发送（两种调用方式等价）
res = qqbot_push.send_qq_bot(channel, "标题", "正文")
res = qqbot_push.send_qq_bot(channel, {"title": "标题", "body": "正文"})
print(res)  # {"ok": True, "status": 200} 或 {"ok": False, "status": 400, "error": "..."}

# 扫码绑定（需要 cryptography）
def on_url(url, task_id):
    print("请扫码或打开链接:", url)

cred = qqbot_push.qr_connect(on_url=on_url, max_wait_seconds=300)
# cred == {"app_id": "...", "app_secret": "...", "user_openid": "..."}
```

其他导出函数：

| 函数 | 说明 |
| --- | --- |
| `send_qq_bot(cfg, title, body)` / `send(...)` | 发送消息，返回 `{ok, status?, error?}`，不会抛网络异常 |
| `qq_access_token(cfg, failed_token=None)` | 获取/缓存 `access_token`，返回 `{ok, token}` |
| `reset_qq_cache()` | 清空 token 缓存 |
| `qr_connect(on_url=..., on_expired=..., on_error=..., max_wait_seconds=...)` | 扫码绑定流程 |
| `create_bind_task()` / `poll_bind_result(task_id)` / `decrypt_secret(enc, key)` | 绑定协议底层步骤 |
| `resolve_config(cfg)` | 归一化配置别名 |
| `sanitize_qq_urls(text)` / `format_qq_markdown(title, body)` | 文本处理工具 |

### Node.js

把 `node/qqbot.mjs`（以及需要扫码时的 `qqbot-qr.mjs`、`qr-matrix.mjs`）拷进项目即可：

```js
import { sendQqBot, resetQqCache } from "./qqbot.mjs"
import { qrConnect } from "./qqbot-qr.mjs"

const channel = {
  app_id: "1900000001",
  app_secret: "xxxxxxxx",
  scene: "c2c",
  target: "USER_OPENID",
  markdown: true,
  sanitize_urls: true,
}

const res = await sendQqBot(channel, { title: "标题", body: "正文" })
// res: { ok: true, status: 200 } 或 { ok: false, status: 400, error: "..." }

// 扫码绑定
const cred = await qrConnect({
  maxWaitMs: 300_000,
  onQr: (url) => console.log("请扫码或打开链接:", url),
  onExpired: () => console.log("二维码已过期，自动刷新"),
})
// cred: { appId, appSecret, userOpenid }
```

`node/qqbot.mjs` 导出：`sendQqBot` / `send`、`qqAccessToken`、`resetQqCache`（别名 `resetChannels`）、`usable`、`qqResolved`、`isValidHttpsUrl`、`sanitizeQqUrls`、`formatQqMarkdown`，以及常量 `QQ_TOKEN_URL`、`QQ_API_BASE`、`QQ_SANDBOX_BASE`、`QQ_AUTH_CODES`、`QQ_MARKDOWN_FALLBACK_CODES`、`QQ_SCENES`。

## 协议与实现细节

### 场景路由

| `scene` | 发送路径 | 请求体 |
| --- | --- | --- |
| `c2c` | `POST /v2/users/{openid}/messages` | `{msg_type: 2, markdown: {content}}` 或 `{msg_type: 0, content}` |
| `group` | `POST /v2/groups/{group_openid}/messages` | 同上 |
| `channel` | `POST /channels/{channel_id}/messages` | `{content}` |
| `dms` | `POST /dms/{guild_id}/messages` | `{content}` |

- 正式域名：`https://api.bot.qq.com`；沙箱：`https://sandbox.api.sgroup.qq.com`
- 取 token：`POST https://api.bot.qq.com/app/getAppAccessToken`，请求体 `{appId, clientSecret}`，返回 `{access_token, expires_in}`（默认 7200 秒，最小按 10 秒处理；提前 `min(60s, ttl/2)` 刷新）
- 发送请求头：`Authorization: QQBot <access_token>`

### Markdown 格式化与降级

- C2C / 群聊默认以 `msg_type: 2` 发送 `### 标题` + 正文。
- 正文首段（`\n\n` 之前）若为纯文本元信息（不以代码块 / 标题 / 列表 / 引用 / 表格开头），会把其中的单个换行转为 `  \n` 硬换行，避免 QQ 折叠成一行；后续 Markdown 块原样保留。
- 仅当 QQ 明确返回 Markdown 相关错误（`40054008`，或 400/403 且错误信息包含 `markdown` / `msg_type` / `not allowed` / `no permission` / `无权限` / `不支持`）时才降级为纯文本 `msg_type: 0`；429 / 5xx 不降级。降级后仍失败会把两段错误合并返回。

### URL 清洗

QQ 机器人 C2C / 群聊纯文本会拦截未加白名单的 URL（错误码 `40054005`）。发送纯文本时默认把 `https://example.com/x` 改写为 `https:\u200b//example.\u200bcom/x`（在 `://` 与每个 `.` 后插入零宽空格），人眼阅读不受影响，可关闭 `sanitize_urls`。

### 扫码绑定协议

1. 本地生成随机 32 字节 `key`（Base64），`POST https://q.qq.com/lite/create_bind_task`，请求体 `{"key": key}`，得到 `task_id`。
2. 展示绑定链接：`https://q.qq.com/qqbot/openclaw/connect.html?task_id=<task_id>&source=&_wv=2`。
3. 轮询 `POST https://q.qq.com/lite/poll_bind_result`，请求体 `{"task_id": task_id}`：
   - `status: 0` 未开始，`1` 等待扫码，`2` 已完成，`3` 已过期
   - 过期自动重新创建任务（默认最多刷新 5 次）；连续轮询错误指数退避（默认最多 10 次）
   - `status == 2` 时返回 `bot_appid`、`bot_encrypt_secret`、`user_openid`
4. `bot_encrypt_secret` 为 Base64（`iv(12) + ciphertext + tag(16)`），用 `key` 做 AES-256-GCM 解密得到 `AppSecret`。

## 常见问题排查

| 现象 / 错误 | 原因与处理 |
| --- | --- |
| 发送失败，提示 IP 不在白名单 / `11253` / `not in whitelist` | 到 q.qq.com 机器人后台「开发设置 → IP 白名单」添加本机公网出口 IP |
| `11255` / `40011028` / 请求的资源不存在 | `target`（OpenID）与当前 `app_id` 不匹配或用户已注销：换机器人后必须重新扫码绑定，或手动更新 `target` |
| `40054005` | 纯文本包含未白名单 URL：保持 `sanitize_urls: true`，或改用 Markdown / 去掉链接 |
| `40054008` / 无 Markdown 权限 | 机器人无原生 Markdown 权限：自动降级纯文本；也可直接设 `markdown: false` |
| `401` / `11244` / `11281` / `11282` | `access_token` 失效：实现会自动刷新并重试一次；反复出现请检查 `app_id` / `app_secret` |
| 扫码后测试消息失败 | 确认已用手机 QQ 向机器人发过消息 / 已添加机器人，且 `target` 为扫码返回的 `user_openid` |
| 绑定链接打不开或二维码过期 | 链接有效期有限，过期会自动刷新；`--timeout` 可调整总等待时间 |

## 测试

```sh
# Python（3.10+；无 cryptography 时相关用例自动跳过）
python3 -m unittest discover -s python -v

# Node.js（20.3+，使用内置 node:test，无需安装依赖）
cd node && node --test
```

## 如何移植

- **Python**：只需要 `python/qqbot_push.py` 一个文件（标准库，无相对导入）；扫码绑定再 `pip install cryptography`。
- **Node.js**：只需要 `node/qqbot.mjs`；需要扫码绑定时再带上 `node/qqbot-qr.mjs`（CLI 还需 `qr-matrix.mjs`）。
- 两边共用同一份 `qqbot.json` 配置；也可以直接调用 `send_qq_bot(cfg, title, body)` / `sendQqBot(cfg, { title, body })` 把 QQ 推送接进现有通知渠道。

## 许可与致谢

MIT License。代码抽取自 [x1BF52/tgq](https://github.com/x1BF52/tgq) 与 [x1BF52/magpie-notify-qqbot](https://github.com/x1BF52/magpie-notify-qqbot)。
