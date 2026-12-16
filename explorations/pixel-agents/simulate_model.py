"""STAND-IN for the image model (no provider creds here): take the procedural sprite, render it big on magenta with
smooth edges, blur, gradient shading and colour noise -> what a model's 'pixel art' looks like (not on a true grid).
Then run the real postprocess.py. Shows the pipeline + sidebar legibility, NOT real model style/consistency."""
import os, random
from PIL import Image, ImageFilter
from agents import AGENTS
from procedural import sprite
from postprocess import process
os.makedirs("out/model-sim-raw", exist_ok=True); os.makedirs("out/model-sim-32", exist_ok=True)
for n in AGENTS:
    rnd = random.Random(n)
    big = sprite(n, 24).resize((1024, 1024), Image.NEAREST).rotate(rnd.uniform(-2, 2), resample=Image.BICUBIC, fillcolor=(0,0,0,0))
    big = big.resize((int(1024*rnd.uniform(.8, 1.0)),)*2, Image.BICUBIC).filter(ImageFilter.GaussianBlur(5))
    bg = Image.new("RGBA", (1024, 1024), (255, 0, 255, 255)); bg.alpha_composite(big, (rnd.randint(20, 80), rnd.randint(20, 80)))
    px = bg.load()
    for y in range(0, 1024):
        for x in range(0, 1024):
            r, g, b, a = px[x, y]
            if (r, g, b) != (255, 0, 255): px[x, y] = (min(255, r+int(y/1024*0 + rnd.randint(-8, 8))), min(255, g+rnd.randint(-8, 8)), min(255, b+rnd.randint(-8, 8)), 255)
    bg.save(f"out/model-sim-raw/{n}.png")
    process(bg, 32).save(f"out/model-sim-32/{n}.png")
