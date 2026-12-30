// Standalone QQ Official Bot (QQ 开放平台机器人) push client.
// Zero dependencies; Node >= 20.3 (global fetch + AbortSignal.timeout).
// Supports c2c / group / channel / dms, native Markdown (msg_type: 2) with
// automatic plain-text fallback, URL sanitizing for QQ's URL filter, and a
// single-flight access_token cache with 401 / auth-code refresh.
// Extracted from x1BF52/magpie-notify-qqbot and x1BF52/tgq.
import { createHash } from "node:crypto"

export const QQ_TOKEN_URL = "https://api.bot.qq.com/app/getAppAccessToken"
export const QQ_TOKEN_HOSTS = new Set(["api.bot.qq.com", "bots.qq.com"])
export const QQ_API_HOSTS = new Set(["api.bot.qq.com", "sandbox.api.sgroup.qq.com"])
export const QQ_API_BASE = "https://api.bot.qq.com"
export const QQ_SANDBOX_BASE = "https://sandbox.api.sgroup.qq.com"
export const QQ_AUTH_CODES = new Set([11244, 11281, 11282])
export const QQ_MARKDOWN_FALLBACK_CODES = new Set([40054008])
export const QQ_SCENES = new Set(["c2c", "group", "channel", "dms"])
export const QQ_TIMEOUT = 10_000

// cacheKey -> { token, expiresAt, refreshAt, gen }
const qqTokens = new Map()
// cacheKey -> { promise, refresh, gen }
const qqInFlight = new Map()
let qqGenCounter = 0
let qqResetEpoch = 0

export function resetQqCache() {
  qqTokens.clear()
  qqInFlight.clear()
  qqGenCounter++
  qqResetEpoch++
}
export const resetChannels = resetQqCache

export function isValidHttpsUrl(raw) {
  try {
    const u = new URL(String(raw ?? "").trim())
    return u.protocol === "https:" && !u.username && !u.password && u.hostname.length > 0
  } catch {
    return false
  }
}

function truthy(v, fallback = false) {
  if (v == null) return fallback
  if (typeof v === "boolean") return v
  if (typeof v === "number") return Number.isFinite(v) ? v !== 0 : fallback
  if (typeof v !== "string") return fallback
  const t = v.trim().toLowerCase()
  if (["1", "true", "yes", "on"].includes(t)) return true
  if (["0", "false", "no", "off", ""].includes(t)) return false
  return fallback
}

function pick(obj, ...keys) {
  if (!obj || typeof obj !== "object") return undefined
  for (const k of keys) if (obj[k] != null) return obj[k]
  return undefined
}

// Accept both camelCase and snake_case keys (shared JSON config works in Python & Node).
export function qqResolved(c) {
  const appId = String(pick(c, "app_id", "appId") ?? "").trim()
  const appSecret = String(pick(c, "app_secret", "appSecret", "clientSecret", "client_secret") ?? "").trim()
  let scene = String(pick(c, "scene", "target_type", "targetType") ?? "").trim().toLowerCase()
  let target = String(pick(c, "target", "target_id", "targetId") ?? "").trim()
  const groupOpenid = String(pick(c, "group_openid", "groupOpenid") ?? "").trim()
  const channelId = String(pick(c, "channel_id", "channelId") ?? "").trim()
  const guildId = String(pick(c, "guild_id", "guildId") ?? "").trim()
  const userOpenid = String(pick(c, "openid", "user_openid", "userOpenid") ?? "").trim()
  if (!scene) {
    if (groupOpenid) scene = "group"
    else if (channelId) scene = "channel"
    else if (guildId) scene = "dms"
    else scene = "c2c"
  }
  if (!target) {
    if (scene === "group") target = groupOpenid
    else if (scene === "channel") target = channelId
    else if (scene === "dms") target = guildId
    else target = userOpenid
  }
  return { appId, appSecret, scene, target }
}

