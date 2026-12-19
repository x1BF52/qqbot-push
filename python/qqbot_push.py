#!/usr/bin/env python3
"""Standalone QQ Official Bot (QQ 开放平台机器人) push + QR bind toolkit.

- Zero required dependencies; `cryptography` is optional and only needed for
  the one-click QR bind flow (AES-256-GCM AppSecret decryption).
- Supports c2c / group / channel / dms scenes, native Markdown (msg_type: 2)
  with automatic plain-text fallback, URL sanitizing for QQ's URL filter, and
  a thread-safe access_token cache with single-flight refresh on 401 / auth
  business codes.
- Config keys accept both snake_case and camelCase, so the same JSON file can
  be shared with the Node.js implementation in ../node/.

Extracted from x1BF52/tgq and x1BF52/magpie-notify-qqbot.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import inspect
import json
import os
import re
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

__version__ = "0.5.0"

QQ_TOKEN_URL = "https://api.bot.qq.com/app/getAppAccessToken"
QQ_TOKEN_HOSTS = {"api.bot.qq.com", "bots.qq.com"}
QQ_API_HOSTS = {"api.bot.qq.com", "sandbox.api.sgroup.qq.com"}
QQ_BIND_HOSTS = {"q.qq.com"}
QQ_API_BASE = "https://api.bot.qq.com"
QQ_SANDBOX_BASE = "https://sandbox.api.sgroup.qq.com"
QQ_AUTH_CODES = {11244, 11281, 11282}
QQ_MARKDOWN_FALLBACK_CODES = {40054008}
QQ_SCENES = {"c2c", "group", "channel", "dms"}
QQ_TIMEOUT = 10

QQ_URL_RE = re.compile(r"(?:https?://|www\.)[^\s<>()]+", re.IGNORECASE)
MARKDOWN_BLOCK_RE = re.compile(r"^\s*(?:```|~~~|#|>|[-*+]\s|\d+\.\s|\|)", re.MULTILINE)


class _InFlightToken:
    __slots__ = ("event", "result", "refresh", "gen")

    def __init__(self, *, refresh: bool, gen: int) -> None:
        self.event = threading.Event()
        self.result: dict | None = None
        self.refresh = refresh
        self.gen = gen


_qq_lock = threading.Lock()
_qq_tokens: dict[str, tuple[str, float, float, int]] = {}
_qq_inflight: dict[str, _InFlightToken] = {}
_qq_gen = 0
_qq_reset_epoch = 0


# ---------------------------------------------------------------------------
# URL / config helpers
# ---------------------------------------------------------------------------


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):  # type: ignore[override]
        raise urllib.error.HTTPError(req.full_url, code, msg, headers, fp)


def _direct_opener():
    return urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirectHandler())


def is_valid_https_url(raw: str) -> bool:
    try:
        text = str(raw).strip()
        if not text:
            return False
        parsed = urllib.parse.urlsplit(text)
        if parsed.scheme.lower() != "https":
            return False
        if parsed.username or parsed.password:
            return False
        host = parsed.hostname
        if not host or any(ch.isspace() for ch in host):
            return False
        _ = parsed.port
        return True
    except Exception:
        return False


def _pick(cfg: dict, *keys, default=None):
    if not isinstance(cfg, dict):
        return default
    for key in keys:
        if key in cfg and cfg[key] is not None:
            return cfg[key]
    return default


def _truthy(value: object, default: bool = False) -> bool:
    if value is None:
        return default
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return bool(value)
    text = str(value).strip().lower()
    if text in ("1", "true", "yes", "on"):
        return True
    if text in ("0", "false", "no", "off", ""):
        return False
    return bool(value)


def resolve_config(cfg: dict) -> dict:
    """Normalize a channel config (camelCase / snake_case) into canonical keys."""
    if not isinstance(cfg, dict):
        cfg = {}
    app_id = str(_pick(cfg, "app_id", "appId", default="") or "").strip()
    app_secret = str(
        _pick(cfg, "app_secret", "appSecret", "clientSecret", "client_secret", default="") or ""
    ).strip()
    scene = str(_pick(cfg, "scene", "target_type", "targetType", default="") or "").strip().lower()
    target = str(_pick(cfg, "target", "target_id", "targetId", default="") or "").strip()
    group_openid = str(_pick(cfg, "group_openid", "groupOpenid", default="") or "").strip()
    channel_id = str(_pick(cfg, "channel_id", "channelId", default="") or "").strip()
    guild_id = str(_pick(cfg, "guild_id", "guildId", default="") or "").strip()
    user_openid = str(_pick(cfg, "openid", "user_openid", "userOpenid", default="") or "").strip()
    if not scene:
        if group_openid:
            scene = "group"
        elif channel_id:
            scene = "channel"
        elif guild_id:
            scene = "dms"
        else:
            scene = "c2c"
    if not target:
        if scene == "group":
            target = group_openid
        elif scene == "channel":
            target = channel_id
        elif scene == "dms":
            target = guild_id
        else:
            target = user_openid
    return {"app_id": app_id, "app_secret": app_secret, "scene": scene, "target": target}


def _strip_single_trailing_dot(host: str) -> str:
    return host[:-1] if host.endswith(".") else host


def _resolve_token_url(raw: str) -> tuple[str, str]:
    text = str(raw or "").strip()
    if not text:
        return QQ_TOKEN_URL, ""
    if not is_valid_https_url(text):
        return "", "invalid HTTPS URL"
    try:
        host = _strip_single_trailing_dot((urllib.parse.urlsplit(text).hostname or "").lower())
    except Exception:
        return "", "invalid HTTPS URL"
    if host not in QQ_TOKEN_HOSTS:
        return "", "invalid token_url host"
    return text.rstrip("/"), ""


def _resolve_api_base(cfg: dict) -> tuple[str, str]:
    server = str(_pick(cfg, "server", default="") or "").strip()
    if not server:
        sandbox = _truthy(_pick(cfg, "sandbox", default=False), False)
        return (QQ_SANDBOX_BASE if sandbox else QQ_API_BASE), ""
    if not is_valid_https_url(server):
        return "", "invalid HTTPS URL"
    try:
        host = _strip_single_trailing_dot((urllib.parse.urlsplit(server).hostname or "").lower())
    except Exception:
        return "", "invalid HTTPS URL"
    allow_custom = _truthy(_pick(cfg, "allow_custom_server", "allowCustomServer", default=False), False)
    if host not in QQ_API_HOSTS and not allow_custom:
        return "", "invalid server host"
    return server.rstrip("/"), ""


def _resolve_bind_host(raw: str | None) -> str:
    host = _strip_single_trailing_dot(str(raw or "").strip().lower()) or "q.qq.com"
    if host not in QQ_BIND_HOSTS:
        raise ValueError("invalid bind host")
    return host


def sanitize_qq_urls(text: str) -> str:
    """Break URLs with zero-width spaces so QQ's plain-text URL filter accepts them."""

    def repl(match: re.Match[str]) -> str:
        url = match.group(0)
        url = url.replace("://", ":\u200b//")
        url = url.replace(".", ".\u200b")
        return url

    return QQ_URL_RE.sub(repl, str(text))


