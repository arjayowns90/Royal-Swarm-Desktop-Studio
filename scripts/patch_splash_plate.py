"""Patch the start-up splash plate: the pointed back fold of the carpet and the two tile inscriptions, nothing else.

Usage:  python scripts/patch_splash_plate.py <artwork.jpg> --ref <plate_before.png> [--out web/assets/splash_hive.png]

The artwork (1024 x 1024 on white) and the plate (998 x 919, cut out) show the same scene, so the artwork is laid over the
plate and only two kinds of places are taken from it:
  fold       the back end of the carpet, which now runs to a point; the square corners it leaves become see-through
  lettering  both names on the porcelain, colour only: the outline of the tiles is never touched
Every other pixel stays byte for byte what it was, and so do the cables and the honey strands in front of the fold. White is
only keyed out around the new fold, never around porcelain, which is just as white. Run scripts/make_splash_masks.py --verify
afterwards. --ref is always the plate from before the patch, so a second run gives the same bytes. Icons are never written.

Made with: artwork sha256 85fa99287159f92f31ed6df864e782e961763745ff9f344cae4ad954badba7bf
           plate   sha256 a9548c83a4eda1d82c149006205793dcf5d3271ece83dba55aa4c28c364eed80
"""
import argparse
import hashlib
import os
import sys
from PIL import Image, ImageDraw, ImageFilter
import numpy as np

ART_SHA = "85fa99287159f92f31ed6df864e782e961763745ff9f344cae4ad954badba7bf"
REF_SHA = "a9548c83a4eda1d82c149006205793dcf5d3271ece83dba55aa4c28c364eed80"
ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
W, H = 998, 919
SIZE, DX, DY = 929, 35, -7  # the artwork at this size and offset covers the plate; refined below by parts of a pixel
FOLD_BOX = (350, 515, 650, 620)
TEXT_ROWS = (615, 875)
# Upper edge of the new fold in plate pixels, left corner -> behind the cables -> right corner.
FOLD_EDGE = [(393, 560.0), (467, 538.0), (496, 532.0), (526, 536.7), (597, 557.5)]
FOLD_LOW = 558         # the carpet below this row is the same in both pictures
CABLES = (468, 509)    # columns of the cable bundle in front of the fold: every solid pixel is kept
STRAND = (518, 523)    # columns of the honey strand in front of the fold: kept
# Around the old and the new inscription, on the porcelain.
LETTERS = [
    [(98, 664), (134, 643), (152, 645), (384, 720), (384, 763), (355, 763), (98, 677)],
    [(606, 727), (680, 705), (768, 673), (822, 653), (845, 647), (890, 644), (902, 655), (902, 669), (886, 681), (800, 713), (765, 723), (645, 763), (606, 763)],
]
FEATHER = 1.5


def sha(path):
    with open(path, "rb") as f:
        return hashlib.sha256(f.read()).hexdigest()


def need(ok, text):
    print(("ok    " if ok else "FAIL  ") + text)
    if not ok:
        sys.exit("The plate was not written.")


def lay_over(art, dx, dy):
    """The artwork in plate coordinates, white where it does not reach."""
    im = Image.new("RGB", (W, H), (255, 255, 255))
    ix, iy = int(np.floor(dx)), int(np.floor(dy))
    fx, fy = dx - ix, dy - iy
    im.paste(art if not (fx or fy) else art.transform(art.size, Image.AFFINE, (1, 0, -fx, 0, 1, -fy), Image.BICUBIC, fillcolor=(255, 255, 255)), (ix, iy))
    return np.asarray(im).astype(np.float32)


def align(art, base):
    """Best offset within one pixel, judged on the hive above the cables, which is the same in both pictures."""
    y0, y1, x0, x1 = 90, 470, 300, 700
    solid = base[y0:y1, x0:x1, 3] == 255
    best = min((float(np.abs(lay_over(art, DX + a / 4, DY + b / 4)[y0:y1, x0:x1] - base[y0:y1, x0:x1, :3])[solid].mean()), DX + a / 4, DY + b / 4)
               for a in range(-4, 5) for b in range(-4, 5))
    print(f"aligned at {SIZE} px, offset {best[1]:+.2f}, {best[2]:+.2f}: mean difference on the hive {best[0]:.2f} / 255")
    need(best[0] < 6, "the artwork shows the same hive")
    return lay_over(art, best[1], best[2])


def inner(solid, px):
    """Only what lies at least px inside a mask."""
    im = Image.fromarray((solid * 255).astype(np.uint8), "L")
    return np.asarray(im.filter(ImageFilter.MinFilter(2 * px + 1))) > 0


def patch_letters(out, base, art):
    im = Image.new("L", (W, H), 0)
    for poly in LETTERS:
        ImageDraw.Draw(im).polygon(poly, fill=255)
    im = im.filter(ImageFilter.GaussianBlur(FEATHER))
    k = np.asarray(im).astype(np.float32) / 255 * inner(base[..., 3] == 255, 3)
    k[:TEXT_ROWS[0]] = 0
    k[TEXT_ROWS[1]:] = 0
    out[..., :3] = out[..., :3] * (1 - k[..., None]) + art * k[..., None]
    return k > 0


