// Node built-in test runner: node --test (Node >= 20.3)
import { afterEach, test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { request as httpRequest } from "node:http"
import { request as httpsRequest } from "node:https"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import {
  applyContentPolicy,
  createCircuitBreaker,
  createWebhookServer,
  loadServerConfig,
  parseListen,
  parsePushBody,
} from "./qqbot-server.mjs"

const testDir = dirname(fileURLToPath(import.meta.url))
const tempDirs = []
const servers = []

function makeTempConfig(obj, filename = "server.json") {
  const dir = mkdtempSync(join(tmpdir(), "qqbot-srv-"))
  tempDirs.push(dir)
  const file = join(dir, filename)
  writeFileSync(file, JSON.stringify(obj, null, 2), "utf8")
  return file
}

async function startServer(config, deps = {}) {
  const srv = createWebhookServer(config, { logFn: () => {}, ...deps })
  await new Promise((r) => srv.listen(0, "127.0.0.1", r))
  servers.push(srv)
  const { port } = srv.address()
  return { srv, base: `http://127.0.0.1:${port}`, port }
}

afterEach(async () => {
  while (servers.length) {
    const s = servers.pop()
    await s.beginShutdown(200)
  }
  while (tempDirs.length) {
    rmSync(tempDirs.pop(), { recursive: true, force: true })
  }
})

const validQq = { app_id: "1001", app_secret: "secret", scene: "c2c", target: "U1" }
const tokDefault = "a".repeat(32)
const tokOps = "b".repeat(32)

test("loadServerConfig enforces mandatory auth and supports multi & single channel", () => {
  assert.throws(() => loadServerConfig(makeTempConfig(validQq, "qqbot.json"), {}), /missing push_token/)
  assert.throws(
    () => loadServerConfig(makeTempConfig({ channels: { default: { ...validQq } } })),
    /missing push_token/,
  )
  assert.throws(
    () => loadServerConfig(makeTempConfig({ channels: {} })),
    /at least one channel/,
  )

  const single = loadServerConfig(makeTempConfig(validQq, "qqbot.json"), { QQBOT_WEBHOOK_TOKEN: tokDefault })
  assert.equal(single.channels.size, 1)
  assert.equal(single.channels.has("default"), true)
  assert.equal(single.channels.get("default").qqCfg.push_token, undefined)

  const multi = loadServerConfig(
    makeTempConfig({
      channels: {
        default: { ...validQq, push_token: tokDefault },
        ops: { ...validQq, scene: "group", target: "G1", push_token: tokOps },
      },
    }),
  )
  assert.equal(multi.channels.size, 2)
  assert.equal(multi.channels.get("ops").qqCfg.target, "G1")
})

test("loadServerConfig rejects non-string/placeholder tokens, duplicate names, missing default, and sanitizes JSON errors", () => {
  for (const badTok of [true, 123456, { a: 1 }, ["x"]]) {
    assert.throws(
      () => loadServerConfig(makeTempConfig({ channels: { default: { ...validQq, push_token: badTok } } })),
      /must be a string/,
    )
  }
  for (const ph of ["REPLACE_WITH_OPENSSL_RAND_HEX_32", "changeme", "your_token"]) {
    assert.throws(
      () => loadServerConfig(makeTempConfig({ channels: { default: { ...validQq, push_token: ph } } })),
      /placeholder/,
    )
  }
  assert.throws(
    () =>
      loadServerConfig(
        makeTempConfig({
          channels: {
            default: { ...validQq, push_token: tokDefault },
            " default ": { ...validQq, push_token: tokOps },
          },
        }),
      ),
    /duplicate channel name/,
  )
  assert.throws(
    () =>
      loadServerConfig(
        makeTempConfig({
          default_channel: "missing",
          channels: { ops: { ...validQq, push_token: tokOps } },
        }),
      ),
    /default_channel/,
  )

  const dir = mkdtempSync(join(tmpdir(), "qqbot-badjson-"))
  tempDirs.push(dir)
  const badFile = join(dir, "bad.json")
  writeFileSync(badFile, '{"app_secret":"SUPER_SECRET_XYZ", bad', "utf8")
  try {
    loadServerConfig(badFile)
    assert.fail("should throw")
  } catch (e) {
    assert.equal(e.message, "config file contains invalid JSON")
    assert.equal(e.message.includes("SUPER_SECRET_XYZ"), false)
  }
})

test("parseListen validates host:port and IPv6", () => {
  assert.deepEqual(parseListen("127.0.0.1:7319"), { host: "127.0.0.1", port: 7319 })
  assert.deepEqual(parseListen("[::1]:9000"), { host: "::1", port: 9000 })
  assert.throws(() => parseListen("localhost"), /invalid listen/)
  assert.throws(() => parseListen("[]:7319"), /empty host/)
  assert.throws(() => parseListen("127.0.0.1:99999"), /invalid listen port/)
})

test("parsePushBody extracts generic aliases, Uptime Kuma msg, text/plain, and rejects bad payloads", () => {
  assert.deepEqual(parsePushBody('{"title":"T","body":"B"}', "application/json; charset=utf-8"), {
    ok: true,
    title: "T",
    body: "B",
  })
  assert.deepEqual(parsePushBody('{"msg":"Service DOWN","heartbeat":{"status":0}}', "application/json"), {
    ok: true,
    title: "",
    body: "Service DOWN",
  })
  assert.deepEqual(parsePushBody("  plain alert  ", "text/plain"), {
    ok: true,
    title: "",
    body: "plain alert",
  })
  assert.equal(parsePushBody('{"unknown":123}', "application/json").status, 400)
  assert.equal(parsePushBody("[]", "application/json").status, 400)
  assert.equal(parsePushBody("{bad", "application/json").status, 400)
  assert.equal(parsePushBody("a=1", "application/x-www-form-urlencoded").status, 415)
  assert.equal(parsePushBody(JSON.stringify({ body: "x".repeat(20) }), "application/json", 10).status, 400)
})

test("health returns minimal {ok:true} without channels and rejects POST", async () => {
  const cfg = loadServerConfig(makeTempConfig(validQq, "qqbot.json"), { QQBOT_WEBHOOK_TOKEN: tokDefault })
  const { base } = await startServer(cfg)
  const r1 = await fetch(`${base}/health`)
  assert.equal(r1.status, 200)
  assert.deepEqual(await r1.json(), { ok: true })
  const r2 = await fetch(`${base}/health`, { method: "POST" })
  assert.equal(r2.status, 405)
})

test("auth: uniform 401 for missing/wrong/conflicting token and unknown channel, per-channel isolation", async () => {
  const sent = []
  const cfg = loadServerConfig(
    makeTempConfig({
      channels: {
        default: { ...validQq, push_token: tokDefault },
        ops: { ...validQq, scene: "group", target: "G1", push_token: tokOps },
      },
    }),
  )
  const { base } = await startServer(cfg, {
    sendFn: async (ch, msg) => {
      sent.push({ ch, msg })
      return { ok: true, status: 200 }
    },
  })

  const post = (path, headers, body = '{"title":"Hi","body":"There"}') =>
    fetch(`${base}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body,
    })

  // Missing token
  assert.equal((await post("/push", {})).status, 401)
  // Query token ignored
  assert.equal((await post(`/push?token=${tokDefault}`, {})).status, 401)
  // Wrong token
  assert.equal((await post("/push", { authorization: "Bearer wrong" })).status, 401)
  // Unknown channel & prototype keys return identical 401
  assert.equal((await post("/push/nonexistent", { authorization: `Bearer ${tokDefault}` })).status, 401)
  assert.equal((await post("/push/__proto__", { authorization: `Bearer ${tokDefault}` })).status, 401)
  assert.equal((await post("/push/constructor", { authorization: `Bearer ${tokDefault}` })).status, 401)
  // Both Authorization and X-Push-Token rejected
  assert.equal(
    (await post("/push", { authorization: `Bearer ${tokDefault}`, "x-push-token": tokDefault })).status,
    401,
  )
  // Cross-channel token rejected
  assert.equal((await post("/push/ops", { authorization: `Bearer ${tokDefault}` })).status, 401)

  // Valid Bearer & X-Push-Token + config injection ignored
  const ok1 = await post(
    "/push",
    { authorization: `Bearer ${tokDefault}` },
    JSON.stringify({
      title: "T1",
      body: "B1",
      app_id: "EVIL",
      server: "https://evil.example",
      allow_custom_server: true,
      target: "EVIL_TARGET",
    }),
  )
  assert.equal(ok1.status, 200)
  assert.deepEqual(await ok1.json(), { ok: true })
  assert.equal(sent[0].ch.app_id, "1001")
  assert.equal(sent[0].ch.target, "U1")
  assert.equal(sent[0].ch.server, undefined)
  assert.deepEqual(sent[0].msg, { title: "T1", body: "B1" })

  const ok2 = await post("/push/ops", { "x-push-token": tokOps }, '{"msg":"kuma down"}')
  assert.equal(ok2.status, 200)
  assert.equal(sent[1].ch.target, "G1")
  assert.deepEqual(sent[1].msg, { title: "", body: "kuma down" })
})

test("upstream result mapping: 200 business error -> 502, timeout -> 504", async () => {
  let reply = { ok: false, status: 200, error: "code 11255" }
  const cfg = loadServerConfig(makeTempConfig(validQq, "qqbot.json"), { QQBOT_WEBHOOK_TOKEN: tokDefault })
  const { base } = await startServer(cfg, { sendFn: async () => reply })

  const r1 = await fetch(`${base}/push`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${tokDefault}` },
    body: '{"body":"hello"}',
  })
  assert.equal(r1.status, 502)

  reply = { ok: false, timedOut: true, error: "The operation timed out" }
  const r2 = await fetch(`${base}/push`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${tokDefault}` },
    body: '{"body":"hello"}',
  })
  assert.equal(r2.status, 504)
})

test("oversized chunked body returns 413", async () => {
  const cfg = loadServerConfig(
    makeTempConfig({ max_body_bytes: 64, channels: { default: { ...validQq, push_token: tokDefault } } }),
  )
  const { port } = await startServer(cfg, { sendFn: async () => ({ ok: true }) })

  const status = await new Promise((resolveStatus, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path: "/push",
        method: "POST",
        headers: {
          "content-type": "text/plain",
          "transfer-encoding": "chunked",
          authorization: `Bearer ${tokDefault}`,
        },
      },
      (res) => {
        res.resume()
        res.on("end", () => resolveStatus(res.statusCode))
      },
    )
    req.on("error", reject)
    req.write("a".repeat(40))
    req.write("b".repeat(40))
    req.end()
  })
  assert.equal(status, 413)
})

test("header-token requests bypass app rate limits while URL-token requests use their bucket and maxInflight still applies", async () => {
  let now = 1_000_000
  let markEntered
  const firstEntered = new Promise((r) => {
    markEntered = r
  })
  let releaseFirst
  const holdFirst = new Promise((r) => {
    releaseFirst = r
  })
  let calls = 0
  const urlTok = "c".repeat(64)
  const cfg = loadServerConfig(
    makeTempConfig({
      max_inflight: 1,
      channels: {
        default: { ...validQq, push_token: tokDefault, url_token: urlTok, url_rate_limit: { per_minute: 60, burst: 2 } },
      },
    }),
  )
  const { base } = await startServer(cfg, {
    nowFn: () => now,
    sendFn: async () => {
      calls++
      if (calls === 1) {
        markEntered()
        await holdFirst
      }
      return { ok: true }
    },
  })

  const sendHeader = () => fetch(`${base}/push`, {
    method: "POST",
    headers: { "content-type": "text/plain", authorization: `Bearer ${tokDefault}` },
    body: "hi",
  })
  const p1 = sendHeader()
  await firstEntered
  const rBusy = await sendHeader()
  assert.equal(rBusy.status, 503)
  releaseFirst()
  assert.equal((await p1).status, 200)
  // Valid header token remains unlimited by the per-channel app quota.
  for (let i = 0; i < 4; i++) assert.equal((await sendHeader()).status, 200)

  const sendUrl = () => fetch(`${base}/hook/${urlTok}`, {
    method: "POST",
    headers: { "content-type": "text/plain" },
    body: "url-only",
  })
  assert.equal((await sendUrl()).status, 200)
  assert.equal((await sendUrl()).status, 200)
  const r429 = await sendUrl()
  assert.equal(r429.status, 429)
  assert.ok(Number(r429.headers.get("retry-after")) >= 1)
  now += 1000
})

test("implicit default must exist and an explicit named default works", () => {
  const channels = { ops: { ...validQq, push_token: tokOps } }
  assert.throws(() => loadServerConfig(makeTempConfig({ channels })), /default_channel "default" is not defined/)
  const cfg = loadServerConfig(makeTempConfig({
    channels, default_channel: "ops", anonymousPush: { enabled: true, rateLimit: { perMinute: 2 } },
  }))
  assert.equal(cfg.defaultChannel, "ops")
  assert.deepEqual(cfg.anonymousPush, { enabled: true, channel: "ops", perMinute: 2, burst: 1 })
})

test("URL capability works without headers and is never written to application logs", async () => {
  const secret = "d".repeat(64)
  const logs = []
  const cfg = loadServerConfig(makeTempConfig({
    channels: { default: { ...validQq, push_token: tokDefault, url_token: secret } },
  }))
  const { base } = await startServer(cfg, {
    logFn: (line) => logs.push(line),
    sendFn: async () => ({ ok: true }),
  })
  const res = await fetch(`${base}/hook/${secret}`, {
    method: "POST",
    headers: { "content-type": "text/plain" },
    body: "URL-only push",
  })
  assert.equal(res.status, 200)
  assert.equal(logs.length, 1)
  assert.equal(logs[0].includes(secret), false)
  assert.equal(logs[0].includes("/hook/"), false)

  const conflicting = await fetch(`${base}/hook/${secret}`, {
    method: "POST",
    headers: { "content-type": "text/plain", authorization: `Bearer ${tokDefault}` },
    body: "must reject header fallback",
  })
  assert.equal(conflicting.status, 401)
})

test("anonymous push is opt-in, pinned to configured channel, and strictly rate limited", async () => {
  const sent = []
  const cfg = loadServerConfig(makeTempConfig({
    anonymous_push: { enabled: true, channel: "ops", rate_limit: { per_minute: 10, burst: 1 } },
    channels: {
      default: { ...validQq, push_token: tokDefault },
      ops: { ...validQq, scene: "group", target: "G1", push_token: tokOps },
    },
  }))
  const { base } = await startServer(cfg, {
    sendFn: async (ch, msg) => { sent.push({ ch, msg }); return { ok: true } },
  })
  const post = (path, headers = {}) => fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ title: "hello", body: "world", channel: "default", target: "EVIL" }),
  })

  const first = await post("/push")
  assert.equal(first.status, 200)
  assert.equal(sent[0].ch.target, "G1")
  assert.equal((await post("/push")).status, 429)
  assert.equal((await post("/push/ops")).status, 401)
  assert.equal((await post("/push", { authorization: "Bearer wrong" })).status, 401)
  assert.equal((await post(`/push?token=${tokDefault}`)).status, 401)
  assert.equal(sent.length, 1)

  const disabled = loadServerConfig(makeTempConfig({ channels: { default: { ...validQq, push_token: tokDefault } } }))
  const off = await startServer(disabled)
  const denied = await fetch(`${off.base}/push`, { method: "POST", headers: { "content-type": "text/plain" }, body: "no" })
  assert.equal(denied.status, 401)
})

test("url_token requires strong unique URL-safe secrets; anonymous limiter has hard ceilings", () => {
  assert.throws(() => loadServerConfig(makeTempConfig({
    channels: { default: { ...validQq, push_token: tokDefault, url_token: "short" } },
  })), /url_token must be a random/)
  assert.throws(() => loadServerConfig(makeTempConfig({
    channels: {
      default: { ...validQq, push_token: tokDefault, url_token: "c".repeat(64) },
      ops: { ...validQq, push_token: tokOps, url_token: "c".repeat(64) },
    },
  })), /url_token values must be unique/)
  assert.throws(() => loadServerConfig(makeTempConfig({
    channels: { default: { ...validQq, push_token: tokDefault, url_token: tokDefault } },
  })), /url_token must not match any push_token/)
  assert.throws(() => loadServerConfig(makeTempConfig({
    anonymous_push: { enabled: true, rate_limit: { per_minute: 11, burst: 1 } },
    channels: { default: { ...validQq, push_token: tokDefault } },
  })), /cannot exceed/)
  assert.throws(() => loadServerConfig(makeTempConfig({
    anonymous_push: { enabled: true, channel: "missing" },
    channels: { default: { ...validQq, push_token: tokDefault } },
  })), /is not defined/)
})

test("logs never leak raw upstream error, token, or message body", async () => {
  const logs = []
  const cfg = loadServerConfig(makeTempConfig(validQq, "qqbot.json"), { QQBOT_WEBHOOK_TOKEN: tokDefault })
  const { base } = await startServer(cfg, {
    logFn: (line) => logs.push(line),
    sendFn: async () => ({ ok: false, status: 400, error: "LEAKED_UPSTREAM_SECRET_123" }),
  })
  const r = await fetch(`${base}/push`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${tokDefault}` },
    body: JSON.stringify({ title: "SECRET_TITLE", body: "SECRET_BODY" }),
  })
  assert.equal(r.status, 502)
  assert.equal(logs.length, 1)
  const joined = logs.join("\n")
  assert.equal(joined.includes("LEAKED_UPSTREAM_SECRET_123"), false)
  assert.equal(joined.includes(tokDefault), false)
  assert.equal(joined.includes("SECRET_TITLE"), false)
  assert.equal(joined.includes("SECRET_BODY"), false)
  const parsed = JSON.parse(logs[0])
  assert.equal(parsed.error, "upstream_failed")
  assert.equal(parsed.upstream_status, 400)
})