def format_qq_markdown(title: str, body: str) -> str:
    """Format title/body as QQ native Markdown (msg_type: 2).

    Single newlines in the plain metadata header become hard breaks so QQ does
    not collapse them onto one line; Markdown blocks are left untouched.
    """
    title_text = str(title or "").strip()
    body_text = str(body or "")
    if not body_text:
        return f"### {title_text}" if title_text else ""
    sep = body_text.find("\n\n")
    head = body_text if sep < 0 else body_text[:sep]
    rest = "" if sep < 0 else body_text[sep + 2 :]
    head_is_plain = not MARKDOWN_BLOCK_RE.search(head)
    md_head = head.replace("\n", "  \n") if head_is_plain else head
    parts: list[str] = []
    if title_text:
        parts.append(f"### {title_text}")
    if md_head:
        parts.append(md_head)
    if rest:
        parts.append(rest)
    return "\n\n".join(parts)


# ---------------------------------------------------------------------------
# HTTP helpers
# ---------------------------------------------------------------------------


def _read_body(resp: object) -> str:
    raw = resp.read()  # type: ignore[attr-defined]
    if isinstance(raw, bytes):
        return raw.decode("utf-8", "replace")
    if raw is None:
        return ""
    return str(raw)


def _content_type(headers: object) -> str:
    if not headers:
        return ""
    try:
        value = headers.get("Content-Type") or headers.get("content-type") or ""  # type: ignore[attr-defined]
    except Exception:
        value = ""
    return str(value)


def _http_request(
    req: urllib.request.Request,
    *,
    opener: object | None = None,
    timeout: int = QQ_TIMEOUT,
) -> dict:
    op = opener if opener is not None else _direct_opener()
    try:
        resp = op.open(req, timeout=timeout)  # type: ignore[attr-defined]
    except urllib.error.HTTPError as exc:
        try:
            try:
                err_body = _read_body(exc)
            except Exception:
                err_body = ""
            return {
                "status": int(getattr(exc, "code", 0) or 0),
                "body": err_body,
                "content_type": _content_type(getattr(exc, "headers", None)),
                "error": None,
            }
        finally:
            try:
                exc.close()
            except Exception:
                pass
    except Exception as exc:
        return {"status": None, "body": "", "content_type": "", "error": str(exc)[:200]}
    try:
        status = getattr(resp, "status", None)
        if status is None:
            getcode = getattr(resp, "getcode", None)
            status = getcode() if callable(getcode) else 0
        try:
            body_text = _read_body(resp)
        except Exception as exc:
            return {"status": None, "body": "", "content_type": "", "error": f"response read failed: {exc}"[:200]}
        return {
            "status": int(status or 0),
            "body": body_text,
            "content_type": _content_type(getattr(resp, "headers", None)),
            "error": None,
        }
    finally:
        close = getattr(resp, "close", None)
        if callable(close):
            try:
                close()
            except Exception:
                pass


