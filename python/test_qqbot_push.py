import base64
import builtins
import io
import json
import os
import sys
import tempfile
import threading
import unittest
from contextlib import redirect_stdout
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import qqbot_push  # noqa: E402


class FakeResponse:
    def __init__(self, body="", status=200, headers=None):
        if isinstance(body, bytes):
            self._body = body
        else:
            self._body = str(body).encode("utf-8")
        self.status = status
        self.headers = headers if headers is not None else {"Content-Type": "application/json"}
        self.closed = False

    def read(self):
        return self._body

    def close(self):
        self.closed = True

    def getcode(self):
        return self.status


class FakeOpener:
    def __init__(self, responses=None):
        self.responses = list(responses or [])
        self.requests = []

    def open(self, req, timeout=None):
        self.requests.append(req)
        if not self.responses:
            raise AssertionError(f"unexpected request: {req.full_url}")
        item = self.responses.pop(0)
        if isinstance(item, Exception):
            raise item
        if callable(item):
            item = item(req)
        return item


def request_json(req):
    return json.loads(req.data.decode("utf-8"))


def request_headers(req):
    return {str(k).lower(): str(v) for k, v in req.headers.items()}


def token_response(token="tok1", expires_in=7200):
    return FakeResponse(json.dumps({"access_token": token, "expires_in": expires_in}), status=200)