test("beginShutdown aborts stuck in-flight request after drain timeout and rejects new requests", async () => {
  let markEntered
  const entered = new Promise((r) => {
    markEntered = r
  })
  let aborted = false
  const cfg = loadServerConfig(makeTempConfig(validQq, "qqbot.json"), { QQBOT_WEBHOOK_TOKEN: tokDefault })
  const { srv, base } = await startServer(cfg, {
    sendFn: async (_ch, _msg, opts) => {
      markEntered()
      await new Promise((r) => {
        opts.signal?.addEventListener("abort", () => {
          aborted = true
          r()
        })
      })
      return { ok: false, error: "aborted" }
    },
  })
  const inflightReq = fetch(`${base}/push`, {
    method: "POST",
    headers: { "content-type": "text/plain", authorization: `Bearer ${tokDefault}` },
    body: "hold",
  }).catch(() => null)
  await entered
  await srv.beginShutdown(30)
  await inflightReq
  assert.equal(aborted, true)
})

test("client disconnect aborts upstream sendFn signal", async () => {
  let markEntered
  const entered = new Promise((r) => {
    markEntered = r
  })
  let markAborted
  const abortedPromise = new Promise((r) => {
    markAborted = r
  })
  const cfg = loadServerConfig(makeTempConfig(validQq, "qqbot.json"), { QQBOT_WEBHOOK_TOKEN: tokDefault })
  const { port } = await startServer(cfg, {
    sendFn: async (_ch, _msg, opts) => {
      markEntered()
      opts.signal?.addEventListener("abort", () => markAborted(true), { once: true })
      await abortedPromise
      return { ok: false, error: "aborted" }
    },
  })
  const req = httpRequest({
    host: "127.0.0.1",
    port,
    path: "/push",
    method: "POST",
    headers: { "content-type": "text/plain", authorization: `Bearer ${tokDefault}` },
  })
  req.on("error", () => {})
  req.end("hello")
  await entered
  req.destroy()
  assert.equal(await abortedPromise, true)
})

