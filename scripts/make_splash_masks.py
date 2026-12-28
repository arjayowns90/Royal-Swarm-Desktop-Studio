"""Build the light masks of the start-up splash from web/assets/splash_hive.png (the plate is only read, never written).

Usage:  python scripts/make_splash_masks.py [--check <dir>]     --check also writes overlays on the plate, to judge by eye
        python scripts/make_splash_masks.py --verify            writes nothing: do the saved masks still fit the plate?

The splash lightning burns INSIDE the hive (docs/DESIGN_RULES.md ART-01), so web/splash.js needs to know where the art is
open and what stands in front. All three masks have the size of the plate; only their alpha counts (the colour is white):
  splash_hive_openings.png  the 26 drilled holes and the 8 gaps between the 9 slabs, without what the crown or honey hides
  splash_hive_crown.png     the crown: metal and rubies opaque, the air between its points clear; the last few px of the lower
                            rim let a little through, because light from below may touch the underside
  splash_hive_edges.png     the slab edges right beside an opening, which catch light when that opening is lit
Same plate in, same bytes out: no randomness, no dates.
"""
import os
import sys
from PIL import Image, ImageChops, ImageDraw, ImageFilter
import numpy as np

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
ASSETS = os.path.join(ROOT, "web", "assets")
W, H = 998, 919
SS = 4  # shapes are drawn at 4x and scaled down: smooth edges

# Everything below is measured on the plate, in plate pixels.
# Holes in the order of HOLES in web/splash.js: centre x, y, half width, half height.
HOLES = [
    (447.3, 154, 7.6, 8), (534.7, 192.7, 9.3, 9.6), (436.7, 231.3, 9, 9), (462.3, 270.7, 11.3, 10), (569, 309.3, 11, 9),
    (483, 348.3, 11.3, 10.2), (433, 386.5, 10.3, 9), (559.3, 386, 10.3, 9), (531, 421.5, 13.2, 11.3),
    (413.7, 149, 5.2, 10), (373.5, 174.3, 6.6, 10), (338.2, 201.8, 6, 10.6), (396.5, 226.8, 5.6, 9.6), (363.8, 255.4, 6.4, 10.6),
    (316.5, 275.6, 6.6, 11.3), (368.5, 337.4, 7, 11.3), (329.8, 352, 6.3, 12),
    (585.8, 149.5, 5.4, 9.5), (642.4, 167.3, 6.8, 10.8), (658.6, 203.4, 6.4, 10.8), (607.2, 223.5, 6.4, 10.6), (636.4, 252.8, 7.4, 11.6),
    (682, 274.4, 6.8, 11), (619.7, 301, 7.4, 11.6), (633.8, 333.3, 8, 12), (668, 352.4, 6.6, 11.4),
]
# The gaps between the slabs: SEAM_HEX rows 1-8 of web/splash.js. Row 0 is the front edge of the lid: no opening.
GAPS = [
    (0.3591, 0.1572, 0.4337, 0.5639, 0.1861, 0.6427), (0.3428, 0.1943, 0.4289, 0.5715, 0.2285, 0.6576),
    (0.3268, 0.2309, 0.4168, 0.5799, 0.2709, 0.6723), (0.3147, 0.2713, 0.4140, 0.5836, 0.3145, 0.6914),
    (0.3132, 0.3156, 0.3990, 0.5995, 0.3558, 0.6895), (0.3203, 0.3621, 0.4093, 0.5949, 0.3972, 0.6735),
    (0.3334, 0.4067, 0.4168, 0.5939, 0.4385, 0.6611), (0.3456, 0.4470, 0.4224, 0.5939, 0.4755, 0.6452),
]
# Honey in front of the openings: the drip under the lowest front hole, both gushes at the lower corners, one drop.
HONEY = [
    [(521, 432.5), (541, 432.5), (542, 500), (520, 500)],
    [(371, 392), (383, 391), (398, 407), (401, 422), (392, 434), (384, 452), (360, 452), (361, 420), (365, 405)],
    [(599, 416), (606, 402), (622, 393), (634, 398), (640, 414), (640, 452), (617, 452), (612, 436), (600, 427)],
    [(633, 345), (639, 345), (650, 357), (648, 368), (641, 375), (633, 366)],
]
# The crown from its left end along the lower rim to its right end; above that line the plate's own alpha is its outline.
CROWN_RIM = [
    (510.6, 100.8), (511.2, 105), (514.5, 111.7), (521.5, 117), (533.5, 122.7), (550, 129.3), (566.5, 135.2), (583.5, 141.7), (600, 146.7),
    (616.5, 150.8), (633.5, 153.7), (650, 154.6), (661.5, 153.8), (664.8, 150), (665.6, 146.5), (669.5, 143.5),
]
CROWN_LEFT = [(517, 0), (517, 86), (514, 89.5), (513.6, 94), (510.6, 100.8)]
RIM_SOFT = 6     # px of the lower rim that may catch light from below
RIM_OPEN = 0.55  # how much of it passes at the very edge
EDGE_REACH = 9   # px around an opening in which a slab edge catches light