def _post_json_raw(
    url: str,
    payload: dict,
    *,
    headers: dict[str, str] | None = None,
    opener: object | None = None,
    timeout: int = QQ_TIMEOUT,
) -> dict:
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req_headers = {"Content-Type": "application/json", "Accept": "application/json"}
    if headers:
        req_headers.update(headers)
    req = urllib.request.Request(url, data=data, headers=req_headers, method="POST")
    res = _http_request(req, opener=opener, timeout=timeout)
    status = res.get("status")
    if status is None:
        return {
            "status": None,
            "parsed": False,
            "data": None,
            "raw": "",
            "error": res.get("error") or "request failed",
        }
    raw = res.get("body") or ""
    if raw.strip() == "":
        return {"status": status, "parsed": True, "data": None, "raw": raw, "error": None}
    try:
        data_obj = json.loads(raw)
        return {"status": status, "parsed": True, "data": data_obj, "raw": raw, "error": None}
    except (json.JSONDecodeError, ValueError):
        return {"status": status, "parsed": False, "data": None, "raw": raw, "error": None}


def _code_to_int(code: object) -> int | None:
    if code is None or isinstance(code, bool):
        return None
    if isinstance(code, (int, float)):
        try:
            number = float(code)
            return int(number) if number.is_integer() else None
        except (OverflowError, ValueError):
            return None
    text = str(code).strip()
    if not text:
        return None
    try:
        return int(text)
    except ValueError:
        try:
            number = float(text)
            return int(number) if number.is_integer() else None
        except (OverflowError, ValueError):
            return None


# ---------------------------------------------------------------------------
# Access token cache (thread-safe, single-flight refresh)
# ---------------------------------------------------------------------------


def reset_qq_cache() -> None:
    global _qq_gen, _qq_reset_epoch
    with _qq_lock:
        _qq_tokens.clear()
        _qq_inflight.clear()
        _qq_gen += 1
        _qq_reset_epoch += 1


reset_token_cache = reset_qq_cache


def qq_access_token(cfg: dict, failed_token: str | None = None, *, opener: object | None = None) -> dict:
    resolved = resolve_config(cfg)
    app_id = resolved["app_id"]
    app_secret = resolved["app_secret"]
    if not app_id or not app_secret:
        return {"ok": False, "error": "QQ Bot 未配置 app_id 或 app_secret"}
    raw_token_url = str(_pick(cfg, "token_url", "tokenUrl", default="") or "").strip()
    token_url, url_error = _resolve_token_url(raw_token_url)
    if url_error:
        return {"ok": False, "error": url_error}

    secret_hash = hashlib.sha256(app_secret.encode("utf-8")).hexdigest()[:16]
    cache_key = f"{token_url}|{app_id}|{secret_hash}"
    now = time.time()

    global _qq_gen
    wait_entry: _InFlightToken | None = None
    entry: _InFlightToken | None = None
    with _qq_lock:
        cached = _qq_tokens.get(cache_key)
        if failed_token:
            if cached and cached[0] != failed_token and now < cached[2]:
                return {"ok": True, "token": cached[0]}
            _qq_tokens.pop(cache_key, None)
        else:
            if cached and now < cached[2]:
                return {"ok": True, "token": cached[0]}
            if cached:
                _qq_tokens.pop(cache_key, None)

        existing = _qq_inflight.get(cache_key)
        if existing is not None and (not failed_token or existing.refresh):
            wait_entry = existing
        else:
            _qq_gen += 1
            gen = _qq_gen
            reset_epoch = _qq_reset_epoch
            entry = _InFlightToken(refresh=bool(failed_token), gen=gen)
            _qq_inflight[cache_key] = entry

    if wait_entry is not None:
        wait_entry.event.wait()
        return dict(wait_entry.result) if isinstance(wait_entry.result, dict) else {
            "ok": False,
            "error": "failed to get QQ access_token",
        }

    assert entry is not None
    result: dict = {"ok": False, "error": "failed to get QQ access_token"}
    try:
        res = _post_json_raw(
            token_url,
            {"appId": app_id, "clientSecret": app_secret},
            opener=opener,
        )
        status = res.get("status")
        if status is None:
            result = {"ok": False, "error": res.get("error") or "failed to get QQ access_token"}
            return dict(result)
        if not res.get("parsed"):
            result = {"ok": False, "status": status, "error": "invalid json response"}
            return dict(result)
        data = res.get("data")
        if not isinstance(data, dict):
            data = {}
        raw_token = data.get("access_token")
        token = raw_token.strip() if isinstance(raw_token, str) else ""
        if not (200 <= status < 300) or not token:
            message = None
            for key in ("message", "msg"):
                value = data.get(key)
                if value not in (None, ""):
                    message = str(value)
                    break
            if not message:
                message = "failed to get QQ access_token" if 200 <= status < 300 else f"HTTP {status}"
            result = {"ok": False, "status": status, "error": message[:200]}
            return dict(result)

        raw_ttl = data.get("expires_in")
        try:
            if raw_ttl is None or raw_ttl == "":
                ttl = 7200
            else:
                ttl = int(float(raw_ttl)) or 7200
        except (TypeError, ValueError):
            ttl = 7200
        ttl = max(10, ttl)
        expires_at = time.time() + ttl
        refresh_at = expires_at - min(60.0, ttl / 2.0)

        with _qq_lock:
            if _qq_reset_epoch == reset_epoch:
                prev = _qq_tokens.get(cache_key)
                if prev is None or prev[3] <= gen:
                    _qq_tokens.pop(cache_key, None)
                    _qq_tokens[cache_key] = (token, expires_at, refresh_at, gen)
                if len(_qq_tokens) > 50:
                    t_now = time.time()
                    for key in [k for k, v in _qq_tokens.items() if v[1] <= t_now]:
                        _qq_tokens.pop(key, None)
                    while len(_qq_tokens) > 50:
                        oldest = next(iter(_qq_tokens))
                        _qq_tokens.pop(oldest, None)
        result = {"ok": True, "token": token}
        return dict(result)
    finally:
        entry.result = result
        with _qq_lock:
            if _qq_inflight.get(cache_key) is entry:
                _qq_inflight.pop(cache_key, None)
        entry.event.set()