test("CLI help explains which routes allow requests without auth headers", () => {
  for (const flag of ["-h", "--help"]) {
    const help = execFileSync(process.execPath, ["./qqbot-server.mjs", flag], { cwd: testDir, encoding: "utf8" })
    assert.match(help, /\/push requires an auth header unless anonymous_push is explicitly enabled/)
    assert.match(help, /\/push\/:channel always requires an auth header/)
    assert.match(help, /\/hook\/:url_token .*rate limited/)
  }
})

test("CLI rejects missing --config and unknown flags", () => {
  for (const args of [[], ["--unknown"], ["--config"]]) {
    let status = 0
    try {
      execFileSync(process.execPath, ["./qqbot-server.mjs", ...args], { stdio: "pipe", cwd: testDir })
    } catch (e) {
      status = e.status
    }
    assert.equal(status, 2, `args ${args.join(" ")} should exit 2`)
  }
})

test("TLS config validation rejects invalid or missing cert/key files", () => {
  assert.throws(
    () => loadServerConfig(makeTempConfig({ tls: "bad", channels: { default: { ...validQq, push_token: tokDefault } } })),
    /config\.tls must be a JSON object/,
  )
  assert.throws(
    () => loadServerConfig(makeTempConfig({ tls: { cert: "/tmp/nope" }, channels: { default: { ...validQq, push_token: tokDefault } } })),
    /requires both cert and key/,
  )
  assert.throws(
    () =>
      loadServerConfig(
        makeTempConfig({
          tls: { cert: "/tmp/nonexistent-cert.pem", key: "/tmp/nonexistent-key.pem" },
          channels: { default: { ...validQq, push_token: tokDefault } },
        }),
      ),
    /failed to read tls cert or key/,
  )
})

