"""Deterministic sprite generator. Seed = agent name; traits = role (agents.py). Front-view, mirrored, outlined.
usage: python3 procedural.py [16|24]  -> out/procedural-<S>/<name>.png (1x, transparent)"""
import sys, hashlib, colorsys, os, random
from PIL import Image
from agents import AGENTS

def hsl(h, s, l):
    r, g, b = colorsys.hls_to_rgb((h % 360) / 360, l, s)
    return (round(r*255), round(g*255), round(b*255), 255)

def sprite(name, S=16):
    traits = AGENTS[name][1]
    rnd = random.Random(int(hashlib.sha256(name.encode()).hexdigest(), 16))
    f = S / 16
    skin = rnd.choice([hsl(28, .55, .78), hsl(25, .5, .66), hsl(22, .45, .5), hsl(20, .4, .36), hsl(35, .6, .84)])
    haircol = rnd.choice([hsl(25, .5, .2), hsl(35, .6, .35), hsl(48, .7, .55), hsl(0, 0, .15), hsl(10, .6, .4), hsl(210, .1, .75)])
    accent = hsl(traits["hue"], .65, .55)
    accent_d = hsl(traits["hue"], .6, .38)
    accent_l = hsl(traits["hue"], .7, .75)
    shirt, shirt_d = accent, accent_d
    eye = (24, 20, 40, 255)
    metal, metal_d = (190, 196, 205, 255), (120, 128, 140, 255)
    gold = (245, 200, 70, 255)
    white = (245, 245, 245, 255)
    P = {}
    def px(x, y, c):  # 16-grid coords, scaled; mirrored
        for xx in range(round(x*f), max(round((x+1)*f), round(x*f)+1)):
            for yy in range(round(y*f), max(round((y+1)*f), round(y*f)+1)):
                for X in (xx, S-1-xx):
                    if 0 <= X < S and 0 <= yy < S: P[(X, yy)] = c
    def rect(x0, y0, x1, y1, c):  # inclusive, left half given (x<8), auto-mirrored
        for x in range(x0, x1+1):
            for y in range(y0, y1+1): px(x, y, c)
    def one(x, y, c):  # unmirrored single 16-grid pixel
        for xx in range(round(x*f), max(round((x+1)*f), round(x*f)+1)):
            for yy in range(round(y*f), max(round((y+1)*f), round(y*f)+1)):
                if 0 <= xx < S and 0 <= yy < S: P[(xx, yy)] = c
    hat, item = traits["hat"], traits["item"]
    # legs / body / head (16-grid: head y3-8, body y9-13, legs y14-15)
    rect(4, 14, 6, 15, shirt_d)                       # legs/feet
    rect(4, 9, 7, 13, shirt); rect(4, 13, 7, 13, shirt_d)  # torso
    rect(2, 10, 3, 12, shirt); rect(2, 12, 3, 12, skin)    # arms+hands
    rect(4, 3, 7, 8, skin)                            # head
    rect(3, 4, 3, 7, skin)
    # face
    one(5, 6, eye); one(10, 6, eye)
    if hat not in ("monitor",): one(7, 8, tuple(max(0, v-50) for v in skin[:3]) + (255,))
    # hats
    if hat == "hair": rect(3, 2, 7, 4, haircol); rect(3, 5, 3, 7, haircol)
    elif hat == "wizard":
        rect(2, 4, 7, 4, accent_d); rect(4, 2, 7, 3, accent); rect(6, 0, 7, 1, accent); one(7, 3, gold); one(8, 2, gold)
        rect(3, 7, 7, 8, white)
    elif hat == "hardhat": rect(3, 2, 7, 4, gold); rect(2, 4, 7, 4, (230, 170, 40, 255)); rect(7, 1, 8, 1, gold)
    elif hat == "captain": rect(3, 2, 7, 3, white); rect(3, 4, 7, 4, accent_d); rect(6, 2, 9, 2, accent_d); one(7, 3, gold); one(8, 3, gold); rect(3, 5, 3, 6, haircol)
    elif hat == "laurel": rect(3, 3, 7, 3, haircol); rect(3, 4, 3, 4, (90, 160, 80, 255)); rect(4, 3, 6, 3, (90, 160, 80, 255)); rect(3, 7, 7, 9, white); rect(5, 8, 7, 8, white)
    elif hat == "antenna": rect(3, 2, 7, 3, metal); rect(4, 4, 7, 4, metal_d); one(7, 0, accent_l); one(8, 0, accent_l); rect(7, 1, 7, 1, metal_d); rect(3, 5, 3, 7, metal)
    elif hat == "dogears": rect(2, 2, 3, 6, haircol); rect(4, 3, 7, 4, haircol); rect(5, 8, 7, 8, white); one(7, 7, eye); one(8, 7, eye)
    elif hat == "goggles": rect(3, 2, 7, 3, haircol); rect(3, 4, 7, 4, accent_d); rect(4, 5, 6, 6, accent_l); one(5, 6, eye); one(10, 6, eye); rect(3, 4, 3, 7, haircol)
    elif hat == "monitor":
        rect(2, 2, 7, 9, (60, 66, 80, 255)); rect(3, 3, 7, 8, (20, 30, 28, 255)); one(5, 5, accent_l); one(10, 5, accent_l); rect(6, 7, 7, 7, accent_l); rect(5, 7, 5, 7, accent_l)
        rect(6, 10, 7, 10, (60, 66, 80, 255))
    elif hat == "hood": rect(3, 2, 7, 3, accent_d); rect(2, 3, 3, 8, accent_d); rect(4, 4, 7, 4, accent_d); rect(4, 5, 7, 8, (20, 18, 30, 255)); one(5, 6, accent_l); one(10, 6, accent_l)
    elif hat == "blob": rect(2, 1, 7, 4, accent_l); rect(3, 0, 6, 0, accent_l); one(2, 5, accent_l); one(2, 6, accent_l); one(5, 2, white)
    elif hat == "phones": rect(3, 2, 7, 3, haircol); rect(2, 4, 2, 7, (40, 40, 50, 255)); rect(1, 5, 2, 7, accent); rect(3, 2, 3, 2, (40, 40, 50, 255)); rect(4, 1, 7, 1, (40, 40, 50, 255))
    elif hat == "mohawk": rect(7, 0, 8, 4, accent); rect(3, 3, 6, 3, haircol); rect(6, 1, 6, 2, accent); rect(3, 4, 3, 5, haircol)
    elif hat == "spiky": rect(3, 3, 7, 4, accent_l); one(3, 1, accent_l); one(5, 1, accent_l); one(7, 0, accent_l); one(8, 0, accent_l); rect(7, 1, 8, 2, accent_l); one(4, 2, accent_l); rect(3, 5, 3, 5, accent_l)
    elif hat == "beanie": rect(3, 2, 7, 4, accent_d); rect(3, 4, 7, 4, accent_l); one(7, 1, white); one(8, 1, white); rect(7, 1, 8, 1, white)
    # items on chest
    cx = 7
    if item == "tie": rect(7, 9, 7, 12, accent_l if hat != "spiky" else white); one(7, 9, white); one(8, 9, white); rect(4, 9, 6, 13, white) if hat == "spiky" else None; rect(7, 9, 7, 12, accent_d)
    elif item == "gem": rect(7, 10, 7, 11, accent_l); one(7, 10, white)
    elif item == "wheel": rect(6, 10, 7, 11, gold); one(7, 10, accent_d); one(8, 10, accent_d)
    elif item == "rune": rect(7, 10, 7, 12, accent_l); one(6, 11, accent_l); one(9, 11, accent_l)
    elif item == "star": rect(7, 10, 7, 11, gold); one(6, 10, gold); one(9, 10, gold)
    elif item == "cube": rect(6, 10, 7, 12, accent_l); rect(6, 10, 7, 10, white); one(9, 11, accent_d)
    elif item == "gear": rect(6, 10, 7, 12, metal); one(7, 11, metal_d); one(8, 11, metal_d)
    elif item == "wrench": rect(1, 9, 1, 12, metal); rect(0, 8, 1, 8, metal); one(0, 8, metal_d); one(15, 8, metal_d); rect(1, 9, 1, 12, metal_d)
    elif item == "scroll": rect(6, 11, 7, 13, (235, 215, 160, 255)); one(6, 11, (180, 150, 90, 255)); one(9, 11, (180, 150, 90, 255))
    elif item == "mic": rect(1, 9, 1, 12, (60, 60, 70, 255)); one(1, 8, accent_l); one(14, 8, accent_l); one(1, 7, accent_l); one(14, 7, accent_l)
    # outline
    out = dict(P)
    ol = (14, 10, 22, 255)
    for (x, y) in list(P):
        for dx, dy in ((1, 0), (-1, 0), (0, 1), (0, -1)):
            k = (x+dx, y+dy)
            if 0 <= k[0] < S and 0 <= k[1] < S and k not in P: out[k] = ol
    im = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    for k, c in out.items(): im.putpixel(k, c)
    return im

if __name__ == "__main__":
    S = int(sys.argv[1]) if len(sys.argv) > 1 else 16
    d = f"out/procedural-{S}"; os.makedirs(d, exist_ok=True)
    for n in AGENTS: sprite(n, S).save(f"{d}/{n}.png")
    print("wrote", len(AGENTS), d)
