"""Model output -> real pixel grid. python3 postprocess.py in.png out.png [N=32]
chroma-key magenta -> alpha, crop to bbox, pad square, box-downscale to NxN, quantise to 16 colours, hard alpha, outline."""
import sys
from PIL import Image
def process(im, N=32, colors=16, key=(255, 0, 255), tol=90):
    im = im.convert("RGBA"); px = im.load()
    for y in range(im.height):
        for x in range(im.width):
            r, g, b, a = px[x, y]
            if abs(r-key[0]) + abs(g-key[1]) + abs(b-key[2]) < tol*2: px[x, y] = (0, 0, 0, 0)
    bb = im.getchannel("A").point(lambda v: 255 if v > 0 else 0).getbbox()
    im = im.crop(bb); s = max(im.size); sq = Image.new("RGBA", (s, s), (0, 0, 0, 0)); sq.paste(im, ((s-im.width)//2, s-im.height))
    inner = N - 2
    sm = sq.resize((inner, inner), Image.BOX)
    a = sm.getchannel("A").point(lambda v: 255 if v > 127 else 0)
    q = sm.convert("RGB").quantize(colors, method=Image.Quantize.MEDIANCUT, dither=Image.Dither.NONE).convert("RGBA")
    q.putalpha(a)
    out = Image.new("RGBA", (N, N), (0, 0, 0, 0)); out.paste(q, (1, 1), q)
    return out
if __name__ == "__main__":
    process(Image.open(sys.argv[1]), int(sys.argv[3]) if len(sys.argv) > 3 else 32).save(sys.argv[2])
