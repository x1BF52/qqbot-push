#!/usr/bin/env node
// Standalone zero-dependency Webhook -> QQ Official Bot (+ optional SMTP) HTTP relay.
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
import { qqResolved, sendQqBot, usable } from "./qqbot.mjs"
import { sendSmtp, usableSmtp } from "./smtp.mjs"
import { createStatsTracker, DEFAULT_STATS_FLUSH_MS } from "./stats.mjs"

export const DEFAULT_LISTEN = "127.0.0.1:7319"
export const DEFAULT_MAX_BODY_BYTES = 65_536
export const DEFAULT_MAX_MESSAGE_CHARS = 4_000
export const DEFAULT_MAX_INFLIGHT = 20
export const DEFAULT_SMTP_MAX_INFLIGHT = 2
export const DEFAULT_SEND_TIMEOUT_MS = 15_000
export const DEFAULT_QQ_TARGET_TIMEOUT_MS = 10_000
export const DEFAULT_SMTP_TARGET_TIMEOUT_MS = 5_000
export const DEFAULT_TOKEN_RATE_PER_MINUTE = 20
export const DEFAULT_TOKEN_RATE_BURST = 5
export const DEFAULT_URL_RATE_PER_MINUTE = 10
export const DEFAULT_URL_RATE_BURST = 3
export const DEFAULT_BOT_RATE_PER_MINUTE = 30
export const DEFAULT_BOT_RATE_BURST = 8
export const DEFAULT_ANONYMOUS_RATE_PER_MINUTE = 3
export const DEFAULT_ANONYMOUS_RATE_BURST = 1
export const DEFAULT_CB_FAILURE_THRESHOLD = 5
export const DEFAULT_CB_RISK_THRESHOLD = 3
export const DEFAULT_CB_COOLDOWN_MS = 60_000
export const DEFAULT_CB_MAX_COOLDOWN_MS = 300_000
export const DEFAULT_QQ_CONTENT_REJECT_CODES = new Set([
  40054005, // URL not allowed / filtered
  40054012, // content blocked
])
export const DEFAULT_QQ_RISK_CODES = new Set([
  22009, // frequency limit
  304023, // push message rate / risk limit
  304024,
  304025,
  40054014, // proactive message limit
])

const SERVER_VERSION = "0.6.0"

function sha256Buf(text) {
  return createHash("sha256").update(String(text), "utf8").digest()
}

function tokenEquals(provided, expectedDigest) {
  if (typeof provided !== "string" || !provided) return false
  const digest = sha256Buf(provided)
  return digest.length === expectedDigest.length && timingSafeEqual(digest, expectedDigest)
}

function positiveInt(v, fallback) {
  if (v == null || v === "" || typeof v === "boolean") return fallback
  const n = Number(v)
  return Number.isInteger(n) && n > 0 ? n : fallback
}

function boolOpt(v, fallback) {
  if (v == null) return fallback
  if (typeof v === "boolean") return v
  return fallback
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
    if (host.includes(":")) throw new Error(`invalid listen address (wrap IPv6 host in brackets): ${text}`)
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

function parseRateLimitObj(raw, fallbackPerMin, fallbackBurst, label) {
  if (raw == null) return { perMinute: fallbackPerMin, burst: fallbackBurst }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`${label} must be a JSON object`)
  }
  return {
    perMinute: positiveInt(raw.per_minute ?? raw.perMinute, fallbackPerMin),
    burst: positiveInt(raw.burst, fallbackBurst),
  }
}

const RESERVED_NAMES = new Set(["__proto__", "constructor", "prototype"])

function assertValidName(kind, raw) {
  const clean = String(raw ?? "").trim()
  if (!clean || clean.includes("/") || RESERVED_NAMES.has(clean)) {
    throw new Error(`invalid ${kind}: "${raw}"`)
  }
  return clean
}

function parseCircuitBreakerConfig(raw, base = null) {
  const defaults = base ?? {
    enabled: true,
    failureThreshold: DEFAULT_CB_FAILURE_THRESHOLD,
    riskThreshold: DEFAULT_CB_RISK_THRESHOLD,
    cooldownMs: DEFAULT_CB_COOLDOWN_MS,
    maxCooldownMs: DEFAULT_CB_MAX_COOLDOWN_MS,
    riskCodes: new Set(DEFAULT_QQ_RISK_CODES),
  }
  if (raw == null) {
    return { ...defaults, riskCodes: new Set(defaults.riskCodes) }
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("circuit_breaker must be a JSON object")
  }
  const enabled = boolOpt(raw.enabled, defaults.enabled)
  const failureThreshold = positiveInt(raw.failure_threshold ?? raw.failureThreshold, defaults.failureThreshold)
  const riskThreshold = positiveInt(raw.risk_threshold ?? raw.riskThreshold, defaults.riskThreshold)
  const cooldownMs = positiveInt(raw.cooldown_ms ?? raw.cooldownMs, defaults.cooldownMs)
  const maxCooldownMs = Math.max(
    cooldownMs,
    positiveInt(raw.max_cooldown_ms ?? raw.maxCooldownMs, defaults.maxCooldownMs),
  )
  const riskCodes = new Set(defaults.riskCodes)
  const extraCodes = raw.risk_codes ?? raw.riskCodes
  if (Array.isArray(extraCodes)) {
    for (const c of extraCodes) {
      if (typeof c === "number" && Number.isInteger(c) && c > 0) riskCodes.add(c)
      else if (typeof c === "string" && /^\d+$/.test(c.trim())) {
        const n = Number(c.trim())
        if (Number.isInteger(n) && n > 0) riskCodes.add(n)
      }
    }
  }
  return { enabled, failureThreshold, riskThreshold, cooldownMs, maxCooldownMs, riskCodes }
}

function normalizeBot(botId, raw, globalBotRate, globalCb) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`bot "${botId}" must be a JSON object`)
  }
  const probe = { ...raw, scene: "c2c", target: "VALIDATION_DUMMY_TARGET" }
  if (!usable(probe)) {
    throw new Error(`bot "${botId}" has invalid QQ Bot credentials or server settings`)
  }
  const { appId, appSecret } = qqResolved(probe)
  const rateLimit = parseRateLimitObj(
    raw.rate_limit ?? raw.rateLimit,
    globalBotRate.perMinute,
    globalBotRate.burst,
    `bot "${botId}" rate_limit`,
  )
  const circuitBreaker = parseCircuitBreakerConfig(raw.circuit_breaker ?? raw.circuitBreaker, globalCb)
  const baseQqCfg = {
    app_id: appId,
    app_secret: appSecret,
  }
  for (const key of ["sandbox", "server", "token_url", "tokenUrl", "allow_custom_server", "allowCustomServer"]) {
    if (raw[key] != null) baseQqCfg[key] = raw[key]
  }
  return {
    id: botId,
    appId,
    rateLimit,
    circuitBreaker,
    baseQqCfg: Object.freeze(baseQqCfg),
  }
}

function parseContentPolicy(raw, fallback = null) {
  const base = fallback ?? { markdown: true, sanitizeUrls: true, stripUrls: false, titlePrefix: "" }
  const nested = raw.content && typeof raw.content === "object" && !Array.isArray(raw.content) ? raw.content : {}
  const markdown = boolOpt(nested.markdown ?? raw.markdown, base.markdown)
  const sanitizeUrls = boolOpt(
    nested.sanitize_urls ?? nested.sanitizeUrls ?? raw.sanitize_urls ?? raw.sanitizeUrls,
    base.sanitizeUrls,
  )
  const stripUrls = boolOpt(nested.strip_urls ?? nested.stripUrls ?? raw.strip_urls ?? raw.stripUrls, base.stripUrls)
  const rawPrefix = nested.title_prefix ?? nested.titlePrefix ?? raw.title_prefix ?? raw.titlePrefix
  if (rawPrefix != null && typeof rawPrefix !== "string") {
    throw new Error("title_prefix must be a string")
  }
  const titlePrefix = typeof rawPrefix === "string" ? rawPrefix : base.titlePrefix
  return Object.freeze({ markdown, sanitizeUrls, stripUrls, titlePrefix })
}

