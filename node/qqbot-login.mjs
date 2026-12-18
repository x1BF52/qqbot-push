#!/usr/bin/env node
// One-click QQ Official Bot QR-code binding CLI (standalone, zero dependencies).
// Usage:
//   node qqbot-login.mjs [--out qqbot.json] [--timeout 300]
//                         [--no-test] [--no-save] [--show-secret]
import { execFileSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { qrConnect } from "./qqbot-qr.mjs"
import { qrMatrix } from "./qr-matrix.mjs"
import { sendQqBot } from "./qqbot.mjs"

function requireValue(argv, i, flag) {
  if (i + 1 >= argv.length) {
    console.error(`缺少参数值: ${flag}`)
    process.exit(2)
  }
  return argv[i + 1]
}

function parseArgs(argv) {
  const args = { out: "qqbot.json", host: "q.qq.com", timeout: 300, save: true, test: true, showSecret: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === "--out") args.out = requireValue(argv, i++, a)
    else if (a === "--host") args.host = requireValue(argv, i++, a)
    else if (a === "--timeout") {
      const raw = requireValue(argv, i++, a).trim()
      const n = Number(raw)
      if (!raw || !Number.isFinite(n) || n < 0) {
        console.error(`无效 --timeout: ${raw}（必须是非负数字）`)
        process.exit(2)
      }
      args.timeout = n
    } else if (a === "--no-save") args.save = false
    else if (a === "--no-test") args.test = false
    else if (a === "--show-secret") args.showSecret = true
    else if (a === "-h" || a === "--help") {
      console.log(
        [
          "Usage: node qqbot-login.mjs [options]",
          "  --out <file>        Where to save the bound c2c config JSON (default: qqbot.json)",
          "  --host <host>       Bind API host (default: q.qq.com; official hosts only)",
          "  --timeout <seconds> Max wait before giving up, 0 = no limit (default: 300)",
          "  --no-test           Skip sending a test push after binding",
          "  --no-save           Print config JSON instead of writing a file",
          "  --show-secret       Print full AppSecret (default: redacted)",
        ].join("\n"),
      )
      process.exit(0)
    } else {
      console.error(`未知参数: ${a}（使用 --help 查看用法）`)
      process.exit(2)
    }
  }
  return args
}

function renderHalfBlockQr(matrix) {
  const n = matrix.length
  const pad = 2
  const dark = (r, c) => (r >= 0 && r < n && c >= 0 && c < n ? matrix[r][c] : false)
  const lines = []
  for (let r = -pad; r < n + pad; r += 2) {
    let line = ""
    for (let c = -pad; c < n + pad; c++) {
      const top = dark(r, c)
      const bot = dark(r + 1, c)
      line += top && bot ? "█" : top ? "▀" : bot ? "▄" : " "
    }
    lines.push(line)
  }
  return lines.join("\n")
}