get_qq_access_token = qq_access_token


# ---------------------------------------------------------------------------
# Send message
# ---------------------------------------------------------------------------


def _qq_post_message(
    url: str,
    payload: dict,
    *,
    headers: dict[str, str] | None = None,
    opener: object | None = None,
) -> dict:
    res = _post_json_raw(url, payload, headers=headers, opener=opener)
    status = res.get("status")
    if status is None:
        return {"ok": False, "status": None, "error": res.get("error") or "request failed"}
    raw = res.get("raw") or ""
    is_ok_status = 200 <= status < 300
    if not res.get("parsed"):
        if is_ok_status:
            return {"ok": False, "status": status, "error": "invalid json response"}
        return {"ok": False, "status": status, "error": (raw or f"HTTP {status}")[:200]}
    data = res.get("data")
    code = None
    if isinstance(data, dict):
        for key in ("code", "errcode", "err_code", "StatusCode"):
            if key in data and data[key] is not None and data[key] != "":
                code = data[key]
                break
    if code is None:
        code_ok = True
    else:
        num_code = _code_to_int(code)
        code_ok = num_code in (0, 200)
    ok_body = not (isinstance(data, dict) and data.get("ok") is False) and code_ok
    if is_ok_status and ok_body:
        return {"ok": True, "status": status}
    message = None
    if isinstance(data, dict):
        for key in ("msg", "errmsg", "description", "errorDescription", "message"):
            value = data.get(key)
            if value is not None and str(value).strip() != "":
                message = str(value)
                break
    if message:
        error = message
    elif is_ok_status:
        error = f"code {code}" if code is not None and str(code) != "" else "request rejected"
    else:
        error = f"HTTP {status}"
    return {"ok": False, "status": status, "code": code, "error": error[:200]}


def _can_fallback_from_markdown(res: dict) -> bool:
    if res.get("auth_error"):
        return False
    status = res.get("status")
    if not isinstance(status, int):
        return False
    if status == 429 or status >= 500:
        return False
    code = _code_to_int(res.get("code"))
    if code is not None and code in QQ_MARKDOWN_FALLBACK_CODES:
        return True
    if status in (400, 403):
        error = str(res.get("error") or "")
        if re.search(r"markdown|msg_type|not allowed|no permission|无权限|不支持", error, re.IGNORECASE):
            return True
    return False


def _clean_result(res: dict) -> dict:
    out: dict = {"ok": bool(res.get("ok"))}
    if res.get("status") is not None:
        out["status"] = res.get("status")
    num_code = _code_to_int(res.get("code"))
    if num_code is not None:
        out["code"] = num_code
    if res.get("error"):
        out["error"] = str(res.get("error"))[:200]
    return out


