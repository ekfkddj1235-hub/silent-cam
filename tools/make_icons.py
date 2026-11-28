#!/usr/bin/env python3
"""무음캠 아이콘 생성 (192/512/apple-touch/maskable). 개인정보 없음."""
from PIL import Image, ImageDraw, ImageFilter

S = 4  # supersample


def lerp(a, b, t):
    return tuple(int(a[i] + (b[i] - a[i]) * t) for i in range(3))


def gradient_bg(w, top=(19, 26, 39), bottom=(8, 10, 15)):
    img = Image.new("RGBA", (w, w))
    d = ImageDraw.Draw(img)
    for y in range(w):
        t = y / max(1, w - 1)
        d.line([(0, y), (w, y)], fill=lerp(top, bottom, t) + (255,))
    return img


def radial_glow(w, radius, color=(125, 211, 252), peak=70):
    n = 160
    mask = Image.new("L", (n, n), 0)
    px = mask.load()
    c = (n - 1) / 2
    for y in range(n):
        for x in range(n):
            dx = (x - c) / c
            dy = (y - c) / c
            dist = min(1.0, (dx * dx + dy * dy) ** 0.5)
            px[x, y] = int(peak * max(0.0, 1.0 - dist) ** 2)
    mask = mask.resize((radius * 2, radius * 2), Image.LANCZOS)
    layer = Image.new("RGBA", (radius * 2, radius * 2), color + (0,))
    layer.putalpha(mask)
    out = Image.new("RGBA", (w, w), (0, 0, 0, 0))
    out.alpha_composite(layer, (w // 2 - radius, w // 2 - radius))
    return out


def camera_layer(w, scale=1.0):
    """카메라 몸통 + 렌즈 + 무음 배지 (w 기준 좌표계로 그린 뒤 scale 적용)."""
    layer = Image.new("RGBA", (w, w), (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)
    u = w / 512.0
    white = (238, 242, 249, 255)
    deep = (11, 13, 18, 255)
    accent = (125, 211, 252, 255)

    # 상단 bump
    d.rounded_rectangle([176 * u, 128 * u, 268 * u, 190 * u], radius=26 * u, fill=white)
    # 몸통
    d.rounded_rectangle([88 * u, 168 * u, 424 * u, 372 * u], radius=52 * u, fill=white)
    # 플래시
    d.rounded_rectangle([332 * u, 196 * u, 386 * u, 214 * u], radius=9 * u, fill=(196, 206, 221, 255))
    # 렌즈(바깥 원)
    d.ellipse([176 * u, 186 * u, 336 * u, 346 * u], fill=deep)
    # 렌즈 링
    d.ellipse([186 * u, 196 * u, 326 * u, 336 * u], outline=accent, width=int(11 * u))
    # 렌즈 유리
    d.ellipse([212 * u, 222 * u, 300 * u, 310 * u], fill=(23, 31, 45, 255))
    # 하이라이트
    d.ellipse([222 * u, 230 * u, 252 * u, 258 * u], fill=(150, 214, 240, 190))

    # 무음 배지 (오른쪽 아래)
    bx, by, br = 402 * u, 388 * u, 50 * u
    d.ellipse([bx - br, by - br, bx + br, by + br], fill=(255, 77, 94, 255))
    d.line([(bx - 22 * u, by + 22 * u), (bx + 22 * u, by - 22 * u)], fill=white, width=int(10 * u))

    if scale != 1.0:
        inner = layer.resize((int(w * scale), int(w * scale)), Image.LANCZOS)
        layer = Image.new("RGBA", (w, w), (0, 0, 0, 0))
        off = (w - inner.width) // 2
        layer.alpha_composite(inner, (off, off))
    return layer


def build(size, rounded=True, content_scale=1.0, full_bleed=False):
    w = size * S
    img = gradient_bg(w)
    if rounded and not full_bleed:
        mask = Image.new("L", (w, w), 0)
        ImageDraw.Draw(mask).rounded_rectangle([0, 0, w - 1, w - 1], radius=int(w * 0.225), fill=255)
        img.putalpha(mask)
    img.alpha_composite(radial_glow(w, int(w * 0.42)))
    img.alpha_composite(camera_layer(w, content_scale))
    return img.resize((size, size), Image.LANCZOS)


def main():
    out = "."
    build(512).save(f"{out}/icon-512.png")
    build(192).save(f"{out}/icon-192.png")
    build(180, full_bleed=True).save(f"{out}/apple-touch-icon.png")
    build(512, full_bleed=True, content_scale=0.86).save(f"{out}/icon-512-maskable.png")
    print("icons written")


if __name__ == "__main__":
    main()
