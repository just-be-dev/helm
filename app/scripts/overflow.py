#!/usr/bin/env python3
"""Fail when an element's bounds exceed its parent's right edge in a `helm-app --tree` dump.

usage: overflow.py SCENE SIZE tree.json   (exit 1 on any hit not in ALLOW)
"""
import json, sys

# (scene or *, role, name-prefix or *) : why it is expected.
ALLOW = [
    ("*", "grid-cell", "*"),       # rune-kit tables scroll horizontally past their viewport
    ("*", "column-header", "*"),
    # A document's table too wide for a narrow panel keeps its columns' longest words and scrolls
    # sideways inside its frame (`fullscreen::doc_width`).
    ("artifact-tables", "cell", "*"),
    ("artifact-tables-full", "cell", "*"),
    ("*", "splitter", "*"),
    ("*", "radio-group", "Range"),  # Costs range tabs: a segmented control wider than a narrow pane
    ("*", "radio-group", "Provider"),  # Profiles provider tabs, same
    ("viewer", "image", "*"),       # the image viewer's zoomed image is clipped by design
    ("artifact-diagram-zoom", "figure", "*"),  # a diagram zoomed in place is clipped by its card
    ("artifact-diagram-zoom-full", "figure", "*"),
    # A diagram wider than its card is drawn scaled down to fit (`diagram_min_scale(0)`); its
    # layout box keeps the unscaled width, though nothing paints outside the card.
    ("artifact-diagram-wide", "group", ""),
    ("artifact-diagram-wide-full", "group", ""),
    ("review-mermaid-diff", "group", ""),
    ("artifact-mermaid-diff", "group", ""),
    ("artifact-services", "group", ""),  # its sequenceDiagram, scaled to fit the same way
    ("review-call-graph", "group", ""),
    ("artifact-diagram-alone", "figure", "*"),
    ("icon", "*", "*"),             # the icon scene is a drawing, not UI
]
# Subtrees skipped: the inspector is collapsed (laid out off to the side) in a narrow window,
# and a pane squeezed to zero width by an open inspector has nothing to check (the main pane keeps
# its 2px border while a detail pane is in its place, `src/view/fit.rs`).
SKIP_SUBTREE = {"Inspector"}


def allowed(scene, role, name):
    return any(
        s in ("*", scene) and r in ("*", role) and (n == "*" or name.startswith(n)) for s, r, n in ALLOW
    )


def walk(n, scene, size, out):
    b = n.get("bounds")
    if b and (b[2] < 1 or n.get("role") == "main" and b[2] <= 2):
        return
    for c in n.get("children", []):
        if c.get("name") in SKIP_SUBTREE and c.get("role") == "region" and size.startswith("520"):
            continue
        cb = c.get("bounds")
        if b and cb and cb[2] > 0 and cb[0] + cb[2] > b[0] + b[2] + 1:
            role, name = c.get("role") or "", c.get("name") or ""
            if not allowed(scene, role, name):
                out.append(f"{scene} {size}: {role} {name[:60]!r} overflows its parent by {round(cb[0] + cb[2] - b[0] - b[2])}px {cb}")
        walk(c, scene, size, out)


if __name__ == "__main__":
    scene, size, path = sys.argv[1:4]
    out = []
    walk(json.load(open(path))["accessibility"], scene, size, out)
    print("\n".join(out))
    sys.exit(1 if out else 0)