def send_qq_bot(
    cfg: dict,
    title: str | dict = "",
    body: str = "",
    *,
    opener: object | None = None,
) -> dict:
    """Send a QQ Official Bot message.

    Usage:
        send_qq_bot(cfg, "Title", "Body")
        send_qq_bot(cfg, {"title": "Title", "body": "Body"})
    """
    if isinstance(title, dict) and not body:
        message = title
        title = str(message.get("title", "") or "")
        body = str(message.get("body", "") or "")
    title = str(title or "")
    body = str(body or "")
    if not isinstance(cfg, dict):
        return {"ok": False, "error": "channel not configured"}

    resolved = resolve_config(cfg)
    app_id = resolved["app_id"]
    app_secret = resolved["app_secret"]
    scene = resolved["scene"]
    target = resolved["target"]
    if not app_id or not app_secret or not target or scene not in QQ_SCENES:
        return {"ok": False, "error": "channel not configured"}

    raw_token_url = str(_pick(cfg, "token_url", "tokenUrl", default="") or "").strip()
    if raw_token_url:
        _, token_error = _resolve_token_url(raw_token_url)
        if token_error:
            return {"ok": False, "error": token_error}
    base, base_error = _resolve_api_base(cfg)
    if base_error:
        return {"ok": False, "error": base_error}

    markdown = _truthy(_pick(cfg, "markdown", default=True), True)
    sanitize_urls = _truthy(_pick(cfg, "sanitize_urls", "sanitizeUrls", default=True), True)
    is_wakeup = _truthy(_pick(cfg, "is_wakeup", "isWakeup", default=False), False)
    encoded_target = urllib.parse.quote(target, safe="")
    if scene == "group":
        path = f"/v2/groups/{encoded_target}/messages"
    elif scene == "channel":
        path = f"/channels/{encoded_target}/messages"
    elif scene == "dms":
        path = f"/dms/{encoded_target}/messages"
    else:
        path = f"/v2/users/{encoded_target}/messages"

    is_v2 = scene in ("c2c", "group")
    raw_text = f"{title}\n{body}" if (title and body) else (title or body)
    plain_text = sanitize_qq_urls(raw_text) if (is_v2 and sanitize_urls) else raw_text
    use_markdown = is_v2 and markdown
    wakeup = {"is_wakeup": True} if (scene == "c2c" and is_wakeup) else {}

    def post_with_auth(payload: dict) -> dict:
        failed_token: str | None = None
        for attempt in range(2):
            auth = qq_access_token(cfg, failed_token, opener=opener)
            if not auth.get("ok"):
                return {
                    "ok": False,
                    "status": auth.get("status"),
                    "error": auth.get("error"),
                    "auth_error": True,
                }
            token = str(auth["token"])
            res = _qq_post_message(
                base + path,
                payload,
                headers={"Authorization": f"QQBot {token}"},
                opener=opener,
            )
            if res.get("ok"):
                return {"ok": True, "status": res.get("status")}
            code = _code_to_int(res.get("code"))
            auth_failed = res.get("status") == 401 or (code is not None and code in QQ_AUTH_CODES)
            if not auth_failed or attempt > 0:
                out = dict(res)
                out["auth_error"] = bool(auth_failed)
                return out
            failed_token = token
        return {"ok": False, "error": "QQ Bot send failed", "auth_error": False}

    if use_markdown:
        md_payload = {"msg_type": 2, "markdown": {"content": format_qq_markdown(title, body)}, **wakeup}
        md_res = post_with_auth(md_payload)
        if md_res.get("ok") or not _can_fallback_from_markdown(md_res):
            return _clean_result(md_res)
        plain_res = post_with_auth({"msg_type": 0, "content": plain_text, **wakeup})
        if not plain_res.get("ok"):
            md_error = md_res.get("error") or md_res.get("status")
            plain_error = plain_res.get("error") or plain_res.get("status")
            out: dict = {
                "ok": False,
                "status": plain_res.get("status"),
                "error": f"markdown: {md_error}; plain: {plain_error}"[:200],
            }
            plain_code = _code_to_int(plain_res.get("code"))
            md_code = _code_to_int(md_res.get("code"))
            if plain_code is not None:
                out["code"] = plain_code
            elif md_code is not None:
                out["code"] = md_code
            return out
        return {"ok": True, "status": plain_res.get("status")}

    payload = {"msg_type": 0, "content": plain_text, **wakeup} if is_v2 else {"content": raw_text, **wakeup}
    return _clean_result(post_with_auth(payload))


send = send_qq_bot


# ---------------------------------------------------------------------------
# One-click QR bind protocol (q.qq.com)
# ---------------------------------------------------------------------------

BIND_NONE = 0
BIND_PENDING = 1
BIND_COMPLETED = 2
BIND_EXPIRED = 3


def has_crypto() -> bool:
    try:
        from cryptography.hazmat.primitives.ciphers.aead import AESGCM  # noqa: F401

        return True
    except Exception:
        return False


def generate_bind_key() -> str:
    return base64.b64encode(os.urandom(32)).decode("ascii")


def decrypt_secret(encrypted_b64: str, key_b64: str) -> str:
    try:
        from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    except ImportError as exc:
        raise RuntimeError(
            "缺少 cryptography 依赖，无法解密 QQ 绑定结果；请执行: pip install cryptography"
        ) from exc
    try:
        key = base64.b64decode(key_b64)
        raw = base64.b64decode(encrypted_b64)
    except Exception as exc:
        raise ValueError("invalid base64 data") from exc
    if len(raw) <= 28:
        raise ValueError("encrypted secret too short")
    iv = raw[:12]
    ciphertext_and_tag = raw[12:]
    try:
        plaintext = AESGCM(key).decrypt(iv, ciphertext_and_tag, None)
    except Exception as exc:
        raise ValueError("failed to decrypt secret") from exc
    try:
        return plaintext.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise ValueError("decrypted secret is not valid utf-8") from exc


def build_connect_url(task_id: str, source: str = "", host: str = "q.qq.com") -> str:
    safe_host = _resolve_bind_host(host)
    task = urllib.parse.quote(str(task_id), safe="")
    src = urllib.parse.quote(str(source), safe="")
    return f"https://{safe_host}/qqbot/openclaw/connect.html?task_id={task}&source={src}&_wv=2"


def _post_json(url: str, payload: dict, *, timeout: int = QQ_TIMEOUT, opener: object | None = None) -> dict:
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=data,
        headers={"Content-Type": "application/json", "Accept": "application/json"},
        method="POST",
    )
    op = opener if opener is not None else _direct_opener()
    try:
        resp = op.open(req, timeout=timeout)  # type: ignore[attr-defined]
    except urllib.error.HTTPError as exc:
        raise RuntimeError(f"HTTP {exc.code} from {url}") from exc
    except Exception as exc:
        raise RuntimeError(f"request failed: {exc}") from exc
    try:
        status = getattr(resp, "status", None)
        if status is None:
            getcode = getattr(resp, "getcode", None)
            status = getcode() if callable(getcode) else 200
        raw = resp.read()
    finally:
        close = getattr(resp, "close", None)
        if callable(close):
            try:
                close()
            except Exception:
                pass
    if isinstance(raw, bytes):
        text = raw.decode("utf-8", "replace")
    else:
        text = str(raw or "")
    if not (200 <= int(status or 0) < 300):
        raise RuntimeError(f"HTTP {status} from {url}")
    if not text.strip():
        return {}
    try:
        return json.loads(text)
    except (json.JSONDecodeError, ValueError) as exc:
        raise RuntimeError("invalid json response") from exc


