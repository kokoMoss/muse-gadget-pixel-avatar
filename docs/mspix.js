// Copyright (c) 2026 kokoMoss
// SPDX-License-Identifier: Apache-2.0
/*
 * MSPIX02 (pixel avatar pack v2) builder for the browser tool.
 *
 * Format follows protocols/PIXEL_AVATAR.md in the Muse Gadget SDK:
 *   64-byte header: magic "MSPIX02\0", total_size u32, width u16, height u16,
 *   action_count u16, flags u16=0, capabilities u32=15, source_key 32 bytes,
 *   payload_crc u32 (CRC32 of bytes after offset 64),
 *   header_crc u32 (CRC32 of bytes 0..59). All little-endian.
 *   Per action: action_id u16, flags u16 (bit0 = loop), frame_count u16,
 *   reserved u16=0.
 *   Per frame: duration_ms u16, palette_count u16, payload_size u32,
 *   frame_crc u32, then RGB565 palette, palette indices, A8 alpha.
 * Limits: pack <= 512 KiB by default (extended firmware; pass 65536 for
 * stock firmware), <=120 frames total, <=30 frames/action,
 * frame duration 20..5000 ms, action duration <=30000 ms, idle required
 * and looping. boot/happy/tap default to one-shot, others loop
 * (same defaults as the SDK converter).
 */
