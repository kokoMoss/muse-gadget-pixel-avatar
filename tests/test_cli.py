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
        self.assertLessEqual(len(pack), 65536)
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