class QQPushTests(unittest.TestCase):
    def setUp(self):
        qqbot_push.reset_qq_cache()

    def tearDown(self):
        qqbot_push.reset_qq_cache()

    def qq_cfg(self, **overrides):
        cfg = {
            "app_id": "app1",
            "app_secret": "secret1",
            "scene": "c2c",
            "target": "user1",
            "sandbox": False,
            "markdown": False,
            "sanitize_urls": True,
            "token_url": "",
            "server": "",
        }
        cfg.update(overrides)
        return cfg

    def test_is_valid_https_url(self):
        for url in ("https://example.com", "https://api.bot.qq.com/path?x=1", "HTTPS://EXAMPLE.COM/x"):
            self.assertTrue(qqbot_push.is_valid_https_url(url), url)
        for url in (
            "",
            "   ",
            "http://example.com",
            "ftp://example.com",
            "https://",
            "https:///path",
            "https://user:pass@example.com/path",
            "https://exa mple.com/x",
            "https://example.com:99999/x",
            "not a url",
        ):
            self.assertFalse(qqbot_push.is_valid_https_url(url), url)

    def test_resolve_config_aliases(self):
        self.assertEqual(
            qqbot_push.resolve_config({"appId": "1", "clientSecret": "s", "groupOpenid": "G"}),
            {"app_id": "1", "app_secret": "s", "scene": "group", "target": "G"},
        )
        self.assertEqual(
            qqbot_push.resolve_config({"app_id": "1", "app_secret": "s", "channel_id": "C"}),
            {"app_id": "1", "app_secret": "s", "scene": "channel", "target": "C"},
        )
        self.assertEqual(
            qqbot_push.resolve_config({"appId": "1", "appSecret": "s", "guildId": "GD"}),
            {"app_id": "1", "app_secret": "s", "scene": "dms", "target": "GD"},
        )
        self.assertEqual(
            qqbot_push.resolve_config({"appId": "1", "appSecret": "s", "openid": "U"}),
            {"app_id": "1", "app_secret": "s", "scene": "c2c", "target": "U"},
        )

    def test_sanitize_qq_urls(self):
        text = "看 https://example.com/a?b=1 和 www.test.org/x 结束"
        out = qqbot_push.sanitize_qq_urls(text)
        self.assertNotIn("https://example.com", out)
        self.assertNotIn("www.test.org", out)
        self.assertIn("https:\u200b//example.\u200bcom/a?b=1", out)
        self.assertIn("www.\u200btest.\u200borg/x", out)
        self.assertTrue(out.startswith("看 "))
        self.assertTrue(out.endswith(" 结束"))
        self.assertEqual(qqbot_push.sanitize_qq_urls("无链接"), "无链接")

    def test_format_qq_markdown(self):
        self.assertEqual(qqbot_push.format_qq_markdown("Title", "Body"), "### Title\n\nBody")
        self.assertEqual(qqbot_push.format_qq_markdown("  Title  ", ""), "### Title")
        self.assertEqual(qqbot_push.format_qq_markdown("", "Body"), "Body")
        self.assertEqual(qqbot_push.format_qq_markdown("", ""), "")
        self.assertEqual(qqbot_push.format_qq_markdown(None, None), "")
        body = "用时 1 分钟\n模型: sonnet\n\n**完成**\n```js\nconsole.log(1)\n```"
        self.assertEqual(
            qqbot_push.format_qq_markdown("✅ 完成", body),
            "### ✅ 完成\n\n用时 1 分钟  \n模型: sonnet\n\n**完成**\n```js\nconsole.log(1)\n```",
        )

    def test_qq_bot_rejects_invalid_token_url_and_server(self):
        opener = FakeOpener()
        cases = [
            ({"token_url": "http://api.bot.qq.com/app/getAppAccessToken"}, "invalid HTTPS URL"),
            ({"token_url": "https://evil.example/tok"}, "invalid token_url host"),
            ({"server": "http://api.bot.qq.com"}, "invalid HTTPS URL"),
            ({"server": "ftp://api.bot.qq.com"}, "invalid HTTPS URL"),
            ({"server": "https://evil.example"}, "invalid server host"),
        ]
        for overrides, expected in cases:
            with self.subTest(overrides=overrides):
                res = qqbot_push.send_qq_bot(self.qq_cfg(**overrides), "T", "B", opener=opener)
                self.assertFalse(res["ok"])
                self.assertEqual(res["error"], expected)
        self.assertEqual(opener.requests, [])

        direct = qqbot_push.qq_access_token(
            {"app_id": "app1", "app_secret": "secret1", "token_url": "https://evil.example/tok"},
            opener=opener,
        )
        self.assertFalse(direct["ok"])
        self.assertEqual(direct["error"], "invalid token_url host")
        self.assertEqual(opener.requests, [])

        custom_opener = FakeOpener([token_response("tok"), FakeResponse('{"code": 0}', status=200)])
        allowed = qqbot_push.send_qq_bot(
            self.qq_cfg(server="https://proxy.example.com", allow_custom_server=True),
            "T",
            "B",
            opener=custom_opener,
        )
        self.assertTrue(allowed["ok"], allowed)
        self.assertEqual(custom_opener.requests[1].full_url, "https://proxy.example.com/v2/users/user1/messages")

    def test_qq_access_token_single_flight_concurrent_fetch(self):
        started = threading.Event()
        release = threading.Event()
        token_calls = 0
        lock = threading.Lock()

        class BlockingOpener:
            def open(self, req, timeout=None):
                nonlocal token_calls
                with lock:
                    token_calls += 1
                started.set()
                release.wait(timeout=2.0)
                return token_response("shared-tok", 7200)

        cfg = {"app_id": "app1", "app_secret": "secret1"}
        opener = BlockingOpener()
        results: list[dict] = []
        errors: list[Exception] = []

        def worker():
            try:
                results.append(qqbot_push.qq_access_token(cfg, opener=opener))
            except Exception as exc:
                errors.append(exc)

        threads = [threading.Thread(target=worker) for _ in range(5)]
        for t in threads:
            t.start()
        self.assertTrue(started.wait(timeout=2.0))
        release.set()
        for t in threads:
            t.join(timeout=2.0)

        self.assertEqual(errors, [])
        self.assertEqual(token_calls, 1)
        self.assertEqual(len(results), 5)
        for item in results:
            self.assertEqual(item, {"ok": True, "token": "shared-tok"})

    def test_qq_access_token_fetches_and_caches(self):
        cfg = {"app_id": "app1", "app_secret": "secret1"}
        opener = FakeOpener([token_response("tokA", 7200)])
        first = qqbot_push.qq_access_token(cfg, opener=opener)
        second = qqbot_push.qq_access_token(cfg, opener=opener)
        self.assertTrue(first["ok"])
        self.assertEqual(first["token"], "tokA")
        self.assertEqual(second, {"ok": True, "token": "tokA"})
        self.assertEqual(len(opener.requests), 1)
        req = opener.requests[0]
        self.assertEqual(req.full_url, qqbot_push.QQ_TOKEN_URL)
        self.assertEqual(req.get_method(), "POST")
        self.assertEqual(request_json(req), {"appId": "app1", "clientSecret": "secret1"})

    def test_qq_access_token_short_ttl_is_still_cached(self):
        cfg = {"app_id": "app1", "app_secret": "secret1"}
        opener = FakeOpener([token_response("tokShort", 30)])
        first = qqbot_push.qq_access_token(cfg, opener=opener)
        second = qqbot_push.qq_access_token(cfg, opener=opener)
        self.assertTrue(first["ok"])
        self.assertEqual(first["token"], "tokShort")
        self.assertEqual(second, {"ok": True, "token": "tokShort"})
        self.assertEqual(len(opener.requests), 1)

    def test_qq_bot_401_refreshes_token_once(self):
        opener = FakeOpener(
            [
                token_response("oldtok"),
                FakeResponse('{"code": 401}', status=401),
                token_response("newtok"),
                FakeResponse('{"code": 0}', status=200),
            ]
        )
        res = qqbot_push.send_qq_bot(self.qq_cfg(), "Title", "Body", opener=opener)
        self.assertTrue(res["ok"])
        self.assertEqual(len(opener.requests), 4)
        self.assertEqual(opener.requests[0].full_url, qqbot_push.QQ_TOKEN_URL)
        self.assertEqual(opener.requests[2].full_url, qqbot_push.QQ_TOKEN_URL)
        self.assertEqual(request_headers(opener.requests[1])["authorization"], "QQBot oldtok")
        self.assertEqual(request_headers(opener.requests[3])["authorization"], "QQBot newtok")

    def test_qq_bot_string_auth_code_refreshes_token_once(self):
        opener = FakeOpener(
            [
                token_response("oldtok"),
                FakeResponse('{"code": "11244", "message": "invalid token"}', status=200),
                token_response("newtok"),
                FakeResponse('{"code": 0}', status=200),
            ]
        )
        res = qqbot_push.send_qq_bot(self.qq_cfg(), "Title", "Body", opener=opener)
        self.assertTrue(res["ok"])
        self.assertEqual(len(opener.requests), 4)
        self.assertEqual(request_headers(opener.requests[1])["authorization"], "QQBot oldtok")
        self.assertEqual(request_headers(opener.requests[3])["authorization"], "QQBot newtok")

    def test_qq_bot_scene_routing(self):
        expected_paths = {
            "c2c": "/v2/users/target%2F1/messages",
            "group": "/v2/groups/target%2F1/messages",
            "channel": "/channels/target%2F1/messages",
            "dms": "/dms/target%2F1/messages",
        }
        for scene, expected_path in expected_paths.items():
            with self.subTest(scene=scene):
                qqbot_push.reset_qq_cache()
                opener = FakeOpener([token_response("tok"), FakeResponse('{"code": 0}', status=200)])
                cfg = self.qq_cfg(scene=scene, target="target/1", markdown=False, sanitize_urls=False)
                res = qqbot_push.send_qq_bot(cfg, "T", "B", opener=opener)
                self.assertTrue(res["ok"], res)
                self.assertEqual(len(opener.requests), 2)
                self.assertEqual(opener.requests[1].full_url, "https://api.bot.qq.com" + expected_path)
                payload = request_json(opener.requests[1])
                if scene in ("c2c", "group"):
                    self.assertEqual(payload, {"msg_type": 0, "content": "T\nB"})
                else:
                    self.assertEqual(payload, {"content": "T\nB"})

    def test_qq_bot_sandbox_routing(self):
        opener = FakeOpener([token_response("tok"), FakeResponse('{"code": 0}', status=200)])
        res = qqbot_push.send_qq_bot(self.qq_cfg(sandbox=True, scene="c2c", target="u1"), "T", "B", opener=opener)
        self.assertTrue(res["ok"], res)
        self.assertEqual(opener.requests[1].full_url, "https://sandbox.api.sgroup.qq.com/v2/users/u1/messages")
        self.assertEqual(opener.requests[0].full_url, qqbot_push.QQ_TOKEN_URL)

    def test_qq_bot_2xx_invalid_json_fails(self):
        opener = FakeOpener(
            [token_response("tok"), FakeResponse("not-json", status=200, headers={"Content-Type": "text/plain"})]
        )
        res = qqbot_push.send_qq_bot(self.qq_cfg(), "T", "B", opener=opener)
        self.assertFalse(res["ok"])
        self.assertEqual(res["status"], 200)
        self.assertEqual(res["error"], "invalid json response")

    def test_qq_bot_2xx_business_error_without_message(self):
        opener = FakeOpener([token_response("tok"), FakeResponse('{"code": 9999}', status=200)])
        res = qqbot_push.send_qq_bot(self.qq_cfg(), "T", "B", opener=opener)
        self.assertFalse(res["ok"])
        self.assertEqual(res["status"], 200)
        self.assertEqual(res["error"], "code 9999")

    def test_qq_bot_markdown_no_fallback_on_429_or_500(self):
        for status in (429, 500):
            with self.subTest(status=status):
                qqbot_push.reset_qq_cache()
                opener = FakeOpener([token_response("tok"), FakeResponse('{"message": "busy"}', status=status)])
                res = qqbot_push.send_qq_bot(self.qq_cfg(markdown=True, sanitize_urls=True), "Title", "Body", opener=opener)
                self.assertFalse(res["ok"])
                self.assertEqual(res["status"], status)
                self.assertEqual(len(opener.requests), 2)

    def test_qq_bot_markdown_fallback_sanitizes_urls(self):
        opener = FakeOpener(
            [
                token_response("tok"),
                FakeResponse(json.dumps({"code": 40054008, "message": "markdown unsupported"}), status=400),
                FakeResponse('{"code": 0}', status=200),
            ]
        )
        cfg = self.qq_cfg(markdown=True, sanitize_urls=True, scene="c2c", target="u1")
        res = qqbot_push.send_qq_bot(cfg, "Hi", "see https://example.com/x now", opener=opener)
        self.assertTrue(res["ok"], res)
        self.assertEqual(len(opener.requests), 3)
        md_payload = request_json(opener.requests[1])
        self.assertEqual(md_payload["msg_type"], 2)
        self.assertIn("### Hi", md_payload["markdown"]["content"])
        plain_payload = request_json(opener.requests[2])
        self.assertEqual(plain_payload["msg_type"], 0)
        self.assertIn("https:\u200b//example.\u200bcom/x", plain_payload["content"])
        self.assertNotIn("https://example.com/x", plain_payload["content"])

    def test_qq_bot_markdown_fallback_failure_merges_errors(self):
        opener = FakeOpener(
            [
                token_response("tok"),
                FakeResponse(json.dumps({"code": 40054008, "message": "md rejected"}), status=400),
                FakeResponse(json.dumps({"code": 40054008, "message": "plain rejected"}), status=400),
            ]
        )
        res = qqbot_push.send_qq_bot(self.qq_cfg(markdown=True), "T", "B", opener=opener)
        self.assertFalse(res["ok"])
        self.assertEqual(res["status"], 400)
        self.assertEqual(len(opener.requests), 3)
        self.assertIn("markdown:", res["error"])
        self.assertIn("plain:", res["error"])
        self.assertIn("md rejected", res["error"])
        self.assertIn("plain rejected", res["error"])

    def test_network_error_returns_error_dict(self):
        opener = FakeOpener([RuntimeError("boom")])
        res = qqbot_push.qq_access_token({"app_id": "app1", "app_secret": "secret1"}, opener=opener)
        self.assertFalse(res["ok"])
        self.assertIn("boom", res["error"])
        res2 = qqbot_push.send_qq_bot(self.qq_cfg(), "T", "B", opener=FakeOpener([RuntimeError("boom")]))
        self.assertFalse(res2["ok"])
        self.assertIn("boom", res2["error"])

    def test_http_200_read_error_is_not_treated_as_success(self):
        class BrokenReadResp(FakeResponse):
            def read(self):
                raise TimeoutError("socket read timed out")

        opener = FakeOpener([token_response("tok"), BrokenReadResp("", status=200)])
        res = qqbot_push.send_qq_bot(self.qq_cfg(markdown=False), "T", "B", opener=opener)
        self.assertFalse(res["ok"])
        self.assertIn("response read failed", res["error"])

    def test_error_result_preserves_numeric_code(self):
        opener = FakeOpener([
            token_response("tok"),
            FakeResponse(json.dumps({"code": 11255, "message": "invalid openid"}), status=200),
        ])
        res = qqbot_push.send_qq_bot(self.qq_cfg(markdown=False), "T", "B", opener=opener)
        self.assertFalse(res["ok"])
        self.assertEqual(res["status"], 200)
        self.assertEqual(res["code"], 11255)

    def test_qq_bot_message_dict_camelcase_and_wakeup(self):
        opener = FakeOpener([token_response("tok"), FakeResponse('{"code": 0}', status=200)])
        cfg = {"appId": "app1", "appSecret": "secret1", "openid": "u1", "markdown": False, "isWakeup": True}
        res = qqbot_push.send_qq_bot(cfg, {"title": "T", "body": "B"}, opener=opener)
        self.assertTrue(res["ok"], res)
        self.assertEqual(
            request_json(opener.requests[1]),
            {"msg_type": 0, "content": "T\nB", "is_wakeup": True},
        )


