#!/usr/bin/env python3
# Copyright (c) 2026 kokoMoss
# SPDX-License-Identifier: Apache-2.0
"""Build a Muse Gadget pixel avatar pack (.mspix) with as few steps as possible.

Point it at a folder of state clips (idle.gif, speaking.mp4, ...) or pass
--action name=path pairs. Videos are turned into frames with ffmpeg, then the
bundled avatar_pixel converter (from the Muse Gadget SDK, Apache-2.0) makes
the pack. Optionally install it to a gadget over USB via the SDK helper.
"""

from __future__ import annotations

import argparse
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from avatar_pixel import AvatarError, compile_actions, validate_pack  # noqa: E402

ACTIONS = (
    "idle", "listening", "thinking", "working", "speaking",
    "happy", "tap", "boot", "error", "off",
)
VIDEO_EXTS = {".mp4", ".mov", ".webm", ".mkv", ".avi", ".m4v"}
CLIP_EXTS = {".gif", ".apng", ".webp", ".png"}
STILL_EXTS = {".jpg", ".jpeg", ".bmp"}
MAX_FRAMES = 30


def eprint(*args):
    print(*args, file=sys.stderr)


def video_frames(path: Path, fps: int, max_frames: int) -> list[bytes]:
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        raise SystemExit(
            f"動画 {path.name} の変換には ffmpeg が必要です。"
            "インストールするか、GIF/APNG/WebP/連番PNGで用意してください。"
        )
    with tempfile.TemporaryDirectory() as tmp:
        pattern = str(Path(tmp) / "frame-%03d.png")
        cmd = [
            ffmpeg, "-v", "error", "-i", str(path),
            "-vf", f"fps={fps},scale='min(512,iw)':-2",
            "-frames:v", str(max_frames), pattern,
        ]
        proc = subprocess.run(cmd, capture_output=True, text=True)
        if proc.returncode != 0:
            raise SystemExit(f"ffmpeg で {path.name} を変換できませんでした:\n{proc.stderr.strip()}")
        frames = [p.read_bytes() for p in sorted(Path(tmp).glob("frame-*.png"))]
    if not frames:
        raise SystemExit(f"{path.name} からフレームを取り出せませんでした。")
    return frames


def still_as_png(path: Path) -> bytes:
    from PIL import Image

    with Image.open(path) as img:
        buf = io.BytesIO()
        img.convert("RGBA").save(buf, format="PNG")
        return buf.getvalue()


def decode_clip(path: Path, max_frames: int) -> list[bytes]:
    """GIF/APNG/WebP/PNG を連番PNGフレームに展開する（間引き調整のため）。"""
    from PIL import Image, ImageSequence

    frames: list[bytes] = []
    with Image.open(path) as img:
        for frame in ImageSequence.Iterator(img):
            buf = io.BytesIO()
            frame.convert("RGBA").save(buf, format="PNG")
            frames.append(buf.getvalue())
            if len(frames) >= max_frames * 4:
                break
    if not frames:
        raise SystemExit(f"{path.name} からフレームを取り出せませんでした。")
    return frames


def load_action(path: Path, fps: int, max_frames: int) -> list[bytes]:
    """Return encoded inputs for one action: a clip, ordered frames, or a still."""
    if path.is_dir():
        frames = sorted(
            p for p in path.iterdir()
            if p.is_file() and p.suffix.lower() in CLIP_EXTS | STILL_EXTS
        )
        if not frames:
            raise SystemExit(f"{path} の中に画像フレームがありません。")
        return [load_action(p, fps, max_frames)[0] for p in frames[:max_frames]]
    ext = path.suffix.lower()
    if ext in VIDEO_EXTS:
        return video_frames(path, fps, max_frames)
    if ext in CLIP_EXTS:
        return decode_clip(path, max_frames)
    if ext in STILL_EXTS:
        return [still_as_png(path)]
    raise SystemExit(f"対応していない形式です: {path}（動画/GIF/APNG/WebP/PNG/JPEG）")


def scan_folder(folder: Path) -> dict[str, Path]:
    """Find idle.*, speaking.* ... (file or frame folder) in a directory."""
    found: dict[str, Path] = {}
    for name in ACTIONS:
        sub = folder / name
        if sub.is_dir():
            found[name] = sub
            continue
        for ext in sorted(VIDEO_EXTS | CLIP_EXTS | STILL_EXTS):
            candidate = folder / f"{name}{ext}"
            if candidate.is_file():
                found[name] = candidate
                break
    return found