function tryRenderQr(url) {
  try {
    return renderHalfBlockQr(qrMatrix(url))
  } catch {}
  try {
    return execFileSync("qrencode", ["-t", "ANSIUTF8", "-m", "2", url], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
  } catch {}
  return ""
}

function errorHint(error) {
  const text = String(error || "")
  const low = text.toLowerCase()
  if (text.includes("请求的资源不存在") || text.includes("11255") || text.includes("40011028")) {
    return "提示: target（OpenID）可能不属于当前机器人，请重新扫码绑定或核对 app_id 与 target。"
  }
  if (text.includes("白名单") || text.includes("11253") || low.includes("not in whitelist")) {
    return "提示: 请到 q.qq.com 机器人后台「开发设置 → IP 白名单」添加本机公网出口 IP。"
  }
  if (text.includes("40054005")) return "提示: 纯文本包含未白名单 URL，请保持 sanitize_urls=true。"
  if (text.includes("40054008") || low.includes("markdown")) {
    return "提示: 当前机器人可能无原生 Markdown 权限，可设置 markdown=false 或等待自动降级。"
  }
  return ""
}

function writeConfigFile(file, data) {
  const payload = JSON.stringify(data, null, 2) + "\n"
  const abs = resolve(file)
  const targetDir = dirname(abs)
  mkdirSync(targetDir, { recursive: true })
  const tmp = join(targetDir, `.qqbot.${process.pid}.${randomBytes(8).toString("hex")}.tmp`)
  let created = false
  try {
    writeFileSync(tmp, payload, { mode: 0o600, flag: "wx" })
    created = true
    chmodSync(tmp, 0o600)
    renameSync(tmp, abs)
  } catch (e) {
    if (created) {
      try { unlinkSync(tmp) } catch {}
    }
    throw e
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const ac = new AbortController()
  process.on("SIGINT", () => {
    console.log("\n已取消绑定。")
    ac.abort()
    process.exit(130)
  })

  console.log("正在向 QQ 开放平台申请扫码绑定任务…")
  let cred
  try {
    cred = await qrConnect({
      host: args.host,
      maxWaitMs: args.timeout > 0 ? args.timeout * 1000 : 0,
      signal: ac.signal,
      onQr(url) {
        const art = tryRenderQr(url)
        if (art) console.log("\n" + art)
        console.log("请用手机 QQ 扫描二维码，或直接在手机 QQ / 浏览器打开下方链接完成绑定：\n")
        console.log(`  ${url}\n`)
        console.log("等待扫码确认中（按 Ctrl+C 取消）…")
      },
      onExpired() {
        console.log("二维码已过期，正在自动刷新…")
      },
    })
  } catch (e) {
    if (e?.name === "AbortError") process.exit(130)
    console.error("绑定失败:", e?.message ?? e)
    process.exit(1)
  }

  console.log("\n✅ 扫码绑定成功！")
  console.log(`  AppID:       ${cred.appId}`)
  console.log(`  User OpenID: ${cred.userOpenid || "(未返回，需手动填写 target)"}`)
  console.log(`  AppSecret:   ${args.showSecret ? cred.appSecret : "***REDACTED***（加 --show-secret 查看）"}`)

  const channel = {
    app_id: cred.appId,
    app_secret: cred.appSecret,
    scene: "c2c",
    target: cred.userOpenid,
    markdown: true,
    sanitize_urls: true,
  }

  if (args.test && cred.userOpenid) {
    console.log("\n正在发送测试消息到你的 QQ…")
    const res = await sendQqBot(channel, { title: "✅ QQ 官方机器人已连接", body: "扫码绑定成功，这是一条测试消息。" })
    if (res.ok) {
      console.log("✅ 测试消息发送成功！请检查手机 QQ。")
    } else {
      console.log(`⚠️ 测试消息发送失败 (status=${res.status ?? "?"}): ${res.error || "未知错误"}`)
      const hint = errorHint(res.error)
      if (hint) console.log(`   ${hint}`)
    }
  }

  if (!args.save) {
    console.log("\n配置 JSON（--no-save 未写入文件）：")
    const printable = { ...channel }
    if (!args.showSecret) printable.app_secret = "***REDACTED***"
    console.log(JSON.stringify(printable, null, 2))
    return
  }

  let merged = {}
  if (existsSync(args.out)) {
    try {
      const existing = JSON.parse(readFileSync(args.out, "utf8"))
      if (existing && typeof existing === "object" && !Array.isArray(existing)) merged = existing
    } catch {}
  }
  merged = { ...merged, ...channel }
  try {
    writeConfigFile(args.out, merged)
    console.log(`\n✅ 配置已保存到 ${args.out}（权限 0600）`)
  } catch (e) {
    console.error(`⚠️ 保存配置失败: ${e?.message ?? e}`)
    process.exit(1)
  }
}

main().catch((e) => {
  console.error("绑定失败:", e?.message ?? e)
  process.exit(1)
})
