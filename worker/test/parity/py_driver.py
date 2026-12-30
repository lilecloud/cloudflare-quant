#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""对拍驱动：从 stdin 读 {led, quotes, emergency_only}，用 five_leg.decide() 计算，
输出 JSON {band, active_band, mode, orders, post}。仅测试用，不改动 five_leg.py。"""

import json
import os
import sys

sys.path.insert(0, os.environ["FIVE_LEG_DIR"])
import five_leg  # noqa: E402

inp = json.load(sys.stdin)
mk = five_leg.read_quotes(inp["quotes"])
r = five_leg.decide(inp["led"], mk, emergency_only=inp.get("emergency_only", False))

out = {
    "band": r["band"],
    "active_band": r["active_band"],
    "mode": r["mode"],
    "orders": [{"leg": o["leg"], "side": o["side"], "shares": o["shares"]} for o in r["orders"]],
    "post": {
        "lastSwitch": r["post"]["state"]["last_switch"],
        "lastRebalance": r["post"]["state"]["last_rebalance"],
        "spxGapSince": r["post"]["state"]["spx_gap_since"],
    },
}
print(json.dumps(out, ensure_ascii=False))
