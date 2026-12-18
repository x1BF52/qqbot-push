// Zero-dependency QQ Official Bot QR-code binding protocol (compatible with
// @tencent-connect/qqbot-connector): creates a bind task on q.qq.com, polls
// until the user scans with mobile QQ, and decrypts the returned AppSecret
// via AES-256-GCM to obtain { appId, appSecret, userOpenid }.
// Extracted from x1BF52/magpie-notify-qqbot.
import { createDecipheriv, randomBytes } from "node:crypto"

export const BindStatus = { NONE: 0, PENDING: 1, COMPLETED: 2, EXPIRED: 3 }
export const QQ_BIND_HOSTS = new Set(["q.qq.com"])
const DEFAULT_HOST = "q.qq.com"
const DEFAULT_TIMEOUT = 10_000
const DEFAULT_POLL_MS = 2_000

function resolveBindHost(raw) {
  const host = String(raw ?? "").trim().toLowerCase().replace(/\.$/, "") || DEFAULT_HOST
  if (!QQ_BIND_HOSTS.has(host)) throw new Error("invalid bind host")
  return host
}

function toInt(v) {
  if (typeof v === "boolean" || v == null) return null
  if (typeof v === "number") return Number.isInteger(v) ? v : null
  const s = String(v).trim()
  if (!/^-?\d+$/.test(s)) return null
  const n = Number(s)
  return Number.isSafeInteger(n) ? n : null
}

export function generateBindKey() {
  return randomBytes(32).toString("base64")
}

export function decryptSecret(encryptedBase64, keyBase64) {
  const key = Buffer.from(keyBase64, "base64")
  const raw = Buffer.from(encryptedBase64, "base64")
  if (raw.length <= 28) throw new Error("encrypted secret too short")
  const iv = raw.subarray(0, 12)
  const tag = raw.subarray(raw.length - 16)
  const ciphertext = raw.subarray(12, raw.length - 16)
  const decipher = createDecipheriv("aes-256-gcm", key, iv)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8")
}

export function buildConnectUrl(taskId, source = "", host = DEFAULT_HOST) {
  const safeHost = resolveBindHost(host)
  return `https://${safeHost}/qqbot/openclaw/connect.html?task_id=${encodeURIComponent(taskId)}&source=${encodeURIComponent(source)}&_wv=2`
}

function combineSignals(signal, timeoutMs) {
  if (!signal) return AbortSignal.timeout(timeoutMs)
  if (typeof AbortSignal.any === "function") return AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(new DOMException("The operation timed out", "TimeoutError")), timeoutMs)
  timer.unref?.()
  const onAbort = () => { clearTimeout(timer); ac.abort(signal.reason) }
  if (signal.aborted) onAbort()
  else signal.addEventListener("abort", onAbort, { once: true })
  return ac.signal
}

async function postJson(url, body, timeoutMs = DEFAULT_TIMEOUT, signal) {
  const sig = combineSignals(signal, timeoutMs)
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(body),
    redirect: "error",
    signal: sig,
  })
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`)
  return res.json()
}

export async function createBindTask(opts = {}) {
  const host = resolveBindHost(opts.host)
  const key = opts.key || generateBindKey()
  const data = await postJson(`https://${host}/lite/create_bind_task`, { key }, opts.timeoutMs, opts.signal)
  if (toInt(data?.retcode) !== 0 || !data?.data?.task_id) {
    throw new Error(data?.msg || "create_bind_task failed")
  }
  return { taskId: String(data.data.task_id), key }
}

export async function pollBindResult(taskId, opts = {}) {
  const host = resolveBindHost(opts.host)
  const data = await postJson(`https://${host}/lite/poll_bind_result`, { task_id: taskId }, opts.timeoutMs, opts.signal)
  if (toInt(data?.retcode) !== 0) {
    throw new Error(data?.msg || "poll_bind_result failed")
  }
  const parsedStatus = toInt(data?.data?.status)
  return {
    status: parsedStatus ?? BindStatus.NONE,
    botAppId: String(data?.data?.bot_appid ?? ""),
    botEncryptSecret: String(data?.data?.bot_encrypt_secret ?? ""),
    userOpenid: data?.data?.user_openid ? String(data.data.user_openid) : "",
  }
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new DOMException("Aborted", "AbortError")); return }
    const onAbort = () => { clearTimeout(t); reject(new DOMException("Aborted", "AbortError")) }
    const t = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve() }, ms)
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

export async function qrConnect(opts = {}) {
  const host = resolveBindHost(opts.host)
  const pollMs = opts.pollMs ?? DEFAULT_POLL_MS
  const baseTimeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT
  const maxConsecutiveErrors = opts.maxConsecutiveErrors ?? 10
  const maxExpiredRefreshes = opts.maxExpiredRefreshes ?? 5
  const maxPollMs = opts.maxPollMs ?? 30_000
  const maxWaitMs = opts.maxWaitMs ?? 0
  if (maxWaitMs < 0) throw new Error("maxWaitMs must be >= 0")
  const nowFn = opts.nowFn ?? Date.now
  const sleepFn = opts.sleepFn ?? sleep
  const startedAt = nowFn()
  const signal = opts.signal
  const remainingMs = () => {
    if (maxWaitMs <= 0) return null
    const left = maxWaitMs - (nowFn() - startedAt)
    if (left <= 0) throw new Error("QR bind timed out")
    return left
  }
  const nextTimeoutMs = () => {
    const left = remainingMs()
    return left == null ? baseTimeoutMs : Math.max(1, Math.min(baseTimeoutMs, left))
  }
  const waitBounded = async (ms) => {
    const left = remainingMs()
    const delay = left == null ? ms : Math.min(ms, left)
    if (delay <= 0) throw new Error("QR bind timed out")
    await sleepFn(delay, signal)
    remainingMs()
  }
  let expiredCount = 0
  let consecutiveErrors = 0
  for (;;) {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError")
    const { taskId, key } = await createBindTask({ host, timeoutMs: nextTimeoutMs(), signal })
    const url = buildConnectUrl(taskId, opts.source || "", host)
    await opts.onQr?.(url, taskId)
    for (;;) {
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError")
      let res
      try {
        res = await pollBindResult(taskId, { host, timeoutMs: nextTimeoutMs(), signal })
        consecutiveErrors = 0
      } catch (e) {
        if (signal?.aborted || e?.name === "AbortError") throw e
        if (maxWaitMs > 0 && nowFn() - startedAt >= maxWaitMs) throw new Error("QR bind timed out")
        consecutiveErrors++
        await opts.onError?.(e, consecutiveErrors)
        if (consecutiveErrors >= maxConsecutiveErrors) throw e
        await waitBounded(Math.min(pollMs * 2 ** (consecutiveErrors - 1), maxPollMs))
        continue
      }
      if (res.status === BindStatus.COMPLETED) {
        const appSecret = decryptSecret(res.botEncryptSecret, key)
        return { appId: res.botAppId, appSecret, userOpenid: res.userOpenid }
      }
      if (res.status === BindStatus.EXPIRED) {
        expiredCount++
        if (expiredCount > maxExpiredRefreshes) throw new Error("QR bind expired too many times")
        await opts.onExpired?.()
        break
      }
      await waitBounded(pollMs)
    }
  }
}