function resolveTokenUrl(raw) {
  const text = String(raw ?? "").trim()
  if (!text) return { url: QQ_TOKEN_URL, error: "" }
  if (!isValidHttpsUrl(text)) return { url: "", error: "invalid HTTPS URL" }
  let u
  try {
    u = new URL(text)
  } catch {
    return { url: "", error: "invalid HTTPS URL" }
  }
  const host = u.hostname.toLowerCase().replace(/\.$/, "")
  if (u.port || u.search || u.hash) return { url: "", error: "invalid token_url" }
  if (!QQ_TOKEN_HOSTS.has(host)) return { url: "", error: "invalid token_url host" }
  return { url: text.replace(/\/+$/, ""), error: "" }
}

function resolveApiBase(c) {
  const server = String(pick(c, "server") ?? "").trim()
  if (!server) {
    const sandbox = truthy(pick(c, "sandbox"), false)
    return { url: sandbox ? QQ_SANDBOX_BASE : QQ_API_BASE, error: "" }
  }
  if (!isValidHttpsUrl(server)) return { url: "", error: "invalid HTTPS URL" }
  let u
  try {
    u = new URL(server)
  } catch {
    return { url: "", error: "invalid HTTPS URL" }
  }
  if (u.search || u.hash) return { url: "", error: "invalid server URL" }
  const host = u.hostname.toLowerCase().replace(/\.$/, "")
  const allowCustom = truthy(pick(c, "allow_custom_server", "allowCustomServer"), false)
  if (!allowCustom && (u.port || !QQ_API_HOSTS.has(host))) return { url: "", error: "invalid server host" }
  return { url: server.replace(/\/+$/, ""), error: "" }
}

export function usable(c) {
  if (!c || typeof c !== "object") return false
  const tokenUrl = String(pick(c, "token_url", "tokenUrl") ?? "").trim()
  if (tokenUrl && resolveTokenUrl(tokenUrl).error) return false
  if (resolveApiBase(c).error) return false
  const { appId, appSecret, scene, target } = qqResolved(c)
  return !!appId && !!appSecret && !!target && target !== "." && target !== ".." && QQ_SCENES.has(scene)
}

// QQ Bot C2C/Group plain text rejects unwhitelisted URLs (code 40054005).
// Inserting a zero-width space inside http(s)://... keeps the text readable
// while preventing QQ's URL filter from rejecting notifications.
export function sanitizeQqUrls(text) {
  return String(text).replace(/(?:https?:\/\/|www\.)[^\s<>()]+/gi, (u) =>
    u.replace("://", ":\u200b//").replace(/\./g, ".\u200b"),
  )
}

// Format notification as QQ native Markdown (msg_type: 2).
// Converts single newlines in plain metadata lines to hard breaks so QQ
// doesn't collapse them onto one line, while leaving Markdown blocks untouched.
const MARKDOWN_BLOCK_RE = /^\s*(?:```|~~~|#|>|[-*+]\s|\d+\.\s|\|)/m

export function formatQqMarkdown(title, body) {
  const titleText = String(title ?? "").trim()
  const bodyText = String(body ?? "").replace(/\r\n?/g, "\n")
  if (!bodyText) return titleText ? `### ${titleText}` : ""
  const sep = bodyText.indexOf("\n\n")
  const head = sep >= 0 ? bodyText.slice(0, sep) : bodyText
  const rest = sep >= 0 ? bodyText.slice(sep + 2) : ""
  const headIsPlain = !MARKDOWN_BLOCK_RE.test(head)
  const mdHead = headIsPlain ? head.replace(/\n/g, "  \n") : head
  const parts = []
  if (titleText) parts.push(`### ${titleText}`)
  if (mdHead) parts.push(mdHead)
  if (rest) parts.push(rest)
  return parts.join("\n\n")
}

async function readJsonBody(res) {
  const raw = await res.text()
  if (raw.trim() === "") return { ok: true, data: null, raw }
  try {
    return { ok: true, data: JSON.parse(raw), raw }
  } catch {
    return { ok: false, data: null, raw }
  }
}

function codeToInt(code) {
  if (code == null || typeof code === "boolean") return undefined
  if (typeof code === "number") return Number.isFinite(code) && Number.isInteger(code) ? code : undefined
  const text = String(code).trim()
  if (!text) return undefined
  if (/^[+-]?\d+$/.test(text)) return Number(text)
  const num = Number(text)
  return Number.isFinite(num) && Number.isInteger(num) ? num : undefined
}

