#!/usr/bin/env node
// Standalone zero-dependency Webhook -> QQ Official Bot HTTP relay.
// Usage:
//   node qqbot-server.mjs --config server.json [--listen 127.0.0.1:7319]
//   QQBOT_WEBHOOK_TOKEN=... node qqbot-server.mjs --config qqbot.json
import { createHash, randomUUID, timingSafeEqual } from "node:crypto"
import { readFileSync, realpathSync } from "node:fs"
import { createServer } from "node:http"
import { createServer as createHttpsServer } from "node:https"
import { createSecureContext } from "node:tls"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { sendQqBot, usable } from "./qqbot.mjs"

export const DEFAULT_LISTEN = "127.0.0.1:7319"
export const DEFAULT_MAX_BODY_BYTES = 65_536
export const DEFAULT_MAX_MESSAGE_CHARS = 4_000
export const DEFAULT_MAX_INFLIGHT = 20
export const DEFAULT_SEND_TIMEOUT_MS = 15_000
export const DEFAULT_URL_RATE_PER_MINUTE = 10
export const DEFAULT_URL_RATE_BURST = 3
export const DEFAULT_ANONYMOUS_RATE_PER_MINUTE = 3
export const DEFAULT_ANONYMOUS_RATE_BURST = 1
const SERVER_VERSION = "0.5.1"

function sha256Buf(text) {
  return createHash("sha256").update(String(text), "utf8").digest()
}

function tokenEquals(provided, expectedDigest) {
  if (typeof provided !== "string" || !provided) return false
  const digest = sha256Buf(provided)
  return digest.length === expectedDigest.length && timingSafeEqual(digest, expectedDigest)
}

function positiveInt(v, fallback) {
  if (v == null || v === "") return fallback
  const n = Number(v)
  return Number.isInteger(n) && n > 0 ? n : fallback
}

export function parseListen(raw) {
  const text = String(raw || DEFAULT_LISTEN).trim()
  if (!text) return { host: "127.0.0.1", port: 7319 }
  let host = "127.0.0.1"
  let portStr = ""
  if (text.startsWith("[")) {
    const end = text.indexOf("]")
    if (end < 0 || text[end + 1] !== ":") throw new Error(`invalid listen address: ${text}`)
    host = text.slice(1, end).trim()
    if (!host) throw new Error(`invalid listen address (empty host): ${text}`)
    portStr = text.slice(end + 2)
  } else {
    const idx = text.lastIndexOf(":")
    if (idx < 0) throw new Error(`invalid listen address (expected host:port): ${text}`)
    host = text.slice(0, idx) || "127.0.0.1"
    portStr = text.slice(idx + 1)
  }
  const port = Number(portStr)
  if (!/^\d+$/.test(portStr) || !Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`invalid listen port: ${portStr}`)
  }
  return { host, port }
}

function isPlaceholderToken(tok) {
  return /^REPLACE_WITH_/i.test(tok) || /^changeme$/i.test(tok) || /^your[_-]?token$/i.test(tok)
}

