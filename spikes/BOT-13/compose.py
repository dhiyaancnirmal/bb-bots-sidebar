"""compose.py OUT.png TITLE "label|path|x,y,w,h|scale" ... -> panels left to right, labelled."""
import sys
from PIL import Image, ImageDraw, ImageFont
out, title, specs = sys.argv[1], sys.argv[2], sys.argv[3:]
try:
    font = ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf", 15)
    big = ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf", 17)
except OSError:
    font = big = ImageFont.load_default()
panels = []
for s in specs:
    label, path, box, scale = s.split("|")
    img = Image.open(path).convert("RGB")
    if box != "-":
        x, y, w, h = [int(v) for v in box.split(",")]
        img = img.crop((x, y, x + w, y + h))
    f = float(scale)
    if f != 1:
        img = img.resize((round(img.width * f), round(img.height * f)), Image.LANCZOS)
    panels.append((label, img))
pad, head = 20, 64
W = sum(p.width for _, p in panels) + pad * (len(panels) + 1)
H = max(p.height for _, p in panels) + head + pad
c = Image.new("RGB", (W, H), (236, 236, 238))
d = ImageDraw.Draw(c)
d.text((pad, 10), title, fill=(15, 15, 15), font=big)
x = pad
for label, p in panels:
    d.text((x, 38), label, fill=(40, 40, 40), font=font)
    d.rectangle((x - 1, head - 1, x + p.width, head + p.height), outline=(190, 190, 195))
    c.paste(p, (x, head)); x += p.width + pad
c.save(out)
print(out, c.size)
