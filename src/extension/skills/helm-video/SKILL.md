---
name: helm-video
description: Make a video for the user in Helm, as a corte film published with artifact_publish (film). Use for any video, animation, explainer, demo, walkthrough or narrated clip, and for change requests on a published video, unless the user asks for another tool.
---

# Videos in Helm

Helm makes videos with corte (videos written in TypeScript) and publishes them as video
artifacts. Use it for every video unless the user asks for something else. Helm installs and pins
corte itself; you never install it.

## Start a film

1. Pick a short name and call `artifact_publish` with `kind: "video"`, a `title` and
   `film: "films/<name>"`. A relative film is a directory in your agent's Drive, so it outlives
   your thread. The first call publishes nothing: it sets the directory up from Helm's starter
   (three narrated shots, linked to Helm's corte) and answers with the `corte` command to use and
   where corte's own skill is.
2. Read corte's own `corte` skill (the path the answer gives: `SKILL.md` under the pinned
   install) for the craft: motion, sound, speech, design. It matches the installed version.
3. Write the film in `Film.ts`. Check it as you go, in the film's directory, with the command the
   answer gave: `<corte> timeline Film.ts` (how long each line turned out),
   `<corte> strip Film.ts --shot <key> --frames 0,30,90 --output out/strip.png` (look at the
   frames).

## Rules Helm relies on

- Narration: the starter casts its narrator with `helmVoice()` (from `helm-voice`), the voice the
  user chose in Helm: by default their own cloned voice, Kokoro `am_michael` until that is set
  up. Keep it for every narrator, and name no voice of your own unless the user or your agent's
  AGENTS.md asks for one. A cloned voice says new lines slowly (10 to 20 s a line the first time;
  unchanged lines come from the cache), so preview with `timeline` sparingly while lines change.
  When Helm's answer warns that the film fell back to Kokoro, tell the user why (it says).
- Write each spoken line as a literal string (`say("…")`), not built from pieces: Helm finds the
  line in the source by its text, so comments and transcript edits point at the right line.
- Give every shot a `key` and keep it once published: the scene is named after it, and comments
  stay with their scene across versions.
- Do not add your own `node_modules` or `package.json` to the film: it uses Helm's pinned corte
  (two copies of corte-video break fonts).

## Publish

Call `artifact_publish({ kind: "video", title, film: "films/<name>" })` again. Helm renders the
film (incrementally: only changed frames are drawn again), takes the scenes and the transcript
from it and publishes the mp4. Do not write a manifest or transcript yourself. Link the result in
your message.

## Change requests

A comment or transcript edit on the video comes back to you naming the scene and, when Helm
found it, the source line (`Film.ts:57`). Edit that line (a transcript edit changes the wording
of that `say`), check with `timeline`, then publish again with the same `film` and the
artifact's `id`.

If FFmpeg is missing, ask the user to install it with `propose_command` (`brew install ffmpeg`).
If Helm cannot install corte, suggest `helm doctor --fix` the same way.
