"""The 16 agents: name -> short role blurb and procedural traits (from ~/.helm/agents/*/agent.json purposes)."""
AGENTS = {
 "agent":          ("explores agent architectures (Alchemy AI)",          dict(hat="antenna", item="gear",  hue=200)),
 "assistant":      ("personal assistant: errands, research",              dict(hat="hair",    item="tie",   hue=30)),
 "bark":           ("manages the Bark browser repo",                      dict(hat="dogears", item="none",  hue=25)),
 "cad":            ("designs 3D-printable parts in solidcraft",           dict(hat="goggles", item="cube",  hue=170)),
 "cantrip":        ("builds + installs cantrip",                          dict(hat="wizard",  item="star",  hue=270)),
 "computer":       ("cleans up the user's computer (disk space)",         dict(hat="monitor", item="none",  hue=140)),
 "effect-ui-rune": ("Effect-driven UI on Rune",                           dict(hat="hood",    item="rune",  hue=300)),
 "helm":           ("owns the Helm codebase",                             dict(hat="captain", item="wheel", hue=215)),
 "maintainer":     ("maintains the user's projects, dependency bumps",    dict(hat="hardhat", item="wrench",hue=45)),
 "malleable":      ("explores malleable software",                        dict(hat="blob",    item="none",  hue=330)),
 "obsidian":       ("obsidian-tools plugins",                             dict(hat="hood",    item="gem",   hue=255)),
 "plato":          ("programming-language research + development",        dict(hat="laurel",  item="scroll",hue=50)),
 "podcast-studio": ("podcast-studio app (devtools-fm)",                   dict(hat="phones",  item="mic",   hue=350)),
 "ratchet":        ("faster Betterer-style ratcheting",                   dict(hat="mohawk",  item="gear",  hue=20)),
 "warp":           ("work agent for the Warp monorepo",                   dict(hat="spiky",   item="tie",   hue=190)),
 "workspace":      ("workspace housekeeping, pi-sub fixes",               dict(hat="beanie",  item="wrench",hue=100)),
}