def _check_retcode(data: object, default_msg: str) -> dict:
    if not isinstance(data, dict):
        raise RuntimeError(default_msg)
    raw_code = data.get("retcode")
    if isinstance(raw_code, bool):
        ok_code = False
    else:
        try:
            ok_code = int(raw_code) == 0
        except (TypeError, ValueError):
            ok_code = False
    if not ok_code:
        raise RuntimeError(str(data.get("msg") or default_msg))
    payload = data.get("data")
    return payload if isinstance(payload, dict) else {}


def create_bind_task(
    host: str = "q.qq.com",
    timeout: float = QQ_TIMEOUT,
    opener: object | None = None,
) -> tuple[str, str]:
    safe_host = _resolve_bind_host(host)
    key = generate_bind_key()
    data = _post_json(
        f"https://{safe_host}/lite/create_bind_task",
        {"key": key},
        timeout=timeout,
        opener=opener,
    )
    payload = _check_retcode(data, "create_bind_task failed")
    task_id = payload.get("task_id")
    if not task_id:
        raise RuntimeError("create_bind_task failed")
    return str(task_id), key


def poll_bind_result(
    task_id: str,
    host: str = "q.qq.com",
    timeout: float = QQ_TIMEOUT,
    opener: object | None = None,
) -> dict:
    safe_host = _resolve_bind_host(host)
    data = _post_json(
        f"https://{safe_host}/lite/poll_bind_result",
        {"task_id": task_id},
        timeout=timeout,
        opener=opener,
    )
    payload = _check_retcode(data, "poll_bind_result failed")
    status_raw = payload.get("status", BIND_NONE)
    if isinstance(status_raw, bool):
        status = BIND_NONE
    else:
        try:
            status = int(status_raw)
        except (TypeError, ValueError):
            status = BIND_NONE
    return {
        "status": status,
        "bot_app_id": str(payload.get("bot_appid") or ""),
        "bot_encrypt_secret": str(payload.get("bot_encrypt_secret") or ""),
        "user_openid": str(payload.get("user_openid") or ""),
    }


def _accepts_two_args(callback) -> bool:
    try:
        sig = inspect.signature(callback)
    except (TypeError, ValueError):
        return False
    positional = 0
    for param in sig.parameters.values():
        if param.kind == inspect.Parameter.VAR_POSITIONAL:
            return True
        if param.kind in (inspect.Parameter.POSITIONAL_ONLY, inspect.Parameter.POSITIONAL_OR_KEYWORD):
            positional += 1
    return positional >= 2


def _call_on_url(callback, url: str, task_id: str) -> None:
    if callback is None:
        return
    if _accepts_two_args(callback):
        callback(url, task_id)
    else:
        callback(url)


def _call_on_error(callback, exc: Exception, count: int) -> None:
    if callback is None:
        return
    if _accepts_two_args(callback):
        callback(exc, count)
    else:
        callback(exc)


def qr_connect(
    *,
    on_url=None,
    on_expired=None,
    on_error=None,
    poll_interval: float = 2.0,
    max_poll_interval: float = 30.0,
    max_consecutive_errors: int = 10,
    max_expired_refreshes: int = 5,
    host: str = "q.qq.com",
    timeout: float = QQ_TIMEOUT,
    opener: object | None = None,
    sleep_fn=time.sleep,
    max_wait_seconds: float | None = None,
    clock_fn=time.monotonic,
) -> dict:
    """Run the QR bind flow until completed, returning {app_id, app_secret, user_openid}."""
    safe_host = _resolve_bind_host(host)
    if max_wait_seconds is not None and max_wait_seconds < 0:
        raise ValueError("max_wait_seconds must be >= 0")
    effective_wait = max_wait_seconds if (max_wait_seconds is not None and max_wait_seconds > 0) else None
    started_at = clock_fn()
    expired_count = 0
    consecutive_errors = 0

    def remaining_seconds() -> float | None:
        if effective_wait is None:
            return None
        left = effective_wait - (clock_fn() - started_at)
        if left <= 0:
            raise TimeoutError("QR bind timed out")
        return left

    def next_timeout() -> float:
        left = remaining_seconds()
        return float(timeout) if left is None else max(0.05, min(float(timeout), left))

    def sleep_bounded(delay: float) -> None:
        left = remaining_seconds()
        actual = delay if left is None else min(delay, left)
        if actual <= 0:
            raise TimeoutError("QR bind timed out")
        sleep_fn(actual)
        remaining_seconds()

    while True:
        task_id, key = create_bind_task(host=safe_host, timeout=next_timeout(), opener=opener)
        url = build_connect_url(task_id, "", safe_host)
        _call_on_url(on_url, url, task_id)
        while True:
            try:
                res = poll_bind_result(task_id, host=safe_host, timeout=next_timeout(), opener=opener)
                consecutive_errors = 0
            except KeyboardInterrupt:
                raise
            except TimeoutError:
                raise
            except Exception as exc:
                if effective_wait is not None and clock_fn() - started_at >= effective_wait:
                    raise TimeoutError("QR bind timed out") from exc
                consecutive_errors += 1
                _call_on_error(on_error, exc, consecutive_errors)
                if consecutive_errors >= max_consecutive_errors:
                    raise
                delay = min(poll_interval * (2 ** (consecutive_errors - 1)), max_poll_interval)
                sleep_bounded(delay)
                continue
            if res["status"] == BIND_COMPLETED:
                app_secret = decrypt_secret(res["bot_encrypt_secret"], key)
                return {
                    "app_id": res["bot_app_id"],
                    "app_secret": app_secret,
                    "user_openid": res["user_openid"],
                }
            if res["status"] == BIND_EXPIRED:
                expired_count += 1
                if expired_count > max_expired_refreshes:
                    raise RuntimeError("QR bind expired too many times")
                if on_expired is not None:
                    on_expired()
                break
            sleep_bounded(poll_interval)


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------


