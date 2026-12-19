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

MODE=""
LOCAL=0
NO_SERVICE=0
NO_SERVICE_EXPLICIT=0
ASSUME_YES=0
PURGE=0
LISTEN_ADDR="127.0.0.1:7319"
LISTEN_EXPLICIT=0
DIR_EXPLICIT=0
BIN_EXPLICIT=0
CONFIG_EXPLICIT=0
TMP_DIR=""
SERVICE_USER="qqbot"
MARKER_FILE=".qqbot-push-managed"
NEW_CONFIG_CREATED=0

cleanup() {
  if [[ -n "$TMP_DIR" && -d "$TMP_DIR" && "${PRESERVE_TMP:-0}" -ne 1 ]]; then
    rm -rf "$TMP_DIR"
  fi
}
trap cleanup EXIT

ensure_tmp() {
  if [[ -z "$TMP_DIR" || ! -d "$TMP_DIR" ]]; then
    TMP_DIR="$(mktemp -d /tmp/qqbot-push.XXXXXX)" || return 1
    chmod 0700 "$TMP_DIR" || return 1
  fi
}

# 233boy-style colored helpers
info() { printf '\033[36m[信息]\033[0m %s\n' "$*"; }
ok()   { printf '\033[32m[完成]\033[0m %s\n' "$*"; }
warn() { printf '\033[33m[注意]\033[0m %s\n' "$*"; }
err()  { printf '\033[31m[错误]\033[0m %s\n' "$*" >&2; }

banner() {
  printf '\n\033[1;34m------------------------------------\033[0m\n'
  printf '  \033[1mqqbot-push\033[0m\n'
  printf '  \033[90mhttps://github.com/%s\033[0m\n' "$REPO"
  printf '\033[1;34m------------------------------------\033[0m\n\n'
}

usage() {
  cat <<'EOF'
qqbot-push 一键安装 / 管理脚本（Node.js Webhook -> QQ 转发器）

一键安装:
  bash <(curl -fsSL https://raw.githubusercontent.com/x1BF52/qqbot-push/main/install.sh)
  bash <(wget -qO- https://github.com/x1BF52/qqbot-push/raw/main/install.sh)

日常管理（安装后直接运行 qqbot-push 或 qp 即可打开交互菜单）:
  qqbot-push              已安装时打开交互菜单；未安装时执行安装
  qqbot-push update       更新程序代码（保留配置）
  qqbot-push bind [通道]  扫码绑定 / 重新绑定 QQ 官方机器人（默认 default 通道）
  qqbot-push restart      启动或重启后台服务
  qqbot-push stop         停止后台服务
  qqbot-push status       查看服务运行状态
  qqbot-push doctor       全面自检（配置/服务/证书/健康接口，不发消息）
  qqbot-push log          查看最近 30 条日志
  qqbot-push test [通道]  发送一条测试推送（默认 default 通道）
  qqbot-push token        查看已配置通道的 push_token
  qqbot-push url-token [通道] 生成或查看只填 URL 的推送密钥
  qqbot-push url-token rotate [通道] 轮换 URL 密钥
  qqbot-push url-token revoke [通道] 撤销 URL 密钥
  qqbot-push tls          配置或关闭 HTTPS（外置证书 / 自签证书）
  qqbot-push uninstall    卸载程序与服务（加 --purge 一并删除已知配置文件）

选项:
  --dir <path>            安装目录（默认 root: /opt/qqbot-push，非 root: ~/.local/share/qqbot-push）
  --bin <path>            命令软链接目录（默认 root: /usr/local/bin，非 root: ~/.local/bin）
  --config-dir <path>     配置目录（默认 root: /etc/qqbot-push，非 root: ~/.config/qqbot-push）
  --listen <host:port>    初始监听地址（默认 127.0.0.1:7319）
  --repo <owner/repo>     GitHub 仓库（默认 x1BF52/qqbot-push，也可用 QQBOT_REPO）
  --branch <name>         GitHub 分支或标签（默认 main，也可用 QQBOT_BRANCH）
  --gh-proxy <url>        GitHub HTTPS 加速前缀（也可用 QQBOT_GH_PROXY）
  --local                 从脚本所在本地目录安装，不联网下载
  --no-service            仅安装程序与命令，不注册 systemd / OpenRC 服务
  --install / --update / --uninstall / --purge
  -y, --yes               非交互自动确认（非交互卸载必填）
  -h, --help              显示帮助
EOF
}

TARGET_CHANNEL=""
URL_TOKEN_ACTION="show"
LAST_CONFIG_ERR=""
STAGED_NODE_OLD=""

if [[ $# -gt 0 ]]; then
  case "$1" in
    install|update|uninstall|bind|restart|start|stop|status|doctor|log|logs|test|token|url-token|tls|menu)
      MODE="$1"
      [[ "$MODE" == "start" ]] && MODE="restart"
      [[ "$MODE" == "logs" ]] && MODE="log"
      shift
      if [[ ("$MODE" == "bind" || "$MODE" == "test") && $# -gt 0 && "$1" != -* ]]; then
        TARGET_CHANNEL="$1"
        shift
      elif [[ "$MODE" == "url-token" && $# -gt 0 && "$1" != -* ]]; then
        if [[ "$1" == "rotate" || "$1" == "revoke" ]]; then
          URL_TOKEN_ACTION="$1"
          shift
        fi
        if [[ $# -gt 0 && "$1" != -* ]]; then
          TARGET_CHANNEL="$1"
          shift
        fi
      fi
      ;;
  esac
fi

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dir) INSTALL_DIR="${2:?--dir 需要路径}"; DIR_EXPLICIT=1; shift 2 ;;
    --dir=*) INSTALL_DIR="${1#*=}"; DIR_EXPLICIT=1; shift ;;
    --bin) BIN_DIR="${2:?--bin 需要路径}"; BIN_EXPLICIT=1; shift 2 ;;
    --bin=*) BIN_DIR="${1#*=}"; BIN_EXPLICIT=1; shift ;;
    --config-dir) CONFIG_DIR="${2:?--config-dir 需要路径}"; CONFIG_EXPLICIT=1; shift 2 ;;
    --config-dir=*) CONFIG_DIR="${1#*=}"; CONFIG_EXPLICIT=1; shift ;;
    --listen) LISTEN_ADDR="${2:?--listen 需要 host:port}"; LISTEN_EXPLICIT=1; shift 2 ;;
    --listen=*) LISTEN_ADDR="${1#*=}"; LISTEN_EXPLICIT=1; shift ;;
    --repo) REPO="${2:?--repo 需要 owner/repo}"; shift 2 ;;
    --repo=*) REPO="${1#*=}"; shift ;;
    --branch) BRANCH="${2:?--branch 需要分支名}"; shift 2 ;;
    --branch=*) BRANCH="${1#*=}"; shift ;;
    --gh-proxy) GH_PROXY="${2:?--gh-proxy 需要 URL}"; shift 2 ;;
    --gh-proxy=*) GH_PROXY="${1#*=}"; shift ;;
    --local) LOCAL=1; shift ;;
    --no-service) NO_SERVICE=1; NO_SERVICE_EXPLICIT=1; shift ;;
    --install) MODE="install"; shift ;;
    --update) MODE="update"; shift ;;
    --uninstall) MODE="uninstall"; shift ;;
    --purge) PURGE=1; shift ;;
    -y|--yes) ASSUME_YES=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) err "未知参数: $1"; usage; exit 1 ;;
  esac
done

norm_path() {
  local p="$1"
  while [[ "$p" != "/" && "$p" == */ ]]; do
    p="${p%/}"
  done
  printf '%s' "$p"
}