function normalizeChannel(name, raw, fallbackToken) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`channel "${name}" must be a JSON object`)
  }
  const rawToken = raw.push_token ?? raw.pushToken
  if (rawToken != null && typeof rawToken !== "string") {
    throw new Error(`channel "${name}" push_token must be a string`)
  }
  const pushToken = (typeof rawToken === "string" ? rawToken : String(fallbackToken ?? "")).trim()
  if (!pushToken) {
    throw new Error(`channel "${name}" is missing push_token (or QQBOT_WEBHOOK_TOKEN)`)
  }
  if (isPlaceholderToken(pushToken)) {
    throw new Error(`channel "${name}" uses a placeholder push_token; replace it with a random secret`)
  }
  const rawUrlToken = raw.url_token ?? raw.urlToken
  if (rawUrlToken != null && typeof rawUrlToken !== "string") {
    throw new Error(`channel "${name}" url_token must be a string`)
  }
  const urlToken = typeof rawUrlToken === "string" ? rawUrlToken.trim() : ""
  if (urlToken && (!/^[A-Za-z0-9_-]{32,128}$/.test(urlToken) || isPlaceholderToken(urlToken))) {
    throw new Error(`channel "${name}" url_token must be a random URL-safe secret of 32-128 characters`)
  }
  if (!usable(raw)) {
    throw new Error(`channel "${name}" has invalid QQ Bot configuration`)
  }
  const { push_token: _pt1, pushToken: _pt2, url_token: _ut1, urlToken: _ut2, rate_limit: _rl1, rateLimit: _rl2, url_rate_limit: _urlRl1, urlRateLimit: _urlRl2, ...qqCfg } = raw
  const rl = raw.url_rate_limit ?? raw.urlRateLimit ?? raw.rate_limit ?? raw.rateLimit ?? null
  return {
    name,
    tokenDigest: sha256Buf(pushToken),
    urlTokenDigest: urlToken ? sha256Buf(urlToken) : null,
    weakToken: pushToken.length < 16,
    qqCfg: Object.freeze({ ...qqCfg }),
    rateLimit: rl && typeof rl === "object" ? rl : null,
  }
}