def patch_fold(out, base, art):
    xs = np.arange(W)
    edge = np.interp(xs, [p[0] for p in FOLD_EDGE], [p[1] for p in FOLD_EDGE])
    touched = np.zeros((H, W), bool)
    soft = []
    for x in range(393, 599):
        carpet = float(edge[min(x, 597)])
        for y in range(int(min(carpet, 551)) - 3, FOLD_LOW + (4 if 396 < x < 595 else 1)):
            front = y <= 550 and base[y, x, 3] > 0          # nothing but cables and honey stood here
            matte = front and base[y, x, :3].min() > 150 and 513 < x < 518  # white left over from the first cut
            if STRAND[0] <= x <= STRAND[1] or (CABLES[0] <= x <= CABLES[1] and (y > 553 or base[y, x, 3] == 255)):
                continue
            if front and not matte and y < carpet + 1.5 and base[y, x, 3] == 255:
                continue
            I = art[y, x]
            C = art[y + 3, x]
            if y >= carpet + 3:
                a = 1.0
            else:
                full = 255 - C
                a = float(np.clip(np.dot(255 - I, full) / max(1.0, float(np.dot(full, full))), 0, 1)) if full.max() > 60 else float((255 - I).max() / 255)
                a = 0.0 if a * 255 <= 8 or y < carpet - 2.5 else 1.0 if a > 0.97 else a
            if front and not matte and y < carpet - 0.5:
                continue                                      # its own soft edge against the air
            if a == 0:
                rgb = np.zeros(3)
            elif a < 0.25:
                rgb = C
            else:
                rgb = np.minimum(((I - (1 - a) * 255) / a).clip(0, 255), C + (10 if a < 1 else 255))
            out[y, x, :3], out[y, x, 3] = rgb, round(a * 255)
            touched[y, x] = True
            if 0 < a < 1:
                soft.append((x, y, a, rgb, C))
    return touched, soft


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("artwork")
    ap.add_argument("--ref", required=True, help="the plate from before the patch")
    ap.add_argument("--out", default=os.path.join(ROOT, "web", "assets", "splash_hive.png"))
    args = ap.parse_args()
    print("artwork", sha(args.artwork))
    print("plate  ", sha(args.ref))
    need(sha(args.ref) == REF_SHA, "--ref is the plate from before the patch")
    need(sha(args.artwork) == ART_SHA, "the artwork is the approved one")
    base = np.asarray(Image.open(args.ref).convert("RGBA")).astype(np.float32)
    need(base.shape == (H, W, 4), "the plate is 998 x 919 RGBA")
    art = align(Image.open(args.artwork).convert("RGB").resize((SIZE, SIZE), Image.LANCZOS), base)

    out = base.copy()
    letters = patch_letters(out, base, art)
    fold, soft = patch_fold(out, base, art)
    res = out.round().clip(0, 255).astype(np.uint8)
    old = base.astype(np.uint8)

    changed = (res != old).any(-1)
    ys, xs = np.nonzero(fold)
    x0, y0, x1, y1 = FOLD_BOX
    need(xs.min() >= x0 and xs.max() < x1 and ys.min() >= y0 and ys.max() < y1, f"the fold patch stays in its box: x {xs.min()}..{xs.max()}, y {ys.min()}..{ys.max()}")
    need(not (changed & ~(letters | fold)).any(), f"every pixel outside the two patches is unchanged ({int(changed.sum())} changed)")
    need(not (changed[..., None] & (res[..., 3:] != old[..., 3:]))[~fold].any(), "the tiles keep their outline")
    alpha = res[..., 3]
    need(all(alpha[y, x] == 0 for x, y in [(410, 520), (585, 540), (400, 552), (594, 552)]), "the pockets and the removed corners are see-through")
    need(all(alpha[y, x] == 255 and res[y, x, :3].max() < 90 and (res[y, x] == old[y, x]).all() for x, y in [(481, 540), (478, 560)]), "the cables are untouched")
    edge = np.interp(np.arange(396, 595), [p[0] for p in FOLD_EDGE], [p[1] for p in FOLD_EDGE])
    need(all((alpha[int(e) + 4:FOLD_BOX[3] - 30, x] >= 240).all() for x, e in zip(range(396, 595), edge)), "the new fold is solid, without a gap")
    cols, rows = np.nonzero(alpha.any(0))[0], np.nonzero(alpha.any(1))[0]
    m = [int(cols[0]), int(W - 1 - cols[-1]), int(rows[0]), int(H - 1 - rows[-1])]
    need(all(8 <= v <= 60 for v in m) and abs(m[0] - m[1]) <= 8 and abs(m[2] - m[3]) <= 8, f"balanced margins {m}")
    r, g, b = [res[..., i].astype(int) for i in range(3)]
    yy, xx = np.mgrid[:H, :W]
    strand = (alpha == 255) & (xx > 370) & (xx < 445) & (yy > 605) & (yy < 675)
    need(not ((np.minimum(g, b) - r > 25) & (alpha > 0) & ~strand).any(), "no teal tint")
    lum = np.array([0.3, 0.6, 0.1])
    for name, back in (("#0b0f15", (11, 15, 21)), ("#ff00ff", (255, 0, 255))):
        halo = max(float(((c * a + np.array(back) * (1 - a)) - (i * a + np.array(back) * (1 - a))) @ lum) for _, _, a, c, i in soft)
        need(halo <= 12, f"edge halo on {name}: {halo:.1f} levels over the carpet 3 px inside ({len(soft)} soft pixels)")
    Image.fromarray(res, "RGBA").save(args.out, optimize=True)
    print("written", os.path.relpath(args.out, ROOT) if args.out.startswith(ROOT) else os.path.basename(args.out), sha(args.out))


if __name__ == "__main__":
    main()
