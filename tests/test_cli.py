# Copyright (c) 2026 kokoMoss
# SPDX-License-Identifier: Apache-2.0
import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

import muse_pixel_avatar as tool  # noqa: E402
from avatar_pixel import validate_pack  # noqa: E402


class BuildTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def make_sample(self) -> Path:
        folder = self.dir / "sample"
        subprocess.run(
            [sys.executable, str(ROOT / "examples" / "make_sample.py"), str(folder)],
            check=True, capture_output=True,
        )
        return folder

    def test_folder_build(self):
        folder = self.make_sample()
        out = self.dir / "avatar.mspix"
        rc = tool.main([str(folder), "-o", str(out)])
        self.assertEqual(rc, 0)
        pack = out.read_bytes()
        self.assertLessEqual(len(pack), 512 * 1024)
        meta = validate_pack(pack)
        self.assertTrue(meta)
        self.assertTrue(out.with_suffix(".preview.png").is_file())
        manifest = json.loads(out.with_suffix(".manifest.json").read_text())
        self.assertTrue(manifest)

    def test_action_build_and_missing_idle(self):
        folder = self.make_sample()
        out = self.dir / "a.mspix"
        rc = tool.main(["--action", f"idle={folder / 'idle.gif'}", "-o", str(out)])
        self.assertEqual(rc, 0)
        self.assertTrue(out.is_file())
        with self.assertRaises(SystemExit):
            tool.main(["--action", f"speaking={folder / 'speaking.gif'}",
                       "-o", str(self.dir / "b.mspix")])

    def test_512k_pack_and_64k_compat(self):
        folder = self.make_sample()
        big = self.dir / "big.mspix"
        rc = tool.main([str(folder), "-o", str(big),
                        "--profile", "128", "--pack-limit", "512"])
        self.assertEqual(rc, 0)
        pack = big.read_bytes()
        self.assertLessEqual(len(pack), 512 * 1024)
        meta = validate_pack(pack, 512 * 1024)
        self.assertEqual(meta["width"], 128)
        small = self.dir / "small.mspix"
        rc = tool.main([str(folder), "-o", str(small),
                        "--profile", "128", "--pack-limit", "64"])
        self.assertEqual(rc, 0)
        pack = small.read_bytes()
        self.assertLessEqual(len(pack), 65536)
        validate_pack(pack, 65536)

    def test_frame_allocation_priority(self):
        counts = {"idle": 10, "speaking": 10, "happy": 10, "boot": 10}
        alloc = tool.allocate_frames(counts, 96, 24, 512 * 1024)
        self.assertIsNotNone(alloc)
        # idle/speaking get at least as many frames as the others
        self.assertGreaterEqual(alloc["idle"], alloc["happy"])
        self.assertGreaterEqual(alloc["speaking"], alloc["boot"])
        # 128px frames cannot fit one per action in 64KiB
        self.assertIsNone(tool.allocate_frames(counts, 128, 24, 65536))

    @unittest.skipUnless(shutil.which("ffmpeg"), "ffmpeg がない環境では動画テストを飛ばす")
    def test_video_build(self):
        folder = self.make_sample()
        video = self.dir / "idle.mp4"
        subprocess.run(
            ["ffmpeg", "-v", "error", "-i", str(folder / "idle.gif"),
             "-pix_fmt", "yuv420p", str(video)],
            check=True, capture_output=True,
        )
        out = self.dir / "v.mspix"
        rc = tool.main(["--action", f"idle={video}", "-o", str(out), "--fps", "10"])
        self.assertEqual(rc, 0)
        validate_pack(out.read_bytes())


if __name__ == "__main__":
    unittest.main()
