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
  c.channels.default.app_id = "1900000001";
  c.channels.default.app_secret = "secret-value";
  c.channels.default.target = "USER_OPENID_1";
  fs.writeFileSync(p, JSON.stringify(c, null, 2) + "\n");
' "$ETC/server.json"

node "$APP/node/qqbot-server.mjs" --check --config "$ETC/server.json" | grep -q "config ok:"

echo "3) URL-only token create/rotate/revoke writes config and supports external proxy URL..."
URL1="$(QQBOT_PUBLIC_URL="https://push.example.test" "$BIN/qp" url-token | sed -n 's#.*URL-only 推送地址: https://push.example.test/hook/##p')"
[[ "$URL1" =~ ^[a-f0-9]{64}$ ]]
URL2="$(QQBOT_PUBLIC_URL="https://push.example.test" "$BIN/qp" url-token rotate -y | sed -n 's#.*URL-only 推送地址: https://push.example.test/hook/##p')"
[[ "$URL2" =~ ^[a-f0-9]{64}$ && "$URL1" != "$URL2" ]]
"$BIN/qp" url-token revoke -y >/dev/null
node -e 'const c=JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")); if (c.channels.default.url_token) process.exit(1)' "$ETC/server.json"

echo "4) doctor runs cleanly on valid config (via qp alias), and invalid channel name is rejected..."
"$BIN/qp" doctor >/dev/null
! "$BIN/qp" bind "a/b" >/dev/null 2>&1

echo "5) Local update preserves config and leaves no .node.old leftovers..."
"$BIN/qqbot-push" update --local --no-service -y >/dev/null
grep -q "USER_OPENID_1" "$ETC/server.json"
[[ -z "$(ls -d "$APP"/.node.old.* 2>/dev/null || true)" ]]

echo "6) Uninstall refuses config-marked directory as install dir..."
! bash "$ROOT_DIR/install.sh" uninstall -y --no-service --dir "$ETC" --config-dir "$SMOKE/other" >/dev/null 2>&1
[[ -d "$ETC" && -f "$ETC/server.json" ]]

echo "7) Uninstall --purge removes managed install, config dirs, and qp alias..."
"$BIN/qqbot-push" uninstall -y --purge >/dev/null
[[ ! -d "$APP" && ! -d "$ETC" && ! -L "$BIN/qp" ]]

echo "OK: install.sh smoke test passed."