export function loadServerConfig(filePath, env = process.env) {
  const text = readFileSync(filePath, "utf8")
  let raw
  try {
    raw = JSON.parse(text)
  } catch {
    // Do not include raw JSON.parse error message, as some Node versions embed config snippets.
    throw new Error("config file contains invalid JSON")
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("config file must contain a JSON object")
  }
  const envToken = String(env?.QQBOT_WEBHOOK_TOKEN ?? "").trim()
  const channels = new Map()
  const explicitDefault = raw.default_channel ?? raw.defaultChannel
  const defaultChannel = String(explicitDefault ?? "default").trim() || "default"
  const globalUrlRate = raw.url_rate_limit ?? raw.urlRateLimit ?? raw.rate_limit ?? raw.rateLimit ?? {}
  const defaultPerMin = positiveInt(globalUrlRate?.per_minute ?? globalUrlRate?.perMinute, DEFAULT_URL_RATE_PER_MINUTE)
  const defaultBurst = positiveInt(globalUrlRate?.burst, DEFAULT_URL_RATE_BURST)

  if (raw.channels != null) {
    if (typeof raw.channels !== "object" || Array.isArray(raw.channels)) {
      throw new Error("config.channels must be a JSON object")
    }
    for (const [name, entry] of Object.entries(raw.channels)) {
      const cleanName = String(name).trim()
      if (!cleanName || cleanName.includes("/")) throw new Error(`invalid channel name: "${name}"`)
      if (channels.has(cleanName)) throw new Error(`duplicate channel name: "${cleanName}"`)
      const ch = normalizeChannel(cleanName, entry, "")
      ch.perMinute = positiveInt(
        ch.rateLimit?.per_minute ?? ch.rateLimit?.perMinute,
        defaultPerMin,
      )
      ch.burst = positiveInt(ch.rateLimit?.burst, defaultBurst)
      channels.set(cleanName, ch)
    }
    if (channels.size === 0) throw new Error("at least one channel must be configured")
    if (!channels.has(defaultChannel)) {
      throw new Error(`default_channel "${defaultChannel}" is not defined in channels`)
    }
  } else {
    // Backward-compatible single-channel qqbot.json
    const ch = normalizeChannel(defaultChannel, raw, envToken)
    ch.perMinute = defaultPerMin
    ch.burst = defaultBurst
    channels.set(defaultChannel, ch)
  }

  const urlTokenDigests = new Set()
  const pushTokenDigests = new Set([...channels.values()].map((ch) => ch.tokenDigest.toString("hex")))
  for (const ch of channels.values()) {
    if (ch.urlTokenDigest) {
      const key = ch.urlTokenDigest.toString("hex")
      if (urlTokenDigests.has(key)) throw new Error("url_token values must be unique across channels")
      if (pushTokenDigests.has(key)) throw new Error("url_token must not match any push_token")
      urlTokenDigests.add(key)
    }
  }

  let anonymousPush = { enabled: false, channel: defaultChannel, perMinute: DEFAULT_ANONYMOUS_RATE_PER_MINUTE, burst: DEFAULT_ANONYMOUS_RATE_BURST }
  const anon = raw.anonymous_push ?? raw.anonymousPush
  if (anon != null) {
    if (typeof anon !== "object" || Array.isArray(anon)) {
      throw new Error("config.anonymous_push must be a JSON object")
    }
    const enabled = anon.enabled === true
    const channel = String(anon.channel ?? defaultChannel).trim()
    if (enabled && !channels.has(channel)) throw new Error(`anonymous_push.channel "${channel}" is not defined`)
    const rawRate = anon.rate_limit ?? anon.rateLimit ?? {}
    if (rawRate != null && (typeof rawRate !== "object" || Array.isArray(rawRate))) {
      throw new Error("anonymous_push.rate_limit must be a JSON object")
    }
    const perMinute = positiveInt(rawRate?.per_minute ?? rawRate?.perMinute, DEFAULT_ANONYMOUS_RATE_PER_MINUTE)
    const burst = positiveInt(rawRate?.burst, DEFAULT_ANONYMOUS_RATE_BURST)
    if (perMinute > 10 || burst > 3) {
      throw new Error("anonymous_push rate limit cannot exceed 10 per minute or burst 3")
    }
    anonymousPush = { enabled, channel, perMinute, burst }
  }

  let tls = null
  if (raw.tls != null) {
    if (typeof raw.tls !== "object" || Array.isArray(raw.tls)) {
      throw new Error("config.tls must be a JSON object")
    }
    const certPath = typeof raw.tls.cert === "string" ? raw.tls.cert.trim() : ""
    const keyPath = typeof raw.tls.key === "string" ? raw.tls.key.trim() : ""
    if (!certPath || !keyPath) {
      throw new Error("config.tls requires both cert and key string paths")
    }
    try {
      tls = {
        cert: readFileSync(certPath),
        key: readFileSync(keyPath),
      }
    } catch {
      throw new Error("failed to read tls cert or key file")
    }
    try {
      createSecureContext({ cert: tls.cert, key: tls.key, minVersion: "TLSv1.2" })
    } catch {
      throw new Error("invalid tls cert or key")
    }
  }

  return {
    listen: String(raw.listen ?? DEFAULT_LISTEN),
    defaultChannel,
    maxBodyBytes: positiveInt(raw.max_body_bytes ?? raw.maxBodyBytes, DEFAULT_MAX_BODY_BYTES),
    maxMessageChars: positiveInt(raw.max_message_chars ?? raw.maxMessageChars, DEFAULT_MAX_MESSAGE_CHARS),
    maxInflight: positiveInt(raw.max_inflight ?? raw.maxInflight, DEFAULT_MAX_INFLIGHT),
    sendTimeoutMs: positiveInt(raw.send_timeout_ms ?? raw.sendTimeoutMs, DEFAULT_SEND_TIMEOUT_MS),
    anonymousPush,
    tls,
    channels,
  }
}

function createTokenBucket(perMinute, burst, nowFn = Date.now) {
  let tokens = burst
  let lastRefill = nowFn()
  const ratePerMs = perMinute / 60_000
  return {
    take() {
      const now = nowFn()
      const elapsed = Math.max(0, now - lastRefill)
      tokens = Math.min(burst, tokens + elapsed * ratePerMs)
      lastRefill = now
      if (tokens >= 1) {
        tokens -= 1
        return { allowed: true, retryAfterSec: 0 }
      }
      const needMs = (1 - tokens) / ratePerMs
      return { allowed: false, retryAfterSec: Math.max(1, Math.ceil(needMs / 1000)) }
    },
  }
}