function combineSignals(signal, timeoutMs) {
  const timerSignal = AbortSignal.timeout(timeoutMs)
  return signal ? AbortSignal.any([signal, timerSignal]) : timerSignal
}

function isTimeoutError(err) {
  return err?.name === "TimeoutError" || err?.code === "ETIMEDOUT"
}

function awaitWithBudget(promise, remainingMs, signal) {
  if (remainingMs == null && !signal) return promise
  if (remainingMs != null && remainingMs <= 0) {
    return Promise.reject(new DOMException("The operation timed out", "TimeoutError"))
  }
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"))
  }
  return new Promise((resolve, reject) => {
    let settled = false
    let timer = null
    const cleanup = () => {
      if (timer) clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
    }
    const onAbort = () => {
      if (settled) return
      settled = true
      cleanup()
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"))
    }
    if (remainingMs != null) {
      timer = setTimeout(() => {
        if (settled) return
        settled = true
        cleanup()
        reject(new DOMException("The operation timed out", "TimeoutError"))
      }, remainingMs)
      timer.unref?.()
    }
    signal?.addEventListener("abort", onAbort, { once: true })
    promise.then(
      (v) => {
        if (settled) return
        settled = true
        cleanup()
        resolve(v)
      },
      (e) => {
        if (settled) return
        settled = true
        cleanup()
        reject(e)
      },
    )
  })
}

async function postJson(url, body, headers = {}, timeoutMs = QQ_TIMEOUT, signal = undefined) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json", ...headers },
    body: JSON.stringify(body),
    redirect: "error",
    signal: combineSignals(signal, timeoutMs),
  })
  const parsed = await readJsonBody(res)
  return { res, parsed }
}

function pickCodeField(data) {
  if (!data || typeof data !== "object") return undefined
  for (const key of ["code", "errcode", "err_code", "StatusCode"]) {
    const v = data[key]
    if (v == null) continue
    if (typeof v === "string" && v.trim() === "") continue
    return v
  }
  return undefined
}

function pickErrorText(data) {
  if (!data || typeof data !== "object") return undefined
  for (const key of ["msg", "errmsg", "description", "errorDescription", "message"]) {
    const v = data[key]
    if (typeof v === "string" && v.trim() !== "") return v
  }
  return undefined
}

function qqMessageResult(res, parsed) {
  const status = res.status
  if (!parsed.ok) {
    if (res.ok) return { ok: false, status, error: "invalid json response" }
    return { ok: false, status, error: String(parsed.raw || res.statusText || `HTTP ${status}`).slice(0, 200) }
  }
  const data = parsed.data
  const rawCode = pickCodeField(data)
  const hasCode = rawCode != null
  const intCode = hasCode ? codeToInt(rawCode) : undefined
  const codeOk = !hasCode || intCode === 0 || intCode === 200
  const okBody = !(data && typeof data === "object" && data.ok === false) && codeOk
  if (res.ok && okBody) return { ok: true, status }
  const msg = pickErrorText(data)
  const fallback = res.ok ? (hasCode ? `code ${rawCode}` : "request rejected") : res.statusText || `HTTP ${status}`
  return {
    ok: false,
    status,
    code: intCode,
    error: String(msg ?? fallback).slice(0, 200),
  }
}

