// Node built-in test runner: node --test (Node >= 20)
import { afterEach, beforeEach, test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createCipheriv, randomBytes } from "node:crypto"
import { dirname } from "node:path"
import { fileURLToPath } from "node:url"
import {
  QQ_TOKEN_URL,
  formatQqMarkdown,
  isValidHttpsUrl,
  qqAccessToken,
  qqResolved,
  resetQqCache,
  sanitizeQqUrls,
  send,
  sendQqBot,
  usable,
} from "./qqbot.mjs"
import {
  BindStatus,
  buildConnectUrl,
  createBindTask,
  decryptSecret,
  generateBindKey,
  pollBindResult,
  qrConnect,
} from "./qqbot-qr.mjs"
import { qrMatrix } from "./qr-matrix.mjs"

const realFetch = globalThis.fetch
let calls = []
let answer = () => Response.json({ ok: true })

beforeEach(() => {
  calls = []
  answer = () => Response.json({ ok: true })
  resetQqCache()
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init, body: init.body })
    return answer(String(url), init)
  }
})
afterEach(() => {
  globalThis.fetch = realFetch
})

const m = { title: "T", body: "B", ok: true }

test("usable() validates required fields, scenes, and camelCase/snake_case aliases", () => {
  assert.equal(usable({ app_id: "1001", app_secret: "sec", target: "OPENID1" }), true)
  assert.equal(usable({ appId: "1001", appSecret: "sec", target: "OPENID1" }), true)
  assert.equal(usable({ appId: "1001", clientSecret: "sec", openid: "OPENID1" }), true)
  assert.equal(usable({ appId: "1001", appSecret: "sec", groupOpenid: "GRP1" }), true)
  assert.equal(usable({ app_id: "1001", app_secret: "sec", channel_id: "CH1" }), true)
  assert.equal(usable({ appId: "1001", appSecret: "sec", guildId: "G1" }), true)
  assert.equal(usable({ appId: "1001", appSecret: "sec" }), false)
  assert.equal(usable({ appId: "1001", target: "OPENID1" }), false)
  assert.equal(usable({ appId: "1001", appSecret: "sec", scene: "bad", target: "X" }), false)
})

test("qqResolved() normalizes aliases", () => {
  assert.deepEqual(qqResolved({ appId: "1", clientSecret: "s", groupOpenid: "G" }), {
    appId: "1",
    appSecret: "s",
    scene: "group",
    target: "G",
  })
  assert.deepEqual(qqResolved({ app_id: "1", app_secret: "s", target: "U", scene: "c2c" }), {
    appId: "1",
    appSecret: "s",
    scene: "c2c",
    target: "U",
  })
  assert.deepEqual(qqResolved({ appId: "1", appSecret: "s", guildId: "GD" }), {
    appId: "1",
    appSecret: "s",
    scene: "dms",
    target: "GD",
  })
})