function extractTextField(obj, keys) {
  for (const key of keys) {
    const v = obj[key]
    if (typeof v === "string") {
      const trimmed = v.trim()
      if (trimmed) return trimmed
    } else if (typeof v === "number" && Number.isFinite(v)) {
      return String(v)
    }
  }
  return ""
}

export function parsePushBody(rawText, contentType, maxMessageChars = DEFAULT_MAX_MESSAGE_CHARS) {
  const media = String(contentType || "").split(";")[0].trim().toLowerCase()
  let title = ""
  let body = ""

  if (media === "text/plain") {
    body = String(rawText || "").trim()
  } else if (media === "application/json") {
    let data
    try {
      data = JSON.parse(rawText)
    } catch {
      return { ok: false, status: 400, error: "invalid json" }
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      return { ok: false, status: 400, error: "json body must be an object" }
    }
    title = extractTextField(data, ["title", "subject", "head"])
    body = extractTextField(data, ["body", "text", "message", "content", "desp", "msg"])
  } else {
    return { ok: false, status: 415, error: "unsupported media type" }
  }

  if (!title && !body) {
    return { ok: false, status: 400, error: "empty or unsupported message payload" }
  }
  if (title.length + body.length > maxMessageChars) {
    return { ok: false, status: 400, error: "message too long" }
  }
  return { ok: true, title, body }
}

function extractAuthToken(req) {
  const auth = req.headers.authorization
  const custom = req.headers["x-push-token"]
  const present = auth != null || custom != null
  if (auth != null && custom != null) return { present, ok: false }
  if (auth != null) {
    if (Array.isArray(auth)) return { present, ok: false }
    const m = /^Bearer\s+(.+)$/i.exec(auth.trim())
    if (!m) return { present, ok: false }
    const tok = m[1].trim()
    return tok ? { present, ok: true, token: tok } : { present, ok: false }
  }
  if (custom != null) {
    if (Array.isArray(custom)) return { present, ok: false }
    const tok = custom.trim()
    return tok ? { present, ok: true, token: tok } : { present, ok: false }
  }
  return { present: false, ok: false }
}

function findUrlTokenChannel(channels, provided) {
  if (typeof provided !== "string" || !/^[A-Za-z0-9_-]{32,128}$/.test(provided)) return null
  const digest = sha256Buf(provided)
  let match = null
  for (const [name, ch] of channels) {
    if (!ch.urlTokenDigest) continue
    if (timingSafeEqual(digest, ch.urlTokenDigest)) match = [name, ch]
  }
  return match
}

function readBodyLimited(req, maxBytes) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = []
    let total = 0
    let done = false
    const onData = (chunk) => {
      if (done) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      total += buf.length
      if (total > maxBytes) {
        done = true
        req.removeListener("data", onData)
        req.removeListener("end", onEnd)
        req.removeListener("error", onError)
        req.pause()
        rejectBody(Object.assign(new Error("payload too large"), { code: "PAYLOAD_TOO_LARGE" }))
        return
      }
      chunks.push(buf)
    }
    const onEnd = () => {
      if (done) return
      done = true
      resolveBody(Buffer.concat(chunks).toString("utf8"))
    }
    const onError = (err) => {
      if (done) return
      done = true
      rejectBody(err)
    }
    req.on("data", onData)
    req.on("end", onEnd)
    req.on("error", onError)
  })
}

function sendJson(res, status, obj, extraHeaders = {}) {
  if (res.writableEnded) return
  const payload = JSON.stringify(obj)
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
    ...extraHeaders,
  })
  res.end(payload)
}

