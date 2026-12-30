import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { createServer as createNetServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { createServer as createTlsServer, TLSSocket } from "node:tls"
import { sendSmtp, usableSmtp } from "./smtp.mjs"

function createSelfSignedCert() {
  const dir = mkdtempSync(join(tmpdir(), "qqbot-smtp-tls-"))
  const keyPath = join(dir, "key.pem")
  const certPath = join(dir, "cert.pem")
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
    "-keyout", keyPath, "-out", certPath, "-days", "1", "-nodes",
    "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1",
  ], { stdio: "ignore" })
  const key = readFileSync(keyPath)
  const cert = readFileSync(certPath)
  rmSync(dir, { recursive: true, force: true })
  return { key, cert }
}

function attachMockSmtpSession(socket, state, opts = {}) {
  let buf = ""
  let inData = false
  let authStage = ""
  let dataBuf = ""

  if (!opts.skipGreeting) socket.write("220 mock.smtp.local ESMTP ready\r\n")

  const handleLine = (line) => {
    if (inData) {
      if (line === ".") {
        inData = false
        state.rawMessage = dataBuf
        socket.write("250 2.0.0 OK queued\r\n")
      } else {
        dataBuf += `${line}\r\n`
      }
      return
    }
    state.commands.push(line)
    if (authStage === "user") {
      state.authUser = Buffer.from(line, "base64").toString("utf8")
      authStage = "pass"
      socket.write("334 UGFzc3dvcmQ6\r\n")
      return
    }
    if (authStage === "pass") {
      state.authPass = Buffer.from(line, "base64").toString("utf8")
      authStage = ""
      if (opts.rejectAuth) socket.write("535 5.7.8 Authentication failed\r\n")
      else socket.write("235 2.7.0 Authentication successful\r\n")
      return
    }

    if (/^EHLO\b/i.test(line)) {
      const caps = ["250-mock.smtp.local"]
      if (opts.starttls && !socket.encrypted) caps.push("250-STARTTLS")
      caps.push(`250 AUTH ${opts.authMech || "LOGIN PLAIN"}`)
      socket.write(`${caps.join("\r\n")}\r\n`)
    } else if (/^STARTTLS$/i.test(line)) {
      socket.write("220 2.0.0 Ready to start TLS\r\n")
      socket.removeListener("data", onData)
      const tlsSock = new TLSSocket(socket, { isServer: true, key: opts.tls.key, cert: opts.tls.cert })
      state.upgradedTls = true
      attachMockSmtpSession(tlsSock, state, { ...opts, starttls: false, skipGreeting: true })
    } else if (/^AUTH LOGIN$/i.test(line)) {
      authStage = "user"
      socket.write("334 VXNlcm5hbWU6\r\n")
    } else if (/^AUTH PLAIN\s+/i.test(line)) {
      const decoded = Buffer.from(line.split(/\s+/)[2], "base64").toString("utf8").split("\0")
      state.authUser = decoded[1]
      state.authPass = decoded[2]
      socket.write("235 2.7.0 Authentication successful\r\n")
    } else if (/^MAIL FROM:/i.test(line)) {
      state.mailFrom = line
      socket.write("250 2.1.0 OK\r\n")
    } else if (/^RCPT TO:/i.test(line)) {
      state.rcptTo.push(line)
      socket.write("250 2.1.5 OK\r\n")
    } else if (/^DATA$/i.test(line)) {
      inData = true
      socket.write("354 End data with <CR><LF>.<CR><LF>\r\n")
    } else if (/^QUIT$/i.test(line)) {
      socket.write("221 Bye\r\n")
      socket.end()
    } else {
      socket.write("500 Unknown command\r\n")
    }
  }

  const onData = (chunk) => {
    buf += chunk.toString("utf8")
    let idx
    while ((idx = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, idx).replace(/\r$/, "")
      buf = buf.slice(idx + 1)
      handleLine(line)
      if (state.upgradedTls && !socket.encrypted) return
    }
  }
  socket.on("data", onData)
}

test("usableSmtp validates required fields and rejects CRLF header injection", () => {
  assert.equal(usableSmtp({
    host: "smtp.example.com",
    port: 465,
    user: "bot@example.com",
    pass: "secret",
    from: "Bot <bot@example.com>",
    to: ["a@example.com", "b@example.com"],
  }), true)

  assert.equal(usableSmtp({ host: "smtp.example.com", from: "a@b.com\r\nBcc: evil@x.com", to: "c@d.com" }), false)
  assert.equal(usableSmtp({ host: "smtp.example.com", from: "a@b.com", to: "c@d.com", user: "u" }), false)
  assert.equal(usableSmtp({ host: "smtp.example.com", from: "a@b.com", to: "c@d.com", secure: "plain" }), false)
  assert.equal(usableSmtp({ host: "smtp.example.com", from: "A <a@b.com> <c@d.com>", to: "c@d.com" }), false)
  assert.equal(usableSmtp({ host: "smtp.example.com", port: true, from: "a@b.com", to: "c@d.com" }), false)
})