test("fetches and caches access_token, supports c2c/group/channel/dms and sandbox", async () => {
  let tokenCount = 0
  answer = (url) => {
    if (url.endsWith("/app/getAppAccessToken")) {
      tokenCount++
      return Response.json({ access_token: `tok-${tokenCount}`, expires_in: "7200" })
    }
    return Response.json({ id: "msg_1", timestamp: "2026-12-01T00:00:00Z" })
  }

  const base = { app_id: "102030", app_secret: "my-secret" }
  assert.equal((await send({ ...base, scene: "c2c", target: "USER_OPENID" }, m)).ok, true)
  assert.equal(tokenCount, 1)
  assert.equal(calls[0].url, QQ_TOKEN_URL)
  assert.deepEqual(JSON.parse(calls[0].body), { appId: "102030", clientSecret: "my-secret" })
  assert.equal(calls[0].init.redirect, "error")
  assert.equal(calls[1].url, "https://api.bot.qq.com/v2/users/USER_OPENID/messages")
  assert.equal(calls[1].init.headers.Authorization, "QQBot tok-1")
  assert.deepEqual(JSON.parse(calls[1].body), { msg_type: 2, markdown: { content: "### T\n\nB" } })

  assert.equal((await send({ ...base, scene: "group", target: "GRP_OPENID" }, m)).ok, true)
  assert.equal(tokenCount, 1)
  assert.equal(calls[2].url, "https://api.bot.qq.com/v2/groups/GRP_OPENID/messages")
  assert.deepEqual(JSON.parse(calls[2].body), { msg_type: 2, markdown: { content: "### T\n\nB" } })

  assert.equal((await send({ ...base, scene: "channel", target: "CH_1", sandbox: true }, m)).ok, true)
  assert.equal(calls[3].url, "https://sandbox.api.sgroup.qq.com/channels/CH_1/messages")
  assert.deepEqual(JSON.parse(calls[3].body), { content: "T\nB" })

  assert.equal((await send({ ...base, guildId: "GUILD_1" }, m)).ok, true)
  assert.equal(calls[4].url, "https://api.bot.qq.com/dms/GUILD_1/messages")
  assert.deepEqual(JSON.parse(calls[4].body), { content: "T\nB" })

  assert.equal((await send({ ...base, openid: "USER_2", markdown: false, isWakeup: true }, m)).ok, true)
  assert.deepEqual(JSON.parse(calls[5].body), { msg_type: 0, content: "T\nB", is_wakeup: true })
})

test("formatQqMarkdown preserves Markdown blocks and hard-breaks plain headers", () => {
  const aiMsg = {
    title: "✅ Claude Code 完成",
    body: "用时 1 分钟\n模型: sonnet\n密钥: my-mac\n\n**完成**\n```js\nconsole.log(1)\n```",
    ok: true,
  }
  assert.equal(
    formatQqMarkdown(aiMsg.title, aiMsg.body),
    "### ✅ Claude Code 完成\n\n用时 1 分钟  \n模型: sonnet  \n密钥: my-mac\n\n**完成**\n```js\nconsole.log(1)\n```",
  )
  assert.equal(formatQqMarkdown("Title", "Body"), "### Title\n\nBody")
  assert.equal(formatQqMarkdown("  Title  ", ""), "### Title")
  assert.equal(formatQqMarkdown("", "Body"), "Body")
  assert.equal(formatQqMarkdown("", ""), "")
  assert.equal(formatQqMarkdown(null, null), "")
})

test("preserves AI Markdown blocks and falls back to plain text if Markdown is rejected", async () => {
  let sendCount = 0
  answer = (url) => {
    if (url.endsWith("/app/getAppAccessToken")) return Response.json({ access_token: "tok-md", expires_in: 7200 })
    sendCount++
    if (sendCount === 1) return Response.json({ id: "msg_md" })
    if (sendCount === 2) return new Response(JSON.stringify({ code: 40054008, message: "markdown not allowed" }), { status: 400 })
    return Response.json({ id: "msg_plain_fallback" })
  }
  const c = { appId: "102030", appSecret: "sec-md", target: "U1" }
  const aiMsg = {
    title: "✅ Claude Code 完成",
    body: "用时 1 分钟\n模型: sonnet\n密钥: my-mac\n\n**完成**\n```js\nconsole.log(1)\n```",
    ok: true,
  }
  assert.equal((await send(c, aiMsg)).ok, true)
  assert.deepEqual(JSON.parse(calls.at(-1).body), {
    msg_type: 2,
    markdown: { content: "### ✅ Claude Code 完成\n\n用时 1 分钟  \n模型: sonnet  \n密钥: my-mac\n\n**完成**\n```js\nconsole.log(1)\n```" },
  })

  const fb = await send(c, { title: "T", body: "Visit https://example.com/a", ok: true })
  assert.equal(fb.ok, true)
  assert.equal(sendCount, 3)
  const fallbackBody = JSON.parse(calls.at(-1).body)
  assert.equal(fallbackBody.msg_type, 0)
  assert.ok(fallbackBody.content.includes("https:\u200b//example.\u200bcom/a"))
})

