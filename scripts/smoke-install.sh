#!/usr/bin/env bash
# End-to-end smoke test for install.sh (--local --no-service, non-root safe).
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SMOKE="$(mktemp -d "${TMPDIR:-/tmp}/qqbot-smoke.XXXXXX")"
trap 'rm -rf "$SMOKE"' EXIT

APP="$SMOKE/app"
BIN="$SMOKE/bin"
ETC="$SMOKE/etc"

echo "1) Fresh local install..."
bash "$ROOT_DIR/install.sh" install --local --no-service -y \
  --dir "$APP" --bin "$BIN" --config-dir "$ETC" >/dev/null

grep -qx "TYPE=install" "$APP/.qqbot-push-managed"
grep -qx "TYPE=config" "$ETC/.qqbot-push-managed"
[[ -f "$ETC/server.json" && -x "$BIN/qqbot-push" && -x "$BIN/qp" ]]

echo "2) --check fails on blank credentials, passes on valid config..."
! node "$APP/node/qqbot-server.mjs" --check --config "$ETC/server.json" >/dev/null 2>&1

node -e '
  const fs = require("node:fs");
  const p = process.argv[1];
  const c = JSON.parse(fs.readFileSync(p, "utf8"));
  c.bots.main.app_id = "1900000001";
  c.bots.main.app_secret = "secret-value";
  c.tokens.default.targets[0].target = "USER_OPENID_1";
  fs.writeFileSync(p, JSON.stringify(c, null, 2) + "\n");
' "$ETC/server.json"

node "$APP/node/qqbot-server.mjs" --check --config "$ETC/server.json" | grep -q "config ok:"

echo "2b) v2 token add / list / rotate / rm and reserved name rejection..."
! "$BIN/qp" token add __proto__ --target X --no-service >/dev/null 2>&1
"$BIN/qp" token add tgwatch --bot main --scene group --target GROUP_1 --markdown=false --prefix "[tgwatch] " --strip-urls --rate 15/4 --no-service >/dev/null
"$BIN/qp" token list --no-service | grep -q "tgwatch"
"$BIN/qp" token rotate tgwatch -y --no-service >/dev/null
"$BIN/qp" token rm tgwatch -y --no-service >/dev/null

echo "3) URL-only token create/rotate/revoke writes config and supports external proxy URL..."
URL1="$(QQBOT_PUBLIC_URL="https://push.example.test" "$BIN/qp" url-token | sed -n 's#.*URL-only 推送地址: https://push.example.test/hook/##p')"
[[ "$URL1" =~ ^[a-f0-9]{64}$ ]]
URL2="$(QQBOT_PUBLIC_URL="https://push.example.test" "$BIN/qp" url-token rotate -y | sed -n 's#.*URL-only 推送地址: https://push.example.test/hook/##p')"
[[ "$URL2" =~ ^[a-f0-9]{64}$ && "$URL1" != "$URL2" ]]
echo "4) Failed key changes restore the original config and report restart failures..."
# Override service operations only in a temporary installer copy. Never touch the host service.
cp "$ETC/server.json" "$SMOKE/original.json"
installer="$(<"$APP/install.sh")"
[[ "$installer" == *$'\nmain' ]]
printf '%s\n' "${installer%main}" > "$SMOKE/rollback.sh"
cat >> "$SMOKE/rollback.sh" <<'MOCK'
has_managed_service() { return 0; }
detect_init() { printf 'systemd'; }
systemctl() { [[ "$1" == is-active ]]; }
do_restart() {
  if cmp -s "$CONFIG_DIR/server.json" "$ORIGINAL"; then
    echo restored >> "$TRACE"
    [[ "$RECOVER" == yes ]]
  else
    echo changed >> "$TRACE"
    return 1
  fi
}
main
MOCK
for recover in yes no; do
  : > "$SMOKE/trace"
  if ORIGINAL="$SMOKE/original.json" TRACE="$SMOKE/trace" RECOVER="$recover" \
    bash "$SMOKE/rollback.sh" url-token rotate -y --no-service --dir "$APP" --config-dir "$ETC" --bin "$BIN" > "$SMOKE/result" 2>&1; then
    echo "Failed rotation unexpectedly succeeded" >&2
    exit 1
  fi
  cmp "$SMOKE/original.json" "$ETC/server.json"
  [[ "$(<"$SMOKE/trace")" == $'changed\nrestored' ]]
  if [[ "$recover" == yes ]]; then
    grep -q '旧配置已恢复，服务已重新启动' "$SMOKE/result"
  else
    grep -q '旧配置已恢复，但服务重启失败.*qp log.*qp restart' "$SMOKE/result"
  fi
done
node -e 'if ((require("node:fs").statSync(process.argv[1]).mode & 0o777) !== 0o600) process.exit(1)' "$ETC/server.json"
"$BIN/qp" url-token revoke -y >/dev/null
node -e 'const c=JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")); if (c.tokens.default.url_token) process.exit(1)' "$ETC/server.json"

echo "5) doctor runs cleanly on valid config (via qp alias), and invalid channel name is rejected..."
"$BIN/qp" doctor >/dev/null
! "$BIN/qp" bind "a/b" >/dev/null 2>&1

echo "6) Local update preserves config and leaves no .node.old leftovers..."
"$BIN/qqbot-push" update --local --no-service -y >/dev/null
grep -q "USER_OPENID_1" "$ETC/server.json"
[[ -z "$(ls -d "$APP"/.node.old.* 2>/dev/null || true)" ]]

echo "7) Uninstall refuses config-marked directory as install dir..."
! bash "$ROOT_DIR/install.sh" uninstall -y --no-service --dir "$ETC" --config-dir "$SMOKE/other" >/dev/null 2>&1
[[ -d "$ETC" && -f "$ETC/server.json" ]]

echo "8) Uninstall --purge removes managed install, config dirs, and qp alias..."
"$BIN/qqbot-push" uninstall -y --purge >/dev/null
[[ ! -d "$APP" && ! -d "$ETC" && ! -L "$BIN/qp" ]]

echo "OK: install.sh smoke test passed."