test("HTTPS server serves /health and /push when tls cert/key provided", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "qqbot-tls-"))
  tempDirs.push(dir)
  const cert = join(dir, "cert.pem")
  const key = join(dir, "key.pem")
  try {
    execFileSync(
      "openssl",
      [
        "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
        "-nodes", "-days", "1", "-subj", "/CN=localhost",
        "-addext", "subjectAltName=IP:127.0.0.1,DNS:localhost",
        "-keyout", key, "-out", cert,
      ],
      { stdio: "pipe" },
    )
  } catch (e) {
    if (e?.code === "ENOENT") {
      t.skip("openssl not available")
      return
    }
    throw e
  }

  const cfg = loadServerConfig(
    makeTempConfig({
      tls: { cert, key },
      channels: { default: { ...validQq, push_token: tokDefault } },
    }),
  )
  const { port } = await startServer(cfg, { sendFn: async () => ({ ok: true, status: 200 }) })

  const ca = cfg.tls.cert
  const res = await new Promise((resolveRes, rejectRes) => {
    const req = httpsRequest(
      { host: "127.0.0.1", port, path: "/health", method: "GET", ca },
      (r) => {
        let data = ""
        r.on("data", (c) => (data += c))
        r.on("end", () => resolveRes({ status: r.statusCode, body: data }))
      },
    )
    req.on("error", rejectRes)
    req.end()
  })
  assert.equal(res.status, 200)
  assert.equal(res.body, '{"ok":true}')

  const pushRes = await new Promise((resolveRes, rejectRes) => {
    const payload = JSON.stringify({ title: "TLS", body: "Hello" })
    const req = httpsRequest(
      {
        host: "127.0.0.1",
        port,
        path: "/push",
        method: "POST",
        ca,
        headers: {
          authorization: `Bearer ${tokDefault}`,
          "content-type": "application/json",
          "content-length": Buffer.byteLength(payload),
        },
      },
      (r) => {
        let data = ""
        r.on("data", (c) => (data += c))
        r.on("end", () => resolveRes({ status: r.statusCode, body: data }))
      },
    )
    req.on("error", rejectRes)
    req.end(payload)
  })
  assert.equal(pushRes.status, 200)
  assert.equal(pushRes.body, '{"ok":true}')
})

test("502 logs qq_code and response carries x-request-id", async () => {
  const logs = []
  const cfg = loadServerConfig(makeTempConfig({ channels: { default: { ...validQq, push_token: tokDefault } } }))
  const { port } = await startServer(cfg, {
    sendFn: async () => ({ ok: false, status: 200, code: 11255, error: "invalid openid" }),
    logFn: (line) => logs.push(JSON.parse(line)),
  })
  const res = await fetch(`http://127.0.0.1:${port}/push`, {
    method: "POST",
    headers: { authorization: `Bearer ${tokDefault}`, "content-type": "application/json" },
    body: JSON.stringify({ body: "hi" }),
  })
  assert.equal(res.status, 502)
  const reqId = res.headers.get("x-request-id")
  assert.ok(reqId && reqId.length >= 8)
  assert.equal(logs.length, 1)
  assert.equal(logs[0].req_id, reqId)
  assert.equal(logs[0].upstream_status, 200)
  assert.equal(logs[0].qq_code, 11255)
  assert.equal(logs[0].error, "upstream_failed")
})