test("sanitizeQqUrls breaks URLs with zero-width spaces", () => {
  const out = sanitizeQqUrls("看 https://example.com/a?b=1 和 www.test.org/x 结束")
  assert.ok(!out.includes("https://example.com"))
  assert.ok(!out.includes("www.test.org"))
  assert.ok(out.includes("https:\u200b//example.\u200bcom/a?b=1"))
  assert.ok(out.includes("www.\u200btest.\u200borg/x"))
  assert.equal(sanitizeQqUrls("无链接"), "无链接")
})

test("refreshes token once on 401 and sanitizes URLs in C2C plain text", async () => {
  let tokenCount = 0
  let sendCount = 0
  answer = (url) => {
    if (url.endsWith("/app/getAppAccessToken")) {
      tokenCount++
      return Response.json({ access_token: `tok-${tokenCount}`, expires_in: 7200 })
    }
    sendCount++
    if (sendCount === 1) return new Response(JSON.stringify({ code: 11244, message: "token expired" }), { status: 401 })
    return Response.json({ id: "msg_ok" })
  }
  const c = { appId: "102030", appSecret: "sec", target: "U1", markdown: false }
  const res = await send(c, { ...m, body: "See https://example.com/a.html now" })
  assert.equal(res.ok, true)
  assert.equal(tokenCount, 2)
  assert.equal(sendCount, 2)
  const sentBody = JSON.parse(calls.at(-1).body)
  assert.ok(!sentBody.content.includes("https://example.com"))
  assert.ok(sentBody.content.includes("https:\u200b//example.\u200bcom/a.\u200bhtml"))
})

test("rejects non-HTTPS tokenUrl/server and non-official token_url host", async () => {
  assert.equal(usable({ appId: "1", appSecret: "s", target: "U", tokenUrl: "http://api.bot.qq.com/token" }), false)
  assert.equal(usable({ appId: "1", appSecret: "s", target: "U", server: "http://api.bot.qq.com" }), false)
  assert.equal(usable({ appId: "1", appSecret: "s", target: "U", tokenUrl: "https://evil.example/token" }), false)
  assert.equal(usable({ appId: "1", appSecret: "s", target: "U", tokenUrl: "https://api.bot.qq.com/token", server: "https://api.bot.qq.com" }), true)
  assert.equal(usable({ appId: "1", appSecret: "s", target: "U", tokenUrl: "https://bots.qq.com/app/getAppAccessToken" }), true)

  const badToken = await sendQqBot({ appId: "1", appSecret: "s", target: "U", tokenUrl: "http://api.bot.qq.com/token" }, m)
  assert.deepEqual(badToken, { ok: false, error: "invalid HTTPS URL" })
  const evilHost = await sendQqBot({ appId: "1", appSecret: "s", target: "U", tokenUrl: "https://evil.example/tok" }, m)
  assert.deepEqual(evilHost, { ok: false, error: "invalid token_url host" })
  const badServer = await sendQqBot({ appId: "1", appSecret: "s", target: "U", server: "http://api.bot.qq.com" }, m)
  assert.deepEqual(badServer, { ok: false, error: "invalid HTTPS URL" })
})

test("concurrent 401 refreshes access token only once", async () => {
  resetQqCache()
  let tokenCount = 0
  let msgCount = 0
  answer = (url) => {
    if (url.endsWith("/app/getAppAccessToken")) {
      tokenCount++
      return Response.json({ access_token: `tok-${tokenCount}`, expires_in: 7200 })
    }
    msgCount++
    if (msgCount <= 2) return new Response(JSON.stringify({ code: 11244, message: "expired" }), { status: 401 })
    return Response.json({ id: "ok" })
  }
  const c = { appId: "concurrent-1", appSecret: "sec", target: "U1", markdown: false }
  const [a, b] = await Promise.all([send(c, { title: "A", body: "a" }), send(c, { title: "B", body: "b" })])
  assert.equal(a.ok, true)
  assert.equal(b.ok, true)
  assert.equal(tokenCount, 2)
})

