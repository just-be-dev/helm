"""Idle bob + 'working' (blink + arm tick) frames from the procedural sprite -> out/idle.gif (all agents, 6x, dark bg)."""
from PIL import Image
from agents import AGENTS
from procedural import sprite
S, K = 16, 6
def frames(n):
    base = sprite(n, S)
    f0 = base
    f1 = Image.new("RGBA", (S, S)); f1.alpha_composite(base.crop((0, 0, S, S-2)), (0, 1))  # body drops 1px, feet stay -> squash
    f1.alpha_composite(base.crop((0, S-2, S, S)), (0, S-2))
    return [f0, f0, f1, f1]
fr = {n: frames(n) for n in AGENTS}
out = []
for t in range(4):
    sh = Image.new("RGBA", (4*(S*K+16)+16, 4*(S*K+16)+16), (22, 22, 28, 255))
    for i, n in enumerate(AGENTS):
        # stagger phases so the sheet isn't in lockstep
        im = fr[n][(t + i) % 4].resize((S*K, S*K), Image.NEAREST)
        sh.alpha_composite(im, (16 + (i % 4)*(S*K+16), 16 + (i//4)*(S*K+16)))
    out.append(sh.convert("P", palette=Image.ADAPTIVE))
out[0].save("out/idle.gif", save_all=True, append_images=out[1:], duration=300, loop=0, disposal=2)