(function (global) {
  "use strict";

  var ACTION_IDS = {
    idle: 0, listening: 1, thinking: 2, working: 3, speaking: 4,
    happy: 5, tap: 6, boot: 7, error: 8, off: 9
  };
  var ONCE_ACTIONS = { boot: true, happy: true, tap: true };
  var MAX_PACK_BYTES = 512 * 1024; // extended firmware limit
  var OFFICIAL_MAX_PACK_BYTES = 65536; // stock SDK firmware limit
  var MAX_TOTAL_FRAMES = 120;
  var MAX_ACTION_FRAMES = 30;
  var MIN_FRAME_MS = 20;
  var MAX_FRAME_MS = 5000;
  var MAX_ACTION_MS = 30000;
  var CAPABILITIES = 15;

  // IEEE CRC32 (same as Python zlib.crc32).
  var CRC_TABLE = null;
  function crc32(bytes, start, end) {
    if (!CRC_TABLE) {
      CRC_TABLE = new Int32Array(256);
      for (var n = 0; n < 256; n++) {
        var c = n;
        for (var k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        CRC_TABLE[n] = c;
      }
    }
    var crc = -1;
    var s = start || 0;
    var e = end === undefined ? bytes.length : end;
    for (var i = s; i < e; i++) {
      crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ bytes[i]) & 0xff];
    }
    return (crc ^ -1) >>> 0;
  }

  function rgb565(r, g, b) {
    return ((r >> 3) << 11) | ((g >> 2) << 5) | (b >> 3);
  }
  function rgb888(color) {
    var r = (color >> 11) & 31, g = (color >> 5) & 63, b = color & 31;
    return [(r << 3) | (r >> 2), (g << 2) | (g >> 4), (b << 3) | (b >> 2)];
  }

  /*
   * Pick at most `colors` RGB565 palette entries from visible pixels.
   * Weighted median-cut over the RGB565 histogram, mirroring the intent of
   * the SDK converter (representatives are real source colors).
   */
  function buildPalette(rgba, colors) {
    var hist = new Map();
    for (var i = 0; i < rgba.length; i += 4) {
      if (!rgba[i + 3]) continue; // transparent RGB does not consume budget
      var c = rgb565(rgba[i], rgba[i + 1], rgba[i + 2]);
      hist.set(c, (hist.get(c) || 0) + 1);
    }
    if (hist.size === 0) throw new Error("empty_alpha");
    var candidates = Array.from(hist.keys()).sort(function (a, b) { return a - b; });
    if (candidates.length <= colors) return candidates;

    var boxes = [{ items: candidates.slice() }];
    function boxRange(box) {
      var mins = [255, 255, 255], maxs = [0, 0, 0], total = 0;
      box.items.forEach(function (color) {
        var rgb = rgb888(color);
        for (var ch = 0; ch < 3; ch++) {
          if (rgb[ch] < mins[ch]) mins[ch] = rgb[ch];
          if (rgb[ch] > maxs[ch]) maxs[ch] = rgb[ch];
        }
        total += hist.get(color);
      });
      var ranges = [maxs[0] - mins[0], maxs[1] - mins[1], maxs[2] - mins[2]];
      var channel = ranges.indexOf(Math.max(ranges[0], ranges[1], ranges[2]));
      return { range: ranges[channel], channel: channel, total: total };
    }
    while (boxes.length < colors) {
      var best = -1, bestInfo = null;
      for (var bi = 0; bi < boxes.length; bi++) {
        if (boxes[bi].items.length < 2) continue;
        var info = boxRange(boxes[bi]);
        if (info.range === 0) continue;
        if (!bestInfo || info.range * info.total > bestInfo.range * bestInfo.total) {
          best = bi; bestInfo = info;
        }
      }
      if (best < 0) break;
      var box = boxes.splice(best, 1)[0];
      var ch = bestInfo.channel;
      var sorted = box.items.slice().sort(function (a, b) {
        var d = rgb888(a)[ch] - rgb888(b)[ch];
        return d !== 0 ? d : a - b;
      });
      var half = bestInfo.total / 2, acc = 0, cut = 1;
      for (var si = 0; si < sorted.length - 1; si++) {
        acc += hist.get(sorted[si]);
        if (acc >= half) { cut = si + 1; break; }
      }
      boxes.push({ items: sorted.slice(0, cut) });
      boxes.push({ items: sorted.slice(cut) });
    }
    var selected = [];
    boxes.forEach(function (box) {
      // Weighted-average target, then nearest real source color.
      var sums = [0, 0, 0], total = 0;
      box.items.forEach(function (color) {
        var rgb = rgb888(color), w = hist.get(color);
        for (var c2 = 0; c2 < 3; c2++) sums[c2] += rgb[c2] * w;
        total += w;
      });
      var target = sums.map(function (v) { return v / total; });
      var rep = null, repDist = Infinity;
      box.items.forEach(function (color) {
        if (selected.indexOf(color) >= 0) return;
        var rgb = rgb888(color);
        var d = 0;
        for (var c3 = 0; c3 < 3; c3++) d += (rgb[c3] - target[c3]) * (rgb[c3] - target[c3]);
        if (d < repDist || (d === repDist && color < rep)) { rep = color; repDist = d; }
      });
      if (rep !== null) selected.push(rep);
    });
    return selected.sort(function (a, b) { return a - b; });
  }

  /*
   * Quantize one RGBA frame (profile x profile) to palette+indices+alpha.
   * Returns {palette: [rgb565...], indices: Uint8Array, alpha: Uint8Array}.
   */
  function quantizeFrame(rgba, profile, colors) {
    var cells = profile * profile;
    if (rgba.length !== cells * 4) throw new Error("invalid_frame_size");
    var palette = buildPalette(rgba, colors);
    var paletteRgb = palette.map(rgb888);
    var exact = new Map();
    palette.forEach(function (color, idx) { exact.set(color, idx); });
    var cache = new Map();
    var indices = new Uint8Array(cells);
    var alpha = new Uint8Array(cells);
    for (var px = 0; px < cells; px++) {
      var o = px * 4;
      alpha[px] = rgba[o + 3];
      if (!rgba[o + 3]) { indices[px] = 0; continue; }
      var color = rgb565(rgba[o], rgba[o + 1], rgba[o + 2]);
      var idx = cache.get(color);
      if (idx === undefined) {
        idx = exact.get(color);
        if (idx === undefined) {
          var rgb = rgb888(color), bestDist = Infinity;
          idx = 0;
          for (var pi = 0; pi < paletteRgb.length; pi++) {
            var pr = paletteRgb[pi];
            var d = (rgb[0] - pr[0]) * (rgb[0] - pr[0]) +
                    (rgb[1] - pr[1]) * (rgb[1] - pr[1]) +
                    (rgb[2] - pr[2]) * (rgb[2] - pr[2]);
            if (d < bestDist) { bestDist = d; idx = pi; }
          }
        }
        cache.set(color, idx);
      }
      indices[px] = idx;
    }
    return { palette: palette, indices: indices, alpha: alpha };
  }

  function clampDuration(ms) {
    ms = Math.round(Number(ms) || 100);
    return Math.max(MIN_FRAME_MS, Math.min(MAX_FRAME_MS, ms));
  }

  /*
   * Build an MSPIX02 pack.
   * actions: [{name, loop?, frames: [{rgba, durationMs}]}] with rgba already
   * resized to profile x profile. sourceKey: 32-byte Uint8Array.
   * Throws Error with a fixed code string on limit violations.
   */
  function buildPack(actions, profile, colors, sourceKey, maxPackBytes) {
    maxPackBytes = maxPackBytes || MAX_PACK_BYTES;
    if (!Array.isArray(actions) || actions.length === 0) throw new Error("invalid_actions");
    if (!sourceKey || sourceKey.length !== 32) throw new Error("invalid_source_key");
    var names = actions.map(function (a) { return a.name; });
    if (names.indexOf("idle") < 0) throw new Error("idle_action_required");
    var seen = {};
    actions.forEach(function (a) {
      if (!(a.name in ACTION_IDS)) throw new Error("invalid_action");
      if (seen[a.name]) throw new Error("invalid_action");
      seen[a.name] = true;
      if (!a.frames || a.frames.length < 1 || a.frames.length > MAX_ACTION_FRAMES) {
        throw new Error("animation_frame_count_exceeded");
      }
    });
    var totalFrames = actions.reduce(function (n, a) { return n + a.frames.length; }, 0);
    if (totalFrames > MAX_TOTAL_FRAMES) throw new Error("animation_frame_count_exceeded");

    var sorted = actions.slice().sort(function (a, b) {
      return ACTION_IDS[a.name] - ACTION_IDS[b.name];
    });
    var cells = profile * profile;
    var chunks = [];
    var payloadSize = 0;
    var summaries = [];
    sorted.forEach(function (action) {
      var loop = action.loop !== undefined ? !!action.loop : !ONCE_ACTIONS[action.name];
      if (action.name === "idle") loop = true;
      var head = new Uint8Array(8);
      var hv = new DataView(head.buffer);
      hv.setUint16(0, ACTION_IDS[action.name], true);
      hv.setUint16(2, loop ? 1 : 0, true);
      hv.setUint16(4, action.frames.length, true);
      hv.setUint16(6, 0, true);
      chunks.push(head); payloadSize += 8;
      var durationTotal = 0;
      var durations = [];
      action.frames.forEach(function (frame) {
        var duration = clampDuration(frame.durationMs);
        durationTotal += duration;
        if (durationTotal > MAX_ACTION_MS) throw new Error("action_duration_exceeded");
        durations.push(duration);
        var q = quantizeFrame(frame.rgba, profile, colors);
        var framePayloadSize = 2 * q.palette.length + 2 * cells;
        var fh = new Uint8Array(12);
        var fv = new DataView(fh.buffer);
        fv.setUint16(0, duration, true);
        fv.setUint16(2, q.palette.length, true);
        fv.setUint32(4, framePayloadSize, true);
        var payload = new Uint8Array(framePayloadSize);
        var pv = new DataView(payload.buffer);
        q.palette.forEach(function (color, i) { pv.setUint16(i * 2, color, true); });
        payload.set(q.indices, 2 * q.palette.length);
        payload.set(q.alpha, 2 * q.palette.length + cells);
        fv.setUint32(8, crc32(payload), true);
        chunks.push(fh, payload);
        payloadSize += 12 + framePayloadSize;
      });
      summaries.push({
        name: action.name, loop: loop,
        frame_count: action.frames.length,
        durations_ms: durations, duration_ms: durationTotal
      });
    });

    var total = 64 + payloadSize;
    if (total > maxPackBytes) throw new Error("pack_bytes_exceeded");
    var pack = new Uint8Array(total);
    var offset = 64;
    chunks.forEach(function (chunk) { pack.set(chunk, offset); offset += chunk.length; });
    var magic = "MSPIX02\0";
    for (var i = 0; i < 8; i++) pack[i] = magic.charCodeAt(i);
    var view = new DataView(pack.buffer);
    view.setUint32(8, total, true);
    view.setUint16(12, profile, true);
    view.setUint16(14, profile, true);
    view.setUint16(16, sorted.length, true);
    view.setUint16(18, 0, true);
    view.setUint32(20, CAPABILITIES, true);
    pack.set(sourceKey, 24);
    view.setUint32(56, crc32(pack, 64, total), true);
    view.setUint32(60, crc32(pack, 0, 60), true);
    return {
      pack: pack,
      manifest: {
        format: "MSPIX02", width: profile, height: profile,
        action_count: sorted.length, actions: summaries,
        total_frames: totalFrames, total_size: total
      }
    };
  }

  /*
   * Rebind a pack to a device pairing key (local install): replace the
   * source_key field and recalculate the header CRC. Payload is unchanged.
   * Same operation as bind_pack() in the SDK installer.
   */
  function bindPack(pack, keyBytes) {
    if (!keyBytes || keyBytes.length !== 32) throw new Error("invalid_source_key");
    var bound = new Uint8Array(pack);
    bound.set(keyBytes, 24);
    new DataView(bound.buffer).setUint32(60, crc32(bound, 0, 60), true);
    return bound;
  }

  function hexToBytes(hex) {
    if (!/^[0-9a-fA-F]{64}$/.test(hex)) throw new Error("invalid_source_key");
    var out = new Uint8Array(32);
    for (var i = 0; i < 32; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
    return out;
  }
  function bytesToHex(bytes) {
    return Array.from(bytes, function (b) {
      return b.toString(16).padStart(2, "0");
    }).join("");
  }

  var api = {
    ACTION_IDS: ACTION_IDS,
    ONCE_ACTIONS: ONCE_ACTIONS,
    MAX_PACK_BYTES: MAX_PACK_BYTES,
    OFFICIAL_MAX_PACK_BYTES: OFFICIAL_MAX_PACK_BYTES,
    MAX_TOTAL_FRAMES: MAX_TOTAL_FRAMES,
    MAX_ACTION_FRAMES: MAX_ACTION_FRAMES,
    crc32: crc32,
    rgb565: rgb565,
    rgb888: rgb888,
    quantizeFrame: quantizeFrame,
    buildPack: buildPack,
    bindPack: bindPack,
    hexToBytes: hexToBytes,
    bytesToHex: bytesToHex,
    clampDuration: clampDuration
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  global.Mspix = api;
})(typeof window !== "undefined" ? window : globalThis);
