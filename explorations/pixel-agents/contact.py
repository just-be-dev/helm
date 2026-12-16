"""Contact sheet: python3 contact.py <dir> <title> <out.png>.  4x grid + sidebar mock (20/24px, dark) + light-mode strip."""
import sys, os
from PIL import Image, ImageDraw, ImageFont
from agents import AGENTS
d, title, outp = sys.argv[1:4]
def font(n):
    for p in ("/System/Library/Fonts/SFNSMono.ttf", "/System/Library/Fonts/Menlo.ttc", "/System/Library/Fonts/Helvetica.ttc"):
        try: return ImageFont.truetype(p, n)
        except Exception: pass
    return ImageFont.load_default()
F, FS = font(13), font(12)
names = list(AGENTS)
ims = {n: Image.open(f"{d}/{n}.png").convert("RGBA") for n in names}
def scaled(im, px): return im.resize((px, px), Image.NEAREST if px % im.width == 0 or px > im.width else Image.BOX if px < im.width else Image.NEAREST)
def small(im, px):  # how a UI would draw it at px size: nearest when integer-ish else box filter
    return im.resize((px, px), Image.BOX if im.width > px else Image.NEAREST)
BG, FG = (22, 22, 28), (225, 225, 235)
cell, cols = 4*32+24, 4
big = 128
W = cols*(big+40) + 40 + 260 + 40
rows = (len(names)+cols-1)//cols
H = 60 + rows*(big+34) + 20
sheet = Image.new("RGB", (W, H), BG); dr = ImageDraw.Draw(sheet)
dr.text((20, 16), title, fill=FG, font=font(18))
for i, n in enumerate(names):
    x = 20 + (i % cols)*(big+40); y = 60 + (i//cols)*(big+34)
    dr.rectangle((x, y, x+big, y+big), fill=(32, 32, 42))
    im = ims[n]; k = big // max(im.width, 1)
    if im.width*k > big: k -= 0
    v = im.resize((im.width*k, im.width*k), Image.NEAREST)
    sheet.paste(v, (x + (big-v.width)//2, y + (big-v.height)//2), v)
    dr.text((x, y+big+4), n, fill=FG, font=FS)
# sidebar mock
sx = cols*(big+40) + 40
dr.rectangle((sx-12, 50, sx+250, H-12), fill=(17, 17, 22))
for i, n in enumerate(names):
    y = 60 + i*34
    for j, px in enumerate((20, 24)):
        pass
    a = small(ims[n], 24); sheet.paste(a, (sx, y), a)
    b = small(ims[n], 20); sheet.paste(b, (sx+30, y+2), b)
    dr.text((sx+60, y+5), n, fill=FG, font=FS)
sheet.save(outp)
print(outp, sheet.size)