function normalizeTarget(tokenName, idx, raw, bots, tokenContent, env) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`token "${tokenName}" target[${idx}] must be a JSON object`)
  }
  const type = String(raw.type ?? "qq").trim().toLowerCase()
  const targetContent = parseContentPolicy(raw, tokenContent)
  if (type === "qq") {
    let botId = String(raw.bot ?? "").trim()
    if (!botId) {
      if (bots.size === 1) botId = [...bots.keys()][0]
      else throw new Error(`token "${tokenName}" target[${idx}] is missing bot reference`)
    }
    const bot = bots.get(botId)
    if (!bot) throw new Error(`token "${tokenName}" target[${idx}] references unknown bot "${botId}"`)
    const qqCfg = {
      ...bot.baseQqCfg,
      markdown: targetContent.markdown,
      sanitize_urls: targetContent.sanitizeUrls,
    }
    for (const key of [
      "scene", "target_type", "targetType", "target", "target_id", "targetId",
      "group_openid", "groupOpenid", "channel_id", "channelId", "guild_id", "guildId",
      "openid", "user_openid", "userOpenid", "is_wakeup", "isWakeup",
    ]) {
      if (raw[key] != null) qqCfg[key] = raw[key]
    }
    if (!usable(qqCfg)) {
      throw new Error(`token "${tokenName}" target[${idx}] has invalid QQ target configuration`)
    }
    const resolved = qqResolved(qqCfg)
    const timeoutMs = positiveInt(raw.timeout_ms ?? raw.timeoutMs, DEFAULT_QQ_TARGET_TIMEOUT_MS)
    return Object.freeze({
      type: "qq",
      botId,
      appId: bot.appId,
      scene: resolved.scene,
      timeoutMs,
      content: targetContent,
      qqCfg: Object.freeze(qqCfg),
    })
  }
  if (type === "smtp") {
    const smtpCfg = { ...raw }
    delete smtpCfg.type
    delete smtpCfg.content
    const passEnv = String(raw.pass_env ?? raw.passEnv ?? "").trim()
    if (passEnv && !smtpCfg.pass && env && Object.hasOwn(env, passEnv)) {
      smtpCfg.pass = String(env[passEnv] ?? "")
    }
    if (!usableSmtp(smtpCfg)) {
      throw new Error(`token "${tokenName}" target[${idx}] has invalid SMTP configuration`)
    }
    const timeoutMs = positiveInt(raw.timeout_ms ?? raw.timeoutMs, DEFAULT_SMTP_TARGET_TIMEOUT_MS)
    return Object.freeze({
      type: "smtp",
      timeoutMs,
      content: targetContent,
      smtpCfg: Object.freeze(smtpCfg),
    })
  }
  throw new Error(`token "${tokenName}" target[${idx}] has unsupported type "${type}"`)
}

function normalizeTokenEntry(name, raw, bots, globalTokenRate, globalUrlRate, globalCb, env) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`token "${name}" must be a JSON object`)
  }
  const rawToken = raw.push_token ?? raw.pushToken
  if (rawToken != null && typeof rawToken !== "string") {
    throw new Error(`token "${name}" push_token must be a string`)
  }
  const pushToken = typeof rawToken === "string" ? rawToken.trim() : ""
  if (!pushToken) {
    throw new Error(`token "${name}" is missing push_token`)
  }
  if (isPlaceholderToken(pushToken)) {
    throw new Error(`token "${name}" uses a placeholder push_token; replace it with a random secret`)
  }
  const rawUrlToken = raw.url_token ?? raw.urlToken
  if (rawUrlToken != null && typeof rawUrlToken !== "string") {
    throw new Error(`token "${name}" url_token must be a string`)
  }
  const urlToken = typeof rawUrlToken === "string" ? rawUrlToken.trim() : ""
  if (urlToken && (!/^[A-Za-z0-9_-]{32,128}$/.test(urlToken) || isPlaceholderToken(urlToken))) {
    throw new Error(`token "${name}" url_token must be a random URL-safe secret of 32-128 characters`)
  }

  const rateLimit = parseRateLimitObj(
    raw.rate_limit ?? raw.rateLimit,
    globalTokenRate.perMinute,
    globalTokenRate.burst,
    `token "${name}" rate_limit`,
  )
  const rawUrlRl = raw.url_rate_limit ?? raw.urlRateLimit
  const urlRateLimit = rawUrlRl != null
    ? parseRateLimitObj(rawUrlRl, globalUrlRate.perMinute, globalUrlRate.burst, `token "${name}" url_rate_limit`)
    : { ...globalUrlRate }

  const content = parseContentPolicy(raw)
  const circuitBreaker = parseCircuitBreakerConfig(raw.circuit_breaker ?? raw.circuitBreaker, globalCb)

  if (!Array.isArray(raw.targets) || raw.targets.length === 0) {
    throw new Error(`token "${name}" must define a non-empty targets array`)
  }
  const targets = raw.targets.map((t, i) => normalizeTarget(name, i, t, bots, content, env))

  return {
    name,
    tokenDigest: sha256Buf(pushToken),
    urlTokenDigest: urlToken ? sha256Buf(urlToken) : null,
    weakToken: pushToken.length < 16,
    rateLimit,
    urlRateLimit,
    perMinute: urlRateLimit.perMinute,
    burst: urlRateLimit.burst,
    content,
    circuitBreaker,
    targets,
    qqCfg: targets[0]?.type === "qq" ? targets[0].qqCfg : null,
  }
}

