#!/usr/bin/env python3
"""Compare a screenshot with a reference PNG: print one JSON line, write a diff image.

  python3 -I compare.py ACTUAL.png REFERENCE.png [--out diff.png] [--tolerance 8] [--max-ratio 0.02]

The number to read is `diffRatio`: the share of pixels whose largest per-channel
difference exceeds --tolerance (default 8 of 255, which absorbs anti-aliasing and
JPEG noise). `meanAbsDiff` is the mean absolute channel difference, 0..255.
Images of different size are padded to the larger canvas with transparent-magenta
pixels that always count as different, and `sizeMismatch` is true.
The diff image shows the actual screenshot faded, with differing pixels in red.
Exit status: 0 normally; 1 if --max-ratio is given and diffRatio exceeds it.
Needs only Pillow (no numpy).
"""
import argparse, json, sys
from PIL import Image, ImageChops, ImageStat

ap = argparse.ArgumentParser()
ap.add_argument("actual")
ap.add_argument("reference")
ap.add_argument("--out", default=None, help="diff PNG path (default: <actual>.diff.png)")
ap.add_argument("--tolerance", type=int, default=8)
ap.add_argument("--max-ratio", type=float, default=None)
a = ap.parse_args()

act = Image.open(a.actual).convert("RGB")
ref = Image.open(a.reference).convert("RGB")
w, h = max(act.width, ref.width), max(act.height, ref.height)
size_mismatch = act.size != ref.size

def canvas(im):
    # Magenta padding differs from any real UI pixel by well over any sane tolerance.
    c = Image.new("RGB", (w, h), (255, 0, 255))
    c.paste(im, (0, 0))
    return c

act_c, ref_c = canvas(act), canvas(ref)
diff = ImageChops.difference(act_c, ref_c)
# Per-pixel max over channels, then threshold.
r, g, b = diff.split()
mx = ImageChops.lighter(ImageChops.lighter(r, g), b)
mask = mx.point(lambda v: 255 if v > a.tolerance else 0)
changed = mask.histogram()[255]
total = w * h
mean_abs = sum(ImageStat.Stat(diff).mean) / 3

faded = Image.blend(act_c.convert("L").convert("RGB"), Image.new("RGB", (w, h), (255, 255, 255)), 0.6)
faded.paste(Image.new("RGB", (w, h), (235, 30, 30)), (0, 0), mask)
out = a.out or a.actual.rsplit(".", 1)[0] + ".diff.png"
faded.save(out)

res = {
    "actual": a.actual, "reference": a.reference, "diffImage": out,
    "width": w, "height": h, "sizeMismatch": size_mismatch,
    "actualSize": list(act.size), "referenceSize": list(ref.size),
    "tolerance": a.tolerance, "diffPixels": changed, "totalPixels": total,
    "diffRatio": round(changed / total, 6), "meanAbsDiff": round(mean_abs, 4),
}
print(json.dumps(res))
if a.max_ratio is not None and res["diffRatio"] > a.max_ratio:
    sys.exit(1)