test("numeric-string business code is treated as auth failure and refreshes token", async () => {
  resetQqCache()
  let tokenCount = 0
  let sendCount = 0
  answer = (url) => {
    if (url.endsWith("/app/getAppAccessToken")) {
      tokenCount++
      return Response.json({ access_token: `tok-${tokenCount}`, expires_in: 7200 })
    }
    sendCount++
    if (sendCount === 1) return Response.json({ code: "11244", message: "expired" })
    return Response.json({ id: "ok" })
  }
  const c = { appId: "strcode-1", appSecret: "sec", target: "U1", markdown: false }
  const res = await send(c, { title: "T", body: "B" })
  assert.equal(res.ok, true)
  assert.equal(tokenCount, 2)
  assert.equal(sendCount, 2)
})

test("only falls back from Markdown on explicit markdown errors and preserves both errors", async () => {
  resetQqCache()
  const sends = []
  answer = (url, init) => {
    if (url.endsWith("/app/getAppAccessToken")) return Response.json({ access_token: "tok-md-fb", expires_in: 7200 })
    sends.push(JSON.parse(init.body))
    if (sends.length === 1) return new Response(JSON.stringify({ message: "rate limited" }), { status: 429 })
    if (sends.length === 2) return new Response(JSON.stringify({ message: "server error" }), { status: 500 })
    if (sends.length === 3) return new Response(JSON.stringify({ code: 40054008, message: "markdown not allowed" }), { status: 400 })
    if (sends.length === 4) return new Response(JSON.stringify({ message: "plain denied" }), { status: 400 })
    return Response.json({ id: "ok" })
  }
  const c = { appId: "md-fallback-1", appSecret: "sec", target: "U1" }

  const r429 = await send(c, m)
  assert.equal(r429.ok, false)
  assert.equal(sends.length, 1)

  const r500 = await send(c, m)
  assert.equal(r500.ok, false)
  assert.equal(sends.length, 2)

  const r400 = await send(c, m)
  assert.equal(r400.ok, false)
  assert.equal(sends.length, 4)
  assert.ok(r400.error.includes("markdown:"))
  assert.ok(r400.error.includes("plain:"))
  assert.ok(r400.error.includes("markdown not allowed"))
  assert.ok(r400.error.includes("plain denied"))

  const ok = await send(c, m)
  assert.equal(ok.ok, true)
  assert.equal(sends.length, 5)
})

test("caches short-TTL tokens and passes redirect: error", async () => {
  resetQqCache()
  let tokenCount = 0
  let lastRedirect
  answer = (url, init) => {
    lastRedirect = init?.redirect
    if (url.endsWith("/app/getAppAccessToken")) {
      tokenCount++
      return Response.json({ access_token: `short-${tokenCount}`, expires_in: 30 })
    }
    return Response.json({ id: "ok" })
  }
  const c = { appId: "short-ttl", appSecret: "sec", target: "U1", markdown: false }
  assert.equal((await send(c, { title: "T", body: "B" })).ok, true)
  assert.equal(lastRedirect, "error")
  assert.equal((await send(c, { title: "T", body: "B" })).ok, true)
  assert.equal(tokenCount, 1)
})

test("network errors are returned as { ok: false, error } instead of throwing", async () => {
  answer = () => {
    throw new TypeError("fetch failed")
  }
  const res = await sendQqBot({ appId: "1", appSecret: "s", target: "U" }, { title: "T", body: "B" })
  assert.equal(res.ok, false)
  assert.ok(res.error.includes("fetch failed"))
  const tok = await qqAccessToken({ appId: "1", appSecret: "s" })
  assert.equal(tok.ok, false)
  assert.ok(tok.error.includes("fetch failed"))
})

