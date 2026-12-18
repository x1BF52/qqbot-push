#!/usr/bin/env bash
set -euo pipefail

REPO="${QQBOT_REPO:-x1BF52/qqbot-push}"
BRANCH="${QQBOT_BRANCH:-main}"
GH_PROXY="${QQBOT_GH_PROXY:-}"

if [[ "$(id -u)" -eq 0 ]]; then
  INSTALL_DIR="/opt/qqbot-push"
  BIN_DIR="/usr/local/bin"
  CONFIG_DIR="/etc/qqbot-push"
else
  INSTALL_DIR="$HOME/.local/share/qqbot-push"
  BIN_DIR="$HOME/.local/bin"
  CONFIG_DIR="$HOME/.config/qqbot-push"
fi

MODE="install"
LOCAL=0
NO_SERVICE=0
ASSUME_YES=0
PURGE=0
LISTEN_ADDR="127.0.0.1:8787"
DIR_EXPLICIT=0
BIN_EXPLICIT=0
TMP_DIR=""
SERVICE_USER="qqbot"

cleanup() {
  if [[ -n "$TMP_DIR" && -d "$TMP_DIR" ]]; then
    rm -rf "$TMP_DIR"
  fi
}
trap cleanup EXIT

# 233boy-style colored helpers
info() { printf '\033[36m[信息]\033[0m %s\n' "$*"; }
ok()   { printf '\033[32m[成功]\033[0m %s\n' "$*"; }
warn() { printf '\033[33m[提示]\033[0m %s\n' "$*"; }
err()  { printf '\033[31m[错误]\033[0m %s\n' "$*" >&2; }

banner() {
  printf '\n\033[1;34m========================================\033[0m\n'
  printf '\033[1;32m  qqbot-push 一键安装 / 管理脚本\033[0m\n'
  printf '\033[36m  https://github.com/%s\033[0m\n' "$REPO"
  printf '\033[1;34m========================================\033[0m\n\n'
}

usage() {
  cat <<'EOF'
qqbot-push 一键安装 / 更新 / 卸载脚本（Node.js Webhook -> QQ 转发器）

用法:
  bash <(curl -fsSL https://raw.githubusercontent.com/x1BF52/qqbot-push/main/install.sh)
  bash <(wget -qO- -o- https://github.com/x1BF52/qqbot-push/raw/main/install.sh)
  bash install.sh [选项]

选项:
  --dir <path>         安装目录（默认 root: /opt/qqbot-push，非 root: ~/.local/share/qqbot-push）
  --bin <path>         命令软链接目录（默认 root: /usr/local/bin，非 root: ~/.local/bin）
  --config-dir <path>  配置目录（默认 root: /etc/qqbot-push，非 root: ~/.config/qqbot-push）
  --listen <host:port> 初始监听地址（默认 127.0.0.1:8787）
  --repo <owner/repo>  GitHub 仓库（默认 x1BF52/qqbot-push，也可用 QQBOT_REPO）
  --branch <name>      GitHub 分支或标签（默认 main，也可用 QQBOT_BRANCH）
  --gh-proxy <url>     GitHub 加速前缀（也可用 QQBOT_GH_PROXY）
  --local              从脚本所在本地目录安装，不联网下载
  --no-service         仅安装程序与命令，不注册 systemd / OpenRC 服务
  --update             更新已安装代码（保留现有配置）
  --uninstall          卸载程序与服务（默认保留配置目录，加 --purge 一并删除）
  --purge              配合 --uninstall 使用，同时删除配置目录
  -y, --yes            非交互自动确认
  -h, --help           显示帮助
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dir) INSTALL_DIR="${2:?--dir 需要路径}"; DIR_EXPLICIT=1; shift 2 ;;
    --dir=*) INSTALL_DIR="${1#*=}"; DIR_EXPLICIT=1; shift ;;
    --bin) BIN_DIR="${2:?--bin 需要路径}"; BIN_EXPLICIT=1; shift 2 ;;
    --bin=*) BIN_DIR="${1#*=}"; BIN_EXPLICIT=1; shift ;;
    --config-dir) CONFIG_DIR="${2:?--config-dir 需要路径}"; shift 2 ;;
    --config-dir=*) CONFIG_DIR="${1#*=}"; shift ;;
    --listen) LISTEN_ADDR="${2:?--listen 需要 host:port}"; shift 2 ;;
    --listen=*) LISTEN_ADDR="${1#*=}"; shift ;;
    --repo) REPO="${2:?--repo 需要 owner/repo}"; shift 2 ;;
    --repo=*) REPO="${1#*=}"; shift ;;
    --branch) BRANCH="${2:?--branch 需要分支名}"; shift 2 ;;
    --branch=*) BRANCH="${1#*=}"; shift ;;
    --gh-proxy) GH_PROXY="${2:?--gh-proxy 需要 URL}"; shift 2 ;;
    --gh-proxy=*) GH_PROXY="${1#*=}"; shift ;;
    --local) LOCAL=1; shift ;;
    --no-service) NO_SERVICE=1; shift ;;
    --update) MODE="update"; shift ;;
    --uninstall) MODE="uninstall"; shift ;;
    --purge) PURGE=1; shift ;;
    -y|--yes) ASSUME_YES=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) err "未知参数: $1"; usage; exit 1 ;;
  esac
