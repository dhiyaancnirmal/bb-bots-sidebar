"""Compose ours (left) and OpenBot rendered from source (right) into one labelled PNG.
python3 -I side-by-side.py OURS.png REF.png OUT.png --ours-box x,y,w,h --ref-box x,y,w,h [--scale N]"""
import argparse
from PIL import Image, ImageDraw
ap = argparse.ArgumentParser()
ap.add_argument("ours"); ap.add_argument("ref"); ap.add_argument("out")
ap.add_argument("--ours-box", required=True); ap.add_argument("--ref-box", required=True)
ap.add_argument("--scale", type=int, default=1)
ap.add_argument("--ref-label", default="OpenBot (real CSS, rendered from source)")
a = ap.parse_args()
def crop(path, box):
    x, y, w, h = [int(v) for v in box.split(",")]
    img = Image.open(path).convert("RGB").crop((x, y, x + w, y + h))
    return img.resize((w * a.scale, h * a.scale), Image.LANCZOS) if a.scale != 1 else img
o, r = crop(a.ours, a.ours_box), crop(a.ref, a.ref_box)
pad, head = 16, 28
canvas = Image.new("RGB", (o.width + r.width + pad * 3, max(o.height, r.height) + head + pad), (255, 255, 255))
d = ImageDraw.Draw(canvas)
d.text((pad, 8), "Ours (BB dev instance)", fill=(20, 20, 20)); d.text((o.width + pad * 2, 8), a.ref_label, fill=(20, 20, 20))
canvas.paste(o, (pad, head)); canvas.paste(r, (o.width + pad * 2, head))
canvas.save(a.out)