test("CLI --check validates config and rejects invalid TLS PEM", () => {
  const okCfg = makeTempConfig({ channels: { default: { ...validQq, push_token: tokDefault } } })
  const out = execFileSync(process.execPath, ["./qqbot-server.mjs", "--check", "--config", okCfg], {
    encoding: "utf8",
    cwd: testDir,
  })
  assert.match(out, /config ok:/)

  const dir = mkdtempSync(join(tmpdir(), "qqbot-badpem-"))
  tempDirs.push(dir)
  const badCert = join(dir, "bad.crt")
  const badKey = join(dir, "bad.key")
  writeFileSync(badCert, "not a pem")
  writeFileSync(badKey, "not a key")
  const badCfg = makeTempConfig({
    tls: { cert: badCert, key: badKey },
    channels: { default: { ...validQq, push_token: tokDefault } },
  })
  let errOut = ""
  let status = 0
  try {
    execFileSync(process.execPath, ["./qqbot-server.mjs", "--check", "--config", badCfg], {
      stdio: "pipe",
      cwd: testDir,
    })
  } catch (e) {
    status = e.status
    errOut = String(e.stderr || "")
  }
  assert.equal(status, 1)
  assert.match(errOut, /invalid tls cert or key/)
})

test("v2 bots+tokens config validation, pass_env, and rejecting mixed tokens+channels", () => {
  const validV2 = {
    default_token: "tgq",
    bots: {
      main: { app_id: "1900000001", app_secret: "secret_1", rate_limit: { per_minute: 30, burst: 8 } },
    },
    tokens: {
      tgq: {
        push_token: tokDefault,
        content: { markdown: true, title_prefix: "[tgq] " },
        targets: [
          { type: "qq", bot: "main", scene: "c2c", target: "USER_1" },
          {
            type: "smtp",
            host: "smtp.example.com",
            port: 465,
            user: "u@example.com",
            pass_env: "TEST_SMTP_PASS",
            from: "u@example.com",
            to: "dest@example.com",
          },
        ],
      },
    },
  }
  const cfg = loadServerConfig(makeTempConfig(validV2), { TEST_SMTP_PASS: "env-secret" })
  assert.equal(cfg.schemaVersion, "v2")
  assert.equal(cfg.bots.size, 1)
  assert.equal(cfg.tokens.size, 1)
  assert.equal(cfg.tokens.get("tgq").targets.length, 2)
  assert.equal(cfg.tokens.get("tgq").targets[1].smtpCfg.pass, "env-secret")

  assert.throws(
    () => loadServerConfig(makeTempConfig({ ...validV2, channels: { default: { ...validQq, push_token: tokOps } } })),
    /cannot specify both tokens and legacy channels/,
  )
  assert.throws(
    () => loadServerConfig(makeTempConfig({
      bots: { main: { app_id: "1", app_secret: "s" } },
      tokens: { bad: { push_token: tokDefault, targets: [{ type: "qq", bot: "missing", scene: "c2c", target: "U1" }] } },
    })),
    /unknown bot/,
  )
})

test("POST /push auto-routes by unique Bearer token while preserving /push/:name", async () => {
  const sent = []
  const cfg = loadServerConfig(makeTempConfig({
    default_token: "tgq",
    bots: { main: { app_id: "1900000001", app_secret: "sec" } },
    tokens: {
      tgq: {
        push_token: tokDefault,
        targets: [{ type: "qq", bot: "main", scene: "c2c", target: "USER_TGQ" }],
      },
      tgwatch: {
        push_token: tokOps,
        content: { markdown: false, title_prefix: "[tgwatch] ", strip_urls: true },
        targets: [{ type: "qq", bot: "main", scene: "group", target: "GROUP_WATCH" }],
      },
    },
  }))
  const { base } = await startServer(cfg, {
    sendFn: async (qqCfg, msg) => {
      sent.push({ target: qqCfg.target, markdown: qqCfg.markdown, msg })
      return { ok: true }
    },
  })

  // Both apps hit /push with their own Bearer token
  const r1 = await fetch(`${base}/push`, {
    method: "POST",
    headers: { authorization: `Bearer ${tokDefault}`, "content-type": "application/json" },
    body: JSON.stringify({ title: "签到", body: "完成" }),
  })
  assert.equal(r1.status, 200)
  const r2 = await fetch(`${base}/push`, {
    method: "POST",
    headers: { authorization: `Bearer ${tokOps}`, "content-type": "application/json" },
    body: JSON.stringify({ title: "频道更新", body: "详情见 https://t.me/test/123 完毕" }),
  })
  assert.equal(r2.status, 200)

  assert.equal(sent.length, 2)
  assert.equal(sent[0].target, "USER_TGQ")
  assert.equal(sent[0].markdown, true)
  assert.equal(sent[1].target, "GROUP_WATCH")
  assert.equal(sent[1].markdown, false)
  assert.equal(sent[1].msg.title, "[tgwatch] 频道更新")
  assert.equal(sent[1].msg.body, "详情见 完毕")
})

test("two-layer rate limiting: Bearer is token-limited and shared app_id is bot-limited across tokens", async () => {
  let now = 1_700_000_000_000
  const cfg = loadServerConfig(makeTempConfig({
    bots: {
      botA: { app_id: "1900000001", app_secret: "sec", rate_limit: { per_minute: 60, burst: 3 } },
    },
    tokens: {
      app1: {
        push_token: tokDefault,
        rate_limit: { per_minute: 60, burst: 2 },
        targets: [{ type: "qq", bot: "botA", scene: "c2c", target: "U1" }],
      },
      app2: {
        push_token: tokOps,
        rate_limit: { per_minute: 60, burst: 5 },
        targets: [{ type: "qq", bot: "botA", scene: "c2c", target: "U2" }],
      },
    },
  }))
  const { base } = await startServer(cfg, { nowFn: () => now, sendFn: async () => ({ ok: true }) })

  const push = (tok) => fetch(`${base}/push`, {
    method: "POST",
    headers: { authorization: `Bearer ${tok}`, "content-type": "text/plain" },
    body: "ping",
  })

  // app1 uses 2 of its own burst AND 2 of botA's burst (3)
  assert.equal((await push(tokDefault)).status, 200)
  assert.equal((await push(tokDefault)).status, 200)
  // 3rd request from app1 hits Token-level rate limit (429)
  const tokenLimited = await push(tokDefault)
  assert.equal(tokenLimited.status, 429)

  // app2 has token quota left, consumes botA's 3rd token -> 200
  assert.equal((await push(tokOps)).status, 200)
  // app2's next request hits Bot-level rate limit (429)
  const botLimited = await push(tokOps)
  assert.equal(botLimited.status, 429)
  assert.ok(Number(botLimited.headers.get("retry-after")) >= 1)
})

