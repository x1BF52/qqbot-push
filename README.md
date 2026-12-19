# qqbot-push

零依赖、开箱即用的 **QQ 官方机器人推送工具与常驻 Webhook → QQ 转发服务**。提供行为一致的 **Node.js**（>= 20.3）与 **Python**（单文件标准库）两套实现，共享同一份 JSON 配置。

## 1 分钟上手

### 入口 A：搭建常驻 Webhook → QQ 转发服务（推荐）

适合有固定公网 IP 的 VPS：集中管理凭据与 IP 白名单，其他脚本、监控或 `tgq` 只需发一条 HTTP POST。支持 Debian/Ubuntu（systemd）与 Alpine（OpenRC）：

```bash
# 一键安装（curl）
bash <(curl -fsSL https://raw.githubusercontent.com/x1BF52/qqbot-push/main/install.sh)

# 一键安装（wget）
bash <(wget -qO- https://github.com/x1BF52/qqbot-push/raw/main/install.sh)

# 生产环境可锁定版本标签安装（例如 v0.4.0）
bash <(curl -fsSL https://raw.githubusercontent.com/x1BF52/qqbot-push/v0.4.0/install.sh) --branch v0.4.0

# 极简 Alpine（默认 ash 不支持 <()）
apk add --no-cache bash curl
f="$(mktemp)" && curl -fsSL https://raw.githubusercontent.com/x1BF52/qqbot-push/main/install.sh -o "$f" && bash "$f"; rm -f "$f"
```

安装完成后运行 `qqbot-push`（或快捷命令 `qp`）打开交互菜单，或直接执行：

```bash
qqbot-push bind            # 扫码绑定 QQ 官方机器人（加通道名如 bind ops 可绑定指定通道）
qqbot-push test            # 发送测试推送（加通道名如 test ops 可测试指定通道）
qqbot-push doctor          # 全面自检（配置 / 服务 / 证书 / /health，不发真实消息）
qqbot-push token           # 查看通道 push_token
qqbot-push tls             # 配置或关闭 HTTPS（外置证书 / 一键自签证书）
qqbot-push status          # 查看服务状态与监听地址
qqbot-push log             # 查看最近 30 条日志（含 req_id 与 qq_code 便于排查 502）
qqbot-push restart         # 启动 / 重启服务
qqbot-push update          # 更新程序代码（保留配置，启动失败自动回滚）
qqbot-push uninstall       # 卸载（非交互需加 -y；加 --purge 清理托管配置文件）
```

调用示例：

```sh
curl -X POST http://127.0.0.1:7319/push \
  -H "Authorization: Bearer <push_token>" \
  -H "Content-Type: application/json" \
  -d '{"title": "构建完成", "body": "全部测试通过"}'
```

> 如需 GitHub 加速前缀，可传 `QQBOT_GH_PROXY="https://your-proxy/gh"`（仅允许 HTTPS）。

---

### 入口 B：直接发一条 QQ 消息（无需常驻服务）

在仓库根目录执行：

```sh
# 1. 扫码绑定（终端打印链接，加 --qr 可同时显示二维码；写入 0600 权限 qqbot.json）
node node/qqbot-login.mjs --out qqbot.json

# 2. 发送消息
node node/qqbot-send.mjs --config qqbot.json --title "构建完成" --body "全部测试通过"
node node/qqbot-send.mjs --config qqbot.json --test --json
```

Python 单文件 CLI（扫码绑定需可选依赖 `pip install cryptography`，纯发送零依赖）：

```sh
python3 python/qqbot_push.py login --out qqbot.json
python3 python/qqbot_push.py send --config qqbot.json --title "构建完成" --body "全部测试通过"
python3 python/qqbot_push.py test --config qqbot.json
```

---

### 入口 C：直接集成进自己的程序

单个文件即可拷入现有项目，详见文末 [作为库嵌入](#作为库嵌入)：
- Node.js：拷贝 `node/qqbot.mjs`，调用 `sendQqBot(cfg, { title, body })`
- Python：拷贝 `python/qqbot_push.py`，调用 `send_qq_bot(cfg, "标题", "正文")`

---

## 核心特性

- **四种场景**：单聊 `c2c` / 群聊 `group` / 频道子频道 `channel` / 频道私信 `dms`
- **原生 Markdown + 自动降级**：C2C / 群聊默认 `msg_type: 2`（原生 Markdown），无权限或被拒（`40054008`）时自动降级纯文本 `msg_type: 0`
- **URL 过滤规避**：纯文本发送时自动在 URL 中插入零宽空格，绕过 QQ `40054005` 拦截
- **Token 缓存与并发安全**：单飞刷新（single-flight），提前续期，401 / `11244` / `11281` / `11282` 自动刷新并重试一次
- **安全默认值**：全链路禁用重定向、强制 HTTPS、官方域名白名单、`0600` 原子写入、日志脱敏（仅记状态码、`req_id` 与纯数字 `qq_code`）、支持可选内建 TLS 1.2+

## 扫码绑定与手动配置详情

`node/qqbot-login.mjs` 与 `python/qqbot_push.py login` 常用参数：

| 参数 | 说明 |
| --- | --- |
| `--out <file>` | 配置输出路径（默认 `qqbot.json`，已存在合法 JSON 时合并字段，损坏时拒绝覆盖） |
| `--host <host>` | 绑定接口域名（默认 `q.qq.com`，仅允许官方域名） |
| `--timeout <seconds>` | 最长等待秒数，`0` 表示不限制（默认 `300`） |
| `--qr` | （Node.js）在终端打印二维码（默认仅打印绑定链接） |
| `--no-test` | 绑定后不发送测试消息 |
| `--no-save` | 只打印配置 JSON，不写文件 |
| `--show-secret` | 打印完整 `AppSecret`（默认脱敏） |

> 扫码绑定固定生成 `c2c`（单聊）配置。如需推送到群聊 / 频道，请在配置中修改 `scene` 与 `target`（对应的 `group_openid` / `channel_id` / `guild_id`）。

手动配置可复制 `examples/qqbot.json.example` 为 `qqbot.json`：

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

## Webhook 转发服务详情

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