validate_safe_abs_path() {
  local label="$1" p="$2"
  if [[ -z "$p" || "$p" != /* ]]; then
    err "$label 必须是绝对路径: $p"
    exit 1
  fi
  if [[ ! "$p" =~ ^[A-Za-z0-9._/@:+-]+$ ]]; then
    err "$label 包含不安全字符（禁止空格、引号或 Shell 特殊字符）: $p"
    exit 1
  fi
  if [[ "$p" == *"/../"* || "$p" == *"/.." || "$p" == *"/./"* || "$p" == *"/." ]]; then
    err "$label 不能包含相对段 (. 或 ..): $p"
    exit 1
  fi
}

reject_system_dir() {
  local label="$1" p="$2"
  local real_p real_home
  real_p="$(readlink -f "$p" 2>/dev/null || printf '%s' "$p")"
  real_home="$(readlink -f "$HOME" 2>/dev/null || printf '%s' "$HOME")"
  case "$real_p" in
    /|/bin|/sbin|/lib|/lib64|/usr|/usr/bin|/usr/sbin|/usr/local|/usr/local/bin|/usr/local/sbin|/etc|/etc/systemd|/etc/init.d|/opt|/var|/tmp|/root|/home|/dev|/proc|/sys|/run|/boot|/srv|"$real_home")
      err "$label 不能指向系统目录或用户主目录: $p"
      exit 1
      ;;
  esac
}

validate_source_params() {
  if [[ ! "$REPO" =~ ^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$ ]]; then
    err "无效的 --repo 格式（应为 owner/repo）: $REPO"
    exit 1
  fi
  if [[ ! "$BRANCH" =~ ^[A-Za-z0-9._/-]+$ || "$BRANCH" == *".."* || "$BRANCH" == /* ]]; then
    err "无效的 --branch 格式: $BRANCH"
    exit 1
  fi
  if [[ -n "$GH_PROXY" ]]; then
    if [[ ! "$GH_PROXY" =~ ^https://[^[:space:]@]+$ ]]; then
      err "--gh-proxy 必须是合法的 HTTPS URL（不含空白或 userinfo）: $GH_PROXY"
      exit 1
    fi
  fi
}

# Resolve real script directory (works when invoked via qqbot-push symlink)
SELF_PATH=""
SELF_DIR=""
if [[ -n "${BASH_SOURCE[0]:-}" && -e "${BASH_SOURCE[0]}" ]]; then
  SELF_PATH="$(readlink -f "${BASH_SOURCE[0]}" 2>/dev/null || printf '%s' "${BASH_SOURCE[0]}")"
  [[ -f "$SELF_PATH" ]] && SELF_DIR="$(cd "$(dirname "$SELF_PATH")" && pwd)"
fi

has_marker_type() {
  local dir="$1" expected="$2"
  local mf="$dir/$MARKER_FILE"
  [[ -f "$mf" ]] || return 1
  if grep -qx "TYPE=${expected}" "$mf" 2>/dev/null; then
    return 0
  fi
  # Backward compatibility with pre-0.3.0 install markers lacking TYPE=
  if [[ "$expected" == "install" ]] && ! grep -q "^TYPE=" "$mf" 2>/dev/null; then
    grep -qx "MANAGED_BY=qqbot-push" "$mf" 2>/dev/null && [[ -f "$dir/node/qqbot-server.mjs" ]]
    return $?
  fi
  return 1
}

# Only auto-bind INSTALL_DIR to SELF_DIR when SELF_DIR carries an install marker
if [[ "$DIR_EXPLICIT" -eq 0 && -n "$SELF_DIR" && "$LOCAL" -eq 0 ]] && has_marker_type "$SELF_DIR" install; then
  INSTALL_DIR="$SELF_DIR"
fi

# Load persisted metadata (bin/config/no_service) if managed install exists and flags were not overridden
load_marker_meta() {
  local mf="$INSTALL_DIR/$MARKER_FILE"
  [[ -f "$mf" ]] || return 0
  local k v
  while IFS='=' read -r k v; do
    case "$k" in
      BIN_DIR) [[ "$BIN_EXPLICIT" -eq 0 && -n "$v" ]] && BIN_DIR="$v" ;;
      CONFIG_DIR) [[ "$CONFIG_EXPLICIT" -eq 0 && -n "$v" ]] && CONFIG_DIR="$v" ;;
      NO_SERVICE) [[ "$NO_SERVICE_EXPLICIT" -eq 0 && ("$v" == "0" || "$v" == "1") ]] && NO_SERVICE="$v" ;;
    esac
  done < "$mf"
  return 0
}

write_marker_meta() {
  ensure_tmp || return 1
  local tmp_m="$TMP_DIR/marker"
  printf 'MANAGED_BY=qqbot-push\nTYPE=install\nBIN_DIR=%s\nCONFIG_DIR=%s\nNO_SERVICE=%s\n' \
    "$BIN_DIR" "$CONFIG_DIR" "$NO_SERVICE" > "$tmp_m" || return 1
  local staged
  staged="$(mktemp "$INSTALL_DIR/.marker.XXXXXX")" || return 1
  chmod 0644 "$staged" && cp "$tmp_m" "$staged" && mv -f "$staged" "$INSTALL_DIR/$MARKER_FILE" || {
    rm -f "$staged" "$tmp_m"
    return 1
  }
  rm -f "$tmp_m"
}

INSTALL_DIR="$(norm_path "$INSTALL_DIR")"
load_marker_meta
BIN_DIR="$(norm_path "$BIN_DIR")"
CONFIG_DIR="$(norm_path "$CONFIG_DIR")"

validate_safe_abs_path "INSTALL_DIR" "$INSTALL_DIR"
validate_safe_abs_path "BIN_DIR" "$BIN_DIR"
validate_safe_abs_path "CONFIG_DIR" "$CONFIG_DIR"
reject_system_dir "INSTALL_DIR" "$INSTALL_DIR"
reject_system_dir "CONFIG_DIR" "$CONFIG_DIR"
_real_inst="$(readlink -f "$INSTALL_DIR" 2>/dev/null || printf '%s' "$INSTALL_DIR")"
_real_cfg="$(readlink -f "$CONFIG_DIR" 2>/dev/null || printf '%s' "$CONFIG_DIR")"
if [[ "$_real_cfg" == "$_real_inst" || "$_real_cfg" == "$_real_inst/"* ]]; then
  err "CONFIG_DIR 不能位于 INSTALL_DIR 内部（否则普通卸载会误删配置）: $CONFIG_DIR"
  exit 1
fi
validate_source_params

is_installed() {
  has_marker_type "$INSTALL_DIR" install && [[ -f "$INSTALL_DIR/node/qqbot-server.mjs" ]]
}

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

read_cfg_listen() {
  local cfg_file="$CONFIG_DIR/server.json"
  if [[ -f "$cfg_file" ]] && command -v node >/dev/null 2>&1; then
    QQBOT_CFG="$cfg_file" node -e '
      try {
        const c = JSON.parse(require("node:fs").readFileSync(process.env.QQBOT_CFG, "utf8"));
        if (typeof c.listen === "string" && c.listen.trim()) console.log(c.listen.trim());
      } catch {}
    ' 2>/dev/null || true
  fi
}

effective_listen() {
  if [[ "$LISTEN_EXPLICIT" -eq 1 ]]; then
    printf '%s' "$LISTEN_ADDR"
    return
  fi
  local from_cfg
  from_cfg="$(read_cfg_listen)"
  printf '%s' "${from_cfg:-$LISTEN_ADDR}"
}

read_cfg_tls_cert() {
  local cfg_file="$CONFIG_DIR/server.json"
  if [[ -f "$cfg_file" ]] && command -v node >/dev/null 2>&1; then
    QQBOT_CFG="$cfg_file" node -e '
      try {
        const c = JSON.parse(require("node:fs").readFileSync(process.env.QQBOT_CFG, "utf8"));
        if (c.tls && typeof c.tls.cert === "string" && c.tls.cert.trim() && typeof c.tls.key === "string" && c.tls.key.trim()) {
          console.log(c.tls.cert.trim());
        }
      } catch {}
    ' 2>/dev/null || true
  fi
}

effective_scheme() {
  if [[ -n "$(read_cfg_tls_cert)" ]]; then
    printf 'https'
  else
    printf 'http'
  fi
}

# Build a copy-ready push URL; replaces wildcard binds (0.0.0.0 / * / [::])
# with TLS cert CN (when non-local) or local network interface IP (no external calls).
display_push_url() {
  local scheme listen
  if [[ -n "${QQBOT_PUBLIC_URL:-}" ]] && command -v node >/dev/null 2>&1; then
    local public_base
    public_base="$(QQBOT_PUBLIC_URL="$QQBOT_PUBLIC_URL" node -e '
      try {
        const u = new URL(process.env.QQBOT_PUBLIC_URL);
        if ((u.protocol !== "http:" && u.protocol !== "https:") || u.username || u.password || u.search || u.hash) process.exit(1);
        let base = u.origin + u.pathname.replace(/\/+$/, "");
        if (base.endsWith("/push")) base = base.slice(0, -5);
        process.stdout.write(base);
      } catch { process.exit(1); }
    ' 2>/dev/null || true)"
    if [[ -n "$public_base" ]]; then
      printf '%s/push' "$public_base"
      return
    fi
  fi
  scheme="$(effective_scheme)"
  listen="$(effective_listen)"
  if [[ "$listen" != 0.0.0.0:* && "$listen" != "*:"* && "$listen" != "[::]:"* ]]; then
    printf '%s://%s/push' "$scheme" "$listen"
    return
  fi
  local port="${listen##*:}"
  local host=""
  if [[ "$scheme" == "https" ]] && command -v openssl >/dev/null 2>&1; then
    local cert_p
    cert_p="$(read_cfg_tls_cert)"
    if [[ -n "$cert_p" && -r "$cert_p" ]]; then
      local cn
      cn="$(openssl x509 -subject -nameopt RFC2253 -noout -in "$cert_p" 2>/dev/null \
        | sed -n 's/.*CN=\([^,]*\).*/\1/p' | head -n 1 || true)"
      if [[ -n "$cn" && "$cn" != "localhost" && "$cn" != "127.0.0.1" && "$cn" != "::1" && "$cn" != *"*"* ]]; then
        host="$cn"
      fi
    fi
  fi
  if [[ -z "$host" ]] && command -v node >/dev/null 2>&1; then
    local prefer_v6=0
    [[ "$listen" == "[::]:"* ]] && prefer_v6=1
    host="$(QQBOT_PREFER_V6="$prefer_v6" node -e '
      const os = require("node:os");
      const preferV6 = process.env.QQBOT_PREFER_V6 === "1";
      const isPrivateV4 = (ip) =>
        /^127\./.test(ip) || /^10\./.test(ip) || /^192\.168\./.test(ip) ||
        /^169\.254\./.test(ip) || /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ||
        /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip);
      const isPublicV6 = (ip) => {
        const s = ip.toLowerCase();
        return s !== "::1" && !s.startsWith("fe80:") && !s.startsWith("fc") && !s.startsWith("fd");
      };
      let pub4 = "", lan4 = "", pub6 = "";
      for (const addrs of Object.values(os.networkInterfaces())) {
        for (const a of addrs || []) {
          if (a.internal) continue;
          if (a.family === "IPv4") {
            if (!isPrivateV4(a.address) && !pub4) pub4 = a.address;
            else if (!lan4) lan4 = a.address;
          } else if (a.family === "IPv6" && isPublicV6(a.address) && !pub6) {
            pub6 = a.address;
          }
        }
      }
      const pick = preferV6 ? (pub6 || pub4 || lan4) : (pub4 || lan4 || pub6);
      if (pick) process.stdout.write(pick);
    ' 2>/dev/null || true)"
  fi
  if [[ -z "$host" ]]; then
    host="<你的服务器IP>"
  elif [[ "$host" == *:* && "$host" != \[*\] ]]; then
    host="[${host}]"
  fi
  printf '%s://%s:%s/push' "$scheme" "$host" "$port"
}

service_state_label() {
  local init_sys
  init_sys="$(detect_init)"
  if [[ "$init_sys" == "systemd" && -f /etc/systemd/system/qqbot-push.service ]]; then
    if systemctl is-active --quiet qqbot-push 2>/dev/null; then
      printf '\033[32m运行中 (systemd)\033[0m'
    else
      printf '\033[33m未运行 (systemd)\033[0m'
    fi
  elif [[ "$init_sys" == "openrc" && -f /etc/init.d/qqbot-push ]]; then
    if rc-service qqbot-push status >/dev/null 2>&1; then
      printf '\033[32m运行中 (OpenRC)\033[0m'
    else
      printf '\033[33m未运行 (OpenRC)\033[0m'
    fi
  else
    printf '\033[90m未注册服务\033[0m'
  fi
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
    info "Node.js $(node -v)"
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
        apk add --no-cache "${pkgs[@]}" || return 1
      fi
    elif command -v apt-get >/dev/null 2>&1; then
      [[ "$need_dl" -eq 1 ]] && pkgs+=(curl ca-certificates)
      [[ "$need_tar" -eq 1 ]] && pkgs+=(tar)
      [[ "$need_node" -eq 1 ]] && pkgs+=(nodejs)
      if [[ ${#pkgs[@]} -gt 0 ]]; then
        info "正在通过 apt-get 安装依赖: ${pkgs[*]}"
        apt-get update -qq || return 1
        DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends "${pkgs[@]}" || return 1
      fi
    fi
  fi

  if [[ "$LOCAL" -ne 1 ]]; then
    if ! command -v curl >/dev/null 2>&1 && ! command -v wget >/dev/null 2>&1; then
      err "缺少 curl 或 wget，无法下载源码。"
      return 1
    fi
    if ! command -v tar >/dev/null 2>&1; then
      err "缺少 tar，无法解压源码。"
      return 1
    fi
  fi

  if ! check_node_version; then
    local cur="(未安装)"
    command -v node >/dev/null 2>&1 && cur="$(node -v)"
    err "需要 Node.js >= 20.3.0，当前版本: $cur"
    warn "Debian/Ubuntu 可参考官方 NodeSource 安装 22 LTS："
    printf '  curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt-get install -y nodejs\n' >&2
    warn "Alpine 可执行：apk add --no-cache nodejs"
    return 1
  fi
  ok "Node.js $(node -v) 已就绪"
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
    warn "使用代理下载: $proxy"
  fi
  local tarball="$TMP_DIR/src.tar.gz"
  info "正在下载源码: $url"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 1 --connect-timeout 10 --max-time 45 "$url" -o "$tarball" || return 1
  else
    wget -q -T 15 -O "$tarball" "$url" || return 1
  fi
  mkdir -p "$dest" || return 1
  tar -xzf "$tarball" -C "$dest" --strip-components=1 || return 1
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
      return 1
    fi
  done

  if [[ -d "$INSTALL_DIR" ]] && ! has_marker_type "$INSTALL_DIR" install; then
    if [[ -n "$(ls -A "$INSTALL_DIR" 2>/dev/null)" ]]; then
      err "目标目录 $INSTALL_DIR 已存在且非本脚本安装目录，为防误覆盖已中止。"
      return 1
    fi
  fi

  install -d -m 0755 "$INSTALL_DIR" "$BIN_DIR" || return 1
  local node_new
  node_new="$(mktemp -d "$INSTALL_DIR/.node.new.XXXXXX")" || return 1
  chmod 0755 "$node_new"
  for f in "${runtime_files[@]}"; do
    local mode=0644
    [[ "$f" == "qqbot-server.mjs" || "$f" == "qqbot-login.mjs" || "$f" == "qqbot-send.mjs" ]] && mode=0755
    install -m "$mode" "$src/node/$f" "$node_new/$f" || { rm -rf "$node_new"; return 1; }
  done

  STAGED_NODE_OLD=""
  if [[ -d "$INSTALL_DIR/node" ]]; then
    local node_old="$INSTALL_DIR/.node.old.$$"
    rm -rf "$node_old"
    mv "$INSTALL_DIR/node" "$node_old" || { rm -rf "$node_new"; return 1; }
    if ! mv "$node_new" "$INSTALL_DIR/node"; then
      mv "$node_old" "$INSTALL_DIR/node" 2>/dev/null || true
      rm -rf "$node_new"
      return 1
    fi
    # Defer removal until service startup/verification succeeds (caller cleans up or rolls back).
    STAGED_NODE_OLD="$node_old"
  else
    mv "$node_new" "$INSTALL_DIR/node" || { rm -rf "$node_new"; return 1; }
  fi

  if [[ -d "$src/deploy" ]]; then
    install -d -m 0755 "$INSTALL_DIR/deploy" || return 1
    [[ -f "$src/deploy/qqbot-push.service" ]] && install -m 0644 "$src/deploy/qqbot-push.service" "$INSTALL_DIR/deploy/"
    [[ -f "$src/deploy/qqbot-push.openrc" ]] && install -m 0755 "$src/deploy/qqbot-push.openrc" "$INSTALL_DIR/deploy/"
  fi
  if [[ -f "$src/examples/server.json.example" ]]; then
    install -d -m 0755 "$INSTALL_DIR/examples" || return 1
    install -m 0644 "$src/examples/server.json.example" "$INSTALL_DIR/examples/"
  fi
  # Atomic self-update via temp file + mv so an executing bash script is never truncated in place
  if [[ -f "$src/install.sh" ]]; then
    local src_real dst_real
    src_real="$(readlink -f "$src/install.sh" 2>/dev/null || echo "$src/install.sh")"
    dst_real="$(readlink -f "$INSTALL_DIR/install.sh" 2>/dev/null || echo "$INSTALL_DIR/install.sh")"
    if [[ "$src_real" != "$dst_real" ]]; then
      local staged_sh
      staged_sh="$(mktemp "$INSTALL_DIR/.install.sh.XXXXXX")" || return 1
      if install -m 0755 "$src/install.sh" "$staged_sh" && mv -f "$staged_sh" "$INSTALL_DIR/install.sh"; then
        :
      else
        rm -f "$staged_sh"
        return 1
      fi
    fi
  fi

  write_marker_meta || return 1

  ln -sf "$INSTALL_DIR/install.sh" "$BIN_DIR/qqbot-push"
  if [[ ! -e "$BIN_DIR/qp" && ! -L "$BIN_DIR/qp" ]]; then
    ln -sf "$INSTALL_DIR/install.sh" "$BIN_DIR/qp"
  elif [[ -L "$BIN_DIR/qp" ]]; then
    local qp_target
    qp_target="$(readlink -f "$BIN_DIR/qp" 2>/dev/null || readlink "$BIN_DIR/qp" 2>/dev/null || true)"
    if [[ "$qp_target" == "$INSTALL_DIR/install.sh" || "$qp_target" == "$INSTALL_DIR/"* ]]; then
      ln -sf "$INSTALL_DIR/install.sh" "$BIN_DIR/qp"
    else
      warn "$BIN_DIR/qp 已指向其他程序 ($qp_target)，已跳过创建快捷命令 qp。"
    fi
  else
    warn "$BIN_DIR/qp 已存在且非本脚本创建，已跳过创建快捷命令 qp。"
  fi
  ln -sf "$INSTALL_DIR/node/qqbot-server.mjs" "$BIN_DIR/qqbot-server"
  ln -sf "$INSTALL_DIR/node/qqbot-login.mjs" "$BIN_DIR/qqbot-login"
  ln -sf "$INSTALL_DIR/node/qqbot-send.mjs" "$BIN_DIR/qqbot-send"
  ok "已安装到 $INSTALL_DIR"
}

ensure_service_user() {
  if id "$SERVICE_USER" >/dev/null 2>&1; then
    return 0
  fi
  info "创建运行用户: $SERVICE_USER"
  if command -v useradd >/dev/null 2>&1; then
    useradd --system --no-create-home --shell /usr/sbin/nologin "$SERVICE_USER"
  elif command -v adduser >/dev/null 2>&1; then
    grep -q "^${SERVICE_USER}:" /etc/group || addgroup -S "$SERVICE_USER"
    adduser -S -D -H -G "$SERVICE_USER" -s /sbin/nologin "$SERVICE_USER"
  else
    err "无法创建系统用户 $SERVICE_USER（未找到 useradd / adduser）"
    return 1
  fi
}

use_service_group() {
  [[ "$(id -u)" -eq 0 && "$NO_SERVICE" -eq 0 ]] && id "$SERVICE_USER" >/dev/null 2>&1
}

write_config_atomic() {
  local content_file="$1"
  local cfg_file="$CONFIG_DIR/server.json"
  if [[ ! -s "$content_file" ]]; then
    err "内部错误：拒绝写入空配置文件。"
    return 1
  fi
  # Validate JSON syntax before replacing the live config file
  if ! QQBOT_CHECK="$content_file" node -e 'JSON.parse(require("node:fs").readFileSync(process.env.QQBOT_CHECK, "utf8"))' >/dev/null 2>&1; then
    err "内部错误：拒绝写入非法 JSON 配置文件。"
    return 1
  fi
  local staged
  staged="$(mktemp "$CONFIG_DIR/.server.json.XXXXXX")" || return 1
  local ok_write=0
  if use_service_group; then
    if chown "root:${SERVICE_USER}" "$staged" && chmod 0640 "$staged" && cat "$content_file" > "$staged"; then
      ok_write=1
    fi
  else
    if chmod 0600 "$staged" && cat "$content_file" > "$staged"; then
      ok_write=1
    fi
  fi
  if [[ "$ok_write" -eq 1 ]] && mv -f "$staged" "$cfg_file"; then
    return 0
  fi
  rm -f "$staged"
  err "原子写入配置文件失败，原文件未改动。"
  return 1
}

merge_bound_into_config() {
  local bound_file="$1"
  local target_ch="${2:-}"
  local cfg_file="$CONFIG_DIR/server.json"
  ensure_tmp || return 1
  local merged
  merged="$(mktemp "$TMP_DIR/merged.XXXXXX")" || return 1
  chmod 0600 "$merged" || { rm -f "$merged"; return 1; }
  if ! QQBOT_CFG="$cfg_file" QQBOT_BOUND="$bound_file" QQBOT_CH="$target_ch" node <<'NODE' > "$merged"
const fs = require("node:fs");
const crypto = require("node:crypto");
let cfg;
try {
  cfg = JSON.parse(fs.readFileSync(process.env.QQBOT_CFG, "utf8"));
} catch {
  console.error("现有 server.json 无法解析为合法 JSON，未作修改。");
  process.exit(1);
}
if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) {
  console.error("现有 server.json 顶层必须是 JSON 对象，未作修改。");
  process.exit(1);
}
if (!cfg.channels || typeof cfg.channels !== "object" || Array.isArray(cfg.channels)) {
  console.error("现有 server.json 缺少 channels 对象，未作修改。");
  process.exit(1);
}
const b = JSON.parse(fs.readFileSync(process.env.QQBOT_BOUND, "utf8"));
const rawDef = cfg.default_channel ?? cfg.defaultChannel;
const chName = (process.env.QQBOT_CH || "").trim() || (typeof rawDef === "string" && rawDef.trim()) || "default";
const cur = (cfg.channels[chName] && typeof cfg.channels[chName] === "object") ? cfg.channels[chName] : {};
const existingTok = cur.push_token ?? cur.pushToken;
const pushToken = (typeof existingTok === "string" && existingTok.trim()) ? existingTok : crypto.randomBytes(32).toString("hex");
cfg.channels[chName] = {
  ...cur,
  push_token: pushToken,
  app_id: b.app_id || "",
  app_secret: b.app_secret || "",
  scene: "c2c",
  target: b.target || "",
  markdown: cur.markdown ?? true,
  sanitize_urls: cur.sanitize_urls ?? true,
};
process.stdout.write(JSON.stringify(cfg, null, 2) + "\n");
NODE
  then
    rm -f "$merged"
    return 1
  fi
  if ! write_config_atomic "$merged"; then
    rm -f "$merged"
    return 1
  fi
  rm -f "$merged"
  return 0
}

do_bind() {
  local auto_restart="${1:-1}"
  local target_ch="${2:-$TARGET_CHANNEL}"
  if [[ -n "$target_ch" && ! "$target_ch" =~ ^[A-Za-z0-9._-]+$ ]]; then
    err "无效的通道名: $target_ch（仅允许字母、数字、.、_、-）"
    return 1
  fi
  if ! is_installed; then
    err "尚未安装 qqbot-push，请先执行安装。"
    return 1
  fi
  local cfg_file="$CONFIG_DIR/server.json"
  if [[ ! -f "$cfg_file" ]]; then
    err "未找到配置文件: $cfg_file"
    return 1
  fi
  # Warn before overwriting a non-c2c channel (explicit scene or inferred from group/channel/guild fields)
  local cur_scene=""
  cur_scene="$(QQBOT_CFG="$cfg_file" QQBOT_CH="$target_ch" node -e '
    const fs = require("node:fs");
    try {
      const c = JSON.parse(fs.readFileSync(process.env.QQBOT_CFG, "utf8"));
      const rawDef = c.default_channel ?? c.defaultChannel;
      const name = (process.env.QQBOT_CH || "").trim() || (typeof rawDef === "string" && rawDef.trim()) || "default";
      const ch = c.channels && c.channels[name];
      if (!ch || typeof ch !== "object") process.exit(0);
      let s = String(ch.scene ?? ch.target_type ?? ch.targetType ?? "").trim().toLowerCase();
      if (!s) {
        if (String(ch.group_openid ?? ch.groupOpenid ?? "").trim()) s = "group";
        else if (String(ch.channel_id ?? ch.channelId ?? "").trim()) s = "channel";
        else if (String(ch.guild_id ?? ch.guildId ?? "").trim()) s = "dms";
      }
      if (s) process.stdout.write(s);
    } catch {}
  ' 2>/dev/null || true)"
  if [[ -n "$cur_scene" && "$cur_scene" != "c2c" ]]; then
    warn "目标通道当前场景为 ${cur_scene}，扫码绑定会将其改为单聊 (c2c)。"
    if [[ -t 0 ]]; then
      read -r -p "确认覆盖为单聊 (c2c)？[y/N] " ans || ans="n"
      if [[ ! "$ans" =~ ^[Yy]$ ]]; then
        info "已取消绑定，原通道未改动。"
        return 0
      fi
    fi
  fi
  ensure_tmp || return 1
  local bound
  bound="$(mktemp "$TMP_DIR/bound.XXXXXX")" || return 1
  rm -f "$bound"
  if ! node "$INSTALL_DIR/node/qqbot-login.mjs" --out "$bound" --no-test; then
    rm -f "$bound"
    warn "已取消绑定，配置未改动。"
    return 1
  fi
  if ! merge_bound_into_config "$bound" "$target_ch"; then
    rm -f "$bound"
    err "写入 $cfg_file 失败，原配置未改动。"
    return 1
  fi
  rm -f "$bound"
  ok "已更新配置: $cfg_file${target_ch:+ (通道: $target_ch)}"
  if [[ "$auto_restart" -eq 1 && "$(id -u)" -eq 0 && "$NO_SERVICE" -eq 0 ]]; then
    enable_and_restart_service || return 1
  fi
  return 0
}

init_config() {
  local cfg_file="$CONFIG_DIR/server.json"
  if [[ -d "$CONFIG_DIR" ]] && ! has_marker_type "$CONFIG_DIR" config && [[ ! -f "$cfg_file" && ! -f "$CONFIG_DIR/qqbot.json" ]]; then
    if [[ -n "$(ls -A "$CONFIG_DIR" 2>/dev/null)" ]]; then
      err "配置目录 $CONFIG_DIR 已存在且非空，为防修改既有目录权限已中止。"
      return 1
    fi
  fi
  if [[ "$(id -u)" -eq 0 && "$NO_SERVICE" -eq 0 ]]; then
    ensure_service_user || return 1
  fi

  if use_service_group; then
    install -d -m 0750 -o root -g "$SERVICE_USER" "$CONFIG_DIR" || return 1
  else
    install -d -m 0700 "$CONFIG_DIR" || return 1
  fi
  if ! has_marker_type "$CONFIG_DIR" config; then
    local cfg_m
    cfg_m="$(mktemp "$CONFIG_DIR/.marker.XXXXXX")" || return 1
    printf 'MANAGED_BY=qqbot-push\nTYPE=config\n' > "$cfg_m" && chmod 0640 "$cfg_m" && mv -f "$cfg_m" "$CONFIG_DIR/$MARKER_FILE" || {
      rm -f "$cfg_m"
      return 1
    }
    if use_service_group; then
      chown "root:${SERVICE_USER}" "$CONFIG_DIR/$MARKER_FILE" || return 1
    fi
  fi

  if [[ -f "$cfg_file" ]]; then
    ok "保留现有配置文件: $cfg_file"
    return 0
  fi

  ensure_tmp || return 1
  local tmp_cfg
  tmp_cfg="$(mktemp "$TMP_DIR/init.XXXXXX")" || return 1
  chmod 0600 "$tmp_cfg" || { rm -f "$tmp_cfg"; return 1; }
  # Generate random 32-byte push_token inside Node so it never appears in process argv
  if ! QQBOT_LISTEN="$LISTEN_ADDR" node <<'NODE' > "$tmp_cfg"
const { randomBytes } = require("node:crypto");
const token = randomBytes(32).toString("hex");
const cfg = {
  listen: process.env.QQBOT_LISTEN || "127.0.0.1:7319",
  default_channel: "default",
  max_body_bytes: 65536,
  max_message_chars: 4000,
  max_inflight: 20,
  send_timeout_ms: 15000,
  url_rate_limit: { per_minute: 10, burst: 3 },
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
  then
    rm -f "$tmp_cfg"
    return 1
  fi

  if ! write_config_atomic "$tmp_cfg"; then
    rm -f "$tmp_cfg"
    return 1
  fi
  rm -f "$tmp_cfg"
  NEW_CONFIG_CREATED=1
  ok "已创建配置: $cfg_file"

  if [[ "$ASSUME_YES" -eq 0 && -t 0 && -t 1 ]]; then
    printf '\n'
    read -r -p "现在绑定 QQ 机器人？[Y/n] " ans || ans="n"
    if [[ -z "$ans" || "$ans" =~ ^[Yy]$ ]]; then
      if ! do_bind 0; then
        warn "稍后可运行 qqbot-push bind 完成绑定。"
      fi
    fi
  fi
}

config_is_ready() {
  local cfg_file="$CONFIG_DIR/server.json"
  LAST_CONFIG_ERR=""
  if [[ ! -f "$cfg_file" ]]; then
    LAST_CONFIG_ERR="未找到配置文件: $cfg_file"
    return 1
  fi
  local out=""
  if out="$(node "$INSTALL_DIR/node/qqbot-server.mjs" --check --config "$cfg_file" 2>&1)"; then
    return 0
  fi
  LAST_CONFIG_ERR="${out%%$'\n'*}"
  return 1
}

render_deploy_template() {
  local tpl="$1" dst="$2" mode="$3" node_bin="$4" cfg_file="$5"
  if [[ ! -f "$tpl" ]]; then
    err "缺少服务模板文件: $tpl"
    return 1
  fi
  QQBOT_TPL="$tpl" QQBOT_DST="$dst" QQBOT_NODE="$node_bin" \
  QQBOT_DIR="$INSTALL_DIR" QQBOT_CFG_DIR="$CONFIG_DIR" QQBOT_CFG="$cfg_file" QQBOT_USER="$SERVICE_USER" \
  node -e '
    const fs = require("node:fs");
    let s = fs.readFileSync(process.env.QQBOT_TPL, "utf8");
    s = s.replaceAll("/usr/bin/node", process.env.QQBOT_NODE);
    s = s.replaceAll("/opt/qqbot-push", process.env.QQBOT_DIR);
    s = s.replaceAll("/etc/qqbot-push/server.json", process.env.QQBOT_CFG);
    s = s.replaceAll("/etc/qqbot-push", process.env.QQBOT_CFG_DIR);
    s = s.replaceAll("User=qqbot", "User=" + process.env.QQBOT_USER);
    s = s.replaceAll("Group=qqbot", "Group=" + process.env.QQBOT_USER);
    s = s.replaceAll("qqbot:qqbot", process.env.QQBOT_USER + ":" + process.env.QQBOT_USER);
    fs.writeFileSync(process.env.QQBOT_DST, s, "utf8");
  ' || return 1
  chmod "$mode" "$dst" || return 1
}

enable_and_restart_service() {
  local init_sys
  init_sys="$(detect_init)"
  if [[ "$init_sys" == "systemd" && -f /etc/systemd/system/qqbot-push.service ]]; then
    if ! systemctl enable qqbot-push >/dev/null 2>&1; then
      err "注册 systemd 开机自启失败，请检查：systemctl enable qqbot-push"
      return 1
    fi
    if ! systemctl restart qqbot-push; then
      err "启动失败，请查看日志: qqbot-push log"
      return 1
    fi
    sleep 0.5
    if ! systemctl is-active --quiet qqbot-push 2>/dev/null; then
      err "服务启动后退出，请检查端口占用或查看日志: qqbot-push log"
      return 1
    fi
    ok "服务已启动并设为开机自启"
    return 0
  elif [[ "$init_sys" == "openrc" && -f /etc/init.d/qqbot-push ]]; then
    if ! rc-update add qqbot-push default >/dev/null 2>&1; then
      err "设置开机自启失败: rc-update add qqbot-push default"
      return 1
    fi
    if ! (rc-service qqbot-push restart || rc-service qqbot-push start); then
      err "启动失败，请查看日志: /var/log/qqbot-push.log"
      return 1
    fi
    sleep 0.5
    if ! rc-service qqbot-push status >/dev/null 2>&1; then
      err "服务启动后退出，请检查端口占用或查看日志: /var/log/qqbot-push.log"
      return 1
    fi
    ok "服务已启动并设为开机自启"
    return 0
  fi
  return 0
}

install_service() {
  local action="${1:-install}"
  if [[ "$NO_SERVICE" -eq 1 ]]; then
    warn "已指定 --no-service，跳过系统服务注册。"
    return 0
  fi
  if [[ "$(id -u)" -ne 0 ]]; then
    warn "当前非 root 用户，跳过系统服务注册。可手动运行：qqbot-server --config $CONFIG_DIR/server.json"
    return 0
  fi

  local init_sys node_bin cfg_file
  init_sys="$(detect_init)"
  node_bin="$(readlink -f "$(command -v node)" 2>/dev/null || command -v node)"
  validate_safe_abs_path "node 路径" "$node_bin"
  cfg_file="$CONFIG_DIR/server.json"

  if [[ "$init_sys" == "systemd" ]]; then
    ensure_service_user || return 1
    render_deploy_template "$INSTALL_DIR/deploy/qqbot-push.service" /etc/systemd/system/qqbot-push.service 0644 "$node_bin" "$cfg_file" || return 1
    systemctl daemon-reload
    if config_is_ready; then
      enable_and_restart_service || return 1
    elif [[ "$action" == "update" ]]; then
      err "新版配置校验失败（${LAST_CONFIG_ERR}），中止更新。"
      return 1
    elif [[ "$LAST_CONFIG_ERR" == *"invalid QQ Bot configuration"* ]]; then
      warn "尚未填写 QQ 凭据，服务暂未启动。运行 qqbot-push bind 完成绑定。"
    else
      warn "配置未通过校验（${LAST_CONFIG_ERR}），服务暂未启动。"
    fi
  elif [[ "$init_sys" == "openrc" ]]; then
    ensure_service_user || return 1
    render_deploy_template "$INSTALL_DIR/deploy/qqbot-push.openrc" /etc/init.d/qqbot-push 0755 "$node_bin" "$cfg_file" || return 1
    if config_is_ready; then
      enable_and_restart_service || return 1
    elif [[ "$action" == "update" ]]; then
      err "新版配置校验失败（${LAST_CONFIG_ERR}），中止更新。"
      return 1
    elif [[ "$LAST_CONFIG_ERR" == *"invalid QQ Bot configuration"* ]]; then
      warn "尚未填写 QQ 凭据，服务暂未启动。运行 qqbot-push bind 完成绑定。"
    else
      warn "配置未通过校验（${LAST_CONFIG_ERR}），服务暂未启动。"
    fi
  else
    warn "未检测到 systemd 或 OpenRC，跳过系统服务注册。可手动启动：qqbot-server --config $cfg_file"
  fi
}

do_restart() {
  local init_sys
  init_sys="$(detect_init)"
  if [[ "$init_sys" == "systemd" && -f /etc/systemd/system/qqbot-push.service ]]; then
    if ! systemctl restart qqbot-push; then
      err "重启失败，请查看日志: qqbot-push log"
      return 1
    fi
    sleep 0.5
    if ! systemctl is-active --quiet qqbot-push 2>/dev/null; then
      err "服务启动后退出，请检查端口占用或查看日志: qqbot-push log"
      return 1
    fi
    ok "服务已重启"
  elif [[ "$init_sys" == "openrc" && -f /etc/init.d/qqbot-push ]]; then
    if ! (rc-service qqbot-push restart || rc-service qqbot-push start); then
      err "重启失败，请查看日志: /var/log/qqbot-push.log"
      return 1
    fi
    sleep 0.5
    if ! rc-service qqbot-push status >/dev/null 2>&1; then
      err "服务启动后退出，请检查端口占用或查看日志: /var/log/qqbot-push.log"
      return 1
    fi
    ok "服务已重启"
  else
    warn "未注册系统服务，可手动运行: qqbot-server --config $CONFIG_DIR/server.json"
    return 1
  fi
}

do_stop() {
  local init_sys
  init_sys="$(detect_init)"
  if [[ "$init_sys" == "systemd" && -f /etc/systemd/system/qqbot-push.service ]]; then
    systemctl stop qqbot-push && ok "已停止 systemd 服务"
  elif [[ "$init_sys" == "openrc" && -f /etc/init.d/qqbot-push ]]; then
    rc-service qqbot-push stop && ok "已停止 OpenRC 服务"
  else
    warn "未注册系统服务。"
    return 1
  fi
}

do_status() {
  local init_sys
  init_sys="$(detect_init)"
  printf '  安装目录: %s\n' "$INSTALL_DIR"
  printf '  配置文件: %s/server.json\n' "$CONFIG_DIR"
  printf '  推送地址: %s\n' "$(display_push_url)"
  printf '  监听绑定: %s\n' "$(effective_listen)"
  printf '  服务状态: %b\n' "$(service_state_label)"
  if [[ "$init_sys" == "systemd" && -f /etc/systemd/system/qqbot-push.service ]]; then
    printf '\n'
    systemctl status qqbot-push --no-pager -n 10 || true
  fi
}

do_log() {
  local init_sys
  init_sys="$(detect_init)"
  if [[ "$init_sys" == "systemd" && -f /etc/systemd/system/qqbot-push.service ]]; then
    journalctl -u qqbot-push -n 30 --no-pager || true
  elif [[ -f /var/log/qqbot-push.log ]]; then
    tail -n 30 /var/log/qqbot-push.log
  else
    warn "未找到服务日志文件。"
  fi
}

do_token() {
  local cfg_file="$CONFIG_DIR/server.json"
  if [[ ! -f "$cfg_file" ]]; then
    err "未找到配置文件: $cfg_file"
    return 1
  fi
  if [[ "$ASSUME_YES" -eq 0 && -t 0 ]]; then
    read -r -p "在终端显示推送密钥？[y/N] " ans || ans="n"
    [[ "$ans" =~ ^[Yy]$ ]] || return 0
  fi
  printf '  推送地址: %s\n' "$(display_push_url)"
  QQBOT_CFG="$cfg_file" node <<'NODE'
const fs = require("node:fs");
let c;
try {
  c = JSON.parse(fs.readFileSync(process.env.QQBOT_CFG, "utf8"));
} catch {
  console.error("配置文件 JSON 无效。");
  process.exit(1);
}
if (c.channels && typeof c.channels === "object" && !Array.isArray(c.channels)) {
  for (const [name, ch] of Object.entries(c.channels)) {
    const tok = ch && typeof ch === "object" ? (ch.push_token ?? ch.pushToken) : "";
    console.log(`  [${name}] push_token = ${tok || "(未设置)"}`);
  }
} else {
  const tok = c.push_token ?? c.pushToken;
  console.log(`  [default] push_token = ${tok || "(来自环境变量 QQBOT_WEBHOOK_TOKEN)"}`);
}
NODE
}

do_url_token() {
  local action="${1:-show}" channel_name="${2:-}"
  local cfg_file="$CONFIG_DIR/server.json"
  if [[ ! -f "$cfg_file" ]]; then
    err "未找到配置文件: $cfg_file"
    return 1
  fi
  if [[ -n "$channel_name" && ! "$channel_name" =~ ^[A-Za-z0-9._-]+$ ]]; then
    err "无效的通道名: $channel_name"
    return 1
  fi
  case "$action" in show|rotate|revoke) ;; *) err "用法: qp url-token [通道] | qp url-token rotate [通道] | qp url-token revoke [通道]"; return 2 ;; esac
  if [[ "$action" == "rotate" || "$action" == "revoke" ]]; then
    if [[ "$ASSUME_YES" -eq 0 ]]; then
      if [[ ! -t 0 ]]; then
        err "非交互轮换或撤销 URL 密钥需要显式传入 -y。"
        return 1
      fi
      read -r -p "$([[ "$action" == "rotate" ]] && printf '轮换' || printf '撤销') URL 推送密钥？旧链接将立即失效。[y/N] " ans || ans="n"
      [[ "$ans" =~ ^[Yy]$ ]] || { info "已取消。"; return 0; }
    fi
  fi
  ensure_tmp || return 1
  local new_cfg token_file changed_file backup
  new_cfg="$(mktemp "$TMP_DIR/urlcfg.XXXXXX")" || return 1
  token_file="$(mktemp "$TMP_DIR/urltok.XXXXXX")" || { rm -f "$new_cfg"; return 1; }
  changed_file="$(mktemp "$TMP_DIR/urlchanged.XXXXXX")" || { rm -f "$new_cfg" "$token_file"; return 1; }
  backup="$(mktemp "$TMP_DIR/urlbak.XXXXXX")" || { rm -f "$new_cfg" "$token_file" "$changed_file"; return 1; }
  if ! chmod 0600 "$new_cfg" "$token_file" "$changed_file" "$backup" || ! cp "$cfg_file" "$backup"; then
    rm -f "$new_cfg" "$token_file" "$changed_file" "$backup"
    err "无法准备安全的配置临时文件。"
    return 1
  fi
  if ! QQBOT_CFG="$cfg_file" QQBOT_CH="$channel_name" URL_ACTION="$action" URL_TOKEN_OUT="$token_file" URL_CHANGED_OUT="$changed_file" node <<'NODE' > "$new_cfg"
const fs = require("node:fs");
const { randomBytes } = require("node:crypto");
let cfg;
try { cfg = JSON.parse(fs.readFileSync(process.env.QQBOT_CFG, "utf8")); }
catch { console.error("配置文件 JSON 无效，未作修改。"); process.exit(1); }
if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) {
  console.error("配置文件顶层必须是 JSON 对象。"); process.exit(1);
}
const requested = (process.env.QQBOT_CH || "").trim();
const defaultName = String(cfg.default_channel ?? cfg.defaultChannel ?? "default").trim() || "default";
let channelName = requested || defaultName;
let channel;
if (cfg.channels && typeof cfg.channels === "object" && !Array.isArray(cfg.channels)) {
  if (!Object.hasOwn(cfg.channels, channelName)) { console.error(`未找到通道: ${channelName}`); process.exit(1); }
  channel = cfg.channels[channelName];
} else {
  if (requested && requested !== defaultName) { console.error(`单通道配置不存在通道: ${requested}`); process.exit(1); }
  channelName = defaultName;
  channel = cfg;
}
if (!channel || typeof channel !== "object" || Array.isArray(channel)) {
  console.error("目标通道配置无效。"); process.exit(1);
}
const action = process.env.URL_ACTION;
const old = channel.url_token ?? channel.urlToken;
const allChannels = cfg.channels && typeof cfg.channels === "object" && !Array.isArray(cfg.channels)
  ? Object.values(cfg.channels).filter((x) => x && typeof x === "object" && !Array.isArray(x))
  : [channel];
const existingSecrets = new Set(allChannels.flatMap((x) => [x.push_token, x.pushToken, x.url_token, x.urlToken]).filter((x) => typeof x === "string"));
function newUrlToken() {
  let token;
  do { token = randomBytes(32).toString("hex"); } while (existingSecrets.has(token));
  return token;
}
let changed = false;
if (action === "revoke") {
  if (old != null && old !== "") changed = true;
  delete channel.url_token;
  delete channel.urlToken;
  fs.writeFileSync(process.env.URL_TOKEN_OUT, "", { mode: 0o600 });
} else if (action === "rotate" || typeof old !== "string" || !old.trim()) {
  const token = newUrlToken();
  delete channel.urlToken;
  channel.url_token = token;
  fs.writeFileSync(process.env.URL_TOKEN_OUT, token, { mode: 0o600 });
  changed = true;
} else {
  if (!/^[A-Za-z0-9_-]{32,128}$/.test(old.trim())) {
    console.error("现有 url_token 格式无效，请运行 qp url-token rotate 修复。"); process.exit(1);
  }
  if (allChannels.some((x) => (x.push_token ?? x.pushToken) === old.trim())) {
    console.error("现有 url_token 与 push_token 重用；请运行 qp url-token rotate 修复。"); process.exit(1);
  }
  fs.writeFileSync(process.env.URL_TOKEN_OUT, old.trim(), { mode: 0o600 });
}
fs.writeFileSync(process.env.URL_CHANGED_OUT, changed ? "1" : "0", { mode: 0o600 });
process.stdout.write(JSON.stringify(cfg, null, 2) + "\n");
NODE
  then
    rm -f "$new_cfg" "$token_file" "$changed_file" "$backup"
    return 1
  fi
  local changed
  changed="$(<"$changed_file")"
  if [[ "$changed" == "1" ]]; then
    if ! write_config_atomic "$new_cfg"; then
      rm -f "$new_cfg" "$token_file" "$changed_file" "$backup"
      return 1
    fi
    local service_running=0
    if [[ "$NO_SERVICE" -eq 0 && ( -f /etc/systemd/system/qqbot-push.service || -f /etc/init.d/qqbot-push ) ]]; then
      if [[ "$(detect_init)" == "systemd" ]] && systemctl is-active --quiet qqbot-push 2>/dev/null; then service_running=1; fi
      if [[ "$(detect_init)" == "openrc" ]] && rc-service qqbot-push status >/dev/null 2>&1; then service_running=1; fi
      if config_is_ready; then
        if ! do_restart; then
          err "服务未能加载新 URL 密钥，正在恢复旧配置。"
          if write_config_atomic "$backup"; then do_restart >/dev/null 2>&1 || true; else err "配置回滚失败，请手动恢复 $backup"; PRESERVE_TMP=1; fi
          rm -f "$new_cfg" "$token_file" "$changed_file"
          [[ "${PRESERVE_TMP:-0}" -eq 1 ]] || rm -f "$backup"
          return 1
        fi
      elif [[ "$service_running" -eq 1 ]]; then
        err "配置校验失败且服务正在运行，正在恢复旧配置。"
        if write_config_atomic "$backup"; then do_restart >/dev/null 2>&1 || true; else err "配置回滚失败，请手动恢复 $backup"; PRESERVE_TMP=1; fi
        rm -f "$new_cfg" "$token_file" "$changed_file"
        [[ "${PRESERVE_TMP:-0}" -eq 1 ]] || rm -f "$backup"
        return 1
      else
        warn "服务尚未就绪；密钥已写入配置，启动服务后生效。"
      fi
    fi
  fi
  local url_channel_name="$channel_name"
  if [[ -z "$url_channel_name" ]]; then
    url_channel_name="$(QQBOT_CFG="$cfg_file" node -e '
      try {
        const c = JSON.parse(require("node:fs").readFileSync(process.env.QQBOT_CFG, "utf8"));
        process.stdout.write(String(c.default_channel ?? c.defaultChannel ?? "default").trim() || "default");
      } catch {}
    ' 2>/dev/null || printf 'default')"
  fi
  if [[ "$action" == "revoke" ]]; then
    if [[ "$changed" == "1" ]]; then ok "URL 密钥已撤销。"; else info "该通道没有 URL 密钥。"; fi
  else
    local url_token base_url
    url_token="$(<"$token_file")"
    base_url="$(display_push_url)"
    base_url="${base_url%/push}"
    printf '\n  通道: %s\n  URL-only 推送地址: %s/hook/%s\n' "$url_channel_name" "$base_url" "$url_token"
    if [[ "$changed" == "1" ]]; then ok "URL 密钥已保存。"; else info "现有 URL 密钥未更改。"; fi
    warn "该完整 URL 等同密码；仅通过 HTTPS 分享，勿放入公开日志、截图或代码仓库。"
  fi
  rm -f "$new_cfg" "$token_file" "$changed_file" "$backup"
}

do_test() {
  local target_ch="${1:-$TARGET_CHANNEL}"
  local cfg_file="$CONFIG_DIR/server.json"
  if [[ ! -f "$cfg_file" ]]; then
    err "未找到配置文件: $cfg_file"
    return 1
  fi
  local listen scheme tls_cert
  listen="$(effective_listen)"
  scheme="$(effective_scheme)"
  tls_cert="$(read_cfg_tls_cert)"
  if ! config_is_ready; then
    if [[ "$LAST_CONFIG_ERR" == *"invalid QQ Bot configuration"* ]]; then
      err "QQ 凭据尚未配置完整，请先运行 qqbot-push bind。"
    else
      err "配置校验失败: ${LAST_CONFIG_ERR}"
    fi
    return 1
  fi
  local path_suffix="/push"
  [[ -n "$target_ch" ]] && path_suffix="/push/${target_ch}"
  info "正在向 ${scheme}://${listen}${path_suffix} 发送测试消息…"
  local -a extra_env=()
  if [[ "$scheme" == "https" && -n "$tls_cert" && -r "$tls_cert" ]]; then
    extra_env=(NODE_EXTRA_CA_CERTS="$tls_cert")
  fi
  env "${extra_env[@]}" QQBOT_CFG="$cfg_file" QQBOT_LISTEN="$listen" QQBOT_SCHEME="$scheme" QQBOT_CH="$target_ch" node <<'NODE'
const fs = require("node:fs");
const c = JSON.parse(fs.readFileSync(process.env.QQBOT_CFG, "utf8"));
const rawDef = c.default_channel ?? c.defaultChannel;
const reqCh = (process.env.QQBOT_CH || "").trim();
const chName = reqCh || (typeof rawDef === "string" && rawDef.trim()) || "default";
const ch = c.channels && typeof c.channels === "object" ? c.channels[chName] : (reqCh ? null : c);
if (!ch) {
  console.error(`未找到通道: ${chName}`);
  process.exit(1);
}
const token = ch.push_token ?? ch.pushToken ?? (!c.channels ? process.env.QQBOT_WEBHOOK_TOKEN : "");
if (typeof token !== "string" || !token.trim()) {
  console.error("缺少 push_token，无法发起测试。");
  process.exit(1);
}
const scheme = process.env.QQBOT_SCHEME === "https" ? "https" : "http";
let target = String(process.env.QQBOT_LISTEN || "127.0.0.1:7319").trim();
if (target.startsWith("0.0.0.0:")) target = "127.0.0.1:" + target.slice("0.0.0.0:".length);
else if (target.startsWith("[::]:")) target = "[::1]:" + target.slice("[::]:".length);
else if (target.startsWith("*:")) target = "127.0.0.1:" + target.slice(2);
const path = reqCh ? `/push/${encodeURIComponent(reqCh)}` : "/push";
const sendTimeout = Number(c.send_timeout_ms ?? c.sendTimeoutMs) || 15_000;
(async () => {
  try {
    const res = await fetch(`${scheme}://${target}${path}`, {
      method: "POST",
      headers: { "authorization": `Bearer ${token.trim()}`, "content-type": "application/json" },
      body: JSON.stringify({ title: "✅ qqbot-push 测试成功", body: "Webhook 转发服务工作正常。" }),
      redirect: "error",
      signal: AbortSignal.timeout(Math.max(5_000, sendTimeout + 2_000)),
    });
    const text = await res.text();
    const reqId = res.headers.get("x-request-id") || "";
    const tag = reqId ? ` (req_id=${reqId})` : "";
    if (res.ok) {
      console.log(`\x1b[32m[完成]\x1b[0m HTTP ${res.status}${tag}: ${text}`);
      process.exit(0);
    }
    console.error(`\x1b[31m[错误]\x1b[0m HTTP ${res.status}${tag}: ${text}`);
    process.exit(1);
  } catch (e) {
    const code = e?.cause?.code || e?.code || "";
    console.error(`\x1b[31m[错误]\x1b[0m 无法连接 ${scheme}://${target}${path}: ${e.message}`);
    if (scheme === "https" && /CERT|TLS|SELF_SIGNED|ALTNAME/i.test(code + " " + (e?.cause?.message || ""))) {
      console.error("\x1b[33m[注意]\x1b[0m 证书与本机地址不匹配，请改用证书对应的域名测试，或用 curl -k 验证。");
    }
    process.exit(1);
  }
})();
NODE
}

do_doctor() {
  local fails=0
  printf '\033[1;36m=== qqbot-push 环境自检 ===\033[0m\n'
  if is_installed && check_node_version; then
    ok "程序与运行时: $INSTALL_DIR (Node $(node -v))"
  else
    err "程序或 Node.js (>= 20.3) 未就绪"
    fails=$((fails + 1))
  fi

  if config_is_ready; then
    ok "配置文件有效: $CONFIG_DIR/server.json"
  else
    err "配置校验失败: ${LAST_CONFIG_ERR}"
    fails=$((fails + 1))
  fi

  local state_lbl managed_svc=0 svc_running=0
  state_lbl="$(service_state_label)"
  printf '  服务状态: %b\n' "$state_lbl"
  if [[ "$NO_SERVICE" -eq 0 && (-f /etc/systemd/system/qqbot-push.service || -f /etc/init.d/qqbot-push) ]]; then
    managed_svc=1
    if [[ "$(detect_init)" == "systemd" ]] && systemctl is-active --quiet qqbot-push 2>/dev/null; then
      svc_running=1
    elif [[ "$(detect_init)" == "openrc" ]] && rc-service qqbot-push status >/dev/null 2>&1; then
      svc_running=1
    fi
    if [[ "$svc_running" -ne 1 ]]; then
      err "后台服务未运行，请执行 qqbot-push restart 或 qqbot-push log 排查。"
      fails=$((fails + 1))
    fi
  fi

  local scheme listen tls_cert
  scheme="$(effective_scheme)"
  listen="$(effective_listen)"
  tls_cert="$(read_cfg_tls_cert)"
  if [[ "$scheme" == "https" ]]; then
    if [[ -n "$tls_cert" && -r "$tls_cert" ]]; then
      if command -v openssl >/dev/null 2>&1; then
        local end_date
        end_date="$(openssl x509 -enddate -noout -in "$tls_cert" 2>/dev/null | cut -d= -f2- || true)"
        if ! openssl x509 -checkend 0 -noout -in "$tls_cert" >/dev/null 2>&1; then
          err "TLS 证书已过期: $tls_cert (${end_date:-unknown})"
          fails=$((fails + 1))
        elif ! openssl x509 -checkend 1209600 -noout -in "$tls_cert" >/dev/null 2>&1; then
          warn "TLS 证书将在 14 天内过期: ${end_date:-unknown}"
        else
          ok "TLS 证书有效（到期: ${end_date:-unknown}）"
        fi
      else
        info "已开启 HTTPS ($tls_cert)（未安装 openssl，跳过有效期检查）"
      fi
    else
      err "TLS 证书不可读: ${tls_cert:-<未配置>}"
      fails=$((fails + 1))
    fi
  else
    info "协议与监听: http://${listen}"
  fi

  local -a extra_env=()
  [[ "$scheme" == "https" && -n "$tls_cert" && -r "$tls_cert" ]] && extra_env=(NODE_EXTRA_CA_CERTS="$tls_cert")
  if env "${extra_env[@]}" QQBOT_LISTEN="$listen" QQBOT_SCHEME="$scheme" node -e '
    const scheme = process.env.QQBOT_SCHEME === "https" ? "https" : "http";
    let target = String(process.env.QQBOT_LISTEN || "127.0.0.1:7319").trim();
    if (target.startsWith("0.0.0.0:")) target = "127.0.0.1:" + target.slice("0.0.0.0:".length);
    else if (target.startsWith("[::]:")) target = "[::1]:" + target.slice("[::]:".length);
    else if (target.startsWith("*:")) target = "127.0.0.1:" + target.slice(2);
    fetch(`${scheme}://${target}/health`, { redirect: "error", signal: AbortSignal.timeout(3000) })
      .then((r) => process.exit(r.ok ? 0 : 1))
      .catch(() => process.exit(1));
  ' 2>/dev/null; then
    ok "健康接口正常: ${scheme}://${listen}/health"
  elif [[ "$managed_svc" -eq 1 ]]; then
    err "健康接口未响应: ${scheme}://${listen}/health"
    fails=$((fails + 1))
  else
    warn "健康接口未响应: ${scheme}://${listen}/health（非托管服务模式，若未手动启动属正常）"
  fi

  if [[ "$fails" -eq 0 ]]; then
    ok "自检通过（不会发送测试消息；验证投递请运行 qqbot-push test）"
    return 0
  fi
  err "自检发现 ${fails} 项问题，请按上方提示修复。"
  return 1
}

update_cfg_tls() {
  local mode="$1" cert_path="${2:-}" key_path="${3:-}" new_listen="${4:-}"
  local cfg_file="$CONFIG_DIR/server.json"
  ensure_tmp || return 1
  local merged
  merged="$(mktemp "$TMP_DIR/tls-cfg.XXXXXX")" || return 1
  chmod 0600 "$merged" || { rm -f "$merged"; return 1; }
  if ! QQBOT_CFG="$cfg_file" QQBOT_TLS_MODE="$mode" QQBOT_CERT="$cert_path" QQBOT_KEY="$key_path" QQBOT_NEW_LISTEN="$new_listen" node <<'NODE' > "$merged"
const fs = require("node:fs");
let c;
try {
  c = JSON.parse(fs.readFileSync(process.env.QQBOT_CFG, "utf8"));
} catch {
  console.error("server.json 无法解析，未作修改。");
  process.exit(1);
}
if (!c || typeof c !== "object" || Array.isArray(c)) {
  console.error("server.json 顶层必须是 JSON 对象。");
  process.exit(1);
}
if (process.env.QQBOT_TLS_MODE === "enable") {
  c.tls = { cert: process.env.QQBOT_CERT, key: process.env.QQBOT_KEY };
} else {
  delete c.tls;
}
if (process.env.QQBOT_NEW_LISTEN) {
  c.listen = process.env.QQBOT_NEW_LISTEN;
}
process.stdout.write(JSON.stringify(c, null, 2) + "\n");
NODE
  then
    rm -f "$merged"
    return 1
  fi
  if ! write_config_atomic "$merged"; then
    rm -f "$merged"
    return 1
  fi
  rm -f "$merged"
  return 0
}

install_secret_file() {
  local src="$1" dst="$2" mode_grp="$3" mode_user="$4"
  local staged
  staged="$(mktemp "$CONFIG_DIR/.tls.XXXXXX")" || return 1
  local ok_w=0
  if use_service_group; then
    chown "root:${SERVICE_USER}" "$staged" && chmod "$mode_grp" "$staged" && cat "$src" > "$staged" && ok_w=1
  else
    chmod "$mode_user" "$staged" && cat "$src" > "$staged" && ok_w=1
  fi
  if [[ "$ok_w" -eq 1 ]] && mv -f "$staged" "$dst"; then
    return 0
  fi
  rm -f "$staged"
  return 1
}

validate_tls_pair() {
  local cert_p="$1" key_p="$2"
  if ! QQBOT_CERT="$cert_p" QQBOT_KEY="$key_p" node -e '
    const fs = require("node:fs");
    const tls = require("node:tls");
    tls.createSecureContext({
      cert: fs.readFileSync(process.env.QQBOT_CERT),
      key: fs.readFileSync(process.env.QQBOT_KEY),
      minVersion: "TLSv1.2",
    });
  ' >/dev/null 2>&1; then
    err "证书或私钥无效，或两者不匹配（请检查 PEM 格式，私钥不可加密）。"
    return 1
  fi
  if use_service_group; then
    if ! su -s /bin/sh "$SERVICE_USER" -c 'test -r "$1" && test -r "$2"' _ "$cert_p" "$key_p" 2>/dev/null; then
      err "运行用户 ${SERVICE_USER} 无法读取证书或私钥，请先调整文件及父目录权限。"
      return 1
    fi
  fi
  return 0
}

maybe_prompt_public_listen() {
  local cur
  cur="$(effective_listen)"
  if [[ "$cur" == 127.0.0.1:* || "$cur" == "[::1]:"* ]]; then
    local port="${cur##*:}"
    read -r -p "将监听地址从 ${cur} 改为 0.0.0.0:${port} 供外网访问？[y/N] " ans || ans="n"
    if [[ "$ans" =~ ^[Yy]$ ]]; then
      printf '0.0.0.0:%s' "$port"
      return 0
    fi
  fi
  printf ''
}

maybe_prompt_loopback_listen() {
  local cur
  cur="$(effective_listen)"
  if [[ "$cur" == 127.0.0.1:* || "$cur" == "[::1]:"* || "$cur" == localhost:* ]]; then
    printf ''
    return 0
  fi
  local port="${cur##*:}"
  local target="127.0.0.1:${port}"
  [[ "$cur" == \[*\]* ]] && target="[::1]:${port}"
  read -r -p "关闭 HTTPS 后恢复为本机监听 ${target}？[Y/n] " ans || ans=""
  if [[ "$ans" == "n" || "$ans" == "N" ]]; then
    warn "已保留公网明文监听 ${cur}，请确保前置有 HTTPS 反代或内网隧道。" >&2
    printf ''
    return 0
  fi
  printf '%s' "$target"
}

SELF_SIGNED_MARKER=".qqbot-push-selfsigned"

do_tls() {
  local cfg_file="$CONFIG_DIR/server.json"
  if [[ ! -f "$cfg_file" ]]; then
    err "未找到配置文件: $cfg_file"
    return 1
  fi
  if [[ ! -t 0 ]]; then
    err "qqbot-push tls 需要交互终端。"
    return 1
  fi

  local cur_cert
  cur_cert="$(read_cfg_tls_cert)"
  if [[ -n "$cur_cert" ]]; then
    info "当前 HTTPS: 已开启 ($cur_cert)"
  else
    info "当前 HTTPS: 未开启"
  fi
  printf '\n'
  printf '  \033[32m1.\033[0m 使用已有证书\n'
  printf '  \033[32m2.\033[0m 生成自签证书并开启\n'
  printf '  \033[32m3.\033[0m 关闭 HTTPS\n'
  printf '  \033[90m0. 返回\033[0m\n\n'
  read -r -p "选择 [0-3]: " c || return 0
  printf '\n'

  ensure_tmp || return 1
  local cfg_bak
  cfg_bak="$(mktemp "$TMP_DIR/cfg.bak.XXXXXX")" || return 1
  chmod 0600 "$cfg_bak" && cp "$cfg_file" "$cfg_bak" || { rm -f "$cfg_bak"; return 1; }

  local changed=0
  local wrote_selfsigned=0
  local dst_crt="$CONFIG_DIR/selfsigned.crt"
  local dst_key="$CONFIG_DIR/selfsigned.key"
  local ss_marker="$CONFIG_DIR/$SELF_SIGNED_MARKER"
  local bak_crt="" bak_key="" had_ss_marker=0

  cleanup_tls_baks() {
    rm -f "$cfg_bak" "$bak_crt" "$bak_key"
  }
  rollback_selfsigned() {
    local rb_ok=1
    if [[ -n "$bak_crt" ]]; then
      if ! install_secret_file "$bak_crt" "$dst_crt" 0644 0644; then
        err "恢复旧证书失败: $dst_crt"
        rb_ok=0
      fi
    else
      rm -f "$dst_crt" || rb_ok=0
    fi
    if [[ -n "$bak_key" ]]; then
      if ! install_secret_file "$bak_key" "$dst_key" 0640 0600; then
        err "恢复旧私钥失败: $dst_key"
        rb_ok=0
      fi
    else
      rm -f "$dst_key" || rb_ok=0
    fi
    if [[ "$had_ss_marker" -eq 1 ]]; then
      local rmk=""
      if rmk="$(mktemp "$TMP_DIR/rmk.XXXXXX")"; then
        printf 'MANAGED_BY=qqbot-push-selfsigned\n' > "$rmk"
        if ! install_secret_file "$rmk" "$ss_marker" 0640 0600; then
          err "恢复自签证书标记失败: $ss_marker"
          rb_ok=0
        fi
        rm -f "$rmk"
      else
        err "恢复自签证书标记失败（无法创建临时文件）"
        rb_ok=0
      fi
    else
      rm -f "$ss_marker" || rb_ok=0
    fi
    if [[ "$rb_ok" -ne 1 ]]; then
      PRESERVE_TMP=1
      err "备份文件已保留在 $TMP_DIR（权限 0700），请手动恢复后删除。"
      return 1
    fi
    return 0
  }

  case "$c" in
    1)
      read -r -p "证书路径 (cert.pem): " cert_p || { cleanup_tls_baks; return 1; }
      read -r -p "私钥路径 (key.pem): " key_p || { cleanup_tls_baks; return 1; }
      cert_p="$(norm_path "$cert_p")"
      key_p="$(norm_path "$key_p")"
      if [[ -z "$cert_p" || "$cert_p" != /* || ! -f "$cert_p" ]]; then
        cleanup_tls_baks
        err "证书文件不存在: $cert_p"
        return 1
      fi
      if [[ -z "$key_p" || "$key_p" != /* || ! -f "$key_p" ]]; then
        cleanup_tls_baks
        err "私钥文件不存在: $key_p"
        return 1
      fi
      local real_cert real_key
      real_cert="$(readlink -f "$cert_p" 2>/dev/null || printf '%s' "$cert_p")"
      real_key="$(readlink -f "$key_p" 2>/dev/null || printf '%s' "$key_p")"
      if [[ "$(detect_init)" == "systemd" && ("$real_cert" == /root/* || "$real_cert" == /home/* || "$real_key" == /root/* || "$real_key" == /home/*) ]]; then
        cleanup_tls_baks
        err "systemd 启用了 ProtectHome，无法读取 /root 或 /home 下的证书，请移至 /etc/qqbot-push 或 /etc/ssl。"
        return 1
      fi
      if ! validate_tls_pair "$cert_p" "$key_p"; then
        cleanup_tls_baks
        return 1
      fi
      local new_listen
      new_listen="$(maybe_prompt_public_listen)"
      update_cfg_tls enable "$cert_p" "$key_p" "$new_listen" || { cleanup_tls_baks; return 1; }
      changed=1
      ;;
    2)
      if ! command -v openssl >/dev/null 2>&1; then
        cleanup_tls_baks
        err "未找到 openssl，请先安装 openssl。"
        return 1
      fi
      [[ -f "$ss_marker" ]] && had_ss_marker=1
      if [[ (-e "$dst_crt" || -e "$dst_key") && "$had_ss_marker" -eq 0 ]]; then
        cleanup_tls_baks
        err "$CONFIG_DIR 已存在非托管的 selfsigned 证书文件，拒绝覆盖。"
        return 1
      fi
      read -r -p "可选域名或公网 IP（直接回车仅限本机）: " extra_san || extra_san=""
      local san="IP:127.0.0.1,IP:::1,DNS:localhost"
      local cn="localhost"
      if [[ -n "$extra_san" ]]; then
        if [[ "$extra_san" == -* || ! "$extra_san" =~ ^[A-Za-z0-9.:-]+$ ]]; then
          cleanup_tls_baks
          err "无效的域名或 IP: $extra_san"
          return 1
        fi
        cn="$extra_san"
        if [[ "$extra_san" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ || "$extra_san" == *:* ]]; then
          san="${san},IP:${extra_san}"
        else
          san="${san},DNS:${extra_san}"
        fi
      fi
      local t_cert t_key
      t_cert="$(mktemp "$TMP_DIR/cert.XXXXXX")" || { cleanup_tls_baks; return 1; }
      t_key="$(mktemp "$TMP_DIR/key.XXXXXX")" || { rm -f "$t_cert"; cleanup_tls_baks; return 1; }
      if ! chmod 0600 "$t_key"; then
        rm -f "$t_cert" "$t_key"; cleanup_tls_baks; return 1
      fi
      if ! openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 \
        -nodes -days 365 -subj "/CN=${cn}" -addext "subjectAltName=${san}" \
        -keyout "$t_key" -out "$t_cert" >/dev/null 2>&1; then
        rm -f "$t_cert" "$t_key"; cleanup_tls_baks
        err "生成自签证书失败。"
        return 1
      fi
      if [[ -f "$dst_crt" ]]; then
        bak_crt="$(mktemp "$TMP_DIR/bak.crt.XXXXXX")" || { rm -f "$t_cert" "$t_key"; cleanup_tls_baks; return 1; }
        if ! chmod 0600 "$bak_crt" || ! cp "$dst_crt" "$bak_crt"; then
          rm -f "$t_cert" "$t_key"; cleanup_tls_baks
          err "备份旧证书失败，已中止。"
          return 1
        fi
      fi
      if [[ -f "$dst_key" ]]; then
        bak_key="$(mktemp "$TMP_DIR/bak.key.XXXXXX")" || { rm -f "$t_cert" "$t_key"; cleanup_tls_baks; return 1; }
        if ! chmod 0600 "$bak_key" || ! cp "$dst_key" "$bak_key"; then
          rm -f "$t_cert" "$t_key"; cleanup_tls_baks
          err "备份旧私钥失败，已中止。"
          return 1
        fi
      fi
      if ! install_secret_file "$t_cert" "$dst_crt" 0644 0644 || \
         ! install_secret_file "$t_key" "$dst_key" 0640 0600; then
        rm -f "$t_cert" "$t_key"
        if rollback_selfsigned; then
          cleanup_tls_baks
          err "写入证书或私钥失败，已恢复原文件。"
        fi
        return 1
      fi
      rm -f "$t_cert" "$t_key"
      local t_mk
      if ! t_mk="$(mktemp "$TMP_DIR/ssmk.XXXXXX")"; then
        if rollback_selfsigned; then cleanup_tls_baks; fi
        return 1
      fi
      printf 'MANAGED_BY=qqbot-push-selfsigned\n' > "$t_mk"
      if ! install_secret_file "$t_mk" "$ss_marker" 0640 0600; then
        rm -f "$t_mk"
        if rollback_selfsigned; then
          cleanup_tls_baks
          err "写入自签证书标记失败，已恢复原文件。"
        fi
        return 1
      fi
      rm -f "$t_mk"
      wrote_selfsigned=1
      if ! validate_tls_pair "$dst_crt" "$dst_key"; then
        if rollback_selfsigned; then cleanup_tls_baks; fi
        return 1
      fi
      local new_listen
      new_listen="$(maybe_prompt_public_listen)"
      if ! update_cfg_tls enable "$dst_crt" "$dst_key" "$new_listen"; then
        if rollback_selfsigned; then cleanup_tls_baks; fi
        return 1
      fi
      changed=1
      warn "第三方 Webhook 客户端通常不信任自签证书，跨网使用建议换正式证书。"
      ;;
    3)
      if [[ -z "$cur_cert" ]]; then
        cleanup_tls_baks
        info "HTTPS 当前未开启。"
        return 0
      fi
      local new_listen
      new_listen="$(maybe_prompt_loopback_listen)"
      update_cfg_tls disable "" "" "$new_listen" || { cleanup_tls_baks; return 1; }
      changed=1
      ;;
    0) cleanup_tls_baks; return 0 ;;
    *) cleanup_tls_baks; warn "无效选项: $c"; return 0 ;;
  esac

  if [[ "$changed" -eq 1 && "$(id -u)" -eq 0 && "$NO_SERVICE" -eq 0 ]]; then
    if [[ -f /etc/systemd/system/qqbot-push.service || -f /etc/init.d/qqbot-push ]]; then
      if ! config_is_ready || ! do_restart; then
        err "新配置校验或启动失败，正在回滚…"
        local rollback_ok=1
        if ! write_config_atomic "$cfg_bak"; then
          err "回滚 server.json 失败，请手动检查 $cfg_file"
          rollback_ok=0
        fi
        if [[ "$wrote_selfsigned" -eq 1 ]]; then
          if ! rollback_selfsigned; then
            rollback_ok=0
          fi
        fi
        if [[ "$rollback_ok" -eq 1 ]]; then
          cleanup_tls_baks
          do_restart >/dev/null 2>&1 || warn "旧配置已恢复，但服务未能自动重启，请运行 qqbot-push log 排查。"
        else
          PRESERVE_TMP=1
          err "回滚未完全成功，已跳过自动重启；备份保留在 $TMP_DIR（权限 0700）。"
        fi
        return 1
      fi
    fi
  fi
  cleanup_tls_baks
  if [[ "$c" == "3" ]]; then
    ok "已关闭 HTTPS"
  else
    ok "HTTPS 配置已生效"
  fi
}

do_uninstall() {
  banner
  local real_install real_home
  real_install="$(readlink -f "$INSTALL_DIR" 2>/dev/null || printf '%s' "$INSTALL_DIR")"
  real_home="$(readlink -f "$HOME" 2>/dev/null || printf '%s' "$HOME")"
  if [[ -z "$real_install" || "$real_install" == "/" || "$real_install" == "$real_home" ]]; then
    err "拒绝卸载不安全的目录: $INSTALL_DIR"
    return 1
  fi
  if [[ "$ASSUME_YES" -eq 0 ]]; then
    if [[ ! -t 0 ]]; then
      err "非交互模式下卸载必须显式传入 -y / --yes。"
      return 1
    fi
    read -r -p "确认卸载 qqbot-push ($INSTALL_DIR)？[y/N] " ans || ans="n"
    if [[ ! "$ans" =~ ^[Yy]$ ]]; then
      info "已取消卸载。"
      return 0
    fi
  fi

  if ! has_marker_type "$INSTALL_DIR" install; then
    err "未在 $INSTALL_DIR 找到安装归属标记，拒绝移除服务或删除目录。"
    return 1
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

  for name in qqbot-push qp qqbot-server qqbot-login qqbot-send; do
    local link="$BIN_DIR/$name"
    if [[ -L "$link" ]]; then
      local target
      target="$(readlink -f "$link" 2>/dev/null || readlink "$link" 2>/dev/null || true)"
      if [[ -n "$target" && ("$target" == "$real_install/"* || "$target" == "$INSTALL_DIR/"*) ]]; then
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

  if [[ "$PURGE" -eq 1 && -d "$CONFIG_DIR" ]]; then
    local real_cfg
    real_cfg="$(readlink -f "$CONFIG_DIR" 2>/dev/null || printf '%s' "$CONFIG_DIR")"
    if ! has_marker_type "$CONFIG_DIR" config; then
      warn "配置目录 $CONFIG_DIR 缺少配置归属标记，已跳过 --purge 删除。"
    elif [[ -n "$real_cfg" && "$real_cfg" != "/" && "$real_cfg" != "$real_home" ]]; then
      if [[ -f "$CONFIG_DIR/$SELF_SIGNED_MARKER" ]]; then
        rm -f "$CONFIG_DIR/selfsigned.crt" "$CONFIG_DIR/selfsigned.key" "$CONFIG_DIR/$SELF_SIGNED_MARKER"
      fi
      rm -f "$CONFIG_DIR/server.json" "$CONFIG_DIR/qqbot.json" "$CONFIG_DIR/env" "$CONFIG_DIR/$MARKER_FILE"
      rmdir "$CONFIG_DIR" 2>/dev/null && ok "已删除配置目录: $CONFIG_DIR" || \
        warn "已删除已知配置文件，但 $CONFIG_DIR 非空，保留其余文件。"
    fi
  elif [[ -d "$CONFIG_DIR" ]]; then
    info "配置已保留: $CONFIG_DIR"
  fi
  ok "卸载完成。"
}

do_install_or_update() {
  local action="$1"
  banner
  ensure_node_and_tools || return 1
  ensure_tmp || return 1

  local src_dir=""
  if [[ "$LOCAL" -eq 1 ]]; then
    if [[ -z "$SELF_DIR" || ! -d "$SELF_DIR/node" ]]; then
      err "--local 模式需要以脚本文件方式运行。"
      return 1
    fi
    src_dir="$SELF_DIR"
    info "从本地目录安装: $src_dir"
  else
    src_dir="$TMP_DIR/repo"
    download_source "$src_dir" || return 1
  fi

  install_files "$src_dir" || return 1
  if [[ "$action" == "install" ]]; then
    if ! init_config; then
      [[ -n "$STAGED_NODE_OLD" ]] && rm -rf "$STAGED_NODE_OLD"
      STAGED_NODE_OLD=""
      return 1
    fi
  fi
  if ! install_service "$action"; then
    if [[ -n "$STAGED_NODE_OLD" && -d "$STAGED_NODE_OLD" ]]; then
      err "新版服务启动失败，正在回滚至旧版程序…"
      local failed_new="$INSTALL_DIR/.node.failed.$$"
      rm -rf "$failed_new"
      if mv "$INSTALL_DIR/node" "$failed_new" && mv "$STAGED_NODE_OLD" "$INSTALL_DIR/node"; then
        rm -rf "$failed_new"
        STAGED_NODE_OLD=""
        do_restart >/dev/null 2>&1 || warn "旧版程序已恢复，但服务未能自动重启，请运行 qqbot-push log 排查。"
      else
        err "回滚旧版程序失败，旧版保留在 $STAGED_NODE_OLD"
      fi
    fi
    return 1
  fi
  if [[ -n "$STAGED_NODE_OLD" ]]; then
    rm -rf "$STAGED_NODE_OLD"
    STAGED_NODE_OLD=""
  fi

  local listen_now
  listen_now="$(effective_listen)"
  printf '\n\033[1;32m%s\033[0m\n' "$([[ "$action" == "update" ]] && echo "更新完成" || echo "安装完成")"
  printf '  目录: %s\n' "$INSTALL_DIR"
  printf '  配置: %s/server.json\n' "$CONFIG_DIR"
  printf '  地址: %s\n' "$(display_push_url)"
  printf '  命令: qqbot-push（快捷命令: qp）\n'
  if [[ "$NEW_CONFIG_CREATED" -eq 1 ]]; then
    printf '  密钥: qqbot-push token\n'
  fi
  if [[ ":$PATH:" != *":$BIN_DIR:"* ]]; then
    warn "$BIN_DIR 不在 PATH 中: export PATH=\"$BIN_DIR:\$PATH\""
  fi
  printf '\n'
  if ! config_is_ready; then
    if [[ "$LAST_CONFIG_ERR" == *"invalid QQ Bot configuration"* ]]; then
      printf '  下一步:\n'
      printf '    1. qqbot-push bind   绑定 QQ 机器人\n'
      printf '    2. 去 q.qq.com 添加本机公网 IP 到白名单\n'
      printf '    3. qqbot-push test   发送测试推送\n'
    else
      warn "配置待修正: ${LAST_CONFIG_ERR}"
    fi
  else
    printf '  运行 qqbot-push test 测试推送，或 qqbot-push 打开菜单。\n'
  fi
  printf '\n'
}

do_menu() {
  while true; do
    banner
    printf '  状态: %b\n' "$(service_state_label)"
    printf '  地址: %s\n' "$(display_push_url)"
    printf '  配置: %s/server.json\n\n' "$CONFIG_DIR"
    printf '  \033[32m1.\033[0m 更新程序\n'
    printf '  \033[32m2.\033[0m 绑定 QQ\n'
    printf '  \033[32m3.\033[0m 重启服务\n'
    printf '  \033[32m4.\033[0m 停止服务\n'
    printf '  \033[32m5.\033[0m 服务状态\n'
    printf '  \033[32m6.\033[0m 查看日志\n'
    printf '  \033[32m7.\033[0m 测试推送\n'
    printf '  \033[32m8.\033[0m 查看密钥\n'
    printf '  \033[32m9.\033[0m HTTPS 设置\n'
    printf '  \033[32ma.\033[0m URL-only 密钥\n'
    printf '  \033[32md.\033[0m 环境自检\n\n'
    printf '  \033[90mu. 卸载\033[0m\n'
    printf '  \033[90m0. 退出\033[0m\n\n'
    read -r -p "选择 [0-9/a/d/u]: " choice || break
    printf '\n'
    case "$choice" in
      1)
        if do_install_or_update update; then
          printf '\n'
          read -r -p "按回车键加载新版菜单…" _ || break
          exec bash "$INSTALL_DIR/install.sh" menu --dir "$INSTALL_DIR"
        fi
        ;;
      2) do_bind 1 || true ;;
      3) do_restart || true ;;
      4) do_stop || true ;;
      5) do_status ;;
      6) do_log ;;
      7) do_test || true ;;
      8) do_token || true ;;
      9) do_tls || true ;;
      a|A) do_url_token show "$TARGET_CHANNEL" || true ;;
      d|D) do_doctor || true ;;
      u|U) do_uninstall && exit 0 || true ;;
      0) exit 0 ;;
      *) warn "无效选项: $choice" ;;
    esac
    printf '\n'
    read -r -p "按回车返回…" _ || break
  done
}

main() {
  if [[ -z "$MODE" ]]; then
    if is_installed && [[ "$ASSUME_YES" -eq 0 && -t 0 && -t 1 ]]; then
      MODE="menu"
    else
      MODE="install"
    fi
  fi

  case "$MODE" in
    install) do_install_or_update install ;;
    update) do_install_or_update update ;;
    uninstall) do_uninstall ;;
    bind) do_bind 1 ;;
    restart) do_restart ;;
    stop) do_stop ;;
    status) do_status ;;
    doctor) do_doctor ;;
    log) do_log ;;
    test) do_test "$TARGET_CHANNEL" ;;
    token) do_token ;;
    url-token) do_url_token "$URL_TOKEN_ACTION" "$TARGET_CHANNEL" ;;
    tls) do_tls ;;
    menu) do_menu ;;
  esac
}

main