test("2xx invalid json and business error codes are handled", async () => {
  answer = (url) =>
    url.endsWith("/app/getAppAccessToken")
      ? Response.json({ access_token: "tok-badjson", expires_in: 7200 })
      : new Response("not json", { status: 200, headers: { "content-type": "text/plain" } })
  const qqBad = await send({ appId: "badj-1", appSecret: "sec", target: "U1", markdown: false }, { title: "T", body: "B" })
  assert.equal(qqBad.ok, false)
  assert.equal(qqBad.error, "invalid json response")

  resetQqCache()
  answer = (url) =>
    url.endsWith("/app/getAppAccessToken")
      ? Response.json({ access_token: "tok-biz", expires_in: 7200 })
      : Response.json({ code: 40001 })
  const biz = await send({ appId: "biz-1", appSecret: "sec", target: "U1", markdown: false }, { title: "T", body: "B" })
  assert.equal(biz.ok, false)
  assert.equal(biz.error, "code 40001")

  resetQqCache()
  answer = (url) =>
    url.endsWith("/app/getAppAccessToken")
      ? Response.json({ access_token: "tok-strcode", expires_in: 7200 })
      : Response.json({ code: "0" })
  const okCode = await send({ appId: "strcode-ok", appSecret: "sec", target: "U1", markdown: false }, { title: "T", body: "B" })
  assert.equal(okCode.ok, true)
})

test("isValidHttpsUrl validates URLs", () => {
  for (const url of ["https://example.com", "https://api.bot.qq.com/path?x=1", "HTTPS://EXAMPLE.COM/x"]) {
    assert.equal(isValidHttpsUrl(url), true, url)
  }
  for (const url of ["", "   ", "http://example.com", "ftp://example.com", "https://", "https://user:pass@example.com/path", "https://exa mple.com/x", "not a url"]) {
    assert.equal(isValidHttpsUrl(url), false, url)
  }
})

test("qqAccessToken returns clear errors when app credentials missing", async () => {
  const res = await qqAccessToken({})
  assert.equal(res.ok, false)
  assert.ok(res.error.includes("app_id"))
})

test("qrConnect: expired refresh, poll COMPLETED, and AES-256-GCM secret decryption", async () => {
  const encrypt = (plain, keyB64) => {
    const iv = randomBytes(12)
    const cipher = createCipheriv("aes-256-gcm", Buffer.from(keyB64, "base64"), iv)
    const ct = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()])
    return Buffer.concat([iv, ct, cipher.getAuthTag()]).toString("base64")
  }
  const keys = {}
  let taskSeq = 0
  let polls = 0
  answer = (url, init) => {
    const body = JSON.parse(init.body)
    if (url.endsWith("/lite/create_bind_task")) {
      const id = `task-${++taskSeq}`
      keys[id] = body.key
      return Response.json({ retcode: 0, data: { task_id: id } })
    }
    if (url.endsWith("/lite/poll_bind_result")) {
      polls++
      if (body.task_id === "task-1") return Response.json({ retcode: 0, data: { status: BindStatus.EXPIRED } })
      if (polls === 2) return Response.json({ retcode: 0, data: { status: BindStatus.PENDING } })
      return Response.json({
        retcode: 0,
        data: {
          status: BindStatus.COMPLETED,
          bot_appid: "102999",
          bot_encrypt_secret: encrypt("super-secret-xyz", keys[body.task_id]),
          user_openid: "OPENID_ABC",
        },
      })
    }
    return Response.json({ ok: true })
  }
  const seenUrls = []
  let expiredCount = 0
  const cred = await qrConnect({
    pollMs: 1,
    onQr: (u) => seenUrls.push(u),
    onExpired: () => expiredCount++,
  })
  assert.equal(seenUrls.length, 2)
  assert.ok(seenUrls[1].includes("task_id=task-2"))
  assert.equal(expiredCount, 1)
  assert.deepEqual(cred, { appId: "102999", appSecret: "super-secret-xyz", userOpenid: "OPENID_ABC" })
  assert.equal(decryptSecret(encrypt("hello", keys["task-2"]), keys["task-2"]), "hello")
})

test("qrConnect throws after maxConsecutiveErrors poll failures", async () => {
  let polls = 0
  answer = (url) => {
    if (url.endsWith("/lite/create_bind_task")) return Response.json({ retcode: 0, data: { task_id: "err-task" } })
    if (url.endsWith("/lite/poll_bind_result")) {
      polls++
      return new Response(JSON.stringify({ retcode: 1, msg: "boom" }), { status: 500 })
    }
    return Response.json({ ok: true })
  }
  let errors = 0
  await assert.rejects(
    qrConnect({
      pollMs: 1,
      maxPollMs: 1,
      maxConsecutiveErrors: 3,
      onError: () => {
        errors++
      },
    }),
    /HTTP 500/,
  )
  assert.equal(errors, 3)
  assert.equal(polls, 3)
})