test("circuit breaker trips on repeated QQ risk codes, ignores 401 auth errors, and recovers via half_open", async () => {
  let now = 1_700_000_000_000
  let shouldFail = true
  const cfg = loadServerConfig(makeTempConfig({
    rate_limit: { per_minute: 600, burst: 100 },
    bot_rate_limit: { per_minute: 600, burst: 100 },
    circuit_breaker: { failure_threshold: 5, risk_threshold: 2, cooldown_ms: 10_000, max_cooldown_ms: 60_000 },
    bots: { main: { app_id: "1900000001", app_secret: "sec" } },
    tokens: {
      tgq: {
        push_token: tokDefault,
        targets: [{ type: "qq", bot: "main", scene: "c2c", target: "U1" }],
      },
    },
  }))
  const { base } = await startServer(cfg, {
    nowFn: () => now,
    sendFn: async () => (shouldFail ? { ok: false, status: 429, code: 22009, error: "rate" } : { ok: true }),
  })

  // Invalid auth attempts must never trip circuit breaker
  for (let i = 0; i < 5; i++) {
    const r = await fetch(`${base}/push`, {
      method: "POST",
      headers: { authorization: "Bearer wrong_token_value", "content-type": "text/plain" },
      body: "x",
    })
    assert.equal(r.status, 401)
  }

  const sendValid = () => fetch(`${base}/push`, {
    method: "POST",
    headers: { authorization: `Bearer ${tokDefault}`, "content-type": "text/plain" },
    body: "msg",
  })

  // 2 consecutive risk failures (qq_code 22009) trip the breaker
  assert.equal((await sendValid()).status, 502)
  assert.equal((await sendValid()).status, 502)
  // 3rd is short-circuited with 503
  const opened = await sendValid()
  assert.equal(opened.status, 503)
  assert.ok(Number(opened.headers.get("retry-after")) >= 1)

  // Advance past cooldown -> invalid 400 payload during half_open must release probe instead of wedging breaker
  now += 10_500
  const badHalfOpen = await fetch(`${base}/push`, {
    method: "POST",
    headers: { authorization: `Bearer ${tokDefault}`, "content-type": "application/json" },
    body: "{invalid json",
  })
  assert.equal(badHalfOpen.status, 400)

  // Next valid probe succeeds -> closed
  shouldFail = false
  assert.equal((await sendValid()).status, 200)
  assert.equal((await sendValid()).status, 200)
})

test("multi-target fan-out isolates failures and returns 200 partial when at least one target succeeds", async () => {
  const smtpCalls = []
  const logs = []
  const cfg = loadServerConfig(makeTempConfig({
    bots: { main: { app_id: "1900000001", app_secret: "sec" } },
    tokens: {
      alerts: {
        push_token: tokDefault,
        targets: [
          { type: "qq", bot: "main", scene: "c2c", target: "FAIL_TARGET" },
          { type: "qq", bot: "main", scene: "group", target: "OK_GROUP" },
          {
            type: "smtp",
            host: "smtp.example.com",
            port: 465,
            user: "a@example.com",
            pass: "p",
            from: "a@example.com",
            to: "b@example.com",
          },
        ],
      },
    },
  }))
  const { base } = await startServer(cfg, {
    logFn: (l) => logs.push(JSON.parse(l)),
    sendQqFn: async (qqCfg) => (qqCfg.target === "FAIL_TARGET" ? { ok: false, status: 500, code: 11255 } : { ok: true }),
    sendSmtpFn: async (smtpCfg, msg) => {
      smtpCalls.push({ host: smtpCfg.host, msg })
      return { ok: true, status: 250 }
    },
  })

  const res = await fetch(`${base}/push`, {
    method: "POST",
    headers: { authorization: `Bearer ${tokDefault}`, "content-type": "application/json" },
    body: JSON.stringify({ title: "Disk Full", body: "95%" }),
  })
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.deepEqual(body, {
    ok: true,
    partial: true,
    delivered: 2,
    total: 3,
    failed: 1,
    results: [
      { index: 0, type: "qq", ok: false, reason: "upstream_error" },
      { index: 1, type: "qq", ok: true },
      { index: 2, type: "smtp", ok: true },
    ],
  })
  assert.equal(smtpCalls.length, 1)
  assert.equal(logs.length, 1)
  assert.equal(logs[0].error, "partial_delivery")
  assert.equal(logs[0].targets.length, 3)
  assert.equal(logs[0].targets[0].ok, false)
  assert.equal(logs[0].targets[1].ok, true)
  assert.equal(logs[0].targets[2].ok, true)
})

test("stats endpoint is off by default, works on loopback when enabled, and flushes stats.json on shutdown", async () => {
  const dir = mkdtempSync(join(tmpdir(), "qqbot-stats-srv-"))
  tempDirs.push(dir)
  const statsFile = join(dir, "stats.json")

  // Default: /stats returns 404
  const cfgOff = loadServerConfig(makeTempConfig({
    bots: { main: { app_id: "1900000001", app_secret: "sec" } },
    tokens: { tgq: { push_token: tokDefault, targets: [{ type: "qq", bot: "main", scene: "c2c", target: "U1" }] } },
  }))
  const s1 = await startServer(cfgOff, { sendFn: async () => ({ ok: true }) })
  assert.equal((await fetch(`${s1.base}/stats`)).status, 404)

  // Enabled: /stats returns live snapshot and flushes to statsFile on shutdown
  const cfgOn = loadServerConfig(makeTempConfig({
    stats: { file: statsFile, http_endpoint: true },
    bots: { main: { app_id: "1900000001", app_secret: "sec" } },
    tokens: { tgq: { push_token: tokDefault, targets: [{ type: "qq", bot: "main", scene: "c2c", target: "U1" }] } },
  }))
  const s2 = await startServer(cfgOn, { sendFn: async () => ({ ok: true }) })
  assert.equal(
    (await fetch(`${s2.base}/push`, {
      method: "POST",
      headers: { authorization: `Bearer ${tokDefault}`, "content-type": "text/plain" },
      body: "hello",
    })).status,
    200,
  )
  const stRes = await fetch(`${s2.base}/stats`)
  assert.equal(stRes.status, 200)
  const stData = await stRes.json()
  assert.equal(stData.ok, true)
  assert.equal(stData.tokens.tgq.ok, 1)
  assert.equal(stData.bots.main.ok, 1)

  await s2.srv.beginShutdown(1000)
  const persisted = JSON.parse(readFileSync(statsFile, "utf8"))
  assert.equal(persisted.tokens.tgq.ok, 1)
  assert.equal(persisted.bots.main.ok, 1)
})

