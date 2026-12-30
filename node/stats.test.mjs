import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { createStatsTracker } from "./stats.mjs"

test("stats tracker aggregates counts, sorts tokens by volume, persists atomically, and reloads", () => {
  const dir = mkdtempSync(join(tmpdir(), "qqbot-stats-test-"))
  const filePath = join(dir, "stats.json")
  let now = 1_700_000_000_000
  const nowFn = () => now

  try {
    const t1 = createStatsTracker({ filePath, nowFn, fileMode: 0o640 })
    t1.initNames(["tgq", "tgwatch"], ["main"])
    t1.recordTokenDelivery("tgq", "ok")
    t1.recordTokenDelivery("tgwatch", "ok")
    t1.recordTokenDelivery("tgwatch", "partial", "smtp:535")
    t1.recordTokenDelivery("tgwatch", "failed", "qq:22009")
    t1.recordTokenBlocked("tgwatch", "rate_limited", "token_rate_limited")
    t1.recordTokenBlocked("tgwatch", "circuit_open", "token_circuit_open")
    t1.setTokenCircuit("tgwatch", "open")
    t1.recordBotOutcome("main", "ok")
    t1.recordBotOutcome("main", "failed", "qq:22009")

    const snap = t1.snapshot()
    assert.deepEqual(Object.keys(snap.tokens), ["tgwatch", "tgq"])
    assert.equal(snap.tokens.tgwatch.total, 3)
    assert.equal(snap.tokens.tgwatch.partial, 1)
    assert.equal(snap.tokens.tgwatch.rate_limited, 1)
    assert.equal(snap.tokens.tgwatch.circuit_open, 1)
    assert.equal(snap.tokens.tgwatch.circuit_state, "open")
    assert.equal(snap.bots.main.ok, 1)
    assert.equal(snap.bots.main.failed, 1)

    assert.equal(t1.flush(), true)
    assert.equal(t1.flush(), false) // not dirty
    const mode = statSync(filePath).mode & 0o777
    assert.equal(mode, 0o640)

    // Reload into a fresh tracker (circuit_state resets to closed on restart)
    const t2 = createStatsTracker({ filePath, nowFn })
    const reloaded = t2.snapshot()
    assert.equal(reloaded.tokens.tgwatch.ok, 1)
    assert.equal(reloaded.tokens.tgwatch.partial, 1)
    assert.equal(reloaded.tokens.tgwatch.failed, 1)
    assert.equal(reloaded.tokens.tgwatch.circuit_state, "closed")
    assert.equal(reloaded.bots.main.failed, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("stats tracker tolerates corrupted stats file on startup", () => {
  const dir = mkdtempSync(join(tmpdir(), "qqbot-stats-corrupt-"))
  const filePath = join(dir, "stats.json")
  const warnings = []
  try {
    writeFileSync(filePath, "{broken json", "utf8")
    const tracker = createStatsTracker({ filePath, warnFn: (m) => warnings.push(m) })
    assert.equal(warnings.length, 1)
    tracker.recordTokenDelivery("a", "ok")
    assert.equal(tracker.flush(), true)
    const parsed = JSON.parse(readFileSync(filePath, "utf8"))
    assert.equal(parsed.tokens.a.ok, 1)

    // Boolean values in JSON must not be coerced to 1, and snapshot uses null-prototype objects
    writeFileSync(filePath, JSON.stringify({ tokens: { a: { ok: true, failed: "5" } } }), "utf8")
    const t3 = createStatsTracker({ filePath })
    const snap = t3.snapshot()
    assert.equal(snap.tokens.a.ok, 0)
    assert.equal(snap.tokens.a.failed, 0)
    assert.equal(Object.getPrototypeOf(snap.tokens), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
