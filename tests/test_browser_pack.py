# Copyright (c) 2026 kokoMoss
# SPDX-License-Identifier: Apache-2.0
"""ブラウザ版 docs/mspix.js が生成するパックを Python 側で検証する往復テスト。"""

import json
import shutil
import subprocess
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from avatar_pixel import validate_pack  # noqa: E402

NODE_SCRIPT = r"""
const fs = require("fs");
const M = require(process.argv[1] + "/docs/mspix.js");
function frame(profile, t, mood) {
  const rgba = new Uint8ClampedArray(profile * profile * 4);
  const cx = profile / 2, cy = profile / 2 + Math.round(2 * Math.sin(t * Math.PI * 2));
  for (let y = 0; y < profile; y++) for (let x = 0; x < profile; x++) {
    const dx = x - cx, dy = y - cy;
    if (Math.sqrt(dx * dx + dy * dy) < profile * 0.36) {
      const i = (y * profile + x) * 4;
      // 色数を上限より多くして減色経路も通す
      rgba[i] = (x * 8) % 256; rgba[i + 1] = (y * 8) % 256;
      rgba[i + 2] = 200; rgba[i + 3] = 255;
      if (mood === "speaking" && Math.abs(dx) < 4 && dy > 3 && dy < 8) {
        rgba[i] = 150; rgba[i + 1] = 60; rgba[i + 2] = 80;
      }
    }
  }
  return { rgba, durationMs: 100 };
}
const profile = Number(process.argv[4] || 32);
const actions = ["idle", "speaking", "happy"].map((name) => ({
  name,
  frames: Array.from({ length: 6 }, (_, i) => frame(profile, i / 6, name)),
}));
const key = new Uint8Array(32);
for (let i = 0; i < 32; i++) key[i] = i;
const limit = Number(process.argv[5] || 512 * 1024);
const { pack, manifest } = M.buildPack(actions, profile, 24, key, limit);
const bound = M.bindPack(pack, new Uint8Array(32).fill(0xab));
fs.writeFileSync(process.argv[2], pack);
fs.writeFileSync(process.argv[3], bound);
console.log(JSON.stringify(manifest));
"""


@unittest.skipUnless(shutil.which("node"), "node がない環境ではスキップ")
class BrowserPackTest(unittest.TestCase):
    def test_js_pack_passes_validate_pack(self):
        import tempfile

        with tempfile.TemporaryDirectory() as tmp:
            pack_path = Path(tmp) / "js.mspix"
            bound_path = Path(tmp) / "js-bound.mspix"
            proc = subprocess.run(
                ["node", "-e", NODE_SCRIPT, str(ROOT), str(pack_path), str(bound_path)],
                capture_output=True, text=True, check=True,
            )
            manifest = json.loads(proc.stdout)
            self.assertEqual(manifest["format"], "MSPIX02")
            meta = validate_pack(pack_path.read_bytes())
            self.assertEqual(meta["total_size"], manifest["total_size"])
            self.assertEqual(
                [a["name"] for a in meta["actions"]],
                ["idle", "speaking", "happy"],
            )
            self.assertTrue(meta["actions"][0]["loop"])       # idle はループ
            self.assertFalse(meta["actions"][2]["loop"])      # happy は1回
            bound_meta = validate_pack(bound_path.read_bytes())
            self.assertEqual(bound_meta["source_key"], "ab" * 32)
            self.assertEqual(bound_meta["payload_crc32"], meta["payload_crc32"])

    def test_js_512k_pack_passes_validate_pack(self):
        import tempfile

        with tempfile.TemporaryDirectory() as tmp:
            pack_path = Path(tmp) / "js-big.mspix"
            bound_path = Path(tmp) / "js-big-bound.mspix"
            proc = subprocess.run(
                ["node", "-e", NODE_SCRIPT, str(ROOT), str(pack_path),
                 str(bound_path), "96", str(512 * 1024)],
                capture_output=True, text=True, check=True,
            )
            manifest = json.loads(proc.stdout)
            pack = pack_path.read_bytes()
            self.assertGreater(len(pack), 65536)  # 64KiB上限を超える
            self.assertLessEqual(len(pack), 512 * 1024)
            meta = validate_pack(pack, 512 * 1024)
            self.assertEqual(meta["width"], 96)
            self.assertEqual(meta["total_size"], manifest["total_size"])


if __name__ == "__main__":
    unittest.main()
