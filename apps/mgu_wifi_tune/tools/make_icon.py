#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
"""Generate a crisp 140x140 RGBA PNG app icon (pure Python stdlib, 4x supersampled)."""
import math
import struct
import sys
import zlib


def write_png(path, width, height, rgba_bytes):
    def chunk(tag, data):
        crc = zlib.crc32(tag + data) & 0xffffffff
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", crc)

    raw = bytearray()
    stride = width * 4
    for y in range(height):
        raw.append(0)
        raw.extend(rgba_bytes[y * stride:(y + 1) * stride])

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    png = (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", ihdr)
        + chunk(b"IDAT", zlib.compress(bytes(raw), 9))
        + chunk(b"IEND", b"")
    )
    with open(path, "wb") as f:
        f.write(png)


def hit_arc(x, y, cx, cy, r_mid, half_w, ang_min, ang_max):
    dx = x - cx
    dy = y - cy
    dist = math.hypot(dx, dy)
    # Screen coords: up is -y, angle measured from straight up (-pi/2)
    ang = math.atan2(dy, dx)
    if ang_min <= ang <= ang_max:
        if abs(dist - r_mid) <= half_w:
            return True
    # Rounded endcaps
    for end_ang in (ang_min, ang_max):
        ex = cx + r_mid * math.cos(end_ang)
        ey = cy + r_mid * math.sin(end_ang)
        if math.hypot(x - ex, y - ey) <= half_w:
            return True
    return False


def main():
    out = sys.argv[1]
    size = 140
    sub = 4
    cx = size * 0.5
    cy = size * 0.72

    # Three clean BMW-style Wi-Fi signal arcs + center dot
    arcs = [
        (22.0, 4.6),
        (38.0, 4.6),
        (54.0, 4.6),
    ]
    ang_span = math.radians(46.0)
    ang_mid = -math.pi * 0.5
    ang_min = ang_mid - ang_span
    ang_max = ang_mid + ang_span
    dot_r = 7.2

    r_col, g_col, b_col = 235, 238, 242
    rgba = bytearray(size * size * 4)

    for py in range(size):
        for px in range(size):
            hits = 0
            for sy in range(sub):
                y = py + (sy + 0.5) / sub
                for sx in range(sub):
                    x = px + (sx + 0.5) / sub
                    inside = math.hypot(x - cx, y - cy) <= dot_r
                    if not inside:
                        for r_mid, hw in arcs:
                            if hit_arc(x, y, cx, cy, r_mid, hw, ang_min, ang_max):
                                inside = True
                                break
                    if inside:
                        hits += 1
            if hits:
                idx = (py * size + px) * 4
                rgba[idx] = r_col
                rgba[idx + 1] = g_col
                rgba[idx + 2] = b_col
                rgba[idx + 3] = int(round(255.0 * hits / (sub * sub)))

    write_png(out, size, size, rgba)
    print(f"wrote {out} ({size}x{size})")


if __name__ == "__main__":
    main()