def _error_hint(error: str) -> str:
    text = str(error or "")
    low = text.lower()
    if "请求的资源不存在" in text or "11255" in text or "40011028" in text:
        return "提示: target（OpenID）可能不属于当前机器人，请重新扫码绑定或核对 app_id 与 target。"
    if "白名单" in text or "11253" in text or "not in whitelist" in low:
        return "提示: 请到 q.qq.com 机器人后台「开发设置 → IP 白名单」添加本机公网出口 IP。"
    if "40054005" in text:
        return "提示: 纯文本包含未白名单 URL，请保持 sanitize_urls=true。"
    if "40054008" in text or "markdown" in low:
        return "提示: 当前机器人可能无原生 Markdown 权限，可设置 markdown=false 或等待自动降级。"
    return ""


def _load_config_file(path: str) -> dict:
    with open(path, "r", encoding="utf-8") as fh:
        data = json.load(fh)
    if not isinstance(data, dict):
        raise ValueError("config file must contain a JSON object")
    return data


def _write_config_file(path: str, data: dict) -> None:
    payload = (json.dumps(data, indent=2, ensure_ascii=False) + "\n").encode("utf-8")
    abs_path = os.path.abspath(path)
    target_dir = os.path.dirname(abs_path)
    os.makedirs(target_dir, exist_ok=True)
    fd, tmp_path = tempfile.mkstemp(prefix=".qqbot.", suffix=".tmp", dir=target_dir)
    fd_owned = True
    try:
        fh = os.fdopen(fd, "wb")
        fd_owned = False
        with fh:
            fh.write(payload)
        try:
            os.chmod(tmp_path, 0o600)
        except OSError:
            pass
        os.replace(tmp_path, abs_path)
    except Exception:
        if fd_owned:
            try:
                os.close(fd)
            except OSError:
                pass
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        raise


def cmd_login(args) -> int:
    if args.timeout < 0:
        print(f"无效 --timeout: {args.timeout}（必须是非负整数）", file=sys.stderr)
        return 2
    if not has_crypto():
        print("缺少 cryptography 依赖，无法解密绑定结果；请先执行: pip install cryptography", file=sys.stderr)
        return 1

    def on_url(url: str, task_id: str) -> None:
        print("\n请用手机 QQ 扫描二维码，或直接在手机 QQ / 浏览器打开下方链接完成绑定：\n")
        print(f"  {url}\n")
        print("等待扫码确认中（按 Ctrl+C 取消）…")

    print("正在向 QQ 开放平台申请扫码绑定任务…")
    try:
        cred = qr_connect(
            on_url=on_url,
            on_expired=lambda: print("二维码已过期，正在自动刷新…"),
            host=args.host,
            max_wait_seconds=args.timeout if args.timeout > 0 else None,
        )
    except KeyboardInterrupt:
        print("\n已取消绑定。")
        return 130
    except Exception as exc:
        print(f"绑定失败: {exc}", file=sys.stderr)
        return 1

    print("\n✅ 扫码绑定成功！")
    print(f"  AppID:       {cred['app_id']}")
    print(f"  User OpenID: {cred['user_openid'] or '(未返回，需手动填写 target)'}")
    if args.show_secret:
        print(f"  AppSecret:   {cred['app_secret']}")
    else:
        print("  AppSecret:   ***REDACTED***（加 --show-secret 查看）")

    channel = {
        "app_id": cred["app_id"],
        "app_secret": cred["app_secret"],
        "scene": "c2c",
        "target": cred["user_openid"],
        "markdown": True,
        "sanitize_urls": True,
    }

    if args.test and cred["user_openid"]:
        print("\n正在发送测试消息到你的 QQ…")
        res = send_qq_bot(
            channel,
            "✅ QQ 官方机器人已连接",
            "扫码绑定成功，这是一条测试消息。",
        )
        if res.get("ok"):
            print("✅ 测试消息发送成功！请检查手机 QQ。")
        else:
            print(f"⚠️ 测试消息发送失败 (status={res.get('status', '?')}): {res.get('error') or '未知错误'}")
            hint = _error_hint(str(res.get("error") or ""))
            if hint:
                print(f"   {hint}")

    if args.no_save:
        print("\n配置 JSON（--no-save 未写入文件）：")
        printable = dict(channel)
        if not args.show_secret:
            printable["app_secret"] = "***REDACTED***"
        print(json.dumps(printable, indent=2, ensure_ascii=False))
        return 0

    out_path = args.out or "qqbot.json"
    merged: dict = {}
    if os.path.exists(out_path):
        try:
            existing = _load_config_file(out_path)
            merged.update(existing)
        except Exception as exc:
            print(f"错误: 已有配置文件 {out_path} 无法解析（{exc}），拒绝覆盖。", file=sys.stderr)
            return 1
    merged.update(channel)
    try:
        _write_config_file(out_path, merged)
        print(f"\n✅ 配置已保存到 {out_path}（权限 0600）")
    except Exception as exc:
        print(f"⚠️ 保存配置失败: {exc}", file=sys.stderr)
        return 1
    return 0