export function createWebhookServer(config, deps = {}) {
  const sendFn = deps.sendFn ?? sendQqBot
  const nowFn = deps.nowFn ?? Date.now
  const logFn = deps.logFn ?? ((line) => console.log(line))
  const buckets = new Map()
  for (const [name, ch] of config.channels.entries()) {
    buckets.set(name, createTokenBucket(ch.perMinute, ch.burst, nowFn))
  }
  const anonymousBucket = createTokenBucket(
    config.anonymousPush?.perMinute ?? DEFAULT_ANONYMOUS_RATE_PER_MINUTE,
    config.anonymousPush?.burst ?? DEFAULT_ANONYMOUS_RATE_BURST,
    nowFn,
  )

  let inFlight = 0
  let shuttingDown = false
  const activeControllers = new Set()

  const logEvent = (reqId, channel, status, startedAt, errCode = "", upstreamStatus = null, qqCode = null) => {
    const entry = {
      ts: new Date(nowFn()).toISOString(),
      req_id: reqId,
      channel: channel || "-",
      status,
      ms: Math.max(0, nowFn() - startedAt),
    }
    if (errCode) entry.error = errCode
    if (typeof upstreamStatus === "number" && Number.isFinite(upstreamStatus)) {
      entry.upstream_status = upstreamStatus
    }
    if (typeof qqCode === "number" && Number.isInteger(qqCode)) {
      entry.qq_code = qqCode
    }
    logFn(JSON.stringify(entry))
  }

  const requestHandler = async (req, res) => {
    const startedAt = nowFn()
    const reqId = randomUUID().slice(0, 8)
    const reply = (status, obj, extraHeaders = {}) =>
      sendJson(res, status, obj, { "x-request-id": reqId, ...extraHeaders })
    let urlObj
    try {
      urlObj = new URL(req.url || "/", "http://localhost")
    } catch {
      reply(400, { ok: false, error: "bad request" })
      logEvent(reqId, "", 400, startedAt, "bad url")
      return
    }

    const pathname = urlObj.pathname
    if (pathname === "/health") {
      if (req.method !== "GET") {
        reply(405, { ok: false, error: "method not allowed" }, { allow: "GET" })
        return
      }
      reply(200, { ok: true })
      return
    }

    let route = null
    if (pathname === "/push") {
      route = { kind: "push", channelName: config.defaultChannel }
    } else if (pathname.startsWith("/push/")) {
      const rest = pathname.slice("/push/".length)
      if (!rest || rest.includes("/")) {
        reply(404, { ok: false, error: "not found" })
        return
      }
      try {
        route = { kind: "push", channelName: decodeURIComponent(rest) }
      } catch {
        reply(400, { ok: false, error: "invalid channel encoding" })
        return
      }
    } else if (pathname.startsWith("/hook/")) {
      const capability = pathname.slice("/hook/".length)
      if (!capability || capability.includes("/")) {
        reply(404, { ok: false, error: "not found" })
        return
      }
      route = { kind: "url", capability }
    } else {
      reply(404, { ok: false, error: "not found" })
      return
    }

    if (req.method !== "POST") {
      reply(405, { ok: false, error: "method not allowed" }, { allow: "POST" })
      return
    }

    const auth = extractAuthToken(req)
    let channelName = route.channelName || "unknown"
    let channel = null
    let authMode = ""
    if (urlObj.searchParams.has("token") || urlObj.searchParams.has("auth")) {
      reply(401, { ok: false, error: "unauthorized" })
      logEvent(reqId, "unknown", 401, startedAt, "unauthorized")
      return
    }
    if (route.kind === "url") {
      // URL capability is a bearer credential. Keep it out of application logs and only accept it without conflicting header auth.
      if (!auth.present) {
        const found = findUrlTokenChannel(config.channels, route.capability)
        if (found) {
          ;[channelName, channel] = found
          authMode = "url"
        }
      }
    } else if (auth.present) {
      channel = config.channels.get(channelName) ?? null
      if (auth.ok && channel && tokenEquals(auth.token, channel.tokenDigest)) authMode = "header"
      else channel = null
    } else if (route.kind === "push" && pathname === "/push" && config.anonymousPush?.enabled) {
      channelName = config.anonymousPush.channel
      channel = config.channels.get(channelName) ?? null
      if (channel) authMode = "anonymous"
    }

    if (!channel || !authMode) {
      reply(401, { ok: false, error: "unauthorized" })
      logEvent(reqId, "unknown", 401, startedAt, "unauthorized")
      return
    }

    // Content-Type check before reading body or consuming quota.
    const media = String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase()
    if (media !== "application/json" && media !== "text/plain") {
      reply(415, { ok: false, error: "unsupported media type" })
      logEvent(reqId, channelName, 415, startedAt, "unsupported media type")
      return
    }

    // Global shutdown / concurrency guard before consuming per-channel rate quota.
    if (shuttingDown || inFlight >= config.maxInflight) {
      reply(503, { ok: false, error: "service busy" })
      logEvent(reqId, channelName, 503, startedAt, shuttingDown ? "shutting down" : "max inflight")
      return
    }

    // Only URL-capability and anonymous routes are rate limited. A valid configured header token bypasses this app-level quota.
    let bucket = null
    let rateLabel = ""
    if (authMode === "url") {
      bucket = buckets.get(channelName)
      rateLabel = "url_token_rate_limited"
    } else if (authMode === "anonymous") {
      bucket = anonymousBucket
      rateLabel = "anonymous_rate_limited"
    }
    if (bucket) {
      const rl = bucket.take()
      if (!rl.allowed) {
        reply(429, { ok: false, error: "rate limit exceeded" }, { "retry-after": String(rl.retryAfterSec) })
        logEvent(reqId, channelName, 429, startedAt, rateLabel)
        return
      }
    }

    inFlight++
    const ac = new AbortController()
    activeControllers.add(ac)
    const onClose = () => {
      if (!res.writableEnded) ac.abort(new DOMException("Client disconnected", "AbortError"))
    }
    res.on("close", onClose)

    try {
      let rawBody
      try {
        rawBody = await readBodyLimited(req, config.maxBodyBytes)
      } catch (e) {
        if (e?.code === "PAYLOAD_TOO_LARGE") {
          reply(413, { ok: false, error: "payload too large" }, { connection: "close" })
          logEvent(reqId, channelName, 413, startedAt, "payload_too_large")
          return
        }
        reply(400, { ok: false, error: "failed to read request body" })
        logEvent(reqId, channelName, 400, startedAt, "read_error")
        return
      }

      const parsed = parsePushBody(rawBody, req.headers["content-type"], config.maxMessageChars)
      if (!parsed.ok) {
        reply(parsed.status, { ok: false, error: parsed.error })
        logEvent(reqId, channelName, parsed.status, startedAt, "invalid_payload")
        return
      }

      const result = await sendFn(
        channel.qqCfg,
        { title: parsed.title, body: parsed.body },
        { timeoutMs: config.sendTimeoutMs, signal: ac.signal },
      )
      if (result?.ok) {
        reply(200, { ok: true })
        logEvent(reqId, channelName, 200, startedAt)
      } else if (result?.timedOut) {
        reply(504, { ok: false, error: "upstream timeout" })
        logEvent(reqId, channelName, 504, startedAt, "upstream_timeout", result?.status, result?.code)
      } else {
        reply(502, { ok: false, error: "upstream delivery failed" })
        logEvent(reqId, channelName, 502, startedAt, "upstream_failed", result?.status, result?.code)
      }
    } finally {
      res.removeListener("close", onClose)
      activeControllers.delete(ac)
      inFlight--
    }
  }

  const server = config.tls
    ? createHttpsServer({ cert: config.tls.cert, key: config.tls.key, minVersion: "TLSv1.2" }, requestHandler)
    : createServer(requestHandler)

  server.headersTimeout = 10_000
  server.requestTimeout = Math.max(20_000, config.sendTimeoutMs + 5_000)
  server.keepAliveTimeout = 5_000

  server.beginShutdown = (drainTimeoutMs = 10_000) => {
    shuttingDown = true
    return new Promise((resolveShutdown) => {
      const timer = setTimeout(() => {
        for (const c of activeControllers) c.abort(new DOMException("Server shutting down", "AbortError"))
        server.closeAllConnections?.()
        resolveShutdown()
      }, drainTimeoutMs)
      timer.unref?.()
      server.close(() => {
        clearTimeout(timer)
        resolveShutdown()
      })
    })
  }

  return server
}