export async function qqAccessToken(c, failedToken = null) {
  const { appId, appSecret } = qqResolved(c)
  if (!appId || !appSecret) return { ok: false, error: "QQ Bot 未配置 app_id 或 app_secret" }
  const tokenUrlRes = resolveTokenUrl(pick(c, "token_url", "tokenUrl"))
  if (tokenUrlRes.error) return { ok: false, error: tokenUrlRes.error }
  const tokenUrl = tokenUrlRes.url
  const secretHash = createHash("sha256").update(appSecret).digest("hex").slice(0, 16)
  const cacheKey = `${tokenUrl}|${appId}|${secretHash}`
  const now = Date.now()
  const cached = qqTokens.get(cacheKey)
  const pending = qqInFlight.get(cacheKey)
  if (failedToken) {
    if (cached && cached.token !== failedToken && now < cached.refreshAt) return { ok: true, token: cached.token }
    if (cached && cached.token === failedToken) qqTokens.delete(cacheKey)
    if (pending && pending.refresh) return pending.promise
  } else {
    if (cached && now < cached.refreshAt) return { ok: true, token: cached.token }
    if (pending) return pending.promise
  }
  const gen = ++qqGenCounter
  const resetEpoch = qqResetEpoch
  const entry = { promise: null, refresh: !!failedToken, gen }
  const job = (async () => {
    let res, parsed
    try {
      ;({ res, parsed } = await postJson(tokenUrl, { appId, clientSecret: appSecret }))
    } catch (e) {
      const out = { ok: false, error: String(e?.message ?? e).slice(0, 200) }
      if (isTimeoutError(e)) out.timedOut = true
      return out
    }
    if (!parsed.ok) return { ok: false, status: res.status, error: "invalid json response" }
    const data = parsed.data
    const token = typeof data?.access_token === "string" ? data.access_token.trim() : ""
    if (!res.ok || !token) {
      return {
        ok: false,
        status: res.status,
        error: String(data?.message || data?.msg || res.statusText || "failed to get QQ access_token").slice(0, 200),
      }
    }
    const rawTtl = Number(data?.expires_in)
    const ttl = Number.isFinite(rawTtl) && rawTtl > 0 ? Math.min(86400 * 7, Math.max(10, rawTtl)) : 7200
    const exp = Date.now() + ttl * 1000
    const refreshAt = exp - Math.min(60_000, Math.floor((ttl * 1000) / 2))
    if (qqResetEpoch === resetEpoch) {
      const prev = qqTokens.get(cacheKey)
      if (!prev || prev.gen <= gen) {
        qqTokens.delete(cacheKey)
        qqTokens.set(cacheKey, { token, expiresAt: exp, refreshAt, gen })
      }
      if (qqTokens.size > 50) {
        const tNow = Date.now()
        for (const [k, v] of qqTokens) if (v.expiresAt <= tNow) qqTokens.delete(k)
        while (qqTokens.size > 50) qqTokens.delete(qqTokens.keys().next().value)
      }
    }
    return { ok: true, token }
  })().finally(() => {
    if (qqInFlight.get(cacheKey) === entry) qqInFlight.delete(cacheKey)
  })
  entry.promise = job
  qqInFlight.set(cacheKey, entry)
  return job
}

function canFallbackFromMarkdown(res) {
  if (res.authError || !res.status || res.status === 429 || res.status >= 500) return false
  if (Number.isFinite(res.code) && QQ_MARKDOWN_FALLBACK_CODES.has(res.code)) return true
  if ((res.status === 400 || res.status === 403) && /\b(?:markdown|msg_type)\b/i.test(res.error || "")) {
    return true
  }
  return false
}

function cleanResult(res) {
  const out = { ok: !!res.ok }
  if (res.status != null) out.status = res.status
  if (Number.isInteger(res.code)) out.code = res.code
  if (res.timedOut) out.timedOut = true
  if (res.error) out.error = String(res.error).slice(0, 200)
  return out
}

// Send a message through QQ Official Bot API v2.
// channel: { app_id/appId, app_secret/appSecret, scene, target, sandbox?, markdown?, sanitize_urls?, server?, is_wakeup? }
// message: { title, body } or a plain string.
// opts: { timeoutMs?, signal? } overall time budget & cancellation.
// Never throws: returns { ok, status?, timedOut?, error? }.
export async function sendQqBot(c, message = {}, opts = {}) {
  try {
    return await _sendQqBot(c, message, opts)
  } catch (e) {
    const out = { ok: false, error: String(e?.message ?? e).slice(0, 200) }
    if (isTimeoutError(e)) out.timedOut = true
    return out
  }
}