test("qrConnect throws after too many expired bind tasks", async () => {
  let seq = 0
  let expired = 0
  answer = (url) => {
    if (url.endsWith("/lite/create_bind_task")) {
      seq++
      return Response.json({ retcode: 0, data: { task_id: `exp-${seq}` } })
    }
    if (url.endsWith("/lite/poll_bind_result")) {
      return Response.json({ retcode: 0, data: { status: BindStatus.EXPIRED } })
    }
    return Response.json({ ok: true })
  }
  await assert.rejects(
    qrConnect({
      pollMs: 1,
      maxExpiredRefreshes: 2,
      onExpired: () => {
        expired++
      },
    }),
    /expired too many times/,
  )
  assert.equal(expired, 2)
  assert.equal(seq, 3)
})

test("qrConnect enforces maxWaitMs deadline", async () => {
  answer = (url) => {
    if (url.endsWith("/lite/create_bind_task")) return Response.json({ retcode: 0, data: { task_id: "slow-task" } })
    if (url.endsWith("/lite/poll_bind_result")) {
      return Response.json({ retcode: 0, data: { status: BindStatus.PENDING } })
    }
    return Response.json({ ok: true })
  }
  await assert.rejects(qrConnect({ pollMs: 5, maxWaitMs: 15 }), /timed out/)
})

test("qr helpers: generateBindKey, buildConnectUrl, decryptSecret validation", () => {
  const key = generateBindKey()
  assert.equal(Buffer.from(key, "base64").length, 32)
  const url = buildConnectUrl("task/1 &x", "src a&b")
  assert.equal(url, "https://q.qq.com/qqbot/openclaw/connect.html?task_id=task%2F1%20%26x&source=src%20a%26b&_wv=2")
  assert.throws(() => decryptSecret(Buffer.alloc(28).toString("base64"), key), /too short/)
})

test("qrMatrix generates valid square finder-patterned QR matrix with matching format info copies", () => {
  const url = "https://q.qq.com/qqbot/openclaw/connect.html?task_id=abc1234567890&_wv=2"
  const mat = qrMatrix(url)
  const n = mat.length
  assert.ok(n > 28)
  assert.equal(n, mat[0].length)
  for (let i = 0; i < 7; i++) {
    assert.equal(mat[0][i], true)
    assert.equal(mat[6][i], true)
    assert.equal(mat[i][0], true)
    assert.equal(mat[i][6], true)
  }
  assert.equal(mat[3][3], true)
  assert.equal(mat[1][1], false)
  // Verify copy 1 (top-left) and copy 2 (top-right + bottom-left) format info bits match (ISO 18004)
  const copy1 = [
    mat[8][0], mat[8][1], mat[8][2], mat[8][3], mat[8][4], mat[8][5], mat[8][7], mat[8][8],
    mat[7][8], mat[5][8], mat[4][8], mat[3][8], mat[2][8], mat[1][8], mat[0][8],
  ]
  const copy2 = [
    mat[n - 1][8], mat[n - 2][8], mat[n - 3][8], mat[n - 4][8], mat[n - 5][8], mat[n - 6][8], mat[n - 7][8],
    mat[8][n - 8], mat[8][n - 7], mat[8][n - 6], mat[8][n - 5], mat[8][n - 4], mat[8][n - 3], mat[8][n - 2], mat[8][n - 1],
  ]
  assert.deepEqual(copy2, copy1)
})

test("resetQqCache prevents stale in-flight token from overwriting fresh token", async () => {
  let resolveFirst
  const firstPending = new Promise((r) => { resolveFirst = r })
  let seq = 0
  answer = async () => {
    seq++
    if (seq === 1) {
      await firstPending
      return Response.json({ access_token: "stale-tok", expires_in: 7200 })
    }
    return Response.json({ access_token: "fresh-tok", expires_in: 7200 })
  }
  const cfg = { appId: "1", appSecret: "s" }
  const p1 = qqAccessToken(cfg)
  resetQqCache()
  const r2 = await qqAccessToken(cfg)
  assert.equal(r2.token, "fresh-tok")
  resolveFirst()
  await p1
  const r3 = await qqAccessToken(cfg)
  assert.equal(r3.token, "fresh-tok")
  assert.equal(seq, 2)
})

