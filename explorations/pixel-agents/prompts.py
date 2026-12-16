"""Prompt per agent for the image-model approach (not run: no image provider credentials in this environment)."""
from agents import AGENTS
STYLE = ("Pixel art game character sprite, front view, full body, chibi proportions, 32x32 pixel grid look, "
         "max 16 colours, 1px dark outline, flat solid #FF00FF magenta background, centred, no text, no shadow.")
def prompt(name):
    blurb, t = AGENTS[name]
    return f"{STYLE} Character for an AI agent called '{name}' that {blurb}. Visual hints: {t['hat']} headwear, carrying/wearing {t['item']}."