def cmd_send(args, *, test: bool = False) -> int:
    try:
        channel = _load_config_file(args.config)
    except Exception as exc:
        print(f"读取配置失败: {exc}", file=sys.stderr)
        return 1
    title = getattr(args, "title", None)
    body = getattr(args, "body", None)
    if title is None:
        title = "✅ QQ 官方机器人测试" if test else "通知"
    if body is None:
        body = "这是一条测试消息。" if test else ""
    res = send_qq_bot(channel, title, body)
    if args.json:
        print(json.dumps(res, ensure_ascii=False))
    elif res.get("ok"):
        print(f"✅ 发送成功 (status={res.get('status', '?')})")
    else:
        print(f"❌ 发送失败 (status={res.get('status', '?')}): {res.get('error') or '未知错误'}")
        hint = _error_hint(str(res.get("error") or ""))
        if hint:
            print(f"   {hint}")
    return 0 if res.get("ok") else 1


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="qqbot_push",
        description="QQ 官方机器人推送与扫码绑定工具（零必选依赖）",
    )
    parser.add_argument("--version", action="version", version=f"qqbot_push {__version__}")
    sub = parser.add_subparsers(dest="command", required=True)

    p_login = sub.add_parser("login", help="扫码绑定 QQ 官方机器人并保存 c2c 配置")
    p_login.add_argument("--out", default="qqbot.json", help="配置输出路径（默认 qqbot.json）")
    p_login.add_argument("--host", default="q.qq.com", help="绑定接口域名（默认 q.qq.com，仅允许官方域名）")
    p_login.add_argument("--timeout", type=int, default=300, help="最长等待秒数，0 表示不限制（默认 300）")
    p_login.add_argument("--no-test", dest="test", action="store_false", help="绑定后不发送测试消息")
    p_login.add_argument("--no-save", action="store_true", help="只打印配置，不写入文件")
    p_login.add_argument("--show-secret", action="store_true", help="打印完整 AppSecret（默认脱敏）")
    p_login.set_defaults(func=cmd_login)

    p_send = sub.add_parser("send", help="从配置文件读取并发送一条消息")
    p_send.add_argument("--config", required=True, help="配置文件路径（JSON）")
    p_send.add_argument("--title", default=None, help="消息标题")
    p_send.add_argument("--body", default=None, help="消息正文")
    p_send.add_argument("--json", action="store_true", help="以 JSON 输出结果")
    p_send.set_defaults(func=cmd_send)

    p_test = sub.add_parser("test", help="发送测试推送")
    p_test.add_argument("--config", required=True, help="配置文件路径（JSON）")
    p_test.add_argument("--json", action="store_true", help="以 JSON 输出结果")
    p_test.set_defaults(func=lambda args: cmd_send(args, test=True))

    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        return int(args.func(args))
    except KeyboardInterrupt:
        print()
        return 130
    except Exception as exc:
        print(f"错误: {exc}", file=sys.stderr)
        return 1


__all__ = [
    "QQ_TOKEN_URL",
    "QQ_TOKEN_HOSTS",
    "QQ_API_HOSTS",
    "QQ_BIND_HOSTS",
    "QQ_API_BASE",
    "QQ_SANDBOX_BASE",
    "QQ_AUTH_CODES",
    "QQ_MARKDOWN_FALLBACK_CODES",
    "QQ_SCENES",
    "QQ_TIMEOUT",
    "BIND_NONE",
    "BIND_PENDING",
    "BIND_COMPLETED",
    "BIND_EXPIRED",
    "is_valid_https_url",
    "resolve_config",
    "sanitize_qq_urls",
    "format_qq_markdown",
    "reset_qq_cache",
    "reset_token_cache",
    "qq_access_token",
    "get_qq_access_token",
    "send_qq_bot",
    "send",
    "has_crypto",
    "generate_bind_key",
    "decrypt_secret",
    "build_connect_url",
    "create_bind_task",
    "poll_bind_result",
    "qr_connect",
    "main",
]


if __name__ == "__main__":
    sys.exit(main())
