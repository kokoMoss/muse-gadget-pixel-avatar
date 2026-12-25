# muse-gadget-pixel-avatar

Muse Gadget（M5Stack StickS3 など）の画面アバターを、**自分のMuseの姿**に
差し替えるためのドット絵パック（`.mspix`）を作るツールです。

やることは3つだけを目標にしています。

1. アバター対応ファームウェアを焼く（下の「前提」を参照）
2. 自分のMuseに「StickS3用アバター素材を作って」と頼む
   （渡す文章は [MUSE_RECIPE.md](MUSE_RECIPE.md) にあります）
3. このツールでパック化して、USBで実機へ入れる

> **前提（正直な現状）**
> パック上限はファームウェアで違います。
> **512KiB**（96×96や128×128の大きなパック）は対応ファームウェア
> （日本語サブセット版など、M5Burnerの「Muse-Gadget For StickS3
> (CJK)」系）が必要です。**公式ファームウェアの上限は64KiB**なので、
> その場合は `--pack-limit 64`（ブラウザ版は「64KiB（公式互換）」）を
> 選んでください。このツールの既定は512KiBです。

## ブラウザ版（おすすめ）

**https://kokomoss.github.io/muse-gadget-pixel-avatar/**

インストール不要で、素材をドラッグ＆ドロップするだけでパック化できます。
変換は全部ブラウザの中で行い、素材はサーバーに送られません。

1. `idle.gif` などの状態別素材をページへまとめてドロップする
   （ファイル名で状態を自動判定。状態ごとの枠へ直接入れてもOK）
2. 「パックを作る」を押して、StickS3画面風プレビューを確認する
   （上限に収まらない場合は、フレーム数を状態ごとに配分して
   自動調整され、内容が表示されます）
3. `.mspix` をダウンロードするか、Chrome / Edge なら
   「USBでStickS3へインストール」ボタンで直接入れられます
   （WebSerial使用。対応外ブラウザではダウンロードしてCLI版で入れてください）

対応形式: GIF / APNG / アニメーションWebP / PNG / JPEG / 連番PNG /
動画（ブラウザで再生できる mp4 / mov / webm など）。
アニメーションのフレーム展開とUSBインストールは Chrome / Edge 前提です。
実機インストールはまだ実機未検証です。

## CLI版の使い方

必要なもの: Python 3.10+、Pillow。動画素材を使う場合だけ ffmpeg。

```sh
pip install pillow
git clone https://github.com/kokoMoss/muse-gadget-pixel-avatar.git
cd muse-gadget-pixel-avatar
```

素材フォルダを用意します。状態名のファイル（または連番PNGのフォルダ）を
置くだけです。最低限 `idle`（待機中）があれば動きます。

```text
my-avatar/
  idle.gif        # 待機中（必須）
  listening.mp4   # 聞き取り中
  thinking.gif    # 考え中
  speaking.webm   # 話し中
  happy.png       # 嬉しいとき
```

対応する状態名: `idle` / `listening` / `thinking` / `working` /
`speaking` / `happy` / `tap` / `boot` / `error` / `off`
（足りない状態は自動で `idle` などにフォールバックします）

対応形式: 動画（mp4/mov/webm/mkv/avi）、GIF、APNG、WebP、PNG、JPEG、
連番PNGフォルダ。

```sh
python muse_pixel_avatar.py my-avatar
# → avatar.mspix / avatar.preview.png / avatar.manifest.json ができます
```

パック上限（既定512KiB、公式互換は `--pack-limit 64`）に収まらない
場合は、容量からフレーム数を状態ごとに配分し（idle・speaking優先）、
それでも無理なら大きさと色数を下げて自動調整します
（調整内容は表示されます）。
プレビューPNGは実機表示そのもののドット絵です。まずこれを見て
気に入るか確認してください。

状態ごとに直接指定もできます。

```sh
python muse_pixel_avatar.py --action idle=idle.mp4 --action speaking=talk.gif
```

### 実機へ入れる

[Muse Gadget SDK](https://github.com/meta/muse-gadget-sdk) を取得し、
StickS3をUSBで繋いで:

```sh
python muse_pixel_avatar.py my-avatar --install --port COM5 --sdk path/to/muse-gadget-sdk
```

入れたら実機の Settings > Avatar > Source で Local Pixel Pack を選びます。
ポートは Windows なら `COM5` など、macOS/Linux なら `/dev/ttyACM0` などです。

### サンプルで試す

自作の合成キャラクター素材を生成して、パック化まで試せます。

```sh
python examples/make_sample.py sample-avatar
python muse_pixel_avatar.py sample-avatar
```

## 自分のMuseに素材を作らせる

[MUSE_RECIPE.md](MUSE_RECIPE.md) の文章を自分のMuseに渡すと、
状態別素材をこのツールがそのまま読める形で出力してくれる想定です。
素材を自分で用意する場合も、同じ仕様に合わせるときれいに収まります。

## オプション

```text
--profile 96    ドット絵の1辺ピクセル数（32/36/40/44/48/56/64/96/128、既定96）
--pack-limit 512 パック上限KiB（512=対応ファームウェア向け既定、64=公式互換）
--colors 24     色数（2..64、既定24）
--fps 10        動画から抜くフレームレート
--max-frames 24 1状態あたりの最大フレーム数（上限30）
--dither        ディザを有効にする
--remove-white-background  均一な白背景を透過にする
```

## 仕組みと出典

パック化の核は Muse Gadget SDK の `avatar_pixel` コンバータ
（Apache-2.0）を同梱しています（[NOTICE](NOTICE) 参照）。
このツールはその前処理（動画→フレーム、フォルダ走査、容量の自動調整）と
USBインストールの呼び出しを束ねたラッパーです。
既定アバター素材やMetaのキャラクターは含みません。

## テスト

```sh
python -m unittest discover -s tests -v
```

## English summary

Build a `.mspix` pixel-avatar pack for Muse Gadget devices (e.g. M5Stack
StickS3) from per-state clips (video/GIF/APNG/WebP/PNG frames), with automatic
fitting to the pack limit (512 KiB by default for the extended
firmware; `--pack-limit 64` for stock firmware). The browser version at
https://kokomoss.github.io/muse-gadget-pixel-avatar/ does everything
client-side (drag & drop, preview, download, WebSerial install in
Chrome/Edge; nothing is uploaded). Includes a recipe you can hand to your own
Muse so it generates the state clips in the exact layout this tool reads.
Note: packs above 64 KiB need the extended firmware (e.g. the Japanese
subset build); stock firmware accepts up to 64 KiB. On-device install via
the browser version is not yet verified on real hardware. Apache-2.0; bundles the SDK's
`avatar_pixel` converter (see NOTICE).