test("applyContentPolicy handles strip_urls fallback and non-duplicating title_prefix", () => {
  assert.deepEqual(
    applyContentPolicy({ title: "", body: "https://example.com/only-url" }, { stripUrls: true, titlePrefix: "[watch] " }),
    { title: "[watch]", body: "[link removed]" },
  )
  assert.deepEqual(
    applyContentPolicy({ title: "[watch] already prefixed", body: "ok" }, { titlePrefix: "[watch] " }),
    { title: "[watch] already prefixed", body: "ok" },
  )
  const cb = createCircuitBreaker({ failureThreshold: 2, riskThreshold: 1, cooldownMs: 1000, maxCooldownMs: 4000 })
  assert.equal(cb.state, "closed")
})

test("QQ content rejection (40054005) trips calling token without tripping shared Bot for other tokens", async () => {
  let now = 1_700_000_000_000
  const cfg = loadServerConfig(makeTempConfig({
    rate_limit: { per_minute: 600, burst: 100 },
    bot_rate_limit: { per_minute: 600, burst: 100 },
    circuit_breaker: { failure_threshold: 5, risk_threshold: 2, cooldown_ms: 10_000, max_cooldown_ms: 60_000 },
    bots: { main: { app_id: "1900000001", app_secret: "sec" } },
    tokens: {
      tgwatch: {
        push_token: tokOps,
        targets: [{ type: "qq", bot: "main", scene: "c2c", target: "U_WATCH" }],
      },
      tgq: {
        push_token: tokDefault,
        targets: [{ type: "qq", bot: "main", scene: "c2c", target: "U_TGQ" }],
      },
    },
  }))
  const { base } = await startServer(cfg, {
    nowFn: () => now,
    sendQqFn: async (qqCfg) => (qqCfg.target === "U_WATCH" ? { ok: false, status: 400, code: 40054005 } : { ok: true }),
  })

  const post = (tok) => fetch(`${base}/push`, {
    method: "POST",
    headers: { authorization: `Bearer ${tok}`, "content-type": "text/plain" },
    body: "bad link",
  })

  assert.equal((await post(tokOps)).status, 502)
  assert.equal((await post(tokOps)).status, 502)
  // tgwatch is now tripped at Token level (503)
  assert.equal((await post(tokOps)).status, 503)
  // tgq sharing the same Bot still succeeds (200)
  assert.equal((await post(tokDefault)).status, 200)
})

test("target-level content policy overrides token policy and SMTP concurrency limit isolates QQ targets", async () => {
  const seen = []
  let releaseSmtp
  const holdSmtp = new Promise((r) => { releaseSmtp = r })
  let smtpStarted
  const waitSmtpStart = new Promise((r) => { smtpStarted = r })

  const cfg = loadServerConfig(makeTempConfig({
    smtp_max_inflight: 1,
    bots: { main: { app_id: "1900000001", app_secret: "sec" } },
    tokens: {
      alerts: {
        push_token: tokDefault,
        content: { strip_urls: true, title_prefix: "[alert] " },
        targets: [
          { type: "qq", bot: "main", scene: "c2c", target: "U1" },
          {
            type: "smtp",
            host: "smtp.example.com",
            port: 465,
            user: "a@example.com",
            pass: "p",
            from: "a@example.com",
            to: "b@example.com",
            content: { strip_urls: false },
          },
        ],
      },
    },
  }))

  let smtpCalls = 0
  const { base } = await startServer(cfg, {
    sendQqFn: async (_cfg, msg) => {
      seen.push({ type: "qq", msg })
      return { ok: true }
    },
    sendSmtpFn: async (_cfg, msg) => {
      smtpCalls++
      seen.push({ type: "smtp", msg })
      if (smtpCalls === 1) {
        smtpStarted()
        await holdSmtp
      }
      return { ok: true }
    },
  })

  const post = () => fetch(`${base}/push`, {
    method: "POST",
    headers: { authorization: `Bearer ${tokDefault}`, "content-type": "application/json" },
    body: JSON.stringify({ title: "Notice", body: "see https://example.com/a" }),
  })

  const p1 = post()
  await waitSmtpStart
  // 2nd request while SMTP slot is busy: QQ still succeeds, SMTP skipped -> 200 partial
  const r2 = await post()
  assert.equal(r2.status, 200)
  const b2 = await r2.json()
  assert.equal(b2.partial, true)
  assert.equal(b2.results[0].ok, true)
  assert.equal(b2.results[1].reason, "smtp_busy")

  releaseSmtp()
  assert.equal((await p1).status, 200)

  const qqMsg = seen.find((x) => x.type === "qq").msg
  const smtpMsg = seen.find((x) => x.type === "smtp").msg
  assert.equal(qqMsg.body, "see")
  assert.equal(smtpMsg.body, "see https://example.com/a")
})

