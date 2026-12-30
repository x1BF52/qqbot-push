// Lightweight in-memory + periodic atomic JSON stats tracker for qqbot-push.
import { randomBytes } from "node:crypto"
import { chmodSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

export const DEFAULT_STATS_FLUSH_MS = 30_000

function emptyTokenEntry() {
  return {
    ok: 0,
    partial: 0,
    failed: 0,
    rate_limited: 0,
    circuit_open: 0,
    last_sent_at: null,
    last_ok_at: null,
    last_error_at: null,
    last_error: "",
    circuit_state: "closed",
  }
}

function emptyBotEntry() {
  return {
    ok: 0,
    failed: 0,
    rate_limited: 0,
    circuit_open: 0,
    last_error_at: null,
    last_error: "",
    circuit_state: "closed",
  }
}

function nonNegInt(v) {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : 0
}

function optIso(v) {
  return typeof v === "string" && v.length <= 64 ? v : null
}

function optErr(v) {
  return typeof v === "string" ? v.slice(0, 80) : ""
}

function sanitizeLoadedToken(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return emptyTokenEntry()
  return {
    ok: nonNegInt(raw.ok),
    partial: nonNegInt(raw.partial),
    failed: nonNegInt(raw.failed),
    rate_limited: nonNegInt(raw.rate_limited),
    circuit_open: nonNegInt(raw.circuit_open),
    last_sent_at: optIso(raw.last_sent_at),
    last_ok_at: optIso(raw.last_ok_at),
    last_error_at: optIso(raw.last_error_at),
    last_error: optErr(raw.last_error),
    circuit_state: "closed",
  }
}

function sanitizeLoadedBot(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return emptyBotEntry()
  return {
    ok: nonNegInt(raw.ok),
    failed: nonNegInt(raw.failed),
    rate_limited: nonNegInt(raw.rate_limited),
    circuit_open: nonNegInt(raw.circuit_open),
    last_error_at: optIso(raw.last_error_at),
    last_error: optErr(raw.last_error),
    circuit_state: "closed",
  }
}

export function createStatsTracker(opts = {}) {
  const filePath = typeof opts.filePath === "string" ? opts.filePath.trim() : ""
  const flushIntervalMs = Number.isInteger(opts.flushIntervalMs) && opts.flushIntervalMs >= 1000
    ? Math.min(2_147_483_647, opts.flushIntervalMs)
    : DEFAULT_STATS_FLUSH_MS
  const nowFn = opts.nowFn ?? Date.now
  const fileMode = opts.fileMode ?? 0o640
  const warnFn = opts.warnFn ?? ((msg) => console.error(msg))

  const startedAt = new Date(nowFn()).toISOString()
  let updatedAt = startedAt
  const tokens = new Map()
  const bots = new Map()
  let dirty = false
  let timer = null

  if (filePath) {
    try {
      const raw = JSON.parse(readFileSync(filePath, "utf8"))
      if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        if (raw.tokens && typeof raw.tokens === "object" && !Array.isArray(raw.tokens)) {
          for (const [k, v] of Object.entries(raw.tokens)) {
            tokens.set(k, sanitizeLoadedToken(v))
          }
        }
        if (raw.bots && typeof raw.bots === "object" && !Array.isArray(raw.bots)) {
          for (const [k, v] of Object.entries(raw.bots)) {
            bots.set(k, sanitizeLoadedBot(v))
          }
        }
      } else {
        warnFn("警告: 统计文件根结构非 JSON 对象，将从零开始统计")
      }
    } catch (e) {
      if (e?.code !== "ENOENT") {
        warnFn(`警告: 无法加载统计文件，将从零开始统计 (${e?.code || "invalid_json"})`)
      }
    }
  }

  const ensureToken = (name) => {
    let entry = tokens.get(name)
    if (!entry) {
      entry = emptyTokenEntry()
      tokens.set(name, entry)
    }
    return entry
  }

  const ensureBot = (botId) => {
    let entry = bots.get(botId)
    if (!entry) {
      entry = emptyBotEntry()
      bots.set(botId, entry)
    }
    return entry
  }

  const touch = () => {
    updatedAt = new Date(nowFn()).toISOString()
    dirty = true
  }

  const snapshot = () => {
    const sortedTokens = [...tokens.entries()].sort((a, b) => {
      const totalA = a[1].ok + a[1].partial + a[1].failed
      const totalB = b[1].ok + b[1].partial + b[1].failed
      if (totalB !== totalA) return totalB - totalA
      return a[0].localeCompare(b[0])
    })
    const tokensObj = Object.create(null)
    for (const [k, v] of sortedTokens) {
      tokensObj[k] = { ...v, total: v.ok + v.partial + v.failed }
    }
    const botsObj = Object.create(null)
    for (const [k, v] of [...bots.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      botsObj[k] = { ...v }
    }
    return {
      version: 1,
      started_at: startedAt,
      updated_at: updatedAt,
      tokens: tokensObj,
      bots: botsObj,
    }
  }

  const flush = () => {
    if (!filePath || !dirty) return false
    const dir = dirname(filePath)
    const tmp = join(dir, `.stats.${process.pid}.${randomBytes(4).toString("hex")}.tmp`)
    try {
      mkdirSync(dir, { recursive: true })
      const payload = `${JSON.stringify(snapshot(), null, 2)}\n`
      writeFileSync(tmp, payload, { encoding: "utf8", mode: fileMode })
      try {
        chmodSync(tmp, fileMode)
      } catch {
        // ignore chmod failures on restricted fs
      }
      renameSync(tmp, filePath)
      dirty = false
      return true
    } catch (e) {
      try {
        unlinkSync(tmp)
      } catch {
        // ignore cleanup error
      }
      warnFn(`警告: 写入统计文件失败 (${e?.code || e?.message || "unknown"})`)
      return false
    }
  }

  return {
    initNames(tokenNames = [], botIds = []) {
      for (const n of tokenNames) ensureToken(n)
      for (const b of botIds) ensureBot(b)
    },
    recordTokenDelivery(name, outcome, errorCode = "") {
      const entry = ensureToken(name)
      const iso = new Date(nowFn()).toISOString()
      entry.last_sent_at = iso
      if (outcome === "ok") {
        entry.ok++
        entry.last_ok_at = iso
      } else if (outcome === "partial") {
        entry.partial++
        entry.last_ok_at = iso
        entry.last_error_at = iso
        if (errorCode) entry.last_error = optErr(errorCode)
      } else {
        entry.failed++
        entry.last_error_at = iso
        if (errorCode) entry.last_error = optErr(errorCode)
      }
      touch()
    },
    recordTokenBlocked(name, kind, errorCode = "") {
      if (kind !== "rate_limited" && kind !== "circuit_open") return
      const entry = ensureToken(name)
      const iso = new Date(nowFn()).toISOString()
      if (kind === "rate_limited") entry.rate_limited++
      else entry.circuit_open++
      entry.last_error_at = iso
      if (errorCode) entry.last_error = optErr(errorCode)
      touch()
    },
    setTokenCircuit(name, state) {
      const entry = ensureToken(name)
      if (entry.circuit_state !== state) {
        entry.circuit_state = state
        touch()
      }
    },
    recordBotOutcome(botId, outcome, errorCode = "") {
      const entry = ensureBot(botId)
      const iso = new Date(nowFn()).toISOString()
      if (outcome === "ok") {
        entry.ok++
      } else if (outcome === "rate_limited") {
        entry.rate_limited++
        entry.last_error_at = iso
        if (errorCode) entry.last_error = optErr(errorCode)
      } else if (outcome === "circuit_open") {
        entry.circuit_open++
        entry.last_error_at = iso
        if (errorCode) entry.last_error = optErr(errorCode)
      } else {
        entry.failed++
        entry.last_error_at = iso
        if (errorCode) entry.last_error = optErr(errorCode)
      }
      touch()
    },
    setBotCircuit(botId, state) {
      const entry = ensureBot(botId)
      if (entry.circuit_state !== state) {
        entry.circuit_state = state
        touch()
      }
    },
    snapshot,
    flush,
    start() {
      if (!filePath || timer) return
      timer = setInterval(() => flush(), flushIntervalMs)
      timer.unref?.()
    },
    stop() {
      if (timer) {
        clearInterval(timer)
        timer = null
      }
      flush()
    },
  }
}
