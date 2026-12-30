#!/usr/bin/env node
// Send a message (or test push) through QQ Official Bot using a JSON config.
// Usage:
//   node qqbot-send.mjs --config qqbot.json --title "标题" --body "正文"
//   node qqbot-send.mjs --config qqbot.json --test
//   node qqbot-send.mjs --config qqbot.json --title "标题" --body "正文" --json
import { readFileSync } from "node:fs"
import { sendQqBot } from "./qqbot.mjs"

function requireValue(argv, i, flag) {
  if (i + 1 >= argv.length) {
    console.error(`缺少参数值: ${flag}`)
    process.exit(2)
  }
  return argv[i + 1]
}

function parseArgs(argv) {
  const args = { config: "", title: null, body: null, test: false, json: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === "--config") args.config = requireValue(argv, i++, a)
    else if (a === "--title") args.title = requireValue(argv, i++, a)
    else if (a === "--body") args.body = requireValue(argv, i++, a)
    else if (a === "--test") args.test = true
    else if (a === "--json") args.json = true
    else if (a === "-h" || a === "--help") {
      console.log(
        [
          "Usage: node qqbot-send.mjs --config <file> [options]",
          "  --config <file>   JSON config written by qqbot-login.mjs",
          "  --title <text>    Message title",
          "  --body <text>     Message body",
          "  --test            Send a built-in test message (overrides --title/--body defaults)",
          "  --json            Print the raw result as JSON",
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

function errorHint(error, code) {
  const text = `${code != null ? `${code} ` : ""}${String(error || "")}`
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

async function main() {
  const args = parseArgs(process.argv.slice(2))
  let channel
  try {
    channel = JSON.parse(readFileSync(args.config, "utf8"))
    if (!channel || typeof channel !== "object" || Array.isArray(channel)) throw new Error("config must be a JSON object")
  } catch (e) {
    console.error(`读取配置失败: ${e?.message ?? e}`)
    process.exit(1)
  }
  const title = args.title ?? (args.test ? "✅ QQ 官方机器人测试" : "通知")
  const body = args.body ?? (args.test ? "这是一条测试消息。" : "")
  const res = await sendQqBot(channel, { title, body })
  if (args.json) {
    console.log(JSON.stringify(res))
  } else if (res.ok) {
    console.log(`✅ 发送成功 (status=${res.status ?? "?"})`)
  } else {
    console.log(`❌ 发送失败 (status=${res.status ?? "?"}): ${res.error || "未知错误"}`)
    const hint = errorHint(res.error, res.code)
    if (hint) console.log(`   ${hint}`)
  }
  process.exit(res.ok ? 0 : 1)
}

main().catch((e) => {
  console.error("错误:", e?.message ?? e)
  process.exit(1)
})