async function _sendQqBot(c, message = {}, opts = {}) {
  if (!c || typeof c !== "object") return { ok: false, error: "channel not configured" }
  const msg = typeof message === "string" ? { title: "", body: message } : message || {}
  const title = String(msg.title ?? "")
  const body = String(msg.body ?? "")
  const signal = opts?.signal
  const budgetMs = opts?.timeoutMs != null && Number.isFinite(Number(opts.timeoutMs)) && Number(opts.timeoutMs) > 0
    ? Number(opts.timeoutMs)
    : null
  const deadline = budgetMs != null ? Date.now() + budgetMs : null
  const remainingMs = () => (deadline == null ? null : deadline - Date.now())
  const stepTimeoutMs = () => {
    const left = remainingMs()
    if (left == null) return QQ_TIMEOUT
    if (left <= 0) throw new DOMException("The operation timed out", "TimeoutError")
    return Math.min(QQ_TIMEOUT, left)
  }

  const tokenUrlRes = resolveTokenUrl(pick(c, "token_url", "tokenUrl"))
  if (tokenUrlRes.error) return { ok: false, error: tokenUrlRes.error }
  const apiBaseRes = resolveApiBase(c)
  if (apiBaseRes.error) return { ok: false, error: apiBaseRes.error }

  const { appId, appSecret, scene, target } = qqResolved(c)
  if (!appId || !appSecret || !target || target === "." || target === ".." || !QQ_SCENES.has(scene)) {
    return { ok: false, error: "channel not configured" }
  }

  const markdownFlag = truthy(pick(c, "markdown"), true)
  const sanitizeUrls = truthy(pick(c, "sanitize_urls", "sanitizeUrls"), true)
  const isWakeup = truthy(pick(c, "is_wakeup", "isWakeup"), false)

  const base = apiBaseRes.url
  const encodedTarget = encodeURIComponent(target)
  let path
  if (scene === "group") path = `/v2/groups/${encodedTarget}/messages`
  else if (scene === "channel") path = `/channels/${encodedTarget}/messages`
  else if (scene === "dms") path = `/dms/${encodedTarget}/messages`
  else path = `/v2/users/${encodedTarget}/messages`

  const isV2 = scene === "c2c" || scene === "group"
  const rawText = title && body ? `${title}\n${body}` : title || body
  const plainText = isV2 && sanitizeUrls ? sanitizeQqUrls(rawText) : rawText
  const wakeup = scene === "c2c" && isWakeup ? { is_wakeup: true } : {}
  const useMarkdown = isV2 && markdownFlag

  const postWithAuth = async (payload) => {
    let failedToken = null
    for (let attempt = 0; attempt < 2; attempt++) {
      if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError")
      const leftBeforeAuth = remainingMs()
      if (leftBeforeAuth != null && leftBeforeAuth <= 0) {
        throw new DOMException("The operation timed out", "TimeoutError")
      }
      const auth = await awaitWithBudget(qqAccessToken(c, failedToken), leftBeforeAuth, signal)
      if (!auth.ok) return { ok: false, status: auth.status, timedOut: !!auth.timedOut, error: auth.error, authError: true }
      const { res, parsed } = await postJson(
        `${base}${path}`,
        payload,
        { Authorization: `QQBot ${auth.token}` },
        stepTimeoutMs(),
        signal,
      )
      const out = qqMessageResult(res, parsed)
      if (out.ok) return { ok: true, status: out.status }
      const authFailed = out.status === 401 || (out.code != null && QQ_AUTH_CODES.has(out.code))
      if (!authFailed || attempt > 0) {
        return { ok: false, status: out.status, error: out.error, code: out.code, authError: authFailed }
      }
      failedToken = auth.token
    }
    return { ok: false, error: "QQ Bot send failed", authError: false }
  }

  if (useMarkdown) {
    const mdRes = await postWithAuth({ msg_type: 2, markdown: { content: formatQqMarkdown(title, body) }, ...wakeup })
    if (mdRes.ok || !canFallbackFromMarkdown(mdRes)) return cleanResult(mdRes)
    const plainRes = await postWithAuth({ msg_type: 0, content: plainText, ...wakeup })
    if (!plainRes.ok) {
      const out = {
        ok: false,
        status: plainRes.status,
        error: `markdown: ${mdRes.error || mdRes.status}; plain: ${plainRes.error || plainRes.status}`.slice(0, 200),
      }
      if (Number.isInteger(plainRes.code)) out.code = plainRes.code
      else if (Number.isInteger(mdRes.code)) out.code = mdRes.code
      if (plainRes.timedOut) out.timedOut = true
      return out
    }
    return { ok: true, status: plainRes.status }
  }

  const payload = isV2 ? { msg_type: 0, content: plainText, ...wakeup } : { content: rawText }
  return cleanResult(await postWithAuth(payload))
}

export const send = sendQqBot
