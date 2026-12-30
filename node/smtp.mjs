// Minimal zero-dependency plain-text UTF-8 SMTP sender for qqbot-push.
// Supports 465 (SMTPS) and 587 (STARTTLS) with AUTH LOGIN (and AUTH PLAIN fallback).
// Uses only Node.js built-ins (node:net, node:tls, node:crypto).
import { randomBytes } from "node:crypto"
import { connect as netConnect, isIP } from "node:net"
import { connect as tlsConnect } from "node:tls"

export const SMTP_DEFAULT_PORT = 465
export const SMTP_DEFAULT_TIMEOUT_MS = 15_000
const MAX_LINE_BYTES = 65_536
const MAX_BUFFERED_LINES = 128
const MAX_TIMER_MS = 2_147_483_647
const ASCII_ADDR_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/
const RFC5322_ATOM_RE = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~ -]+$/

function hasControlChars(s) {
  return /[\x00-\x1f\x7f]/.test(String(s))
}

function parseAddressEntry(raw) {
  const s = String(raw ?? "").trim()
  if (!s || hasControlChars(s)) return null
  if (!s.includes("<") && !s.includes(">")) {
    if (!ASCII_ADDR_RE.test(s)) return null
    return { name: "", addr: s }
  }
  const m = /^([^<>]*)<([^<>\s]+)>$/.exec(s)
  if (!m) return null
  const addr = m[2].trim()
  if (!ASCII_ADDR_RE.test(addr)) return null
  let name = m[1].trim()
  if (name.startsWith("\"") && name.endsWith("\"") && name.length >= 2) {
    name = name.slice(1, -1).replace(/\\(["\\])/g, "$1")
  }
  return { name, addr }
}

function splitRecipientString(raw) {
  const out = []
  let cur = ""
  let inQuotes = false
  let escaped = false
  for (const ch of raw) {
    if (escaped) {
      cur += ch
      escaped = false
    } else if (ch === "\\" && inQuotes) {
      cur += ch
      escaped = true
    } else if (ch === "\"") {
      inQuotes = !inQuotes
      cur += ch
    } else if (ch === "," && !inQuotes) {
      out.push(cur)
      cur = ""
    } else {
      cur += ch
    }
  }
  if (cur) out.push(cur)
  return out
}

export function normalizeSmtpRecipients(to) {
  const list = Array.isArray(to) ? to : typeof to === "string" ? splitRecipientString(to) : []
  const out = []
  for (const item of list) {
    const trimmed = String(item ?? "").trim()
    if (!trimmed) continue
    const parsed = parseAddressEntry(trimmed)
    if (!parsed) return null
    out.push({ raw: trimmed, ...parsed })
  }
  return out.length > 0 ? out : null
}

export function resolveSmtpSecure(rawSecure, port) {
  const s = String(rawSecure ?? "auto").trim().toLowerCase()
  if (s === "tls" || s === "smtps" || s === "ssl") return "tls"
  if (s === "starttls") return "starttls"
  if (s === "auto" || s === "") return port === 465 ? "tls" : "starttls"
  return ""
}

function parseSmtpPort(raw) {
  if (raw == null || raw === "") return SMTP_DEFAULT_PORT
  if (typeof raw === "boolean") return NaN
  const n = Number(raw)
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : NaN
}

function parsePositiveTimeout(raw) {
  if (raw == null || raw === "" || typeof raw === "boolean") return null
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) return null
  return Math.min(MAX_TIMER_MS, Math.floor(n))
}

export function usableSmtp(cfg) {
  if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) return false
  const host = String(cfg.host ?? "").trim()
  if (!host || /[\s\r\n\0]/.test(host)) return false
  const servername = cfg.servername ?? cfg.tls_servername ?? cfg.tlsServername
  if (servername != null && (typeof servername !== "string" || /[\s\r\n\0]/.test(servername.trim()))) return false
  const port = parseSmtpPort(cfg.port)
  if (!Number.isInteger(port)) return false
  const secure = resolveSmtpSecure(cfg.secure, port)
  if (!secure) return false
  const fromEntry = parseAddressEntry(cfg.from)
  if (!fromEntry) return false
  const rcpts = normalizeSmtpRecipients(cfg.to)
  if (!rcpts) return false
  const user = cfg.user == null ? "" : String(cfg.user)
  const pass = cfg.pass == null ? "" : String(cfg.pass)
  if (hasControlChars(user) || hasControlChars(pass)) return false
  if (user && !pass) return false
  return true
}

function encodeMimeWordUtf8(text) {
  const clean = String(text ?? "").replace(/[\r\n]+/g, " ").trim()
  if (!clean) return ""
  if (/^[\x20-\x7e]+$/.test(clean)) {
    if (clean.length <= 900) return clean
    const parts = []
    for (let i = 0; i < clean.length; i += 76) {
      parts.push(clean.slice(i, i + 76))
    }
    return parts.join("\r\n ")
  }
  // RFC 2047: each encoded-word <= 75 chars ("=?UTF-8?B?" 10 + "?=" 2 = 12, leaving 63 -> <= 45 UTF-8 bytes)
  const chunks = []
  let cur = ""
  let curBytes = 0
  for (const ch of clean) {
    const b = Buffer.byteLength(ch, "utf8")
    if (cur && curBytes + b > 45) {
      chunks.push(`=?UTF-8?B?${Buffer.from(cur, "utf8").toString("base64")}?=`)
      cur = ch
      curBytes = b
    } else {
      cur += ch
      curBytes += b
    }
  }
  if (cur) chunks.push(`=?UTF-8?B?${Buffer.from(cur, "utf8").toString("base64")}?=`)
  return chunks.join("\r\n ")
}

function formatAddressHeader(entry) {
  const parsed = typeof entry === "string" ? parseAddressEntry(entry) : entry
  if (!parsed) return ""
  if (!parsed.name) return `<${parsed.addr}>`
  if (/^[\x20-\x7e]+$/.test(parsed.name)) {
    if (RFC5322_ATOM_RE.test(parsed.name)) return `${parsed.name} <${parsed.addr}>`
    const escaped = parsed.name.replace(/\\/g, "\\\\").replace(/"/g, '\\"')
    return `"${escaped}" <${parsed.addr}>`
  }
  return `${encodeMimeWordUtf8(parsed.name)} <${parsed.addr}>`
}

function wrapBase64(text) {
  const b64 = Buffer.from(String(text ?? ""), "utf8").toString("base64")
  if (!b64) return ""
  const lines = []
  for (let i = 0; i < b64.length; i += 76) {
    lines.push(b64.slice(i, i + 76))
  }
  return lines.join("\r\n")
}

function formatMessageId(fromAddr) {
  const domain = fromAddr.split("@")[1] || "localhost"
  return `<${Date.now()}.${randomBytes(8).toString("hex")}@${domain}>`
}

function buildMimeMessage({ fromEntry, rcpts, subject, body }) {
  const headers = [
    `From: ${formatAddressHeader(fromEntry)}`,
    `To: ${rcpts.map((r) => formatAddressHeader(r)).join(",\r\n ")}`,
    `Subject: ${encodeMimeWordUtf8(subject || "Notification")}`,
    `Date: ${new Date().toUTCString().replace(/GMT$/, "+0000")}`,
    `Message-ID: ${formatMessageId(fromEntry.addr)}`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: base64",
  ]
  const encodedBody = wrapBase64(body)
  return `${headers.join("\r\n")}\r\n\r\n${encodedBody}\r\n.\r\n`
}

function createLineReader(socket) {
  let buf = ""
  const lines = []
  let bufferedBytes = 0
  const waiters = []
  let closedErr = null

  const failAll = (err) => {
    if (closedErr) return
    closedErr = err
    while (waiters.length > 0) {
      const w = waiters.shift()
      w.reject(err)
    }
  }

  const onData = (chunk) => {
    buf += chunk.toString("utf8")
    if (buf.length > MAX_LINE_BYTES) {
      failAll(new Error("SMTP response line too long"))
      socket.on("error", () => {})
      socket.destroy()
      return
    }
    let idx
    while ((idx = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, idx).replace(/\r$/, "")
      buf = buf.slice(idx + 1)
      if (waiters.length > 0) {
        waiters.shift().resolve(line)
      } else {
        bufferedBytes += line.length
        if (lines.length >= MAX_BUFFERED_LINES || bufferedBytes > MAX_LINE_BYTES) {
          failAll(new Error("SMTP response buffer overflow"))
          socket.on("error", () => {})
          socket.destroy()
          return
        }
        lines.push(line)
      }
    }
  }

  const onError = (err) => failAll(err instanceof Error ? err : new Error(String(err)))
  const onClose = () => failAll(new Error("SMTP connection closed unexpectedly"))

  socket.on("data", onData)
  socket.on("error", onError)
  socket.on("close", onClose)

  return {
    hasBufferedData() {
      return buf.length > 0 || lines.length > 0
    },
    detach() {
      socket.removeListener("data", onData)
      socket.removeListener("error", onError)
      socket.removeListener("close", onClose)
    },
    async readResponse() {
      const respLines = []
      let code = 0
      while (true) {
        const line = await new Promise((resolve, reject) => {
          if (lines.length > 0) return resolve(lines.shift())
          if (closedErr) return reject(closedErr)
          waiters.push({ resolve, reject })
        })
        respLines.push(line)
        const m = /^(\d{3})(?:([ -])(.*))?$/.exec(line)
        if (!m) throw new Error("invalid SMTP response")
        code = Number(m[1])
        if (m[2] !== "-") return { code, lines: respLines }
        if (respLines.length > 64) throw new Error("SMTP response too many lines")
      }
    },
  }
}

function writeAll(socket, data) {
  return new Promise((resolve, reject) => {
    socket.write(data, "utf8", (err) => (err ? reject(err) : resolve()))
  })
}

function connectSocket(factory, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new DOMException("Aborted", "AbortError"))
    const sock = factory()
    const safeDestroy = () => {
      sock.on("error", () => {})
      sock.destroy()
    }
    const onError = (err) => {
      cleanup()
      safeDestroy()
      reject(err)
    }
    const onClose = () => {
      cleanup()
      safeDestroy()
      reject(new Error("SMTP connection closed during handshake"))
    }
    const onReady = () => {
      cleanup()
      resolve(sock)
    }
    const onAbort = () => {
      cleanup()
      safeDestroy()
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"))
    }
    const readyEvent = typeof sock.encrypted === "boolean" ? "secureConnect" : "connect"
    const cleanup = () => {
      sock.removeListener("error", onError)
      sock.removeListener("close", onClose)
      sock.removeListener(readyEvent, onReady)
      signal?.removeEventListener("abort", onAbort)
    }
    sock.once("error", onError)
    sock.once("close", onClose)
    sock.once(readyEvent, onReady)
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

function isTimeoutError(err) {
  return err?.name === "TimeoutError" || err?.code === "ETIMEDOUT"
}

export async function sendSmtp(cfg, message = {}, opts = {}) {
  try {
    return await _sendSmtp(cfg, message, opts)
  } catch (e) {
    const out = { ok: false, error: String(e?.message ?? e).slice(0, 200) }
    if (Number.isInteger(e?.smtpCode)) out.status = e.smtpCode
    if (isTimeoutError(e)) out.timedOut = true
    return out
  }
}

async function _sendSmtp(cfg, message = {}, opts = {}) {
  if (!usableSmtp(cfg)) return { ok: false, error: "invalid SMTP configuration" }
  const host = String(cfg.host).trim()
  const port = parseSmtpPort(cfg.port)
  const secure = resolveSmtpSecure(cfg.secure, port)
  const fromEntry = parseAddressEntry(cfg.from)
  const fromAddr = fromEntry.addr
  const rcpts = normalizeSmtpRecipients(cfg.to)
  const user = cfg.user == null ? "" : String(cfg.user)
  const pass = cfg.pass == null ? "" : String(cfg.pass)
  const subjectPrefix = String(cfg.subject_prefix ?? cfg.subjectPrefix ?? "")
  const explicitServername = String(cfg.servername ?? cfg.tls_servername ?? cfg.tlsServername ?? "").trim()

  const msg = typeof message === "string" ? { title: "", body: message } : message || {}
  const title = String(msg.title ?? "").trim()
  const body = String(msg.body ?? "")
  const subjectBase = title || body.split(/\r?\n/, 1)[0].slice(0, 80) || "Notification"
  const subject = subjectPrefix && !subjectBase.startsWith(subjectPrefix)
    ? `${subjectPrefix}${subjectBase}`
    : subjectBase
  const mailBody = title && body ? `${title}\n\n${body}` : title || body

  const optTimeout = parsePositiveTimeout(opts.timeoutMs)
  const cfgTimeout = parsePositiveTimeout(cfg.timeout_ms ?? cfg.timeoutMs)
  const timeoutMs = optTimeout != null && cfgTimeout != null
    ? Math.min(optTimeout, cfgTimeout)
    : optTimeout ?? cfgTimeout ?? SMTP_DEFAULT_TIMEOUT_MS

  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(new DOMException("SMTP timed out", "TimeoutError")), timeoutMs)
  timer.unref?.()
  const onParentAbort = () => ac.abort(opts.signal?.reason ?? new DOMException("Aborted", "AbortError"))
  if (opts.signal) {
    if (opts.signal.aborted) {
      clearTimeout(timer)
      throw opts.signal.reason ?? new DOMException("Aborted", "AbortError")
    }
    opts.signal.addEventListener("abort", onParentAbort, { once: true })
  }

  const tlsServername = explicitServername || (isIP(host) ? "" : host)
  const tlsOpts = {
    ...(tlsServername ? { servername: tlsServername } : {}),
    minVersion: "TLSv1.2",
    rejectUnauthorized: true,
    ...(opts.tlsOptions || {}),
  }

  let socket = null
  let reader = null
  let cleanClosed = false
  const onAbortSocket = () => {
    if (socket) {
      socket.on("error", () => {})
      socket.destroy()
    }
  }
  ac.signal.addEventListener("abort", onAbortSocket, { once: true })

  try {
    socket = await connectSocket(
      () => (secure === "tls" ? tlsConnect({ host, port, ...tlsOpts }) : netConnect({ host, port })),
      ac.signal,
    )
    reader = createLineReader(socket)

    const expect = async (allowedCodes, label) => {
      const res = await reader.readResponse()
      if (!allowedCodes.includes(res.code)) {
        const err = new Error(`SMTP ${label} rejected (${res.code})`)
        err.smtpCode = res.code
        throw err
      }
      return res
    }
    const cmd = async (line, allowedCodes, label) => {
      await writeAll(socket, `${line}\r\n`)
      return expect(allowedCodes, label)
    }

    await expect([220], "greeting")
    let ehlo = await cmd("EHLO qqbot-push.local", [250], "EHLO")

    if (secure === "starttls") {
      const supportsStartTls = ehlo.lines.some((l) => /^250[ -]STARTTLS\b/i.test(l))
      if (!supportsStartTls) {
        throw new Error("SMTP server does not advertise STARTTLS")
      }
      await cmd("STARTTLS", [220], "STARTTLS")
      if (reader.hasBufferedData()) {
        throw new Error("unexpected trailing plaintext data before STARTTLS")
      }
      reader.detach()
      const plainSock = socket
      plainSock.on("error", () => {})
      socket = await connectSocket(() => tlsConnect({ socket: plainSock, ...tlsOpts }), ac.signal)
      reader = createLineReader(socket)
      ehlo = await cmd("EHLO qqbot-push.local", [250], "EHLO(TLS)")
    }

    if (user) {
      const authCaps = ehlo.lines.filter((l) => /^250[ -]AUTH\b/i.test(l)).join(" ")
      const hasLogin = /\bLOGIN\b/i.test(authCaps)
      const hasPlain = /\bPLAIN\b/i.test(authCaps)
      if (!hasLogin && hasPlain) {
        const token = Buffer.from(`\0${user}\0${pass}`, "utf8").toString("base64")
        await cmd(`AUTH PLAIN ${token}`, [235], "AUTH PLAIN")
      } else {
        await cmd("AUTH LOGIN", [334], "AUTH LOGIN")
        await cmd(Buffer.from(user, "utf8").toString("base64"), [334], "AUTH USER")
        await cmd(Buffer.from(pass, "utf8").toString("base64"), [235], "AUTH PASS")
      }
    }

    await cmd(`MAIL FROM:<${fromAddr}>`, [250], "MAIL FROM")
    for (const r of rcpts) {
      await cmd(`RCPT TO:<${r.addr}>`, [250, 251], "RCPT TO")
    }
    await cmd("DATA", [354], "DATA")
    await writeAll(socket, buildMimeMessage({ fromEntry, rcpts, subject, body: mailBody }))
    await expect([250], "DATA end")

    let qt = null
    try {
      await writeAll(socket, "QUIT\r\n")
      await Promise.race([
        reader.readResponse().catch(() => {}),
        new Promise((r) => {
          qt = setTimeout(r, 500)
          qt.unref?.()
        }),
      ])
    } catch {
      // ignore best-effort QUIT error
    } finally {
      if (qt) clearTimeout(qt)
    }
    reader.detach()
    socket.on("error", () => {})
    socket.end()
    cleanClosed = true
    return { ok: true, status: 250 }
  } catch (e) {
    if (ac.signal.aborted) {
      throw ac.signal.reason ?? e
    }
    throw e
  } finally {
    clearTimeout(timer)
    opts.signal?.removeEventListener("abort", onParentAbort)
    ac.signal.removeEventListener("abort", onAbortSocket)
    reader?.detach()
    if (!cleanClosed && socket) {
      socket.on("error", () => {})
      socket.destroy()
    }
  }
}