def collect_sources(args) -> dict[str, Path]:
    sources: dict[str, Path] = {}
    if args.folder:
        folder = Path(args.folder)
        if not folder.is_dir():
            raise SystemExit(f"フォルダがありません: {folder}")
        sources.update(scan_folder(folder))
    for spec in args.action or []:
        if "=" not in spec:
            raise SystemExit(f"--action は 名前=パス の形で指定してください: {spec}")
        name, _, raw = spec.partition("=")
        name = name.strip()
        if name not in ACTIONS:
            raise SystemExit(f"知らない状態名です: {name}（使えるのは {', '.join(ACTIONS)}）")
        path = Path(raw)
        if not path.exists():
            raise SystemExit(f"ファイルがありません: {path}")
        sources[name] = path
    if "idle" not in sources:
        raise SystemExit(
            "idle（待機中）の素材が最低限必要です。"
            "フォルダに idle.gif / idle.mp4 などを置くか、--action idle=パス を指定してください。"
        )
    return sources


PROFILE_CANDIDATES = (128, 96, 64, 56, 48, 44, 40, 36, 32)
# idle/speaking are on screen most, so they get extra frames first.
PRIORITY_CYCLE = (
    "idle", "speaking", "idle", "speaking", "listening", "thinking",
    "working", "happy", "tap", "boot", "error", "off",
)


def allocate_frames(counts: dict[str, int], profile: int, colors: int,
                    limit: int) -> dict[str, int] | None:
    """Split the byte budget into per-action frame counts.

    One frame costs 12 (header) + 2*colors (palette) + 2*profile^2
    (indices + alpha); overhead is the 64-byte pack header plus an
    8-byte header per action. Returns None when even one frame per
    action does not fit at this profile.
    """
    frame_cost = 12 + 2 * colors + 2 * profile * profile
    overhead = 64 + 8 * len(counts)
    budget = (limit - overhead) // frame_cost
    budget = min(budget, 120)
    if budget < len(counts):
        return None
    alloc = {name: 1 for name in counts}
    remaining = budget - len(counts)
    while remaining > 0:
        progressed = False
        for name in PRIORITY_CYCLE:
            if remaining <= 0:
                break
            if name in alloc and alloc[name] < counts[name]:
                alloc[name] += 1
                remaining -= 1
                progressed = True
        if not progressed:
            break
    return alloc