function requireValue(argv, i, flag) {
  if (i + 1 >= argv.length) {
    console.error(`缺少参数值: ${flag}`)
    process.exit(2)
  }
  return argv[i + 1]
}

function parseCliArgs(argv) {
  const args = { config: "", listen: "", check: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === "--config") args.config = requireValue(argv, i++, a)
    else if (a === "--listen") args.listen = requireValue(argv, i++, a)
    else if (a === "--check") args.check = true
    else if (a === "-v" || a === "--version") {
      console.log(`qqbot-server ${SERVER_VERSION}`)
      process.exit(0)
    } else if (a === "-h" || a === "--help") {
      console.log(
        [
          "Usage: node qqbot-server.mjs --config <file> [options]",
          "  --config <file>       Server config JSON (server.json or single-channel qqbot.json)",
          `  --listen <host:port>  Override listen address (default: ${DEFAULT_LISTEN})`,
          "  --check               Validate config and exit without starting the server",
          "  -v, --version         Print version",
          "  -h, --help            Show help",
          "",
          "Routes:",
          "  /push requires an auth header unless anonymous_push is explicitly enabled",
          "  /push/:channel always requires an auth header",
          "  /hook/:url_token accepts a URL capability token and is rate limited",
          "",
          "Environment:",
          "  QQBOT_WEBHOOK_TOKEN   Fallback push_token when using a single-channel qqbot.json",
        ].join("\n"),
      )
      process.exit(0)
    } else {
      console.error(`未知参数: ${a}（使用 --help 查看用法）`)
      process.exit(2)
    }
  }
  if (!args.config) {
    console.error("缺少 --config <file>")
    process.exit(2)
  }
  return args
}

