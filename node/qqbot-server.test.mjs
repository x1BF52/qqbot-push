// Node built-in test runner: node --test (Node >= 20.3)
import { afterEach, test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { request as httpRequest } from "node:http"
import { request as httpsRequest } from "node:https"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { createWebhookServer, loadServerConfig, parseListen, parsePushBody } from "./qqbot-server.mjs"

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