function normalizeLegacyChannel(name, raw, fallbackToken, legacyBots, legacyBotByKey, globalTokenRate, globalUrlRate, globalBotRate, globalCb) {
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

  const {
    push_token: _pt1, pushToken: _pt2,
    url_token: _ut1, urlToken: _ut2,
    rate_limit: _rl1, rateLimit: _rl2,
    url_rate_limit: _urlRl1, urlRateLimit: _urlRl2,
    title_prefix: _tp1, titlePrefix: _tp2,
    strip_urls: _su1, stripUrls: _su2,
    content: _c1,
    circuit_breaker: _cb1, circuitBreaker: _cb2,
    ...qqCfg
  } = raw

  const resolved = qqResolved(qqCfg)
  const botKey = JSON.stringify([
    resolved.appId,
    resolved.appSecret,
    qqCfg.server ?? "",
    qqCfg.sandbox ?? false,
    qqCfg.token_url ?? qqCfg.tokenUrl ?? "",
    qqCfg.allow_custom_server ?? qqCfg.allowCustomServer ?? false,
  ])
  let botId = legacyBotByKey.get(botKey)
  if (!botId) {
    let candidate = `bot_${resolved.appId}`
    let seq = 2
    while (legacyBots.has(candidate)) {
      candidate = `bot_${resolved.appId}_${seq++}`
    }
    botId = candidate
    legacyBotByKey.set(botKey, botId)
    const bot = normalizeBot(botId, qqCfg, globalBotRate, globalCb)
    legacyBots.set(botId, bot)
  }

  const content = parseContentPolicy(raw)
  const rawTokenRl = raw.rate_limit ?? raw.rateLimit
  const rawUrlRl = raw.url_rate_limit ?? raw.urlRateLimit
  const rateLimit = parseRateLimitObj(rawTokenRl, globalTokenRate.perMinute, globalTokenRate.burst, `channel "${name}" rate_limit`)
  const urlRateLimit = rawUrlRl != null
    ? parseRateLimitObj(rawUrlRl, globalUrlRate.perMinute, globalUrlRate.burst, `channel "${name}" url_rate_limit`)
    : rawTokenRl != null
      ? { ...rateLimit }
      : { ...globalUrlRate }

  const circuitBreaker = parseCircuitBreakerConfig(raw.circuit_breaker ?? raw.circuitBreaker, globalCb)
  const frozenQqCfg = Object.freeze({
    ...qqCfg,
    markdown: content.markdown,
    sanitize_urls: content.sanitizeUrls,
  })

  return {
    name,
    tokenDigest: sha256Buf(pushToken),
    urlTokenDigest: urlToken ? sha256Buf(urlToken) : null,
    weakToken: pushToken.length < 16,
    rateLimit,
    urlRateLimit,
    perMinute: urlRateLimit.perMinute,
    burst: urlRateLimit.burst,
    content,
    circuitBreaker,
    targets: [
      Object.freeze({
        type: "qq",
        botId,
        appId: resolved.appId,
        scene: resolved.scene,
        timeoutMs: DEFAULT_QQ_TARGET_TIMEOUT_MS,
        content,
        qqCfg: frozenQqCfg,
      }),
    ],
    qqCfg: frozenQqCfg,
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

  if (raw.tokens != null && raw.channels != null) {
    throw new Error("config cannot specify both tokens and legacy channels")
  }

  const envToken = String(env?.QQBOT_WEBHOOK_TOKEN ?? "").trim()
  const explicitDefault = raw.default_token ?? raw.defaultToken ?? raw.default_channel ?? raw.defaultChannel
  let defaultToken = "default"
  if (explicitDefault != null) {
    if (typeof explicitDefault !== "string") throw new Error("default_token must be a string")
    defaultToken = assertValidName("default_token", explicitDefault)
  }

  const globalTokenRate = parseRateLimitObj(
    raw.rate_limit ?? raw.rateLimit,
    DEFAULT_TOKEN_RATE_PER_MINUTE,
    DEFAULT_TOKEN_RATE_BURST,
    "config.rate_limit",
  )
  const globalUrlRate = (raw.url_rate_limit ?? raw.urlRateLimit) != null
    ? parseRateLimitObj(raw.url_rate_limit ?? raw.urlRateLimit, DEFAULT_URL_RATE_PER_MINUTE, DEFAULT_URL_RATE_BURST, "config.url_rate_limit")
    : (raw.rate_limit ?? raw.rateLimit) != null
      ? { ...globalTokenRate }
      : { perMinute: DEFAULT_URL_RATE_PER_MINUTE, burst: DEFAULT_URL_RATE_BURST }
  const globalBotRate = parseRateLimitObj(
    raw.bot_rate_limit ?? raw.botRateLimit,
    DEFAULT_BOT_RATE_PER_MINUTE,
    DEFAULT_BOT_RATE_BURST,
    "config.bot_rate_limit",
  )
  const globalCb = parseCircuitBreakerConfig(raw.circuit_breaker ?? raw.circuitBreaker)

  const bots = new Map()
  const tokens = new Map()
  let schemaVersion = "v1"

  if (raw.tokens != null) {
    schemaVersion = "v2"
    if (typeof raw.tokens !== "object" || Array.isArray(raw.tokens)) {
      throw new Error("config.tokens must be a JSON object")
    }
    if (raw.bots != null) {
      if (typeof raw.bots !== "object" || Array.isArray(raw.bots)) {
        throw new Error("config.bots must be a JSON object")
      }
      for (const [botId, entry] of Object.entries(raw.bots)) {
        const cleanId = assertValidName("bot id", botId)
        if (bots.has(cleanId)) throw new Error(`duplicate bot id: "${cleanId}"`)
        bots.set(cleanId, normalizeBot(cleanId, entry, globalBotRate, globalCb))
      }
    }
    for (const [name, entry] of Object.entries(raw.tokens)) {
      const cleanName = assertValidName("token name", name)
      if (tokens.has(cleanName)) throw new Error(`duplicate token name: "${cleanName}"`)
      tokens.set(cleanName, normalizeTokenEntry(cleanName, entry, bots, globalTokenRate, globalUrlRate, globalCb, env))
    }
    if (tokens.size === 0) throw new Error("at least one token must be configured")
    if (explicitDefault != null && !tokens.has(defaultToken)) {
      throw new Error(`default_token "${defaultToken}" is not defined in tokens`)
    }
  } else if (raw.channels != null) {
    if (typeof raw.channels !== "object" || Array.isArray(raw.channels)) {
      throw new Error("config.channels must be a JSON object")
    }
    const legacyBotByKey = new Map()
    for (const [name, entry] of Object.entries(raw.channels)) {
      const cleanName = assertValidName("channel name", name)
      if (tokens.has(cleanName)) throw new Error(`duplicate channel name: "${cleanName}"`)
      tokens.set(
        cleanName,
        normalizeLegacyChannel(cleanName, entry, "", bots, legacyBotByKey, globalTokenRate, globalUrlRate, globalBotRate, globalCb),
      )
    }
    if (tokens.size === 0) throw new Error("at least one channel must be configured")
    if (!tokens.has(defaultToken)) {
      throw new Error(`default_channel "${defaultToken}" is not defined in channels`)
    }
  } else {
    // Backward-compatible single-channel qqbot.json
    const legacyBotByKey = new Map()
    tokens.set(
      defaultToken,
      normalizeLegacyChannel(defaultToken, raw, envToken, bots, legacyBotByKey, globalTokenRate, globalUrlRate, globalBotRate, globalCb),
    )
  }

  const urlTokenDigests = new Set()
  const pushTokenCounts = new Map()
  for (const tk of tokens.values()) {
    const pKey = tk.tokenDigest.toString("hex")
    pushTokenCounts.set(pKey, (pushTokenCounts.get(pKey) ?? 0) + 1)
  }
  for (const tk of tokens.values()) {
    if (tk.urlTokenDigest) {
      const key = tk.urlTokenDigest.toString("hex")
      if (urlTokenDigests.has(key)) throw new Error("url_token values must be unique across tokens")
      if (pushTokenCounts.has(key)) throw new Error("url_token must not match any push_token")
      urlTokenDigests.add(key)
    }
    tk.uniquePushToken = pushTokenCounts.get(tk.tokenDigest.toString("hex")) === 1
  }

  const effectiveDefaultToken = tokens.has(defaultToken) ? defaultToken : [...tokens.keys()][0]

  let anonymousPush = {
    enabled: false,
    channel: effectiveDefaultToken,
    perMinute: DEFAULT_ANONYMOUS_RATE_PER_MINUTE,
    burst: DEFAULT_ANONYMOUS_RATE_BURST,
  }
  const anon = raw.anonymous_push ?? raw.anonymousPush
  if (anon != null) {
    if (typeof anon !== "object" || Array.isArray(anon)) {
      throw new Error("config.anonymous_push must be a JSON object")
    }
    const enabled = anon.enabled === true
    const targetName = String(anon.token ?? anon.channel ?? effectiveDefaultToken).trim()
    if (enabled && !tokens.has(targetName)) {
      throw new Error(`anonymous_push target "${targetName}" is not defined`)
    }
    const rawRate = anon.rate_limit ?? anon.rateLimit ?? {}
    if (rawRate != null && (typeof rawRate !== "object" || Array.isArray(rawRate))) {
      throw new Error("anonymous_push.rate_limit must be a JSON object")
    }
    const perMinute = positiveInt(rawRate?.per_minute ?? rawRate?.perMinute, DEFAULT_ANONYMOUS_RATE_PER_MINUTE)
    const burst = positiveInt(rawRate?.burst, DEFAULT_ANONYMOUS_RATE_BURST)
    if (perMinute > 10 || burst > 3) {
      throw new Error("anonymous_push rate limit cannot exceed 10 per minute or burst 3")
    }
    anonymousPush = { enabled, channel: targetName, perMinute, burst }
  }

  let stats = { file: "", flushIntervalMs: DEFAULT_STATS_FLUSH_MS, httpEndpoint: false }
  if (raw.stats != null) {
    if (typeof raw.stats !== "object" || Array.isArray(raw.stats)) {
      throw new Error("config.stats must be a JSON object")
    }
    const statsFile = typeof raw.stats.file === "string" ? raw.stats.file.trim() : ""
    const flushIntervalMs = positiveInt(
      raw.stats.flush_interval_ms ?? raw.stats.flushIntervalMs,
      DEFAULT_STATS_FLUSH_MS,
    )
    const httpEndpoint = raw.stats.http_endpoint === true || raw.stats.httpEndpoint === true
    stats = { file: statsFile, flushIntervalMs, httpEndpoint }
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
    schemaVersion,
    listen: String(raw.listen ?? DEFAULT_LISTEN),
    defaultToken: effectiveDefaultToken,
    defaultChannel: effectiveDefaultToken,
    maxBodyBytes: positiveInt(raw.max_body_bytes ?? raw.maxBodyBytes, DEFAULT_MAX_BODY_BYTES),
    maxMessageChars: positiveInt(raw.max_message_chars ?? raw.maxMessageChars, DEFAULT_MAX_MESSAGE_CHARS),
    maxInflight: positiveInt(raw.max_inflight ?? raw.maxInflight, DEFAULT_MAX_INFLIGHT),
    smtpMaxInflight: positiveInt(raw.smtp_max_inflight ?? raw.smtpMaxInflight, DEFAULT_SMTP_MAX_INFLIGHT),
    sendTimeoutMs: positiveInt(raw.send_timeout_ms ?? raw.sendTimeoutMs, DEFAULT_SEND_TIMEOUT_MS),
    anonymousPush,
    stats,
    tls,
    bots,
    tokens,
    channels: tokens,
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

export function createCircuitBreaker(cfg, nowFn = Date.now) {
  const enabled = cfg?.enabled !== false
  const failureThreshold = positiveInt(cfg?.failureThreshold, DEFAULT_CB_FAILURE_THRESHOLD)
  const riskThreshold = positiveInt(cfg?.riskThreshold, DEFAULT_CB_RISK_THRESHOLD)
  const cooldownMs = positiveInt(cfg?.cooldownMs, DEFAULT_CB_COOLDOWN_MS)
  const maxCooldownMs = Math.max(cooldownMs, positiveInt(cfg?.maxCooldownMs, DEFAULT_CB_MAX_COOLDOWN_MS))
  const riskCodes = cfg?.riskCodes instanceof Set ? cfg.riskCodes : DEFAULT_QQ_RISK_CODES

  let state = "closed" // "closed" | "open" | "half_open"
  let failures = 0
  let riskFailures = 0
  let tripCount = 0
  let openUntil = 0
  let probeInFlight = false
  let cycleEpoch = 1
  let probeSeq = 0
  let activeProbeToken = 0

  const trip = (now) => {
    tripCount++
    const factor = Math.min(32, 2 ** Math.max(0, tripCount - 1))
    const waitMs = Math.min(maxCooldownMs, cooldownMs * factor)
    state = "open"
    openUntil = now + waitMs
    probeInFlight = false
    activeProbeToken = 0
    cycleEpoch++
    failures = 0
    riskFailures = 0
  }

  return {
    get state() {
      if (!enabled) return "closed"
      if (state === "open" && nowFn() >= openUntil) return "half_open"
      return state
    },
    peekBlocked() {
      if (!enabled) return { blocked: false, state: "closed", retryAfterSec: 0 }
      const now = nowFn()
      if (state === "open" && now < openUntil) {
        return {
          blocked: true,
          state: "open",
          retryAfterSec: Math.max(1, Math.ceil((openUntil - now) / 1000)),
        }
      }
      if (state === "half_open" && probeInFlight) {
        return { blocked: true, state: "half_open", retryAfterSec: 1 }
      }
      return { blocked: false, state: this.state, retryAfterSec: 0 }
    },
    beforeRequest() {
      if (!enabled) return { allowed: true, state: "closed", retryAfterSec: 0, probeToken: 0, epoch: cycleEpoch }
      const now = nowFn()
      if (state === "closed") {
        return { allowed: true, state: "closed", retryAfterSec: 0, probeToken: 0, epoch: cycleEpoch }
      }
      if (state === "open") {
        if (now < openUntil) {
          return {
            allowed: false,
            state: "open",
            retryAfterSec: Math.max(1, Math.ceil((openUntil - now) / 1000)),
            probeToken: 0,
            epoch: cycleEpoch,
          }
        }
        state = "half_open"
        probeInFlight = true
        activeProbeToken = ++probeSeq
        return { allowed: true, state: "half_open", retryAfterSec: 0, probeToken: activeProbeToken, epoch: cycleEpoch }
      }
      if (probeInFlight) {
        return { allowed: false, state: "half_open", retryAfterSec: 1, probeToken: 0, epoch: cycleEpoch }
      }
      probeInFlight = true
      activeProbeToken = ++probeSeq
      return { allowed: true, state: "half_open", retryAfterSec: 0, probeToken: activeProbeToken, epoch: cycleEpoch }
    },
    recordSuccess(probeToken = 0, reqEpoch = null) {
      if (!enabled) return "closed"
      if (state === "open") return state
      if (state === "half_open") {
        if (!(probeToken > 0 && probeToken === activeProbeToken)) return state
        cycleEpoch++
      } else if (reqEpoch != null && reqEpoch !== cycleEpoch) {
        return state
      }
      state = "closed"
      failures = 0
      riskFailures = 0
      tripCount = 0
      openUntil = 0
      probeInFlight = false
      activeProbeToken = 0
      return state
    },
    releaseProbe(probeToken = 0) {
      if (!enabled) return "closed"
      if (state === "half_open" && probeToken > 0 && probeToken === activeProbeToken) {
        probeInFlight = false
        activeProbeToken = 0
      }
      return state
    },
    recordFailure({ isRisk = false, isTimeout = false, probeToken = 0, epoch = null } = {}) {
      if (!enabled) return "closed"
      if (state === "open") return state
      const now = nowFn()
      if (state === "half_open") {
        if (!(probeToken > 0 && probeToken === activeProbeToken)) return state
        trip(now)
        return state
      }
      if (epoch != null && epoch !== cycleEpoch) return state
      if (isTimeout && !isRisk) return state
      failures++
      if (isRisk) riskFailures++
      if (riskFailures >= riskThreshold || failures >= failureThreshold) {
        trip(now)
      }
      return state
    },
  }
}

export function applyContentPolicy(message, policy) {
  let title = String(message?.title ?? "")
  let body = String(message?.body ?? "")
  if (policy?.stripUrls) {
    const strip = (s) =>
      String(s)
        .replace(/(?:https?:\/\/|www\.)[^\s<>()]+/gi, "")
        .replace(/[ \t]{2,}/g, " ")
        .replace(/[ \t]+\n/g, "\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim()
    title = strip(title)
    body = strip(body)
    if (!title && !body) body = "[link removed]"
  }
  if (policy?.titlePrefix) {
    const prefix = policy.titlePrefix
    if (title) {
      if (!title.startsWith(prefix)) title = `${prefix}${title}`
    } else {
      title = prefix.trim()
    }
  }
  return { title, body }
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

function findUrlToken(tokens, provided) {
  if (typeof provided !== "string" || !/^[A-Za-z0-9_-]{32,128}$/.test(provided)) return null
  const digest = sha256Buf(provided)
  let match = null
  for (const [name, tk] of tokens) {
    if (!tk.urlTokenDigest) continue
    if (timingSafeEqual(digest, tk.urlTokenDigest)) match = [name, tk]
  }
  return match
}

function findUniquePushToken(tokens, provided) {
  if (typeof provided !== "string" || !provided) return null
  const digest = sha256Buf(provided)
  let match = null
  for (const [name, tk] of tokens) {
    if (!tk.uniquePushToken) continue
    if (timingSafeEqual(digest, tk.tokenDigest)) match = [name, tk]
  }
  return match
}

function isLoopbackAddress(addr) {
  if (typeof addr !== "string") return false
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1"
}

const LOOPBACK_HOST_RE = /^(?:127\.0\.0\.1|localhost|\[(?:::1|::ffff:127\.0\.0\.1)\])(?::(\d{1,5}))?$/
const PROXY_HEADERS = ["x-forwarded-for", "forwarded", "x-real-ip", "x-forwarded-host", "via"]

function isLoopbackHostHeader(hostHeader) {
  if (typeof hostHeader !== "string" || !hostHeader.trim()) return false
  const m = LOOPBACK_HOST_RE.exec(hostHeader.trim().toLowerCase())
  if (!m) return false
  if (m[1] != null) {
    const port = Number(m[1])
    if (!Number.isInteger(port) || port < 1 || port > 65535) return false
  }
  return true
}

function hasProxyHeaders(req) {
  for (const h of PROXY_HEADERS) {
    if (req.headers[h] != null) return true
  }
  return false
}

export function classifyQqFailure(result, riskCodes = DEFAULT_QQ_RISK_CODES, aborted = false) {
  if (aborted) return "aborted"
  if (result?.timedOut) return "timeout"
  if (Number.isInteger(result?.code) && DEFAULT_QQ_CONTENT_REJECT_CODES.has(result.code)) {
    return "content_rejected"
  }
  if (result?.status === 429 || (Number.isInteger(result?.code) && riskCodes.has(result.code))) {
    return "bot_risk"
  }
  return "upstream_error"
}

function readBodyLimited(req, maxBytes, signal) {
  return new Promise((resolveBody, rejectBody) => {
    if (signal?.aborted) {
      rejectBody(Object.assign(new Error("client aborted"), { code: "CLIENT_ABORTED" }))
      return
    }
    const cl = req.headers["content-length"]
    if (typeof cl === "string" && /^\d+$/.test(cl.trim()) && Number(cl.trim()) > maxBytes) {
      req.on("error", () => {})
      req.pause()
      rejectBody(Object.assign(new Error("payload too large"), { code: "PAYLOAD_TOO_LARGE" }))
      return
    }
    const chunks = []
    let total = 0
    let done = false
    const cleanup = () => {
      req.removeListener("data", onData)
      req.removeListener("end", onEnd)
      req.removeListener("error", onError)
      req.removeListener("aborted", onAborted)
      req.removeListener("close", onClose)
      signal?.removeEventListener("abort", onSignalAbort)
    }
    const onData = (chunk) => {
      if (done) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      total += buf.length
      if (total > maxBytes) {
        done = true
        cleanup()
        req.on("error", () => {})
        req.pause()
        rejectBody(Object.assign(new Error("payload too large"), { code: "PAYLOAD_TOO_LARGE" }))
        return
      }
      chunks.push(buf)
    }
    const onEnd = () => {
      if (done) return
      done = true
      cleanup()
      resolveBody(Buffer.concat(chunks).toString("utf8"))
    }
    const onError = (err) => {
      if (done) return
      done = true
      cleanup()
      rejectBody(err)
    }
    const onAborted = () => {
      if (done) return
      done = true
      cleanup()
      rejectBody(Object.assign(new Error("client aborted"), { code: "CLIENT_ABORTED" }))
    }
    const onClose = () => {
      if (done || req.complete) return
      done = true
      cleanup()
      rejectBody(Object.assign(new Error("connection closed"), { code: "CLIENT_ABORTED" }))
    }
    const onSignalAbort = () => {
      if (done) return
      done = true
      cleanup()
      req.on("error", () => {})
      req.pause()
      rejectBody(Object.assign(new Error("aborted"), { code: "CLIENT_ABORTED" }))
    }
    req.on("data", onData)
    req.on("end", onEnd)
    req.on("error", onError)
    req.on("aborted", onAborted)
    req.on("close", onClose)
    signal?.addEventListener("abort", onSignalAbort, { once: true })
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

function formatErrorTag(type, result) {
  if (result?.timedOut) return "timeout"
  if (type === "qq") {
    if (Number.isInteger(result?.code)) return `qq:${result.code}`
    if (Number.isInteger(result?.status)) return `http:${result.status}`
    return "qq_failed"
  }
  if (Number.isInteger(result?.status)) return `smtp:${result.status}`
  return "smtp_failed"
}

export function createWebhookServer(config, deps = {}) {
  const sendQqFn = deps.sendFn ?? deps.sendQqFn ?? sendQqBot
  const sendSmtpFn = deps.sendSmtpFn ?? sendSmtp
  const nowFn = deps.nowFn ?? Date.now
  const logFn = deps.logFn ?? ((line) => console.log(line))

  const tokensMap = config.tokens ?? config.channels
  const botsMap = config.bots ?? new Map()

  // Token-level rate limiters (header & url) and circuit breakers
  const tokenHeaderBuckets = new Map()
  const tokenUrlBuckets = new Map()
  const tokenBreakers = new Map()
  for (const [name, tk] of tokensMap.entries()) {
    const hRl = tk.rateLimit ?? { perMinute: DEFAULT_TOKEN_RATE_PER_MINUTE, burst: DEFAULT_TOKEN_RATE_BURST }
    const uRl = tk.urlRateLimit ?? { perMinute: tk.perMinute ?? DEFAULT_URL_RATE_PER_MINUTE, burst: tk.burst ?? DEFAULT_URL_RATE_BURST }
    tokenHeaderBuckets.set(name, createTokenBucket(hRl.perMinute, hRl.burst, nowFn))
    tokenUrlBuckets.set(name, createTokenBucket(uRl.perMinute, uRl.burst, nowFn))
    tokenBreakers.set(name, createCircuitBreaker(tk.circuitBreaker, nowFn))
  }

  // Bot-level rate limiters & circuit breakers aggregated by app_id
  const botLimitByAppId = new Map()
  const botCbByAppId = new Map()
  const botIdsByAppId = new Map()
  for (const bot of botsMap.values()) {
    const ids = botIdsByAppId.get(bot.appId) ?? []
    ids.push(bot.id)
    botIdsByAppId.set(bot.appId, ids)

    const prevRl = botLimitByAppId.get(bot.appId)
    if (!prevRl) {
      botLimitByAppId.set(bot.appId, { ...bot.rateLimit })
    } else {
      botLimitByAppId.set(bot.appId, {
        perMinute: Math.min(prevRl.perMinute, bot.rateLimit.perMinute),
        burst: Math.min(prevRl.burst, bot.rateLimit.burst),
      })
    }
    const prevCb = botCbByAppId.get(bot.appId)
    if (!prevCb) {
      botCbByAppId.set(bot.appId, { ...bot.circuitBreaker, riskCodes: new Set(bot.circuitBreaker.riskCodes) })
    } else if (bot.circuitBreaker.enabled && !prevCb.enabled) {
      botCbByAppId.set(bot.appId, { ...bot.circuitBreaker, riskCodes: new Set(bot.circuitBreaker.riskCodes) })
    } else if (bot.circuitBreaker.enabled && prevCb.enabled) {
      const mergedCodes = new Set([...prevCb.riskCodes, ...bot.circuitBreaker.riskCodes])
      botCbByAppId.set(bot.appId, {
        enabled: true,
        failureThreshold: Math.min(prevCb.failureThreshold, bot.circuitBreaker.failureThreshold),
        riskThreshold: Math.min(prevCb.riskThreshold, bot.circuitBreaker.riskThreshold),
        cooldownMs: Math.max(prevCb.cooldownMs, bot.circuitBreaker.cooldownMs),
        maxCooldownMs: Math.max(prevCb.maxCooldownMs, bot.circuitBreaker.maxCooldownMs),
        riskCodes: mergedCodes,
      })
    }
  }
  const botBuckets = new Map()
  const botBreakers = new Map()
  for (const [appId, rl] of botLimitByAppId.entries()) {
    botBuckets.set(appId, createTokenBucket(rl.perMinute, rl.burst, nowFn))
    botBreakers.set(appId, createCircuitBreaker(botCbByAppId.get(appId), nowFn))
  }

  const anonymousBucket = createTokenBucket(
    config.anonymousPush?.perMinute ?? DEFAULT_ANONYMOUS_RATE_PER_MINUTE,
    config.anonymousPush?.burst ?? DEFAULT_ANONYMOUS_RATE_BURST,
    nowFn,
  )

  const stats = deps.statsTracker ?? createStatsTracker({
    filePath: config.stats?.file || "",
    flushIntervalMs: config.stats?.flushIntervalMs ?? DEFAULT_STATS_FLUSH_MS,
    nowFn,
  })
  stats.initNames([...tokensMap.keys()], [...botsMap.keys()])
  stats.start()

  const setAppCircuitState = (appId, state) => {
    const ids = botIdsByAppId.get(appId)
    if (!ids) return
    for (const id of ids) stats.setBotCircuit(id, state)
  }

  let inFlight = 0
  let smtpInFlight = 0
  let shuttingDown = false
  let shutdownPromise = null
  const drainWaiters = []
  const notifyDrained = () => {
    if (inFlight > 0) return
    if (shuttingDown) server.closeIdleConnections?.()
    while (drainWaiters.length > 0) drainWaiters.shift()()
  }
  const activeControllers = new Set()

  const logEvent = (reqId, tokenName, status, startedAt, errCode = "", extra = {}) => {
    const entry = {
      ts: new Date(nowFn()).toISOString(),
      req_id: reqId,
      token: tokenName || "-",
      channel: tokenName || "-",
      status,
      ms: Math.max(0, nowFn() - startedAt),
    }
    if (errCode) entry.error = errCode
    if (typeof extra.upstreamStatus === "number" && Number.isFinite(extra.upstreamStatus)) {
      entry.upstream_status = extra.upstreamStatus
    }
    if (typeof extra.qqCode === "number" && Number.isInteger(extra.qqCode)) {
      entry.qq_code = extra.qqCode
    }
    if (Array.isArray(extra.targets) && extra.targets.length > 0) {
      entry.targets = extra.targets
    }
    logFn(JSON.stringify(entry))
  }

  const requestHandler = async (req, res) => {
    const startedAt = nowFn()
    const reqId = randomUUID().slice(0, 8)
    const reply = (status, obj, extraHeaders = {}) =>
      sendJson(res, status, obj, {
        "x-request-id": reqId,
        ...(shuttingDown ? { connection: "close" } : {}),
        ...extraHeaders,
      })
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

    if (pathname === "/stats") {
      if (
        !config.stats?.httpEndpoint ||
        !isLoopbackAddress(req.socket?.remoteAddress) ||
        !isLoopbackHostHeader(req.headers.host) ||
        hasProxyHeaders(req)
      ) {
        reply(404, { ok: false, error: "not found" })
        return
      }
      if (req.method !== "GET") {
        reply(405, { ok: false, error: "method not allowed" }, { allow: "GET" })
        return
      }
      for (const [name, br] of tokenBreakers.entries()) stats.setTokenCircuit(name, br.state)
      for (const [appId, br] of botBreakers.entries()) setAppCircuitState(appId, br.state)
      reply(200, { ok: true, ...stats.snapshot() })
      return
    }

    let route = null
    if (pathname === "/push") {
      route = { kind: "push_default", tokenName: config.defaultToken ?? config.defaultChannel }
    } else if (pathname.startsWith("/push/")) {
      const rest = pathname.slice("/push/".length)
      if (!rest || rest.includes("/")) {
        reply(404, { ok: false, error: "not found" })
        return
      }
      try {
        route = { kind: "push_named", tokenName: decodeURIComponent(rest) }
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
    let tokenName = route.tokenName || "unknown"
    let tokenEntry = null
    let authMode = ""
    let hasQuerySecret = false
    for (const key of urlObj.searchParams.keys()) {
      const k = key.toLowerCase()
      if (k === "token" || k === "auth") {
        hasQuerySecret = true
        break
      }
    }
    if (hasQuerySecret) {
      reply(401, { ok: false, error: "unauthorized" })
      logEvent(reqId, "unknown", 401, startedAt, "unauthorized")
      return
    }

    if (route.kind === "url") {
      if (!auth.present) {
        const found = findUrlToken(tokensMap, route.capability)
        if (found) {
          ;[tokenName, tokenEntry] = found
          authMode = "url"
        }
      }
    } else if (auth.present) {
      if (auth.ok) {
        if (route.kind === "push_named") {
          const candidate = tokensMap.get(tokenName) ?? null
          if (candidate && tokenEquals(auth.token, candidate.tokenDigest)) {
            tokenEntry = candidate
            authMode = "header"
          }
        } else {
          // POST /push: try default token first, then fall back to unique push_token auto-routing.
          const def = tokensMap.get(tokenName) ?? null
          if (def && tokenEquals(auth.token, def.tokenDigest)) {
            tokenEntry = def
            authMode = "header"
          } else {
            const matched = findUniquePushToken(tokensMap, auth.token)
            if (matched) {
              ;[tokenName, tokenEntry] = matched
              authMode = "header"
            }
          }
        }
      }
    } else if (route.kind === "push_default" && config.anonymousPush?.enabled) {
      tokenName = config.anonymousPush.token ?? config.anonymousPush.channel
      tokenEntry = tokensMap.get(tokenName) ?? null
      if (tokenEntry) authMode = "anonymous"
    }

    if (!tokenEntry || !authMode) {
      reply(401, { ok: false, error: "unauthorized" })
      logEvent(reqId, "unknown", 401, startedAt, "unauthorized")
      return
    }

    // Content-Type check before reading body or consuming quota.
    const media = String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase()
    if (media !== "application/json" && media !== "text/plain") {
      reply(415, { ok: false, error: "unsupported media type" })
      logEvent(reqId, tokenName, 415, startedAt, "unsupported media type")
      return
    }

    // Global shutdown / concurrency guard before consuming per-token rate quota.
    if (shuttingDown || inFlight >= config.maxInflight) {
      reply(503, { ok: false, error: "service busy" })
      logEvent(reqId, tokenName, 503, startedAt, shuttingDown ? "shutting down" : "max inflight")
      return
    }

    // Fast-fail if token circuit breaker is currently open (before reading body or consuming rate quota).
    // Do not acquire half_open probe yet; acquire it only after body validation succeeds.
    const tokenBreaker = tokenBreakers.get(tokenName)
    if (tokenBreaker) {
      const peek = tokenBreaker.peekBlocked()
      stats.setTokenCircuit(tokenName, peek.state)
      if (peek.blocked) {
        stats.recordTokenBlocked(tokenName, "circuit_open", "token_circuit_open")
        reply(503, { ok: false, error: "circuit breaker open" }, { "retry-after": String(peek.retryAfterSec) })
        logEvent(reqId, tokenName, 503, startedAt, "token_circuit_open")
        return
      }
    }

    // Token-level rate limit (covers Bearer / X-Push-Token, /hook/, and anonymous).
    let bucket = null
    let rateLabel = ""
    if (authMode === "url") {
      bucket = tokenUrlBuckets.get(tokenName)
      rateLabel = "url_token_rate_limited"
    } else if (authMode === "anonymous") {
      bucket = anonymousBucket
      rateLabel = "anonymous_rate_limited"
    } else {
      bucket = tokenHeaderBuckets.get(tokenName)
      rateLabel = "token_rate_limited"
    }
    if (bucket) {
      const rl = bucket.take()
      if (!rl.allowed) {
        stats.recordTokenBlocked(tokenName, "rate_limited", rateLabel)
        reply(429, { ok: false, error: "rate limit exceeded" }, { "retry-after": String(rl.retryAfterSec) })
        logEvent(reqId, tokenName, 429, startedAt, rateLabel)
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
    let tokenProbeToken = 0
    let tokenBreakerEpoch = null
    let tokenBreakerSettled = false

    try {
      let rawBody
      try {
        rawBody = await readBodyLimited(req, config.maxBodyBytes, ac.signal)
      } catch (e) {
        if (e?.code === "PAYLOAD_TOO_LARGE") {
          reply(413, { ok: false, error: "payload too large" }, { connection: "close" })
          logEvent(reqId, tokenName, 413, startedAt, "payload_too_large")
          return
        }
        if (e?.code === "CLIENT_ABORTED") {
          logEvent(reqId, tokenName, 499, startedAt, "client_aborted")
          return
        }
        reply(400, { ok: false, error: "failed to read request body" })
        logEvent(reqId, tokenName, 400, startedAt, "read_error")
        return
      }

      const parsed = parsePushBody(rawBody, req.headers["content-type"], config.maxMessageChars)
      if (!parsed.ok) {
        reply(parsed.status, { ok: false, error: parsed.error })
        logEvent(reqId, tokenName, parsed.status, startedAt, "invalid_payload")
        return
      }

      if (tokenBreaker) {
        const cb = tokenBreaker.beforeRequest()
        stats.setTokenCircuit(tokenName, cb.state)
        if (!cb.allowed) {
          stats.recordTokenBlocked(tokenName, "circuit_open", "token_circuit_open")
          reply(503, { ok: false, error: "circuit breaker open" }, { "retry-after": String(cb.retryAfterSec) })
          logEvent(reqId, tokenName, 503, startedAt, "token_circuit_open")
          return
        }
        tokenProbeToken = cb.probeToken
        tokenBreakerEpoch = cb.epoch
      }

      const targets = tokenEntry.targets
      const deadline = nowFn() + config.sendTimeoutMs
      const targetLogs = []
      const targetSummary = []

      let delivered = 0
      let circuitBlocked = 0
      let rateBlocked = 0
      let smtpBusyCount = 0
      let timedOutCount = 0
      let abortedCount = 0
      let nonTimeoutFailures = 0
      let sawTokenRiskFailure = false
      let maxRetryAfter = 1
      let firstErrorTag = ""
      let singleUpstreamStatus = null
      let singleQqCode = null

      for (let i = 0; i < targets.length; i++) {
        const tgt = targets[i]
        const leftMs = deadline - nowFn()

        if (ac.signal.aborted) {
          abortedCount++
          targetLogs.push({ i, type: tgt.type, ...(tgt.botId ? { bot: tgt.botId } : {}), ok: false, error: "client_aborted" })
          targetSummary.push({ index: i, type: tgt.type, ok: false, reason: "aborted" })
          continue
        }

        if (leftMs <= 0) {
          timedOutCount++
          if (!firstErrorTag) firstErrorTag = "budget_exhausted"
          targetLogs.push({ i, type: tgt.type, ...(tgt.botId ? { bot: tgt.botId } : {}), ok: false, error: "budget_exhausted" })
          targetSummary.push({ index: i, type: tgt.type, ok: false, reason: "timeout" })
          continue
        }

        const effectiveMsg = applyContentPolicy(
          { title: parsed.title, body: parsed.body },
          tgt.content ?? tokenEntry.content,
        )
        const targetConfiguredTimeout = tgt.timeoutMs ?? config.sendTimeoutMs
        const budgetTruncated = targets.length > 1 && leftMs < targetConfiguredTimeout
        const targetBudgetMs = Math.min(leftMs, targetConfiguredTimeout)

        if (tgt.type === "qq") {
          const bBreaker = botBreakers.get(tgt.appId)
          let botProbeToken = 0
          let botBreakerEpoch = null
          let botBreakerSettled = false
          try {
            if (bBreaker) {
              const cb = bBreaker.beforeRequest()
              setAppCircuitState(tgt.appId, cb.state)
              if (!cb.allowed) {
                circuitBlocked++
                maxRetryAfter = Math.max(maxRetryAfter, cb.retryAfterSec)
                if (!firstErrorTag) firstErrorTag = "bot_circuit_open"
                stats.recordBotOutcome(tgt.botId, "circuit_open", "bot_circuit_open")
                targetLogs.push({ i, type: "qq", bot: tgt.botId, ok: false, error: "bot_circuit_open" })
                targetSummary.push({ index: i, type: "qq", ok: false, reason: "circuit_open" })
                continue
              }
              botProbeToken = cb.probeToken
              botBreakerEpoch = cb.epoch
            }
            const bBucket = botBuckets.get(tgt.appId)
            if (bBucket) {
              const rl = bBucket.take()
              if (!rl.allowed) {
                rateBlocked++
                maxRetryAfter = Math.max(maxRetryAfter, rl.retryAfterSec)
                if (!firstErrorTag) firstErrorTag = "bot_rate_limited"
                stats.recordBotOutcome(tgt.botId, "rate_limited", "bot_rate_limited")
                targetLogs.push({ i, type: "qq", bot: tgt.botId, ok: false, error: "bot_rate_limited" })
                targetSummary.push({ index: i, type: "qq", ok: false, reason: "rate_limited" })
                continue
              }
            }

            let result
            try {
              result = await sendQqFn(tgt.qqCfg, effectiveMsg, { timeoutMs: targetBudgetMs, signal: ac.signal })
            } catch (e) {
              result = { ok: false, error: String(e?.message ?? e).slice(0, 200), timedOut: e?.name === "TimeoutError" }
            }

            if (result?.ok) {
              delivered++
              if (bBreaker) {
                botBreakerSettled = true
                setAppCircuitState(tgt.appId, bBreaker.recordSuccess(botProbeToken, botBreakerEpoch))
              }
              stats.recordBotOutcome(tgt.botId, "ok")
              targetLogs.push({ i, type: "qq", bot: tgt.botId, ok: true })
              targetSummary.push({ index: i, type: "qq", ok: true })
            } else {
              const kind = classifyQqFailure(result, botCbByAppId.get(tgt.appId)?.riskCodes, ac.signal.aborted)
              const tokenCustomRisk = Number.isInteger(result?.code) && tokenEntry.circuitBreaker?.riskCodes?.has(result.code)
              const tag = kind === "aborted" ? "client_aborted" : formatErrorTag("qq", result)
              if (!firstErrorTag) firstErrorTag = tag
              if (targets.length === 1) {
                singleUpstreamStatus = result?.status ?? null
                singleQqCode = result?.code ?? null
              }

              if (kind === "aborted") {
                abortedCount++
              } else if (kind === "timeout") {
                timedOutCount++
                if (bBreaker && !budgetTruncated) {
                  botBreakerSettled = true
                  setAppCircuitState(tgt.appId, bBreaker.recordFailure({ isRisk: false, isTimeout: true, probeToken: botProbeToken, epoch: botBreakerEpoch }))
                }
                if (!budgetTruncated) stats.recordBotOutcome(tgt.botId, "failed", tag)
              } else if (kind === "content_rejected") {
                // Content/URL rejection belongs to the calling Token, not the shared Bot.
                nonTimeoutFailures++
                sawTokenRiskFailure = true
              } else if (kind === "bot_risk") {
                nonTimeoutFailures++
                sawTokenRiskFailure = true
                if (bBreaker) {
                  botBreakerSettled = true
                  setAppCircuitState(tgt.appId, bBreaker.recordFailure({ isRisk: true, isTimeout: false, probeToken: botProbeToken, epoch: botBreakerEpoch }))
                }
                stats.recordBotOutcome(tgt.botId, "failed", tag)
              } else {
                nonTimeoutFailures++
                if (tokenCustomRisk) sawTokenRiskFailure = true
                if (bBreaker) {
                  botBreakerSettled = true
                  setAppCircuitState(tgt.appId, bBreaker.recordFailure({ isRisk: false, isTimeout: false, probeToken: botProbeToken, epoch: botBreakerEpoch }))
                }
                stats.recordBotOutcome(tgt.botId, "failed", tag)
              }

              const tEntry = {
                i,
                type: "qq",
                bot: tgt.botId,
                ok: false,
                error: kind === "timeout" ? (budgetTruncated ? "budget_exhausted" : "upstream_timeout") : kind === "aborted" ? "client_aborted" : "upstream_failed",
              }
              if (typeof result?.status === "number") tEntry.status = result.status
              if (Number.isInteger(result?.code)) tEntry.qq_code = result.code
              targetLogs.push(tEntry)
              targetSummary.push({ index: i, type: "qq", ok: false, reason: kind })
            }
          } finally {
            if (bBreaker && botProbeToken && !botBreakerSettled) {
              setAppCircuitState(tgt.appId, bBreaker.releaseProbe(botProbeToken))
            }
          }
        } else if (tgt.type === "smtp") {
          const smtpLimit = config.smtpMaxInflight ?? DEFAULT_SMTP_MAX_INFLIGHT
          if (smtpInFlight >= smtpLimit) {
            smtpBusyCount++
            if (!firstErrorTag) firstErrorTag = "smtp_busy"
            targetLogs.push({ i, type: "smtp", ok: false, error: "smtp_busy" })
            targetSummary.push({ index: i, type: "smtp", ok: false, reason: "smtp_busy" })
            continue
          }
          smtpInFlight++
          let result
          try {
            result = await sendSmtpFn(tgt.smtpCfg, effectiveMsg, { timeoutMs: targetBudgetMs, signal: ac.signal })
          } catch (e) {
            result = { ok: false, error: String(e?.message ?? e).slice(0, 200), timedOut: e?.name === "TimeoutError" }
          } finally {
            smtpInFlight--
          }
          if (result?.ok) {
            delivered++
            targetLogs.push({ i, type: "smtp", ok: true })
            targetSummary.push({ index: i, type: "smtp", ok: true })
          } else if (ac.signal.aborted) {
            abortedCount++
            targetLogs.push({ i, type: "smtp", ok: false, error: "client_aborted" })
            targetSummary.push({ index: i, type: "smtp", ok: false, reason: "aborted" })
          } else {
            const tag = formatErrorTag("smtp", result)
            if (!firstErrorTag) firstErrorTag = tag
            if (targets.length === 1) singleUpstreamStatus = result?.status ?? null
            if (result?.timedOut) timedOutCount++
            else nonTimeoutFailures++
            const tEntry = { i, type: "smtp", ok: false, error: result?.timedOut ? "upstream_timeout" : "smtp_failed" }
            if (typeof result?.status === "number") tEntry.status = result.status
            targetLogs.push(tEntry)
            targetSummary.push({ index: i, type: "smtp", ok: false, reason: result?.timedOut ? "timeout" : "smtp_failed" })
          }
        }
      }

      const total = targets.length
      const logExtra = total > 1
        ? { targets: targetLogs }
        : { upstreamStatus: singleUpstreamStatus, qqCode: singleQqCode }

      if (delivered === total) {
        if (tokenBreaker) {
          tokenBreakerSettled = true
          stats.setTokenCircuit(tokenName, tokenBreaker.recordSuccess(tokenProbeToken, tokenBreakerEpoch))
        }
        stats.recordTokenDelivery(tokenName, "ok")
        reply(200, total === 1 ? { ok: true } : { ok: true, delivered, total })
        logEvent(reqId, tokenName, 200, startedAt, "", total > 1 ? { targets: targetLogs } : {})
      } else if (delivered > 0) {
        if (tokenBreaker) {
          tokenBreakerSettled = true
          if (sawTokenRiskFailure) {
            stats.setTokenCircuit(tokenName, tokenBreaker.recordFailure({ isRisk: true, isTimeout: false, probeToken: tokenProbeToken, epoch: tokenBreakerEpoch }))
          } else {
            stats.setTokenCircuit(tokenName, tokenBreaker.recordSuccess(tokenProbeToken, tokenBreakerEpoch))
          }
        }
        stats.recordTokenDelivery(tokenName, "partial", firstErrorTag)
        reply(200, { ok: true, partial: true, delivered, total, failed: total - delivered, results: targetSummary })
        logEvent(reqId, tokenName, 200, startedAt, "partial_delivery", { targets: targetLogs })
      } else if (abortedCount === total) {
        logEvent(reqId, tokenName, 499, startedAt, "client_aborted", logExtra)
      } else if (nonTimeoutFailures > 0) {
        if (tokenBreaker) {
          tokenBreakerSettled = true
          stats.setTokenCircuit(
            tokenName,
            tokenBreaker.recordFailure({ isRisk: sawTokenRiskFailure, isTimeout: false, probeToken: tokenProbeToken, epoch: tokenBreakerEpoch }),
          )
        }
        stats.recordTokenDelivery(tokenName, "failed", firstErrorTag || "upstream_failed")
        reply(502, { ok: false, error: "upstream delivery failed" })
        logEvent(reqId, tokenName, 502, startedAt, "upstream_failed", logExtra)
      } else if (timedOutCount > 0) {
        if (tokenBreaker) {
          tokenBreakerSettled = true
          stats.setTokenCircuit(tokenName, tokenBreaker.recordFailure({ isRisk: false, isTimeout: true, probeToken: tokenProbeToken, epoch: tokenBreakerEpoch }))
        }
        stats.recordTokenDelivery(tokenName, "failed", firstErrorTag || "timeout")
        reply(504, { ok: false, error: "upstream timeout" })
        logEvent(reqId, tokenName, 504, startedAt, "upstream_timeout", logExtra)
      } else if (circuitBlocked > 0 && rateBlocked === 0 && smtpBusyCount === 0) {
        stats.recordTokenBlocked(tokenName, "circuit_open", firstErrorTag || "bot_circuit_open")
        reply(503, { ok: false, error: "circuit breaker open" }, { "retry-after": String(maxRetryAfter) })
        logEvent(reqId, tokenName, 503, startedAt, "bot_circuit_open", logExtra)
      } else if (rateBlocked > 0) {
        stats.recordTokenBlocked(tokenName, "rate_limited", firstErrorTag || "bot_rate_limited")
        reply(429, { ok: false, error: "rate limit exceeded" }, { "retry-after": String(maxRetryAfter) })
        logEvent(reqId, tokenName, 429, startedAt, firstErrorTag || "bot_rate_limited", logExtra)
      } else {
        stats.recordTokenDelivery(tokenName, "failed", firstErrorTag || "smtp_busy")
        reply(503, { ok: false, error: "service busy" })
        logEvent(reqId, tokenName, 503, startedAt, firstErrorTag || "smtp_busy", logExtra)
      }
    } finally {
      if (tokenBreaker && tokenProbeToken && !tokenBreakerSettled) {
        stats.setTokenCircuit(tokenName, tokenBreaker.releaseProbe(tokenProbeToken))
      }
      res.removeListener("close", onClose)
      activeControllers.delete(ac)
      inFlight--
      notifyDrained()
    }
  }

  const safeHandler = (req, res) => {
    Promise.resolve(requestHandler(req, res)).catch(() => {
      logEvent(randomUUID().slice(0, 8), "-", 500, nowFn(), "internal_error")
      try {
        sendJson(res, 500, { ok: false, error: "internal server error" })
      } catch {
        // ignore double-write errors
      }
    })
  }

  const server = config.tls
    ? createHttpsServer({ cert: config.tls.cert, key: config.tls.key, minVersion: "TLSv1.2" }, safeHandler)
    : createServer(safeHandler)

  server.headersTimeout = 10_000
  server.requestTimeout = Math.max(20_000, config.sendTimeoutMs + 5_000)
  server.keepAliveTimeout = 5_000
  server.statsTracker = stats

  server.beginShutdown = (drainTimeoutMs = 10_000) => {
    if (shutdownPromise) return shutdownPromise
    shuttingDown = true
    shutdownPromise = new Promise((resolveShutdown) => {
      let settled = false
      let serverClosed = false
      let timer = null
      const finish = () => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        stats.stop()
        resolveShutdown()
      }
      const maybeFinish = () => {
        if (serverClosed && inFlight === 0) finish()
      }
      drainWaiters.push(maybeFinish)
      timer = setTimeout(() => {
        for (const c of activeControllers) c.abort(new DOMException("Server shutting down", "AbortError"))
        server.closeAllConnections?.()
        finish()
      }, drainTimeoutMs)
      timer.unref?.()
      server.closeIdleConnections?.()
      server.close(() => {
        serverClosed = true
        maybeFinish()
      })
    })
    return shutdownPromise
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
          "  --config <file>       Server config JSON (v2 bots+tokens, legacy channels, or single qqbot.json)",
          `  --listen <host:port>  Override listen address (default: ${DEFAULT_LISTEN})`,
          "  --check               Validate config and exit without starting the server",
          "  -v, --version         Print version",
          "  -h, --help            Show help",
          "",
          "Routes:",
          "  /push requires an auth header unless anonymous_push is explicitly enabled (auto-routes by unique token or default)",
          "  /push/:channel always requires an auth header (matches token or channel name)",
          "  /hook/:url_token accepts a URL capability token and is rate limited",
          "  /stats (optional, loopback-only) returns JSON stats when stats.http_endpoint is true",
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
  for (const tk of config.tokens.values()) {
    if (tk.weakToken) {
      console.error(`警告: Token "${tk.name}" 的 push_token 长度小于 16，建议改用至少 32 字节随机密钥`)
    }
  }

  const scheme = config.tls ? "https" : "http"
  if (args.check) {
    console.log(
      `config ok: ${scheme}://${addr.host}:${addr.port} (${config.bots.size} bot(s), ${config.tokens.size} token(s), default=${config.defaultToken})`,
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

  server.on("error", (err) => {
    console.error(`监听失败 (${scheme}://${addr.host}:${addr.port}): ${err?.message ?? err}`)
    server.statsTracker?.stop?.()
    process.exit(1)
  })
  server.listen(addr.port, addr.host, () => {
    console.error(
      `qqbot-server ${SERVER_VERSION} listening on ${scheme}://${addr.host}:${addr.port} (${config.bots.size} bot(s), ${config.tokens.size} token(s))`,
    )
  })
}

if (isEntrypoint()) {
  main().catch((e) => {
    console.error("启动失败:", e?.message ?? e)
    process.exit(1)
  })
}