test("/stats rejects non-loopback Host header (reverse-proxy guard) and half-sent body abort does not leak inFlight", async () => {
  const cfg = loadServerConfig(makeTempConfig({
    max_inflight: 1,
    stats: { http_endpoint: true },
    bots: { main: { app_id: "1900000001", app_secret: "sec" } },
    tokens: { tgq: { push_token: tokDefault, targets: [{ type: "qq", bot: "main", scene: "c2c", target: "U1" }] } },
  }))
  const { port, base } = await startServer(cfg, { sendFn: async () => ({ ok: true }) })

  // Spoofed Host header (e.g. forwarded by local reverse proxy) must get 404
  const proxiedStatus = await new Promise((resolve, reject) => {
    const req = httpRequest({
      host: "127.0.0.1",
      port,
      path: "/stats",
      method: "GET",
      headers: { host: "public.example.com" },
    }, (res) => {
      res.resume()
      res.on("end", () => resolve(res.statusCode))
    })
    req.on("error", reject)
    req.end()
  })
  assert.equal(proxiedStatus, 404)

  // Client disconnects mid-body -> must not leak inFlight slot
  await new Promise((resolve) => {
    const req = httpRequest({
      host: "127.0.0.1",
      port,
      path: "/push",
      method: "POST",
      headers: {
        authorization: `Bearer ${tokDefault}`,
        "content-type": "text/plain",
        "content-length": "100",
      },
    })
    req.on("error", () => resolve())
    req.write("partial")
    setTimeout(() => {
      req.destroy()
      setTimeout(resolve, 40)
    }, 20)
  })

  // Next request succeeds (max_inflight=1 would have returned 503 if leaked)
  const rOk = await fetch(`${base}/push`, {
    method: "POST",
    headers: { authorization: `Bearer ${tokDefault}`, "content-type": "text/plain" },
    body: "after abort",
  })
  assert.equal(rOk.status, 200)

  // Spoofed loopback-prefix Host headers, missing Host, and proxy headers must be rejected
  for (const badHost of ["[::1].evil.com", "localhost:evil.com", null]) {
    const st = await new Promise((resolve, reject) => {
      const req = httpRequest({
        host: "127.0.0.1",
        port,
        path: "/stats",
        method: "GET",
        setHost: badHost !== null,
        headers: badHost === null ? {} : { host: badHost },
      }, (res) => {
        res.resume()
        res.on("end", () => resolve(res.statusCode))
      })
      req.on("error", reject)
      req.end()
    })
    assert.ok(st === 404 || (badHost === null && st === 400), `expected 404/400 for Host: ${String(badHost)}, got ${st}`)
  }
  const xffRes = await fetch(`${base}/stats`, { headers: { "x-forwarded-for": "1.2.3.4" } })
  assert.equal(xffRes.status, 404)
})

test("circuit breaker cross-cycle epoch isolation, releaseProbe(0) safety, and url_rate_limit inheritance", () => {
  let now = 1_700_000_000_000
  const cb = createCircuitBreaker({ failureThreshold: 2, riskThreshold: 1, cooldownMs: 10_000, maxCooldownMs: 60_000 }, () => now)
  const staleClosed = cb.beforeRequest()
  const tripReq = cb.beforeRequest()
  assert.equal(cb.recordFailure({ isRisk: true, epoch: tripReq.epoch }), "open")

  now += 10_500
  const probe = cb.beforeRequest()
  assert.equal(probe.state, "half_open")
  // releaseProbe(0) must NOT release an active half_open probe
  cb.releaseProbe(0)
  assert.equal(cb.beforeRequest().allowed, false)
  // Valid probe closes breaker into a new cycleEpoch
  assert.equal(cb.recordSuccess(probe.probeToken), "closed")
  // Stale closed-state request from previous cycle must NOT trip the new cycle
  assert.equal(cb.recordFailure({ isRisk: true, epoch: staleClosed.epoch }), "closed")

  // Token rate_limit must NOT inflate explicit global url_rate_limit
  const cfg = loadServerConfig(makeTempConfig({
    url_rate_limit: { per_minute: 5, burst: 1 },
    bots: { main: { app_id: "1900000001", app_secret: "sec" } },
    tokens: {
      app: {
        push_token: tokDefault,
        rate_limit: { per_minute: 120, burst: 20 },
        targets: [{ type: "qq", bot: "main", scene: "c2c", target: "U1" }],
      },
    },
  }))
  assert.deepEqual(cfg.tokens.get("app").urlRateLimit, { perMinute: 5, burst: 1 })
})

test("circuit breaker epoch guards concurrent in-flight results and child enabled:true overrides global enabled:false", () => {
  let now = 1_700_000_000_000
  const cb = createCircuitBreaker({ failureThreshold: 2, riskThreshold: 1, cooldownMs: 10_000, maxCooldownMs: 60_000 }, () => now)
  const req1 = cb.beforeRequest()
  const req2 = cb.beforeRequest()
  assert.equal(req1.allowed, true)
  assert.equal(req2.allowed, true)

  // req1 trips breaker -> open for 10s
  assert.equal(cb.recordFailure({ isRisk: true, probeToken: req1.probeToken }), "open")
  // stale req2 failing while already open must NOT re-trip or extend cooldown
  assert.equal(cb.recordFailure({ isRisk: true, probeToken: req2.probeToken }), "open")
  // stale success while open must NOT close breaker
  assert.equal(cb.recordSuccess(0), "open")

  // After 10.5s, enters half_open (proves cooldown was NOT doubled to 20s by req2)
  now += 10_500
  const probe = cb.beforeRequest()
  assert.equal(probe.allowed, true)
  assert.equal(probe.state, "half_open")
  assert.ok(probe.probeToken > 0)
  // Stale in-flight failure with probeToken=0 must NOT interrupt active probe
  assert.equal(cb.recordFailure({ isRisk: true, probeToken: 0 }), "half_open")
  // Valid probe succeeds -> closed
  assert.equal(cb.recordSuccess(probe.probeToken), "closed")

  // Child enabled:true overrides global enabled:false, and reserved prototype names are rejected
  const cfg = loadServerConfig(makeTempConfig({
    circuit_breaker: { enabled: false },
    bots: { main: { app_id: "1900000001", app_secret: "sec", circuit_breaker: { enabled: true } } },
    tokens: { tgq: { push_token: tokDefault, targets: [{ type: "qq", bot: "main", scene: "c2c", target: "U1" }] } },
  }))
  assert.equal(cfg.bots.get("main").circuitBreaker.enabled, true)
  assert.equal(cfg.tokens.get("tgq").circuitBreaker.enabled, false)

  assert.throws(
    () => loadServerConfig(makeTempConfig({
      bots: { main: { app_id: "1900000001", app_secret: "sec" } },
      tokens: { constructor: { push_token: tokDefault, targets: [{ type: "qq", bot: "main", scene: "c2c", target: "U1" }] } },
    })),
    /invalid token name/,
  )
})