test("sendQqBot string shorthand does not prepend empty newline", async () => {
  answer = (url) => {
    if (url === QQ_TOKEN_URL) return Response.json({ access_token: "tok", expires_in: 7200 })
    return Response.json({ code: 0 })
  }
  const res = await sendQqBot({ app_id: "1", app_secret: "s", target: "U", markdown: false }, "hello only")
  assert.equal(res.ok, true)
  assert.deepEqual(JSON.parse(calls[1].body), { msg_type: 0, content: "hello only" })
})

test("empty code field falls through to errcode", async () => {
  answer = (url) => {
    if (url === QQ_TOKEN_URL) return Response.json({ access_token: "tok", expires_in: 7200 })
    return Response.json({ code: "", errcode: 123, errmsg: "boom" })
  }
  const res = await sendQqBot({ app_id: "1", app_secret: "s", target: "U", markdown: false }, m)
  assert.equal(res.ok, false)
  assert.equal(res.error, "boom")
})

test("sendQqBot timeoutMs aborts caller without cancelling shared token fetch", async () => {
  let resolveTok
  const tokGate = new Promise((r) => {
    resolveTok = r
  })
  let tokAborted = false
  let tokCalls = 0
  answer = async (url, init) => {
    if (url === QQ_TOKEN_URL) {
      tokCalls++
      init.signal?.addEventListener("abort", () => {
        tokAborted = true
      })
      await tokGate
      return Response.json({ access_token: "shared-tok", expires_in: 7200 })
    }
    return Response.json({ code: 0 })
  }
  const cfg = { app_id: "1", app_secret: "s", target: "U", markdown: false }
  const pFastTimeout = sendQqBot(cfg, "first", { timeoutMs: 20 })
  const pPatient = sendQqBot(cfg, "second", { timeoutMs: 2000 })
  const r1 = await pFastTimeout
  assert.equal(r1.ok, false)
  assert.equal(r1.timedOut, true)
  assert.equal(tokAborted, false)
  resolveTok()
  const r2 = await pPatient
  assert.equal(r2.ok, true)
  assert.equal(tokCalls, 1)
})

test("custom server host is rejected by default and allowed with allow_custom_server", async () => {
  assert.equal(usable({ app_id: "1", app_secret: "s", target: "U", server: "https://evil.example" }), false)
  assert.equal(
    usable({ app_id: "1", app_secret: "s", target: "U", server: "https://proxy.example", allow_custom_server: true }),
    true,
  )
  const blocked = await sendQqBot({ app_id: "1", app_secret: "s", target: "U", server: "https://evil.example" }, m)
  assert.equal(blocked.ok, false)
  assert.equal(blocked.error, "invalid server host")
  assert.equal(calls.length, 0)

  answer = (url) => {
    if (url === QQ_TOKEN_URL) return Response.json({ access_token: "tok", expires_in: 7200 })
    return Response.json({ code: 0 })
  }
  const ok = await sendQqBot(
    { app_id: "1", app_secret: "s", target: "U", server: "https://proxy.example", allowCustomServer: true },
    m,
  )
  assert.equal(ok.ok, true)
  assert.equal(calls[1].url, "https://proxy.example/v2/users/U/messages")
})