class QrTests(unittest.TestCase):
    def test_build_connect_url_encodes_params_and_validates_host(self):
        url = qqbot_push.build_connect_url("task/1 &x", "src a&b", host="q.qq.com")
        self.assertEqual(
            url,
            "https://q.qq.com/qqbot/openclaw/connect.html?task_id=task%2F1%20%26x&source=src%20a%26b&_wv=2",
        )
        with self.assertRaises(ValueError):
            qqbot_push.build_connect_url("t1", host="example.com")
        with self.assertRaises(ValueError):
            qqbot_push.create_bind_task(host="evil.example")
        with self.assertRaises(ValueError):
            qqbot_push.poll_bind_result("t1", host="evil.example")
        with self.assertRaises(ValueError):
            qqbot_push.qr_connect(host="evil.example")

    @unittest.skipUnless(qqbot_push.has_crypto(), "cryptography is not installed")
    def test_decrypt_secret_aes_gcm_roundtrip(self):
        from cryptography.hazmat.primitives.ciphers.aead import AESGCM

        key = os.urandom(32)
        iv = os.urandom(12)
        plaintext = "secret-绑定-ok"
        ciphertext = AESGCM(key).encrypt(iv, plaintext.encode("utf-8"), None)
        encrypted_b64 = base64.b64encode(iv + ciphertext).decode("ascii")
        key_b64 = base64.b64encode(key).decode("ascii")
        self.assertEqual(qqbot_push.decrypt_secret(encrypted_b64, key_b64), plaintext)

    @unittest.skipUnless(qqbot_push.has_crypto(), "cryptography is not installed")
    def test_decrypt_secret_rejects_short_ciphertext(self):
        key_b64 = base64.b64encode(b"k" * 32).decode("ascii")
        short_b64 = base64.b64encode(b"x" * 28).decode("ascii")
        with self.assertRaises(ValueError) as cm:
            qqbot_push.decrypt_secret(short_b64, key_b64)
        self.assertIn("too short", str(cm.exception))

    def test_decrypt_secret_missing_cryptography_raises_clear_runtime_error(self):
        real_import = builtins.__import__

        def blocked_import(name, globals=None, locals=None, fromlist=(), level=0):
            if name == "cryptography" or name.startswith("cryptography."):
                raise ImportError("blocked cryptography")
            return real_import(name, globals, locals, fromlist, level)

        key_b64 = base64.b64encode(b"k" * 32).decode("ascii")
        encrypted_b64 = base64.b64encode(b"x" * 32).decode("ascii")
        with mock.patch("builtins.__import__", side_effect=blocked_import):
            with self.assertRaises(RuntimeError) as cm:
                qqbot_push.decrypt_secret(encrypted_b64, key_b64)
        message = str(cm.exception)
        self.assertIn("cryptography", message)
        self.assertIn("缺少", message)

    def test_qr_connect_refreshes_after_expired_then_succeeds(self):
        sleep_calls = []
        urls = []
        expired_calls = []
        with mock.patch.object(
            qqbot_push, "create_bind_task", side_effect=[("t1", "k1"), ("t2", "k2")]
        ) as m_create, mock.patch.object(
            qqbot_push,
            "poll_bind_result",
            side_effect=[
                {"status": qqbot_push.BIND_EXPIRED, "bot_app_id": "", "bot_encrypt_secret": "", "user_openid": ""},
                {
                    "status": qqbot_push.BIND_COMPLETED,
                    "bot_app_id": "app1",
                    "bot_encrypt_secret": "enc2",
                    "user_openid": "u1",
                },
            ],
        ) as m_poll, mock.patch.object(qqbot_push, "decrypt_secret", return_value="secret2") as m_decrypt:
            result = qqbot_push.qr_connect(
                on_url=urls.append,
                on_expired=lambda: expired_calls.append(1),
                sleep_fn=sleep_calls.append,
                poll_interval=1.0,
            )
        self.assertEqual(result, {"app_id": "app1", "app_secret": "secret2", "user_openid": "u1"})
        self.assertEqual(m_create.call_count, 2)
        self.assertEqual(m_poll.call_count, 2)
        self.assertEqual(expired_calls, [1])
        self.assertEqual(len(urls), 2)
        self.assertIn("task_id=t1", urls[0])
        self.assertIn("task_id=t2", urls[1])
        m_decrypt.assert_called_once_with("enc2", "k2")
        self.assertEqual(sleep_calls, [])

    def test_qr_connect_raises_after_max_consecutive_errors(self):
        errors = []
        sleeps = []
        with mock.patch.object(qqbot_push, "create_bind_task", return_value=("t1", "k1")), mock.patch.object(
            qqbot_push,
            "poll_bind_result",
            side_effect=[RuntimeError("e1"), RuntimeError("e2"), RuntimeError("e3")],
        ) as m_poll:
            with self.assertRaises(RuntimeError) as cm:
                qqbot_push.qr_connect(
                    on_error=lambda exc, count: errors.append((str(exc), count)),
                    sleep_fn=sleeps.append,
                    poll_interval=1.0,
                    max_poll_interval=10.0,
                    max_consecutive_errors=3,
                )
        self.assertEqual(str(cm.exception), "e3")
        self.assertEqual(m_poll.call_count, 3)
        self.assertEqual(errors, [("e1", 1), ("e2", 2), ("e3", 3)])
        self.assertEqual(sleeps, [1.0, 2.0])

    def test_qr_connect_raises_when_expired_too_many_times(self):
        expired_calls = []
        with mock.patch.object(qqbot_push, "create_bind_task", return_value=("t1", "k1")) as m_create, mock.patch.object(
            qqbot_push,
            "poll_bind_result",
            return_value={"status": qqbot_push.BIND_EXPIRED, "bot_app_id": "", "bot_encrypt_secret": "", "user_openid": ""},
        ) as m_poll:
            with self.assertRaises(RuntimeError) as cm:
                qqbot_push.qr_connect(
                    on_expired=lambda: expired_calls.append(1),
                    sleep_fn=lambda seconds: None,
                    max_expired_refreshes=2,
                )
        self.assertIn("expired", str(cm.exception).lower())
        self.assertEqual(m_create.call_count, 3)
        self.assertEqual(m_poll.call_count, 3)
        self.assertEqual(len(expired_calls), 2)

    def test_qr_connect_enforces_max_wait_seconds_and_clamps_sleep_and_timeout(self):
        now = [0.0]
        timeouts: list[float] = []
        sleeps: list[float] = []

        def fake_clock():
            return now[0]

        def fake_sleep(seconds):
            sleeps.append(seconds)
            now[0] += seconds

        def fake_create(**kwargs):
            timeouts.append(kwargs["timeout"])
            now[0] += 1.0
            return ("t1", "k1")

        def fake_poll(task_id, **kwargs):
            timeouts.append(kwargs["timeout"])
            now[0] += 7.5
            return {"status": qqbot_push.BIND_PENDING, "bot_app_id": "", "bot_encrypt_secret": "", "user_openid": ""}

        with mock.patch.object(qqbot_push, "create_bind_task", side_effect=fake_create), mock.patch.object(
            qqbot_push, "poll_bind_result", side_effect=fake_poll
        ):
            with self.assertRaises(TimeoutError):
                qqbot_push.qr_connect(
                    poll_interval=5.0,
                    timeout=10.0,
                    sleep_fn=fake_sleep,
                    max_wait_seconds=10.0,
                    clock_fn=fake_clock,
                )
        self.assertEqual(timeouts, [10.0, 9.0])
        self.assertEqual(sleeps, [1.5])

    def test_qr_connect_max_wait_zero_means_unlimited_and_negative_raises(self):
        with self.assertRaises(ValueError):
            qqbot_push.qr_connect(max_wait_seconds=-1)
        with mock.patch.object(qqbot_push, "create_bind_task", return_value=("t1", "k1")), mock.patch.object(
            qqbot_push,
            "poll_bind_result",
            return_value={
                "status": qqbot_push.BIND_COMPLETED,
                "bot_app_id": "app1",
                "bot_encrypt_secret": "enc1",
                "user_openid": "u1",
            },
        ), mock.patch.object(qqbot_push, "decrypt_secret", return_value="sec1"):
            res = qqbot_push.qr_connect(max_wait_seconds=0)
        self.assertEqual(res, {"app_id": "app1", "app_secret": "sec1", "user_openid": "u1"})

    def test_check_retcode_rejects_bool_false(self):
        opener = FakeOpener([FakeResponse('{"retcode": false, "data": {"task_id": "t1"}}', status=200)])
        with self.assertRaises(RuntimeError):
            qqbot_push.create_bind_task(opener=opener)