function isEntrypoint() {
  if (!process.argv[1]) return false
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return resolve(process.argv[1]) === fileURLToPath(import.meta.url)
  }
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2))
  let config
  let addr
  try {
    config = loadServerConfig(resolve(args.config))
    addr = parseListen(args.listen || config.listen)
  } catch (e) {
    console.error(`加载配置失败: ${e?.message ?? e}`)
    process.exit(1)
  }
  for (const ch of config.channels.values()) {
    if (ch.weakToken) {
      console.error(`警告: 通道 "${ch.name}" 的 push_token 长度小于 16，建议改用至少 32 字节随机密钥`)
    }
  }

  const scheme = config.tls ? "https" : "http"
  if (args.check) {
    console.log(
      `config ok: ${scheme}://${addr.host}:${addr.port} (${config.channels.size} channel(s), default=${config.defaultChannel})`,
    )
    process.exit(0)
  }

  const server = createWebhookServer(config)
  let stopping = false
  const drainMs = config.sendTimeoutMs + 2_000
  const handleSignal = async (sig) => {
    if (stopping) return
    stopping = true
    console.error(`收到 ${sig}，等待在途推送完成后退出…`)
    await server.beginShutdown(drainMs)
    process.exit(0)
  }
  process.on("SIGINT", () => handleSignal("SIGINT"))
  process.on("SIGTERM", () => handleSignal("SIGTERM"))

  server.listen(addr.port, addr.host, () => {
    console.error(
      `qqbot-server ${SERVER_VERSION} listening on ${scheme}://${addr.host}:${addr.port} (${config.channels.size} channel(s))`,
    )
  })
}

if (isEntrypoint()) {
  main().catch((e) => {
    console.error("启动失败:", e?.message ?? e)
    process.exit(1)
  })
}