def shape(draw_fn):
    im = Image.new("L", (W * SS, H * SS), 0)
    draw_fn(ImageDraw.Draw(im))
    return np.asarray(im.resize((W, H), Image.BOX)).astype(np.float32) / 255


def polygon(*polys):
    return shape(lambda d: [d.polygon([(x * SS, y * SS) for x, y in p], fill=255) for p in polys])


def blur(a, r):
    # 8 bit is enough for every soft edge here
    return np.asarray(Image.fromarray((a.clip(0, 1) * 255).round().astype(np.uint8), "L").filter(ImageFilter.GaussianBlur(r))).astype(np.float32) / 255


def running_median(v, n):
    pad = np.pad(v, n // 2, mode="edge")
    return np.array([np.median(pad[i:i + n]) for i in range(len(v))])


def gap_band(lum, gap):
    """Upper and lower edge of one gap for every column: the bright run around the measured line, smoothed along the slab."""
    x_l, y_o, x_fl, x_fr, y_f, x_r = [v * (W if i in (0, 2, 3, 5) else H) for i, v in enumerate(gap)]
    xs = np.arange(int(np.ceil(x_l)), int(x_r) + 1)
    mid = np.interp(xs, [x_l, x_fl, x_fr, x_r], [y_o, y_f, y_f, y_o])
    top, bot = [], []
    for x, m in zip(xs, mid):
        lo = int(round(m)) - 8
        col = lum[lo:lo + 18, x]
        peak = 4 + int(np.argmax(col[4:14]))
        cut = col[peak] - 0.34 * (col[peak] - np.percentile(col, 15))
        a = b = peak
        while a > 0 and col[a - 1] >= cut:
            a -= 1
        while b < len(col) - 1 and col[b + 1] >= cut:
            b += 1
        top.append(lo + a - m)
        bot.append(lo + b + 1 - m)
    out_t, out_b = np.zeros(len(xs)), np.zeros(len(xs))
    for lo_x, hi_x in ((x_l, x_fl), (x_fl, x_fr), (x_fr, x_r)):  # one straight slit per face, like the slabs themselves
        on = (xs >= lo_x) & (xs <= hi_x)
        t, b = np.median(np.array(top)[on]), np.median(np.array(bot)[on])
        c, half = (t + b) / 2, min(max((b - t) / 2, 2.8), 4.4)
        out_t[on], out_b[on] = c - half, c + half
    return xs, mid + running_median(out_t, 9), mid + running_median(out_b, 9)


def build(plate):
    rgba = np.asarray(plate).astype(np.float32)
    alpha = rgba[..., 3] / 255
    lum = (0.3 * rgba[..., 0] + 0.6 * rgba[..., 1] + 0.1 * rgba[..., 2]) * alpha

    solid = polygon(CROWN_LEFT + CROWN_RIM + [(720, 143), (720, 0)])
    crown = solid * alpha
    below = 1 - polygon(CROWN_LEFT + CROWN_RIM + [(720, 143), (720, 0), (0, 0), (0, 0), (517, 0)])
    # how far a crown pixel lies above the rim line: only the lowest px let light through
    rim_y = np.interp(np.arange(W), [p[0] for p in CROWN_RIM[2:12]], [p[1] for p in CROWN_RIM[2:12]])
    up = (rim_y[None, :] - np.arange(H)[:, None]).clip(0, RIM_SOFT) / RIM_SOFT
    xs = np.arange(W)
    inside = ((xs > CROWN_RIM[2][0]) & (xs < CROWN_RIM[11][0]))[None, :]
    soft_rim = np.where(inside, 1 - RIM_OPEN * (1 - up) ** 1.5, 1)
    crown_soft = crown * soft_rim

    def draw_holes(d):
        for x, y, rx, ry in HOLES:
            d.ellipse([(x - rx) * SS, (y - ry) * SS, (x + rx) * SS, (y + ry) * SS], fill=255)
    holes = shape(draw_holes)
    bands = []
    for gap in GAPS:
        xs, top, bot = gap_band(lum, gap)
        bands.append([(x + 0.5, y) for x, y in zip(xs, top)] + [(x + 0.5, y) for x, y in zip(xs[::-1], bot[::-1])])
    hidden = np.maximum(blur(polygon(*HONEY), 0.7), polygon(CROWN_LEFT + [(p[0], p[1] + 1.5) for p in CROWN_RIM] + [(720, 145), (720, 0)]))
    openings = blur(np.maximum(holes, polygon(*bands)), 0.6) * (1 - hidden) * alpha

    near = blur(np.asarray(Image.fromarray((openings * 255).astype(np.uint8), "L").filter(ImageFilter.MaxFilter(EDGE_REACH * 2 + 1))).astype(np.float32) / 255, 3)
    ridge = ((lum - blur(lum / 255, 3.2) * 255) / 34).clip(0, 1)  # thin lines that are brighter than their surroundings
    edges = blur(ridge * near * (1 - openings), 0.5) * (1 - hidden) * alpha
    return {"openings": openings, "crown": crown_soft, "edges": edges}, below


def levels(a):
    v = (a.clip(0, 1) * 255).round().astype(np.uint8)
    v[v < 3] = 0
    return v


def verify(masks):
    ok = True
    for name, a in masks.items():
        saved = np.asarray(Image.open(os.path.join(ASSETS, f"splash_hive_{name}.png")).convert("RGBA"))[..., 3]
        off = int((saved != levels(a)).sum())
        print(f"splash_hive_{name}.png:", "fits the plate" if not off else f"{off} pixels differ")
        ok = ok and not off
    return ok


def save(name, a):
    v = levels(a)
    white = np.where(v[..., None] > 0, 255, 0).astype(np.uint8).repeat(3, axis=2)
    path = os.path.join(ASSETS, f"splash_hive_{name}.png")
    Image.fromarray(np.dstack([white, v]), "RGBA").save(path, optimize=True)
    print(os.path.basename(path), os.path.getsize(path), "bytes")


def main():
    plate = Image.open(os.path.join(ASSETS, "splash_hive.png")).convert("RGBA")
    assert plate.size == (W, H), plate.size
    masks, _ = build(plate)
    if "--verify" in sys.argv:
        sys.exit(0 if verify(masks) else "The masks do not fit the plate: run this script without --verify.")
    for name, a in masks.items():
        save(name, a)
    if "--check" in sys.argv:
        out = sys.argv[sys.argv.index("--check") + 1]
        os.makedirs(out, exist_ok=True)
        grey = np.asarray(plate).astype(np.float32)
        base = grey[..., :3] * (grey[..., 3:] / 255) * 0.75
        for name, a in masks.items():
            tint = np.array([0, 255, 255], np.float32)
            im = base * (1 - a[..., None] * 0.8) + tint * a[..., None] * 0.8
            Image.fromarray(im.clip(0, 255).astype(np.uint8)).crop((285, 5, 715, 500)).resize((1290, 1485), Image.LANCZOS).save(os.path.join(out, f"mask_{name}.png"))


if __name__ == "__main__":
    main()