class CliTests(unittest.TestCase):
    def test_cli_login_no_save_redacts_secret_by_default(self):
        cred = {"app_id": "app1", "app_secret": "topsecret", "user_openid": "u1"}
        buf = io.StringIO()
        with mock.patch.object(qqbot_push, "has_crypto", return_value=True), mock.patch.object(
            qqbot_push, "qr_connect", return_value=cred
        ), mock.patch.object(qqbot_push, "send_qq_bot", return_value={"ok": True, "status": 200}), redirect_stdout(buf):
            rc = qqbot_push.main(["login", "--no-save", "--timeout", "10"])
        self.assertEqual(rc, 0)
        out = buf.getvalue()
        self.assertIn("app1", out)
        self.assertNotIn("topsecret", out)
        self.assertIn("***REDACTED***", out)

        buf = io.StringIO()
        with mock.patch.object(qqbot_push, "has_crypto", return_value=True), mock.patch.object(
            qqbot_push, "qr_connect", return_value=cred
        ), mock.patch.object(qqbot_push, "send_qq_bot", return_value={"ok": True, "status": 200}), redirect_stdout(buf):
            rc = qqbot_push.main(["login", "--no-save", "--show-secret", "--no-test"])
        self.assertEqual(rc, 0)
        self.assertIn("topsecret", buf.getvalue())

    def test_cli_login_saves_config_file_with_0600_and_ignores_predictable_tmp_symlink(self):
        cred = {"app_id": "app1", "app_secret": "topsecret", "user_openid": "u1"}
        with tempfile.TemporaryDirectory() as tmp:
            nested = os.path.join(tmp, "sub", "dir")
            out_path = os.path.join(nested, "qqbot.json")
            os.makedirs(nested, exist_ok=True)
            victim = os.path.join(tmp, "victim.txt")
            with open(victim, "w", encoding="utf-8") as fh:
                fh.write("untouched")
            os.symlink(victim, f"{out_path}.tmp")
            with mock.patch.object(qqbot_push, "has_crypto", return_value=True), mock.patch.object(
                qqbot_push, "qr_connect", return_value=cred
            ), mock.patch.object(qqbot_push, "send_qq_bot", return_value={"ok": True, "status": 200}), redirect_stdout(
                io.StringIO()
            ):
                rc = qqbot_push.main(["login", "--out", out_path])
            self.assertEqual(rc, 0)
            with open(out_path, "r", encoding="utf-8") as fh:
                saved = json.load(fh)
            self.assertEqual(saved["app_id"], "app1")
            self.assertEqual(saved["scene"], "c2c")
            self.assertEqual(saved["target"], "u1")
            self.assertEqual(os.stat(out_path).st_mode & 0o777, 0o600)
            with open(victim, "r", encoding="utf-8") as fh:
                self.assertEqual(fh.read(), "untouched")

    def test_cli_send_and_test_from_config(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg_path = os.path.join(tmp, "qqbot.json")
            with open(cfg_path, "w", encoding="utf-8") as fh:
                json.dump({"app_id": "app1", "app_secret": "s", "target": "u1"}, fh)
            buf = io.StringIO()
            with mock.patch.object(qqbot_push, "send_qq_bot", return_value={"ok": True, "status": 200}) as m_send, redirect_stdout(buf):
                rc = qqbot_push.main(["send", "--config", cfg_path, "--title", "T", "--body", "B", "--json"])
            self.assertEqual(rc, 0)
            self.assertEqual(json.loads(buf.getvalue()), {"ok": True, "status": 200})
            self.assertEqual(m_send.call_args[0][1], "T")
            self.assertEqual(m_send.call_args[0][2], "B")

            buf = io.StringIO()
            with mock.patch.object(qqbot_push, "send_qq_bot", return_value={"ok": False, "status": 400, "error": "11255 请求的资源不存在"}):
                with redirect_stdout(buf):
                    rc = qqbot_push.main(["test", "--config", cfg_path])
            self.assertEqual(rc, 1)
            self.assertIn("提示:", buf.getvalue())


if __name__ == "__main__":
    unittest.main()