test("sendSmtp sends UTF-8 plain text email over 465 SMTPS with AUTH LOGIN", async () => {
  const tls = createSelfSignedCert()
  const state = { commands: [], rcptTo: [] }
  const server = createTlsServer({ key: tls.key, cert: tls.cert }, (sock) => {
    attachMockSmtpSession(sock, state)
  })
  await new Promise((r) => server.listen(0, "127.0.0.1", r))
  const port = server.address().port

  try {
    const res = await sendSmtp(
      {
        host: "127.0.0.1",
        port,
        secure: "tls",
        user: "alert@example.com",
        pass: "my-smtp-pass",
        from: '"[Push] Alert: Prod" <alert@example.com>',
        to: ["u1@example.com", "u2@example.com"],
        servername: "localhost",
        subject_prefix: "[告警] ",
      },
      { title: "数据库异常", body: "第一行\n第二行测试" },
      { tlsOptions: { ca: tls.cert } },
    )
    assert.deepEqual(res, { ok: true, status: 250 })
    assert.equal(state.authUser, "alert@example.com")
    assert.equal(state.authPass, "my-smtp-pass")
    assert.deepEqual(state.rcptTo, ["RCPT TO:<u1@example.com>", "RCPT TO:<u2@example.com>"])
    assert.match(state.rawMessage, /From: "\[Push\] Alert: Prod" <alert@example\.com>/)
    assert.match(state.rawMessage, /Subject: =\?UTF-8\?B\?/)
    const parts = state.rawMessage.split("\r\n\r\n")
    const decodedBody = Buffer.from(parts[1].replace(/\r\n/g, ""), "base64").toString("utf8")
    assert.equal(decodedBody, "数据库异常\n\n第一行\n第二行测试")
  } finally {
    server.close()
  }
})

test("sendSmtp supports 587 STARTTLS upgrade and AUTH PLAIN fallback", async () => {
  const tls = createSelfSignedCert()
  const state = { commands: [], rcptTo: [], upgradedTls: false }
  const server = createNetServer((sock) => {
    attachMockSmtpSession(sock, state, { starttls: true, tls, authMech: "PLAIN" })
  })
  await new Promise((r) => server.listen(0, "127.0.0.1", r))
  const port = server.address().port

  try {
    const res = await sendSmtp(
      {
        host: "127.0.0.1",
        port,
        secure: "starttls",
        user: "sender@example.com",
        pass: "plain-pass",
        from: "sender@example.com",
        to: "dest@example.com",
      },
      { title: "STARTTLS OK", body: "hello" },
      { tlsOptions: { ca: tls.cert, servername: "localhost" } },
    )
    assert.equal(res.ok, true)
    assert.equal(state.upgradedTls, true)
    assert.equal(state.authUser, "sender@example.com")
    assert.equal(state.authPass, "plain-pass")
  } finally {
    server.close()
  }
})

test("sendSmtp returns smtp status on auth failure without leaking password and respects timeout", async () => {
  const tls = createSelfSignedCert()
  const state = { commands: [], rcptTo: [] }
  const server = createTlsServer({ key: tls.key, cert: tls.cert }, (sock) => {
    attachMockSmtpSession(sock, state, { rejectAuth: true })
  })
  await new Promise((r) => server.listen(0, "127.0.0.1", r))
  const port = server.address().port

  try {
    const res = await sendSmtp(
      {
        host: "127.0.0.1",
        port,
        secure: "tls",
        user: "u@example.com",
        pass: "SUPER_SECRET_PASS",
        from: "u@example.com",
        to: "d@example.com",
      },
      { title: "t", body: "b" },
      { tlsOptions: { ca: tls.cert, servername: "localhost" } },
    )
    assert.equal(res.ok, false)
    assert.equal(res.status, 535)
    assert.ok(!String(res.error).includes("SUPER_SECRET_PASS"))
  } finally {
    server.close()
  }

  // Timeout test against a silent server
  const silent = createNetServer(() => {})
  await new Promise((r) => silent.listen(0, "127.0.0.1", r))
  try {
    const res = await sendSmtp(
      {
        host: "127.0.0.1",
        port: silent.address().port,
        secure: "starttls",
        timeout_ms: 60,
        from: "u@example.com",
        to: "d@example.com",
      },
      { title: "t", body: "b" },
      { timeoutMs: 5000 },
    )
    assert.equal(res.ok, false)
    assert.equal(res.timedOut, true)
  } finally {
    silent.close()
  }

  // Handshake immediate FIN close must fail fast instead of hanging until 5s timeout
  const dropServer = createNetServer((sock) => sock.end())
  await new Promise((r) => dropServer.listen(0, "127.0.0.1", r))
  const t0 = Date.now()
  try {
    const res = await sendSmtp(
      {
        host: "127.0.0.1",
        port: dropServer.address().port,
        secure: "tls",
        from: "u@example.com",
        to: "d@example.com",
      },
      { title: "t", body: "b" },
      { timeoutMs: 5000 },
    )
    assert.equal(res.ok, false)
    assert.ok(Date.now() - t0 < 1500, "should fail fast on handshake close")
  } finally {
    dropServer.close()
  }
})
