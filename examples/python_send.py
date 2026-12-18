"""Example: send a QQ Official Bot message with the standalone Python module."""

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "python"))
import qqbot_push  # noqa: E402

CONFIG_PATH = Path(__file__).with_name("qqbot.json")

with CONFIG_PATH.open("r", encoding="utf-8") as fh:
    channel = json.load(fh)

res = qqbot_push.send_qq_bot(
    channel,
    "构建完成",
    "耗时 3 分钟，全部测试通过。\n链接: https://example.com/build/42",
)
print(res)
if not res.get("ok"):
    raise SystemExit(1)