done

# Auto-detect existing install dir when updating/uninstalling directly from it
if [[ ("$MODE" == "update" || "$MODE" == "uninstall") && "$DIR_EXPLICIT" -eq 0 ]]; then
  _self="${BASH_SOURCE[0]:-}"
  if [[ -n "$_self" && -f "$_self" ]]; then
    _self_dir="$(cd "$(dirname "$_self")" && pwd)"
    if [[ -f "$_self_dir/node/qqbot-server.mjs" ]]; then
      INSTALL_DIR="$_self_dir"
    fi
  fi
fi

# Strip trailing slashes (except "/")
norm_path() {
  local p="$1"
  while [[ "$p" != "/" && "$p" == */ ]]; do
    p="${p%/}"
  done
  printf '%s' "$p"
}
INSTALL_DIR="$(norm_path "$INSTALL_DIR")"
BIN_DIR="$(norm_path "$BIN_DIR")"
CONFIG_DIR="$(norm_path "$CONFIG_DIR")"

if [[ ("$MODE" == "update" || "$MODE" == "uninstall") && "$BIN_EXPLICIT" -eq 0 ]]; then
  for _cand in "/usr/local/bin/qqbot-server" "$HOME/.local/bin/qqbot-server"; do
    if [[ -L "$_cand" ]]; then
      _target="$(readlink -f "$_cand" 2>/dev/null || true)"
      _expect="$(readlink -f "$INSTALL_DIR/node/qqbot-server.mjs" 2>/dev/null || printf '%s' "$INSTALL_DIR/node/qqbot-server.mjs")"
      if [[ -n "$_target" && "$_target" == "$_expect" ]]; then
        BIN_DIR="$(dirname "$_cand")"
        break
      fi
    fi
  done
fi

detect_init() {
  if command -v systemctl >/dev/null 2>&1 && [[ -d /run/systemd/system ]]; then
    printf 'systemd'
  elif command -v rc-service >/dev/null 2>&1 && [[ -d /etc/init.d ]]; then
    printf 'openrc'
  else
    printf 'none'
  fi
}

check_node_version() {
  command -v node >/dev/null 2>&1 || return 1
  node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>20||(a===20&&b>=3)?0:1)' >/dev/null 2>&1
}

