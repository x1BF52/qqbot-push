// Example: send a QQ Official Bot message with the standalone Node.js module.
import { readFileSync } from "node:fs"
import { sendQqBot } from "../node/qqbot.mjs"

const channel = JSON.parse(readFileSync(new URL("./qqbot.json", import.meta.url), "utf8"))

const res = await sendQqBot(channel, {
  title: "构建完成",
  body: "耗时 3 分钟，全部测试通过。\n链接: https://example.com/build/42",
})
console.log(res)
if (!res.ok) process.exit(1)