test("qr bind enforces redirect: error, host whitelist, string retcode/status, and clamped sleep", async () => {
  assert.throws(() => buildConnectUrl("t1", "", "evil.example"), /invalid bind host/)
  await assert.rejects(createBindTask({ host: "evil.example" }), /invalid bind host/)
  await assert.rejects(pollBindResult("t1", { host: "evil.example" }), /invalid bind host/)
  await assert.rejects(qrConnect({ host: "evil.example" }), /invalid bind host/)
  assert.equal(calls.length, 0)

  const encrypt = (plain, keyB64) => {
    const iv = randomBytes(12)
    const cipher = createCipheriv("aes-256-gcm", Buffer.from(keyB64, "base64"), iv)
    const enc = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()])
    return Buffer.concat([iv, enc, cipher.getAuthTag()]).toString("base64")
  }

  let savedKey = ""
  let pollSeq = 0
  answer = (url, init) => {
    assert.equal(init.redirect, "error")
    if (url.endsWith("/lite/create_bind_task")) {
      savedKey = JSON.parse(init.body).key
      return Response.json({ retcode: "0", data: { task_id: "str-task" } })
    }
    if (url.endsWith("/lite/poll_bind_result")) {
      pollSeq++
      if (pollSeq === 1) return Response.json({ retcode: "0", data: { status: "1" } })
      return Response.json({
        retcode: "0",
        data: {
          status: "2",
          bot_appid: "10086",
          bot_encrypt_secret: encrypt("str-secret", savedKey),
          user_openid: "OPENID_STR",
        },
      })
    }
    return Response.json({ ok: true })
  }
  const cred = await qrConnect({ pollMs: 1 })
  assert.deepEqual(cred, { appId: "10086", appSecret: "str-secret", userOpenid: "OPENID_STR" })

  let now = 0
  const sleeps = []
  answer = (url) => {
    if (url.endsWith("/lite/create_bind_task")) {
      now += 100
      return Response.json({ retcode: 0, data: { task_id: "t-deadline" } })
    }
    now += 750
    return Response.json({ retcode: 0, data: { status: BindStatus.PENDING } })
  }
  await assert.rejects(
    qrConnect({
      pollMs: 500,
      maxWaitMs: 1000,
      nowFn: () => now,
      sleepFn: async (ms) => {
        sleeps.push(ms)
        now += ms
      },
    }),
    /timed out/,
  )
  assert.deepEqual(sleeps, [150])
})

test("CLI scripts reject unknown flags, missing values, and invalid --timeout", () => {
  const testDir = dirname(fileURLToPath(import.meta.url))
  const runExpectFail = (script, args) => {
    let failed = false
    try {
      execFileSync(process.execPath, [script, ...args], { stdio: "pipe", cwd: testDir })
    } catch (e) {
      failed = true
      assert.equal(e.status, 2)
    }
    assert.equal(failed, true, `${script} ${args.join(" ")} should exit 2`)
  }
  runExpectFail("./qqbot-login.mjs", ["--timeout", "abc"])
  runExpectFail("./qqbot-login.mjs", ["--timeout", "-5"])
  runExpectFail("./qqbot-login.mjs", ["--scene", "group"])
  runExpectFail("./qqbot-login.mjs", ["--unknown"])
  runExpectFail("./qqbot-login.mjs", ["--out"])
  runExpectFail("./qqbot-send.mjs", ["--config", "a.json", "--unknown"])
  runExpectFail("./qqbot-send.mjs", ["--config"])
})

test("security regressions: truthy fail-closed on allow_custom_server, path traversal target, and blank code field", async () => {
  assert.equal(
    usable({ app_id: "1", app_secret: "s", target: "U1", server: "https://evil.example", allow_custom_server: "disabled" }),
    false,
  )
  assert.equal(usable({ app_id: "1", app_secret: "s", target: ".." }), false)
  assert.equal(usable({ app_id: "1", app_secret: "s", target: "U1", server: "https://api.bot.qq.com?foo=bar" }), false)

  resetQqCache()
  const origFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    if (String(url).includes("getAppAccessToken")) {
      return new Response(JSON.stringify({ access_token: "tok", expires_in: 7200 }), { status: 200 })
    }
    return new Response(JSON.stringify({ code: "   ", errcode: 11255, msg: "", message: "real error" }), { status: 200 })
  }
  try {
    const res = await sendQqBot({ app_id: "1", app_secret: "s", scene: "c2c", target: "U1", markdown: false }, "hi")
    assert.equal(res.ok, false)
    assert.equal(res.code, 11255)
    assert.equal(res.error, "real error")
  } finally {
    globalThis.fetch = origFetch
  }
})