ensure_node_and_tools() {
  local need_node=0 need_dl=0 need_tar=0
  check_node_version || need_node=1
  if [[ "$LOCAL" -ne 1 ]]; then
    if ! command -v curl >/dev/null 2>&1 && ! command -v wget >/dev/null 2>&1; then
      need_dl=1
    fi
    command -v tar >/dev/null 2>&1 || need_tar=1
  fi

  if [[ $((need_node + need_dl + need_tar)) -eq 0 ]]; then
    ok "环境检查通过：Node.js $(node -v)"
    return 0
  fi

  if [[ "$(id -u)" -eq 0 ]]; then
    local -a pkgs=()
    if command -v apk >/dev/null 2>&1; then
      [[ "$need_node" -eq 1 ]] && pkgs+=(nodejs)
      [[ "$need_dl" -eq 1 ]] && pkgs+=(curl)
      [[ "$need_tar" -eq 1 ]] && pkgs+=(tar)
      if [[ ${#pkgs[@]} -gt 0 ]]; then
        info "正在通过 apk 安装依赖: ${pkgs[*]}"
        apk add --no-cache "${pkgs[@]}"
      fi
    elif command -v apt-get >/dev/null 2>&1; then
      [[ "$need_dl" -eq 1 ]] && pkgs+=(curl ca-certificates)
      [[ "$need_tar" -eq 1 ]] && pkgs+=(tar)
      [[ "$need_node" -eq 1 ]] && pkgs+=(nodejs)
      if [[ ${#pkgs[@]} -gt 0 ]]; then
        info "正在通过 apt-get 安装依赖: ${pkgs[*]}"
        apt-get update -qq
        DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends "${pkgs[@]}"
      fi
    fi
  fi

  if [[ "$LOCAL" -ne 1 ]]; then
    if ! command -v curl >/dev/null 2>&1 && ! command -v wget >/dev/null 2>&1; then
      err "缺少 curl 或 wget，无法下载源码。"
      exit 1
    fi
    if ! command -v tar >/dev/null 2>&1; then
      err "缺少 tar，无法解压源码。"
      exit 1
    fi
  fi

  if ! check_node_version; then
    local cur="(未安装)"
    command -v node >/dev/null 2>&1 && cur="$(node -v)"
    err "需要 Node.js >= 20.3.0，当前版本: $cur"
    warn "Debian/Ubuntu 可参考官方 NodeSource 安装 22 LTS："
    printf '  curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt-get install -y nodejs\n' >&2
    warn "Alpine 可执行：apk add --no-cache nodejs"
    exit 1
  fi
  ok "环境检查通过：Node.js $(node -v)"
}

download_source() {
  local dest="$1"
  local url="https://github.com/${REPO}/archive/refs/heads/${BRANCH}.tar.gz"
  if [[ "$BRANCH" == v* ]]; then
    url="https://github.com/${REPO}/archive/refs/tags/${BRANCH}.tar.gz"
  fi
  if [[ -n "$GH_PROXY" ]]; then
    local proxy="${GH_PROXY%/}"
    url="${proxy}/${url#https://github.com/}"
  fi
  local tarball="$TMP_DIR/src.tar.gz"
  info "正在下载源码: $url"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --connect-timeout 15 --max-time 60 "$url" -o "$tarball"
  else
    wget -q -T 30 -O "$tarball" "$url"
  fi
  mkdir -p "$dest"
  tar -xzf "$tarball" -C "$dest" --strip-components=1
}

install_files() {
  local src="$1"
  local -a runtime_files=(
    qqbot.mjs
    qqbot-qr.mjs
    qqbot-login.mjs
    qqbot-send.mjs
    qqbot-server.mjs
    qr-matrix.mjs
    package.json
  )
  for f in "${runtime_files[@]}"; do
    if [[ ! -f "$src/node/$f" ]]; then
      err "源码缺少必要文件: node/$f"
      exit 1
    fi
  done

  install -d -m 0755 "$INSTALL_DIR" "$BIN_DIR"
  rm -rf "$INSTALL_DIR/node.new"
  install -d -m 0755 "$INSTALL_DIR/node.new"
  for f in "${runtime_files[@]}"; do
    if [[ "$f" == "qqbot-server.mjs" || "$f" == "qqbot-login.mjs" || "$f" == "qqbot-send.mjs" ]]; then
      install -m 0755 "$src/node/$f" "$INSTALL_DIR/node.new/$f"
    else
      install -m 0644 "$src/node/$f" "$INSTALL_DIR/node.new/$f"
    fi
  done

  if [[ -d "$INSTALL_DIR/node" ]]; then
    rm -rf "$INSTALL_DIR/node.old"
    mv "$INSTALL_DIR/node" "$INSTALL_DIR/node.old"
  fi
  mv "$INSTALL_DIR/node.new" "$INSTALL_DIR/node"
  rm -rf "$INSTALL_DIR/node.old"

  if [[ -d "$src/deploy" ]]; then
    install -d -m 0755 "$INSTALL_DIR/deploy"
    [[ -f "$src/deploy/qqbot-push.service" ]] && install -m 0644 "$src/deploy/qqbot-push.service" "$INSTALL_DIR/deploy/"
    [[ -f "$src/deploy/qqbot-push.openrc" ]] && install -m 0755 "$src/deploy/qqbot-push.openrc" "$INSTALL_DIR/deploy/"
  fi
  if [[ -f "$src/examples/server.json.example" ]]; then
    install -d -m 0755 "$INSTALL_DIR/examples"
    install -m 0644 "$src/examples/server.json.example" "$INSTALL_DIR/examples/"
  fi
  if [[ -f "$src/install.sh" ]]; then
    install -m 0755 "$src/install.sh" "$INSTALL_DIR/install.sh"
  fi

  ln -sf "$INSTALL_DIR/node/qqbot-server.mjs" "$BIN_DIR/qqbot-server"
  ln -sf "$INSTALL_DIR/node/qqbot-login.mjs" "$BIN_DIR/qqbot-login"
  ln -sf "$INSTALL_DIR/node/qqbot-send.mjs" "$BIN_DIR/qqbot-send"
  ok "程序已安装到 $INSTALL_DIR，命令已链接至 $BIN_DIR"
}

ensure_service_user() {
  if id "$SERVICE_USER" >/dev/null 2>&1; then
    return 0
  fi
  info "创建低权限系统用户: $SERVICE_USER"
  if command -v useradd >/dev/null 2>&1; then
    useradd --system --no-create-home --shell /usr/sbin/nologin "$SERVICE_USER"
  elif command -v adduser >/dev/null 2>&1; then
    grep -q "^${SERVICE_USER}:" /etc/group || addgroup -S "$SERVICE_USER"
    adduser -S -D -H -G "$SERVICE_USER" -s /sbin/nologin "$SERVICE_USER"
  else
    err "无法创建系统用户 $SERVICE_USER（未找到 useradd / adduser）"
    exit 1
  fi
}

GENERATED_TOKEN=""
init_config() {
  local cfg_file="$CONFIG_DIR/server.json"
  local use_svc_group=0
  if [[ "$(id -u)" -eq 0 && "$NO_SERVICE" -eq 0 ]]; then
    ensure_service_user
    use_svc_group=1
  fi

  if [[ "$use_svc_group" -eq 1 ]]; then
    install -d -m 0750 -o root -g "$SERVICE_USER" "$CONFIG_DIR"
  else
    install -d -m 0700 "$CONFIG_DIR"
  fi

  if [[ -f "$cfg_file" ]]; then
    ok "保留现有配置文件: $cfg_file"
    return 0
  fi

  GENERATED_TOKEN="$(node -e 'console.log(require("node:crypto").randomBytes(32).toString("hex"))')"
  local tmp_cfg="$TMP_DIR/server.json"
  umask 0077
  node - "$LISTEN_ADDR" "$GENERATED_TOKEN" > "$tmp_cfg" <<'NODE'
const [listen, token] = process.argv.slice(2);
const cfg = {
  listen,
  default_channel: "default",
  max_body_bytes: 65536,
  max_message_chars: 4000,
  max_inflight: 20,
  send_timeout_ms: 15000,
  rate_limit: { per_minute: 20, burst: 5 },
  channels: {
    default: {
      push_token: token,
      app_id: "",
      app_secret: "",
      scene: "c2c",
      target: "",
      markdown: true,
      sanitize_urls: true,
    },
  },
};
process.stdout.write(JSON.stringify(cfg, null, 2) + "\n");
NODE

  if [[ "$use_svc_group" -eq 1 ]]; then
    install -m 0640 -o root -g "$SERVICE_USER" "$tmp_cfg" "$cfg_file"
  else
    install -m 0600 "$tmp_cfg" "$cfg_file"
  fi
  rm -f "$tmp_cfg"
  ok "已生成初始配置: $cfg_file（已自动生成 64 位随机 push_token）"

  # Offer interactive QR bind on TTY
  if [[ "$ASSUME_YES" -eq 0 && -t 0 && -t 1 ]]; then
    printf '\n'
    read -r -p "是否现在扫码绑定 QQ 官方机器人并自动写入配置？[Y/n] " ans || ans="n"
    if [[ -z "$ans" || "$ans" =~ ^[Yy]$ ]]; then
      local bound="$TMP_DIR/bound.json"
      if node "$INSTALL_DIR/node/qqbot-login.mjs" --out "$bound" --no-test; then
        node - "$cfg_file" "$bound" <<'NODE'
const fs = require("node:fs");
const [cfgPath, boundPath] = process.argv.slice(2);
const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
const b = JSON.parse(fs.readFileSync(boundPath, "utf8"));
cfg.channels.default.app_id = b.app_id || "";
cfg.channels.default.app_secret = b.app_secret || "";
cfg.channels.default.target = b.target || "";
cfg.channels.default.scene = "c2c";
fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + "\n");
NODE
        rm -f "$bound"
        if [[ "$use_svc_group" -eq 1 ]]; then
          chown "root:${SERVICE_USER}" "$cfg_file" && chmod 0640 "$cfg_file"
        else
          chmod 0600 "$cfg_file"
        fi
        ok "扫码凭据已写入 $cfg_file"
      else
        warn "扫码绑定未完成，稍后可手动编辑 $cfg_file 或执行 qqbot-login。"
      fi
    fi
  fi
}

config_is_ready() {
  local cfg_file="$CONFIG_DIR/server.json"
  [[ -f "$cfg_file" ]] || return 1
  node --input-type=module -e '
    import { pathToFileURL } from "node:url";
    const { loadServerConfig } = await import(pathToFileURL(process.argv[1]).href);
    loadServerConfig(process.argv[2]);
  ' "$INSTALL_DIR/node/qqbot-server.mjs" "$cfg_file" >/dev/null 2>&1
}

install_service() {
  if [[ "$NO_SERVICE" -eq 1 ]]; then
    warn "已指定 --no-service，跳过系统服务注册。"
    return 0
  fi
  if [[ "$(id -u)" -ne 0 ]]; then
    warn "当前非 root 用户，跳过系统服务注册。可手动运行：qqbot-server --config $CONFIG_DIR/server.json"
    return 0
  fi

  local init_sys
  init_sys="$(detect_init)"
  local node_bin
  node_bin="$(command -v node)"
  local cfg_file="$CONFIG_DIR/server.json"

  if [[ "$init_sys" == "systemd" ]]; then
    ensure_service_user
    cat <<EOF > /etc/systemd/system/qqbot-push.service
[Unit]
Description=qqbot-push Webhook to QQ Official Bot Relay
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${SERVICE_USER}
Group=${SERVICE_USER}
WorkingDirectory=${INSTALL_DIR}/node
EnvironmentFile=-${CONFIG_DIR}/env
ExecStart=${node_bin} ${INSTALL_DIR}/node/qqbot-server.mjs --config ${cfg_file}
Restart=on-failure
RestartSec=3
TimeoutStopSec=25
NoNewPrivileges=yes
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadOnlyPaths=${INSTALL_DIR} ${CONFIG_DIR}

[Install]
WantedBy=multi-user.target
EOF
    chmod 0644 /etc/systemd/system/qqbot-push.service
    systemctl daemon-reload
    if config_is_ready; then
      systemctl enable --now qqbot-push
      systemctl restart qqbot-push
      ok "systemd 服务已启动并设为开机自启"
    else
      warn "已写入 systemd 服务，但 $cfg_file 尚未填写完整的 QQ 凭据，暂未启动。"
      info "填写完成后执行：systemctl enable --now qqbot-push"
    fi
  elif [[ "$init_sys" == "openrc" ]]; then
    ensure_service_user
    cat <<EOF > /etc/init.d/qqbot-push
#!/sbin/openrc-run

name="qqbot-push"
description="qqbot-push Webhook to QQ Official Bot Relay"

: "\${cfgfile:=${cfg_file}}"
: "\${command_user:=${SERVICE_USER}:${SERVICE_USER}}"
: "\${output_log:=/var/log/qqbot-push.log}"
: "\${error_log:=/var/log/qqbot-push.log}"
: "\${retry:=TERM/25/KILL/5}"

supervisor="supervise-daemon"
command="${node_bin}"
command_args="${INSTALL_DIR}/node/qqbot-server.mjs --config \${cfgfile}"
[ -n "\${listen:-}" ] && command_args="\${command_args} --listen \${listen}"
directory="${INSTALL_DIR}/node"
pidfile="/run/\${RC_SVCNAME}.pid"
respawn_delay=3
respawn_max=10
respawn_period=60
umask=0027

depend() {
	need net
	after firewall
}

start_pre() {
	if [ ! -f "\${cfgfile}" ]; then
		eerror "Config file not found: \${cfgfile}"
		return 1
	fi
	checkpath -f -m 0640 -o "\${command_user}" "\${output_log}" "\${error_log}"
}
EOF
    chmod 0755 /etc/init.d/qqbot-push
    if config_is_ready; then
      rc-update add qqbot-push default >/dev/null 2>&1 || true
      rc-service qqbot-push restart || rc-service qqbot-push start
      ok "OpenRC 服务已启动并设为开机自启"
    else
      warn "已写入 OpenRC 服务，但 $cfg_file 尚未填写完整的 QQ 凭据，暂未启动。"
      info "填写完成后执行：rc-update add qqbot-push default && rc-service qqbot-push start"
    fi
  else
    warn "未检测到 systemd 或 OpenRC，跳过系统服务注册。可手动启动：qqbot-server --config $cfg_file"
  fi
}

do_uninstall() {
  banner
  if [[ -z "$INSTALL_DIR" || "$INSTALL_DIR" == "/" || "$INSTALL_DIR" == "$HOME" ]]; then
    err "拒绝卸载不安全的目录: $INSTALL_DIR"
    exit 1
  fi
  if [[ "$ASSUME_YES" -eq 0 && -t 0 ]]; then
    read -r -p "确认卸载 qqbot-push ($INSTALL_DIR)？[y/N] " ans || ans="n"
    if [[ ! "$ans" =~ ^[Yy]$ ]]; then
      info "已取消卸载。"
      exit 0
    fi
  fi

  if [[ "$(id -u)" -eq 0 && "$NO_SERVICE" -eq 0 ]]; then
    local init_sys
    init_sys="$(detect_init)"
    if [[ "$init_sys" == "systemd" && -f /etc/systemd/system/qqbot-push.service ]]; then
      systemctl disable --now qqbot-push >/dev/null 2>&1 || true
      rm -f /etc/systemd/system/qqbot-push.service
      systemctl daemon-reload >/dev/null 2>&1 || true
      ok "已移除 systemd 服务"
    elif [[ "$init_sys" == "openrc" && -f /etc/init.d/qqbot-push ]]; then
      rc-service qqbot-push stop >/dev/null 2>&1 || true
      rc-update del qqbot-push default >/dev/null 2>&1 || true
      rm -f /etc/init.d/qqbot-push
      ok "已移除 OpenRC 服务"
    fi
  fi

  local resolved_install
  resolved_install="$(readlink -f "$INSTALL_DIR" 2>/dev/null || printf '%s' "$INSTALL_DIR")"
  for name in qqbot-server qqbot-login qqbot-send; do
    local link="$BIN_DIR/$name"
    if [[ -L "$link" ]]; then
      local target
      target="$(readlink -f "$link" 2>/dev/null || readlink "$link" 2>/dev/null || true)"
      if [[ -n "$target" && ("$target" == "$resolved_install/"* || "$target" == "$INSTALL_DIR/"*) ]]; then
        rm -f "$link"
      fi
    fi
  done

  if [[ -d "$INSTALL_DIR" ]]; then
    rm -rf "$INSTALL_DIR"
    ok "已删除安装目录: $INSTALL_DIR"
  else
    warn "安装目录不存在: $INSTALL_DIR"
  fi

  if [[ "$PURGE" -eq 1 ]]; then
    if [[ -n "$CONFIG_DIR" && "$CONFIG_DIR" != "/" && "$CONFIG_DIR" != "$HOME" && -d "$CONFIG_DIR" ]]; then
      rm -rf "$CONFIG_DIR"
      ok "已删除配置目录: $CONFIG_DIR"
    fi
  elif [[ -d "$CONFIG_DIR" ]]; then
    info "已保留配置目录: $CONFIG_DIR（如需一并删除请加 --purge）"
  fi
  ok "卸载完成。"
}

main() {
  if [[ "$MODE" == "uninstall" ]]; then
    do_uninstall
    exit 0
  fi

  banner
  ensure_node_and_tools
  TMP_DIR="$(mktemp -d /tmp/qqbot-push-install.XXXXXX)"

  local src_dir=""
  if [[ "$LOCAL" -eq 1 ]]; then
    local self="${BASH_SOURCE[0]:-}"
    if [[ -z "$self" || ! -f "$self" ]]; then
      err "--local 模式需要以脚本文件方式运行。"
      exit 1
    fi
    src_dir="$(cd "$(dirname "$self")" && pwd)"
    info "从本地目录安装: $src_dir"
  else
    src_dir="$TMP_DIR/repo"
    download_source "$src_dir"
  fi

  install_files "$src_dir"
  if [[ "$MODE" == "install" ]]; then
    init_config
  fi
  install_service

  printf '\n\033[1;32m================ 安装完成 ================\033[0m\n'
  printf '  安装目录: %s\n' "$INSTALL_DIR"
  printf '  配置文件: %s/server.json\n' "$CONFIG_DIR"
  printf '  可用命令: qqbot-server / qqbot-login / qqbot-send\n'
  if [[ -n "$GENERATED_TOKEN" ]]; then
    printf '  \033[33m推送密钥 (push_token): %s\033[0m\n' "$GENERATED_TOKEN"
  fi
  printf '\n  快速验证:\n'
  printf '    curl http://%s/health\n' "$LISTEN_ADDR"
  printf '  后续管理:\n'
  printf '    更新: bash %s/install.sh --update\n' "$INSTALL_DIR"
  printf '    卸载: bash %s/install.sh --uninstall\n' "$INSTALL_DIR"
  printf '\033[1;32m==========================================\033[0m\n\n'
}

main