def pick_evenly(frames: list[bytes], count: int) -> list[bytes]:
    """Pick `count` frames spread evenly over the clip (keeps the loop)."""
    if count >= len(frames):
        return frames
    return [frames[(i * len(frames)) // count] for i in range(count)]


def compile_with_fallback(inputs: dict[str, list[bytes]], args):
    """Fit the pack into the byte limit by allocating frames per action.

    Tries the requested profile first, then smaller candidates. Within a
    profile, frames are allocated from the budget (idle/speaking first)
    instead of thinning every action by the same stride.
    """
    limit = args.pack_limit * 1024
    counts = {name: min(len(frames), args.max_frames)
              for name, frames in inputs.items()}
    profiles = [p for p in PROFILE_CANDIDATES if p <= args.profile]
    last_err = None
    for profile in profiles:
        for colors in dict.fromkeys((args.colors, 16, 12)):
            alloc = allocate_frames(counts, profile, colors, limit)
            if alloc is None:
                continue
            thinned = {
                name: pick_evenly(frames[: args.max_frames], alloc[name])
                for name, frames in inputs.items()
            }
            # Keep the clip duration roughly constant when frames drop.
            ratio = max(
                counts[name] / alloc[name] for name in counts
            )
            try:
                result = compile_actions(
                    thinned,
                    profile=profile,
                    colors=colors,
                    dither=args.dither,
                    frame_ms=min(int(args.frame_ms * ratio), 5000),
                    remove_white_background=args.remove_white_background,
                    max_pack_bytes=limit,
                )
            except AvatarError as err:
                last_err = err
                continue
            dropped = {name: counts[name] - alloc[name]
                       for name in counts if alloc[name] < counts[name]}
            if profile != args.profile or colors != args.colors or dropped:
                detail = ", ".join(
                    f"{name} {alloc[name]}/{counts[name]}フレーム"
                    for name in ACTIONS if name in alloc
                )
                print(f"容量に収めるため自動調整しました: "
                      f"profile={profile}, colors={colors}, {detail}")
            return result
    raise SystemExit(
        f"パック化に失敗しました（{last_err.code if last_err else 'unknown'}）。"
        "状態の数を減らすか、素材のフレーム数を減らしてください。"
    )


def build(args) -> Path:
    sources = collect_sources(args)
    print("使う素材:")
    for name in ACTIONS:
        if name in sources:
            print(f"  {name}: {sources[name]}")
    inputs = {
        name: load_action(path, args.fps, args.max_frames)
        for name, path in sources.items()
    }
    result = compile_with_fallback(inputs, args)
    meta = validate_pack(result.pack, args.pack_limit * 1024)
    out = Path(args.output)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_bytes(result.pack)
    preview = out.with_suffix(".preview.png")
    preview.write_bytes(result.preview_png)
    manifest = out.with_suffix(".manifest.json")
    manifest.write_text(
        json.dumps(result.manifest, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    print(f"できました: {out}（{len(result.pack)} bytes）")
    print(f"プレビュー: {preview}")
    print(f"マニフェスト: {manifest}")
    print(f"パック情報: {meta}")
    return out


def find_installer(sdk_arg: str | None) -> Path | None:
    candidates = []
    if sdk_arg:
        candidates.append(Path(sdk_arg))
    env = os.environ.get("MUSE_GADGET_SDK")
    if env:
        candidates.append(Path(env))
    candidates.append(Path.home() / "muse-gadget-sdk")
    for base in candidates:
        helper = base / "esp32" / "tools" / "muse" / "pixel_avatar.py"
        if helper.is_file():
            return helper
        if base.is_file() and base.name == "pixel_avatar.py":
            return base
    return None


def install(args, pack: Path) -> None:
    helper = find_installer(args.sdk)
    if helper is None:
        raise SystemExit(
            "USBインストールには Muse Gadget SDK が必要です。"
            "SDKを取得して --sdk <SDKのパス> か環境変数 MUSE_GADGET_SDK で場所を教えてください。"
            f"\nパック自体はできています: {pack}"
        )
    cmd = [
        sys.executable, str(helper), "install",
        "--port", args.port, "--source", "local", str(pack),
    ]
    print("実機へインストールします:", " ".join(cmd))
    proc = subprocess.run(cmd)
    if proc.returncode != 0:
        raise SystemExit("インストールに失敗しました。ポート番号と接続を確認してください。")
    print("インストール完了。実機の Settings > Avatar > Source で Local Pixel Pack を選んでください。")


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(
        prog="muse-pixel-avatar",
        description="状態別アバター素材（動画/GIF/APNG/WebP/連番PNG）から .mspix パックを作ります。",
    )
    parser.add_argument("folder", nargs="?", help="idle.gif などを置いたフォルダ")
    parser.add_argument("--action", action="append", metavar="名前=パス",
                        help="状態ごとの素材。繰り返し指定できます（例: --action idle=idle.mp4）")
    parser.add_argument("-o", "--output", default="avatar.mspix", help="出力パック（既定 avatar.mspix）")
    parser.add_argument("--profile", type=int,
                        choices=(32, 36, 40, 44, 48, 56, 64, 96, 128), default=96,
                        help="ドット絵の1辺ピクセル数（既定96。容量に収まらなければ自動で下がります）")
    parser.add_argument("--pack-limit", type=int, choices=(512, 64), default=512,
                        help="パック上限KiB（既定512=対応ファームウェア向け。"
                             "公式ファームウェアは64を指定）")
    parser.add_argument("--colors", type=int, default=24, help="色数 2..64（既定24）")
    parser.add_argument("--fps", type=int, default=10, help="動画から抜くフレームレート（既定10）")
    parser.add_argument("--max-frames", type=int, default=24,
                        help="1状態あたりの最大フレーム数（既定24、上限30）")
    parser.add_argument("--frame-ms", type=int, default=100, help="連番画像の1フレーム時間ms（既定100）")
    parser.add_argument("--dither", action="store_true", help="ディザを有効にする")
    parser.add_argument("--remove-white-background", action="store_true",
                        help="均一な白背景を透過にする（保守的な処理）")
    parser.add_argument("--install", action="store_true", help="作ったパックをUSBで実機へ入れる")
    parser.add_argument("--port", help="実機のシリアルポート（例: COM5 / /dev/ttyACM0）")
    parser.add_argument("--sdk", help="Muse Gadget SDK のパス（インストール用）")
    args = parser.parse_args(argv)
    if not 1 <= args.max_frames <= MAX_FRAMES:
        parser.error("--max-frames は 1..30 で指定してください")
    if args.install and not args.port:
        parser.error("--install には --port が必要です")
    pack = build(args)
    if args.install:
        install(args, pack)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
