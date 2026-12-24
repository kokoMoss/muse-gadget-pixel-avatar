#!/usr/bin/env python3
# Copyright (c) 2026 kokoMoss
# SPDX-License-Identifier: Apache-2.0
"""合成サンプル素材を作る（自作の幾何学キャラクター。実在のキャラではない）。

使い方: python examples/make_sample.py [出力フォルダ]
idle.gif / speaking.gif / thinking.gif ができるので、そのまま
  python muse_pixel_avatar.py <出力フォルダ>
でパック化を試せる。
"""

import math
import sys
from pathlib import Path

from PIL import Image, ImageDraw

SIZE = 256


def frame(t: float, mood: str) -> Image.Image:
    img = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    bob = int(6 * math.sin(t * math.tau))
    cx, cy = SIZE // 2, SIZE // 2 + bob
    # 体（丸いロボット風）
    d.ellipse([cx - 70, cy - 80, cx + 70, cy + 80], fill=(120, 200, 240, 255),
              outline=(40, 80, 120, 255), width=6)
    # アンテナ
    d.line([cx, cy - 80, cx, cy - 115], fill=(40, 80, 120, 255), width=6)
    d.ellipse([cx - 12, cy - 135, cx + 12, cy - 111], fill=(255, 180, 90, 255))
    # 目
    blink = (t % 1.0) > 0.92
    for dx in (-32, 32):
        if blink:
            d.line([cx + dx - 14, cy - 20, cx + dx + 14, cy - 20],
                   fill=(30, 40, 60, 255), width=6)
        else:
            d.ellipse([cx + dx - 13, cy - 34, cx + dx + 13, cy - 6],
                      fill=(30, 40, 60, 255))
    # 口
    if mood == "speaking":
        open_h = 10 + int(12 * abs(math.sin(t * math.tau * 2)))
        d.ellipse([cx - 18, cy + 28, cx + 18, cy + 28 + open_h],
                  fill=(150, 60, 80, 255))
    elif mood == "thinking":
        d.line([cx - 16, cy + 42, cx + 16, cy + 36], fill=(30, 40, 60, 255), width=6)
        for i in range(3):
            r = 6 + i * 3
            x, y = cx + 62 + i * 26, cy - 78 - i * 22
            d.ellipse([x - r, y - r, x + r, y + r], fill=(200, 220, 255, 255),
                      outline=(40, 80, 120, 255), width=3)
    else:
        d.arc([cx - 24, cy + 16, cx + 24, cy + 52], start=15, end=165,
              fill=(30, 40, 60, 255), width=6)
    # ほっぺ
    for dx in (-52, 52):
        d.ellipse([cx + dx - 13, cy + 12, cx + dx + 13, cy + 30],
                  fill=(255, 170, 190, 160))
    return img


def save_gif(path: Path, mood: str, frames: int = 12) -> None:
    imgs = [frame(i / frames, mood) for i in range(frames)]
    imgs[0].save(path, save_all=True, append_images=imgs[1:],
                 duration=100, loop=0, disposal=2)


def main() -> int:
    out = Path(sys.argv[1]) if len(sys.argv) > 1 else Path("sample-avatar")
    out.mkdir(parents=True, exist_ok=True)
    for mood in ("idle", "speaking", "thinking"):
        save_gif(out / f"{mood}.gif", mood)
        print(out / f"{mood}.gif")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
