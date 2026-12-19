# qqbot-push

**零依赖、开箱即用的 QQ 官方机器人推送工具与常驻 Webhook → QQ 转发服务。**  
提供行为一致的 **Node.js**（>= 20.3）与 **Python**（3.10+，单文件标准库）两套实现，共享同一份 JSON 配置；常驻 Webhook 服务由 Node.js 提供。

![Node.js >= 20.3](https://img.shields.io/badge/Node.js-%3E%3D20.3-339933?logo=nodedotjs&logoColor=white)
![Python 3.10+](https://img.shields.io/badge/Python-3.10%2B-3776AB?logo=python&logoColor=white)
![Zero Dependencies](https://img.shields.io/badge/dependencies-zero-brightgreen)
![Version v0.5.1](https://img.shields.io/badge/version-v0.5.1-orange)
![License MIT](https://img.shields.io/badge/license-MIT-blue.svg)

## 🚀 一键安装

```bash
# curl 一键安装（推荐）
bash <(curl -fsSL https://raw.githubusercontent.com/x1BF52/qqbot-push/main/install.sh)

# wget 一键安装
bash <(wget -qO- https://github.com/x1BF52/qqbot-push/raw/main/install.sh)

# 锁定版本标签安装（当前 v0.5.1）
bash <(curl -fsSL https://raw.githubusercontent.com/x1BF52/qqbot-push/v0.5.1/install.sh) --branch v0.5.1

# Alpine（默认 ash 不支持 <()）
apk add --no-cache bash curl
f="$(mktemp)" && curl -fsSL https://raw.githubusercontent.com/x1BF52/qqbot-push/main/install.sh -o "$f" && bash "$f"; rm -f "$f"
```

> 支持 Debian / Ubuntu（systemd）与 Alpine（OpenRC）。默认监听 `127.0.0.1:7319`；root 安装到 `/opt/qqbot-push` 与 `/etc/qqbot-push`，非 root 安装到 `~/.local/share/qqbot-push` 与 `~/.config/qqbot-push`。  
> 如需 GitHub 加速前缀，可传 `QQBOT_GH_PROXY="https://your-proxy/gh"`（仅允许 HTTPS）。

## ⚡ 3 步收到第一条消息

```bash
# 1. 扫码绑定 QQ 官方机器人（默认 default 通道；指定通道：qp bind ops）
qp bind

# 2. 到 q.qq.com 机器人后台「开发设置 → IP 白名单」添加本机公网出口 IP

# 3. 发送测试推送（指定通道：qp test ops）
qp test
```

**`qp` 与 `qqbot-push` 完全等价**：已安装时直接运行 `qp` 打开交互菜单，未安装时运行即安装。遇到问题先跑 `qp doctor` 做全面自检（不发真实消息）。

只支持填写 URL、不能设置 Header 的客户端可以使用 URL-only 密钥：`qp url-token` 会生成专用 `/hook/<随机密钥>` 地址。真正无密钥的匿名推送默认关闭，需手动配置并接受其滥用风险。

## 🧭 工作流程

```text
脚本 / 监控 / CI / 定时任务
            │
            │  HTTP/HTTPS POST  (JSON 或 text/plain)
            │  Authorization: Bearer <token>  或  X-Push-Token: <token>
            ▼
    qqbot-push  (:7319，默认监听 127.0.0.1)
            │
            │  鉴权 / 限流 / 并发与大小限制 / 多通道路由 / 可选 TLS 1.2+
            │  QQ Bot API v2 (HTTPS)
            ▼
  QQ 单聊 c2c / 群聊 group / 频道 channel / 频道私信 dms
```

## ✨ 核心特性

| 特性 | 说明 |
| --- | --- |
| **四种场景** | 单聊 `c2c` / 群聊 `group` / 频道子频道 `channel` / 频道私信 `dms` |
| **原生 Markdown + 自动降级** | C2C / 群聊默认 `msg_type: 2`（原生 Markdown），无权限或被拒（`40054008`）时自动降级纯文本 `msg_type: 0` |
| **URL 过滤规避** | 纯文本发送时自动在 URL 中插入零宽空格，绕过 QQ `40054005` 拦截 |
| **Token 缓存与并发安全** | 单飞刷新（single-flight），提前续期，401 / `11244` / `11281` / `11282` 自动刷新并重试一次 |
| **多通道隔离** | 每个通道独立 `push_token`、QQ 凭据与 URL-only 限流配置，`/push/:channel` 精确路由 |
| **安全默认值** | 默认仅监听 `127.0.0.1:7319`；全链路禁用重定向、强制 HTTPS、官方域名白名单、`0600` 原子写入、日志脱敏 |
| **内建 TLS 1.2+** | `server.json` 支持 `"tls": { "cert", "key" }`；`qp tls` 支持已有证书或一键自签证书 |
| **一键运维** | 交互菜单 + `qp` 子命令：绑定、测试、自检、日志、重启、更新（失败自动回滚）、卸载 |
| **请求可追踪** | 响应头含 `X-Request-Id`，日志含 `req_id` 与纯数字 `qq_code`，便于定位上游 `502` |
| **双实现零依赖** | Node.js 仅用内置模块；Python 仅用标准库（仅 Python 扫码绑定需可选 `cryptography`） |

## 🛠 三种使用方式

| 入口 | 适用场景 | 开始方式 |
| --- | --- | --- |
| **A. 常驻 Webhook 服务（推荐）** | 有固定公网 IP 的 VPS；集中管理凭据与 IP 白名单，其他脚本、监控或 CI 只需 HTTP POST | 一键安装后 `qp bind` → 配置 IP 白名单 → `qp test` |
| **B. 直接发一条 QQ 消息** | 无需常驻服务；本地脚本或 CI 临时推送 | `node node/qqbot-login.mjs ...` 或 `python3 python/qqbot_push.py login ...` |
| **C. 作为单文件库嵌入** | 集成进现有 Python / Node.js 程序 | 拷贝 `python/qqbot_push.py` 或 `node/qqbot.mjs` |

## 🎛 交互菜单与 qp 命令速查

```text
qqbot-push / qp 交互菜单
  1. 更新程序      2. 绑定 QQ       3. 重启服务
  4. 停止服务      5. 服务状态      6. 查看日志
  7. 测试推送      8. 查看密钥      9. HTTPS 设置
  a. URL-only 密钥
  d. 环境自检      u. 卸载          0. 退出
```

| 命令 | 说明 |
| --- | --- |
| `qp` / `qqbot-push` | 已安装时打开交互菜单；未安装时执行一键安装（两者完全等价） |
| `qp bind [通道]` | 扫码绑定 / 重新绑定 QQ 官方机器人（默认 `default` 通道；已有非 `c2c` 场景会提示确认） |
| `qp test [通道]` | 向本机服务发送一条测试推送（默认 `default` 通道） |
| `qp doctor` | 全面自检：程序 / Node、配置、服务、证书、`/health`；不发真实消息 |
| `qp token` | 查看已配置通道的 `push_token`（交互确认后显示） |
| `qp url-token [通道]` | 生成或查看 URL-only 密钥；输出可直接粘贴到只支持 URL 的客户端 |
| `qp url-token rotate [通道]` | 轮换 URL-only 密钥，旧链接立即失效 |
| `qp url-token revoke [通道]` | 撤销 URL-only 密钥 |
| `qp tls` | 交互式配置 HTTPS：已有证书 / 一键生成自签证书 / 关闭 HTTPS（菜单 `9`） |
| `qp status` | 查看安装目录、配置文件、监听地址与服务状态 |
| `qp log` | 查看最近 30 条日志（含 `req_id` 与 `qq_code`，便于排查 `502`） |
| `qp restart` | 启动 / 重启后台服务 |
| `qp stop` | 停止后台服务 |
| `qp update` | 更新程序代码（保留配置；启动失败自动回滚旧版程序） |
| `qp uninstall [--purge]` | 卸载程序与服务（非交互需加 `-y`；`--purge` 一并清理托管的配置文件） |

## 📡 HTTP 接口

默认地址 `http://127.0.0.1:7319`；配置 TLS 后为 `https://...`。

| 路由 | 方法 | 说明 |
| --- | --- | --- |
| `/health` | `GET` | 存活检查，仅返回 `{"ok":true}`（不暴露通道列表） |
| `/push` | `POST` | 推送到 `default_channel`（默认 `default`） |
| `/push/:channel` | `POST` | 推送到指定通道，需 Header Token；匿名模式不支持指定通道 |
| `/hook/:url_token` | `POST` | URL-only 能力凭据，需配置通道的 `url_token`，受专属限流保护 |

- **Header Token**：`Authorization: Bearer <token>` 或 `X-Push-Token: <token>`（两者不可同时出现）。有效 Header Token 不受服务端应用层每通道限流约束；仍受全局并发、请求体/消息大小限制与 QQ 平台限制。
- **URL-only 密钥**：`qp url-token [通道]` 生成 `/hook/<随机密钥>`；该完整 URL 本身就是 Bearer 凭据，默认每通道 `10/minute`、burst `3`。支持 `rotate` / `revoke`。密钥在路径中可能进入反向代理/CDN访问日志，只通过 HTTPS 分享，不要贴到公开 issue、截图或代码仓库。不接受 query token。
- **匿名推送（默认关闭）**：配置 `anonymous_push.enabled: true` 后，只允许无认证头的 `POST /push`，固定转发到配置中的单一 `channel`，默认 `3/minute`、burst `1`（上限 `10/minute`、burst `3`）。错误或空的认证 Header 不会降级为匿名；`/push/:channel` 不支持匿名。经 Cloudflare/反向代理时限流是全局桶，不依赖客户端 IP。
- **Content-Type**：`application/json` 或 `text/plain`；请求体最大 64 KiB（按实际字节累计），`title + body` 合计上限 4000 字符。
- **JSON 字段提取**：仅提取 `title`（`subject` / `head`）与 `body`（`text` / `message` / `content` / `desp` / `msg`），绝不与通道配置合并；未知结构返回 `400`。`text/plain` 整个请求体作为 `body`。
- **追踪与日志**：响应头包含 `X-Request-Id`；日志为 JSON 行，含 `req_id`、`channel`、`status`、`ms`、`error`、`upstream_status`（如有）与纯数字 `qq_code`（如有），可通过 `qp log` 排查上游 `502` / `504`。

| 状态码 | 含义 |
| --- | --- |
| `200` | 推送成功，返回 `{"ok":true}` |
| `400` | 消息非法：JSON 无效、结构不支持、空消息或超长 |
| `401` | 鉴权失败 / 未知通道（统一返回，避免通道枚举） |
| `405` | 方法不支持（`/health` 仅 `GET`，`/push*` 仅 `POST`） |
| `413` | 请求体超过 64 KiB |
| `415` | Content-Type 不支持 |
| `429` | URL-only / 匿名模式触发限流（响应含 `Retry-After`；Header Token 不走该限流桶） |
| `502` | QQ 上游投递失败（日志含 `upstream_status` 与 `qq_code`） |
| `503` | 并发已满或服务正在退出 |
| `504` | QQ 上游超时 |

## 🧩 常见对接示例

### 只支持 URL 的客户端

先为目标通道创建独立 URL 密钥：

```sh
qp url-token                 # default 通道
qp url-token ops             # ops 通道
qp url-token rotate ops      # 轮换；旧 URL 立刻失效
qp url-token revoke ops      # 撤销
```

把输出的完整 `https://.../hook/<secret>` 填入客户端 URL，无需 Header。完整 URL 等同密码；服务日志不会记录路径，但 CDN / 反代可能记录完整 URL。Cloudflare Origin Rules 等反向代理若对外使用标准 443，可这样指定正确的外部基址：

```sh
QQBOT_PUBLIC_URL="https://push.example.com" qp url-token
```

### 可选匿名推送

真正无密钥的入口默认关闭。如果确认接受任何互联网用户都能向一个固定 QQ 目标发送垃圾消息，可以在 `/etc/qqbot-push/server.json` 加：

```json
{
  "anonymous_push": {
    "enabled": true,
    "channel": "default",
    "rate_limit": { "per_minute": 3, "burst": 1 }
  }
}
```

然后运行 `qp restart`。匿名请求只能访问 `/push`，请求正文不能选择通道或修改 QQ 凭据。限流为全服务共享桶；较高设置（超过 10/minute 或 burst 3）会被配置校验拒绝。优先使用 URL-only 密钥，匿名模式适合能接受开放推送入口的个人单聊场景，不建议用于群聊。

### JSON 推送示例

```sh
curl -fsS -X POST http://127.0.0.1:7319/push \
  -H "Authorization: Bearer <push_token>" \
  -H "Content-Type: application/json" \
  -d '{"title": "构建完成", "body": "全部测试通过"}'
```

### curl：`text/plain` + 指定通道

```sh
curl -fsS -X POST http://127.0.0.1:7319/push/ops \
  -H "X-Push-Token: <ops_push_token>" \
  -H "Content-Type: text/plain" \
  --data-binary '磁盘使用率 91%，请及时清理'
```

### Uptime Kuma

Uptime Kuma 的通用 Webhook 默认发送 `{"msg": "..."}`，服务端会自动把 `msg` 提取为正文：

```json
{"msg": "[Up] 博客 https://example.com 已恢复"}
```

在通知设置中填写：

- **URL**：`http://<服务器地址>:7319/push`（或 `/push/:channel`）
- **Method**：`POST`
- **Header**：`Authorization: Bearer <push_token>`（或 `X-Push-Token: <push_token>`）
- **Content-Type**：`application/json`

> 若 Uptime Kuma 运行在容器中，`127.0.0.1` 指向容器自身，请改为宿主机可达地址或 HTTPS 反代地址。

### GitHub Actions

```yaml
- name: Notify QQ
  if: always()
  env:
    PUSH_URL: ${{ secrets.QQBOT_PUSH_URL }}      # 例如 https://push.example.com/push
    PUSH_TOKEN: ${{ secrets.QQBOT_PUSH_TOKEN }}
    JOB_STATUS: ${{ job.status }}
  run: |
    curl -fsS -X POST "$PUSH_URL" \
      -H "Authorization: Bearer $PUSH_TOKEN" \
      -H "Content-Type: application/json" \
      -d "{\"title\":\"GitHub Actions\",\"body\":\"${GITHUB_REPOSITORY} / ${GITHUB_JOB}: ${JOB_STATUS}\"}"
```

> 将完整 `/push` 地址与 token 放入仓库 Secrets。GitHub 托管 Runner 无法访问服务器的 `127.0.0.1`，请使用公网 HTTPS 地址（TLS 或反向代理），或改用同机 self-hosted Runner。

### Shell 定时任务

```bash
#!/usr/bin/env bash
# /usr/local/bin/backup-and-notify.sh
set -euo pipefail

PUSH_URL="${PUSH_URL:-http://127.0.0.1:7319/push}"
PUSH_TOKEN="${PUSH_TOKEN:?请先设置 PUSH_TOKEN}"

if /usr/local/bin/backup.sh; then
  curl -fsS --max-time 20 -X POST "$PUSH_URL" \
    -H "X-Push-Token: $PUSH_TOKEN" \
    -H "Content-Type: application/json" \
    -d "{\"title\":\"备份完成\",\"body\":\"$(date '+%F %T') 备份成功\"}" >/dev/null
else
  curl -fsS --max-time 20 -X POST "$PUSH_URL" \
    -H "X-Push-Token: $PUSH_TOKEN" \
    -H "Content-Type: text/plain" \
    --data-binary "备份失败: $(date '+%F %T')" >/dev/null || true
  exit 1
fi
```

```bash
# /etc/qqbot-push/push.env（chmod 0600）
PUSH_URL="http://127.0.0.1:7319/push"
PUSH_TOKEN="<push_token>"
```

```cron
0 3 * * * . /etc/qqbot-push/push.env && /usr/local/bin/backup-and-notify.sh >> /var/log/backup.log 2>&1
```

## ⚙️ 配置

### server.json 多通道配置（推荐）

**升级到 v0.5.0 前**，如果没有名为 `default` 的通道，请显式指定默认通道，例如 `"default_channel": "ops"`。旧版 `rate_limit` 仅对 URL 密钥生效，Header Token 请求不再受此限流。

每个通道配置独立的 `push_token`，避免 `qqbot-login` 合并顶层字段时污染服务配置：

```sh
install -m 0600 examples/server.json.example server.json
# 编辑 server.json，为每个通道填入独立随机密钥（openssl rand -hex 32）及 QQ 凭据
node node/qqbot-server.mjs --config server.json
```

```json
{
  "listen": "127.0.0.1:7319",
  "default_channel": "default",
  "max_body_bytes": 65536,
  "max_message_chars": 4000,
  "max_inflight": 20,
  "send_timeout_ms": 15000,
  "url_rate_limit": { "per_minute": 10, "burst": 3 },
  "channels": {
    "default": {
      "push_token": "REPLACE_WITH_RANDOM_HEX",
      "app_id": "1900000001",
      "app_secret": "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
      "scene": "c2c",
      "target": "USER_OPENID",
      "markdown": true,
      "sanitize_urls": true
    },
    "ops": {
      "push_token": "REPLACE_WITH_ANOTHER_RANDOM_HEX",
      "app_id": "1900000001",
      "app_secret": "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
      "scene": "group",
      "target": "GROUP_OPENID",
      "markdown": true,
      "sanitize_urls": true,
      "url_rate_limit": { "per_minute": 10, "burst": 3 }
    }
  }
}
```

> 即使监听 `127.0.0.1`，缺少 `push_token` 也会拒绝启动；`REPLACE_WITH_...`、`changeme` 等占位符 token 同样会被拒绝；长度小于 16 的 token 会触发警告；不支持 URL query 传 token。  
> `node node/qqbot-server.mjs --config server.json --check` 可仅校验配置后退出；`--listen <host:port>` 可覆盖监听地址。兼容单通道 `qqbot.json`（可通过 `QQBOT_WEBHOOK_TOKEN` 提供 token）。

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `listen` | `127.0.0.1:7319` | 监听地址（`host:port`，IPv6 用 `[::1]:7319`） |
| `default_channel` | `default` | `/push` 默认路由到的通道，必须存在于 `channels` 中 |
| `max_body_bytes` | `65536` | 请求体最大字节数（64 KiB） |
| `max_message_chars` | `4000` | `title + body` 合计最大字符数 |
| `max_inflight` | `20` | 最大并发上游发送数 |
| `send_timeout_ms` | `15000` | 单次 QQ 上游发送超时（毫秒） |
| `anonymous_push` | 关闭 | 可选匿名模式；启用后只向固定 `channel` 开放 `/push`，默认 `3/minute`、burst `1`，上限 `10/minute` / burst `3` |
| `url_rate_limit.per_minute` | `10` | URL-only `/hook/:url_token` 每通道补充令牌数；兼容旧配置 `rate_limit` |
| `url_rate_limit.burst` | `3` | URL-only `/hook/:url_token` 突发容量 |
| `channels.<name>.url_token` | 未配置 | 可选 URL-only 能力密钥，推荐通过 `qp url-token [通道]` 安全生成 |
| `channels.<name>.url_rate_limit` | 继承全局 | 可选，覆盖 URL-only `/hook` 的 `per_minute` / `burst` |
| `channels.<name>.push_token` | 必填 | Header 认证推送密钥（Header 正常请求不受应用层速率桶限流） |
| `tls.cert` / `tls.key` | 未启用 | 可选，同时配置后启用 HTTPS，最低 TLS 1.2 |

> 服务端配置同时接受 `snake_case` 与 `camelCase` 键名（如 `defaultChannel`、`urlRateLimit.perMinute`、`anonymousPush.rateLimit.perMinute`、`maxBodyBytes`、`maxInflight`、`sendTimeoutMs`）；通道名不能包含 `/`。旧 `rate_limit` / `rateLimit` 仍被接受，但只用于 URL-only 入口限流。

### TLS / HTTPS

在 `server.json` 中配置证书与私钥路径即可启用 HTTPS（最低 TLS 1.2）：

```json
{
  "tls": {
    "cert": "/etc/qqbot-push/selfsigned.crt",
    "key": "/etc/qqbot-push/selfsigned.key"
  }
}
```

- 运行 `qp tls`（菜单 `9`）：`1` 使用已有证书，`2` 一键生成自签证书，`3` 关闭 HTTPS。
- 自签证书 SAN 默认包含 `localhost`、`127.0.0.1`、`::1`，可追加域名或公网 IP，有效期 365 天（需要 `openssl`）。
- 开启 TLS 时脚本会询问是否将监听从 `127.0.0.1:<port>` 改为 `0.0.0.0:<port>` 供外网访问；第三方 Webhook 客户端通常不信任自签证书，跨网使用建议换正式证书或前置 Caddy / Nginx / Cloudflare Tunnel。
- systemd 启用了 `ProtectHome`，证书不要放在 `/root` 或 `/home` 下，可放 `/etc/qqbot-push` 或 `/etc/ssl`。
- 配置或服务启动失败会自动回滚，避免服务中断。

### qqbot.json 单通道配置与字段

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

Python 与 Node.js 均同时接受 `snake_case` 和 `camelCase` 键名，同一份 JSON 两边通用：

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

## 📦 入口 B / C 详解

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

### 入口 C：作为单文件库嵌入

**Python**：把 `python/qqbot_push.py` 拷进项目即可（单文件、标准库、无相对导入；扫码绑定再 `pip install cryptography`）：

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

**Node.js**：把 `node/qqbot.mjs`（以及需要扫码时的 `node/qqbot-qr.mjs`、`node/qr-matrix.mjs`）拷进项目即可：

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

> 两边共用同一份 `qqbot.json` 配置；也可以直接调用 `send_qq_bot(cfg, title, body)` / `sendQqBot(cfg, { title, body })` 把 QQ 推送接进现有通知渠道。

<details>
<summary><b>Python / Node.js 库导出 API 速查</b></summary>

**Python 其他导出函数：**

| 函数 | 说明 |
| --- | --- |
| `send_qq_bot(cfg, title, body)` / `send(...)` | 发送消息，返回 `{ok, status?, error?}`，不会抛网络异常 |
| `qq_access_token(cfg, failed_token=None)` | 获取/缓存 `access_token`，返回 `{ok, token}` |
| `reset_qq_cache()` | 清空 token 缓存 |
| `qr_connect(on_url=..., on_expired=..., on_error=..., max_wait_seconds=...)` | 扫码绑定流程 |
| `create_bind_task()` / `poll_bind_result(task_id)` / `decrypt_secret(enc, key)` | 绑定协议底层步骤 |
| `resolve_config(cfg)` | 归一化配置别名 |
| `sanitize_qq_urls(text)` / `format_qq_markdown(title, body)` | 文本处理工具 |

**Node.js `node/qqbot.mjs` 导出：** `sendQqBot` / `send`、`qqAccessToken`、`resetQqCache`（别名 `resetChannels`）、`usable`、`qqResolved`、`isValidHttpsUrl`、`sanitizeQqUrls`、`formatQqMarkdown`，以及常量 `QQ_TOKEN_URL`、`QQ_API_BASE`、`QQ_SANDBOX_BASE`、`QQ_AUTH_CODES`、`QQ_MARKDOWN_FALLBACK_CODES`、`QQ_SCENES`。

</details>

## 🔐 安全默认值

- 默认仅监听 `127.0.0.1:7319`；缺少 `push_token` 或使用占位符 token 拒绝启动；不支持 URL query 传 token。
- 全链路禁用重定向，强制 HTTPS 与官方域名白名单（API：`api.bot.qq.com` / `sandbox.api.sgroup.qq.com`；取 token：`api.bot.qq.com` / `bots.qq.com`）。
- 安装脚本会原子写入 `server.json`。以 root 安装系统服务且服务账户存在时，默认权限为 `0640 root:qqbot`。非 root 安装或使用 `--no-service` 时，权限为 `0600`，仅文件所有者可读写。
- 日志脱敏：不记录 token、消息正文或 AppSecret，仅记录时间、`req_id`、`channel`、`status`、`ms`、`error`、`upstream_status` 与纯数字 `qq_code`。
- 请求体限制 64 KiB、消息上限 4000 字符、并发上限 20、每通道令牌桶限流、发送超时 15 秒（均可在 `server.json` 调整）。
- 鉴权使用常量时间比较，错误 token 与未知通道统一返回 `401`，避免通道枚举。
- 可选内建 TLS 1.2+；`qp tls` 配置或启动失败会自动回滚。

## 📚 进阶参考

<details>
<summary><b>扫码绑定参数与协议</b></summary>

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

扫码绑定协议：

1. 本地生成随机 32 字节 `key`（Base64），`POST https://q.qq.com/lite/create_bind_task`，请求体 `{"key": key}`，得到 `task_id`。
2. 展示绑定链接：`https://q.qq.com/qqbot/openclaw/connect.html?task_id=<task_id>&source=&_wv=2`。
3. 轮询 `POST https://q.qq.com/lite/poll_bind_result`，请求体 `{"task_id": task_id}`：
   - `status: 0` 未开始，`1` 等待扫码，`2` 已完成，`3` 已过期
   - 过期自动重新创建任务（默认最多刷新 5 次）；连续轮询错误指数退避（默认最多 10 次）
   - `status == 2` 时返回 `bot_appid`、`bot_encrypt_secret`、`user_openid`
4. `bot_encrypt_secret` 为 Base64（`iv(12) + ciphertext + tag(16)`），用 `key` 做 AES-256-GCM 解密得到 `AppSecret`。

</details>

<details>
<summary><b>手动部署（Debian / systemd 与 Alpine / OpenRC）</b></summary>

**Debian / systemd：**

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

**Alpine / OpenRC：**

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

> 默认仅监听 `127.0.0.1:7319`。如需跨机器调用，可通过 Caddy / Nginx / Cloudflare Tunnel 提供 HTTPS 反代；也可在 `server.json` 中直接配置外置证书 `"tls": { "cert": "...", "key": "..." }`，或运行 `qqbot-push tls`（菜单 `9`）启用已有证书 / 一键生成自签证书。  
> 若复用单通道 `qqbot.json`，可在 `/etc/conf.d/qqbot-push`（权限 `0600`）中设置 `cfgfile="/etc/qqbot-push/qqbot.json"` 和 `export QQBOT_WEBHOOK_TOKEN="..."`。

</details>

<details>
<summary><b>协议与实现细节</b></summary>

**场景路由：**

| `scene` | 发送路径 | 请求体 |
| --- | --- | --- |
| `c2c` | `POST /v2/users/{openid}/messages` | `{msg_type: 2, markdown: {content}}` 或 `{msg_type: 0, content}` |
| `group` | `POST /v2/groups/{group_openid}/messages` | 同上 |
| `channel` | `POST /channels/{channel_id}/messages` | `{content}` |
| `dms` | `POST /dms/{guild_id}/messages` | `{content}` |

- 正式域名：`https://api.bot.qq.com`；沙箱：`https://sandbox.api.sgroup.qq.com`
- 取 token：`POST https://api.bot.qq.com/app/getAppAccessToken`，请求体 `{appId, clientSecret}`，返回 `{access_token, expires_in}`（默认 7200 秒，最小按 10 秒处理；提前 `min(60s, ttl/2)` 刷新）
- 发送请求头：`Authorization: QQBot <access_token>`

**Markdown 格式化与降级：**

- C2C / 群聊默认以 `msg_type: 2` 发送 `### 标题` + 正文。
- 正文首段（`\n\n` 之前）若为纯文本元信息（不以代码块 / 标题 / 列表 / 引用 / 表格开头），会把其中的单个换行转为 `  \n` 硬换行，避免 QQ 折叠成一行；后续 Markdown 块原样保留。
- 仅当 QQ 明确返回 Markdown 相关错误（`40054008`，或 400/403 且错误信息包含 `markdown` / `msg_type` / `not allowed` / `no permission` / `无权限` / `不支持`）时才降级为纯文本 `msg_type: 0`；429 / 5xx 不降级。降级后仍失败会把两段错误合并返回。

**URL 清洗：**

QQ 机器人 C2C / 群聊纯文本会拦截未加白名单的 URL（错误码 `40054005`）。发送纯文本时默认把 `https://example.com/x` 改写为 `https:\u200b//example.\u200bcom/x`（在 `://` 与每个 `.` 后插入零宽空格），人眼阅读不受影响，可关闭 `sanitize_urls`。

</details>

<details>
<summary><b>常见错误码速查</b></summary>

| 现象 / 错误 | 原因与处理 |
| --- | --- |
| 发送失败，提示 IP 不在白名单 / `11253` / `not in whitelist` | 到 q.qq.com 机器人后台「开发设置 → IP 白名单」添加本机公网出口 IP |
| `11255` / `40011028` / 请求的资源不存在 | `target`（OpenID）与当前 `app_id` 不匹配或用户已注销：换机器人后必须重新扫码绑定，或手动更新 `target` |
| `40054005` | 纯文本包含未白名单 URL：保持 `sanitize_urls: true`，或改用 Markdown / 去掉链接 |
| `40054008` / 无 Markdown 权限 | 机器人无原生 Markdown 权限：自动降级纯文本；也可直接设 `markdown: false` |
| `401` / `11244` / `11281` / `11282` | `access_token` 失效：实现会自动刷新并重试一次；反复出现请检查 `app_id` / `app_secret` |
| 扫码后测试消息失败 | 确认已用手机 QQ 向机器人发过消息 / 已添加机器人，且 `target` 为扫码返回的 `user_openid` |
| 绑定链接打不开或二维码过期 | 链接有效期有限，过期会自动刷新；`--timeout` 可调整总等待时间 |
| 服务端 `502` / `504` | 执行 `qp log` 查看 `req_id`、`upstream_status` 与纯数字 `qq_code`，再对照上表处理 |

</details>

<details>
<summary><b>目录结构</b></summary>

```text
qqbot-push/
├── install.sh                 一键安装与管理脚本（提供 qp / qqbot-push 命令）
├── node/
│   ├── qqbot.mjs              Node.js 单文件发送库
│   ├── qqbot-qr.mjs           扫码绑定协议
│   ├── qr-matrix.mjs          终端二维码渲染
│   ├── qqbot-login.mjs        扫码绑定 CLI
│   ├── qqbot-send.mjs         单条发送 CLI
│   ├── qqbot-server.mjs       Webhook → QQ 转发服务
│   ├── qqbot.test.mjs         发送/绑定测试
│   └── qqbot-server.test.mjs  Webhook 服务测试
├── python/
│   ├── qqbot_push.py          Python 单文件发送/绑定库与 CLI
│   └── test_qqbot_push.py     单元测试
├── examples/
│   ├── server.json.example    多通道服务配置示例
│   ├── qqbot.json.example     单通道 QQ 配置示例
│   ├── node_send.mjs          Node.js 发送示例
│   └── python_send.py         Python 发送示例
├── deploy/
│   ├── qqbot-push.service     systemd 模板
│   └── qqbot-push.openrc      OpenRC 模板
├── scripts/
│   └── smoke-install.sh       安装冒烟测试脚本
├── LICENSE                    MIT
└── README.md
```

</details>

<details>
<summary><b>运行测试</b></summary>

```sh
# Python（3.10+；无 cryptography 时相关用例自动跳过）
python3 -m unittest discover -s python -v

# Node.js（20.3+，使用内置 node:test，无需安装依赖）
cd node && node --test
```

</details>

<details>
<summary><b>项目来源与许可</b></summary>

[MIT License](LICENSE)。代码抽取自 [x1BF52/tgq](https://github.com/x1BF52/tgq) 与 [x1BF52/magpie-notify-qqbot](https://github.com/x1BF52/magpie-notify-qqbot)。

仓库：[https://github.com/x1BF52/qqbot-push](https://github.com/x1BF52/qqbot-push) · 当前版本：`v0.5.1`

</details>
