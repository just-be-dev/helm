/**
 * OmniVoice (a fake one) that dies before it reads its input: the line fails with the engine's reason and
 * the film's process lives. `corte-video` exists only in the toolchain, so a stub stands in for it.
 */

import assert from "node:assert/strict";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { after, it } from "node:test";
import { Effect } from "effect";
import { OMNIVOICE_SCRIPT } from "../../src/daemon/video/voice.ts";
import { tempHome } from "../helpers.ts";

const STUB = `export const Speech = {
	SpeechError: class extends Error { constructor(o) { super(o.message); } },
	cached: (_id, speech) => speech,
	model: () => { throw new Error("fell back to Kokoro"); },
};`;
const hooks = registerHooks({
	resolve: (specifier, context, next) =>
		specifier === "corte-video"
			? { url: `data:text/javascript,${encodeURIComponent(STUB)}`, shortCircuit: true }
			: next(specifier, context),
});
const dirs = tempHome("helm-voice-death-");
after(() => {
	hooks.deregister();
	dirs.cleanup();
});

it("says why the engine ended when it never read its lines", async () => {
	const home = dirs.home;
	const engine = join(home, "tools", "omnivoice");
	const voice = join(home, "voices", "me");
	mkdirSync(join(engine, ".venv", "bin"), { recursive: true });
	mkdirSync(voice, { recursive: true });
	writeFileSync(join(engine, "helm-omnivoice.json"), "{}");
	writeFileSync(join(engine, OMNIVOICE_SCRIPT), "");
	const python = join(engine, ".venv", "bin", "python");
	writeFileSync(python, "#!/bin/sh\necho 'ImportError: no module named mlx' >&2\nexit 7\n");
	chmodSync(python, 0o755);
	writeFileSync(join(voice, "reference.wav"), "wav");
	writeFileSync(join(voice, "voice.json"), JSON.stringify({ engine: "omnivoice", reference: "reference.wav" }));

	// Its report goes to `out/` in the working directory: a film's, here the temporary home.
	const cwd = process.cwd();
	process.chdir(home);
	try {
		// Not typechecked with Helm (it imports corte-video), hence the computed specifier.
		const source = new URL("../../src/daemon/video/helm-voice/index.ts", import.meta.url).href;
		const { helmVoice } = (await import(source)) as {
			helmVoice(o: { env: NodeJS.ProcessEnv }): {
				speak(lines: { text: string }[]): Effect.Effect<Uint8Array[], Error>;
			};
		};
		const speech = helmVoice({ env: { HELM_HOME: home } });
		// More text than a pipe holds, so the write is still going when the engine ends.
		const speaking = Effect.runPromise(speech.speak([{ text: "word ".repeat(400_000) }]));
		await assert.rejects(speaking, /OmniVoice exited 7: ImportError: no module named mlx/);
	} finally {
		process.chdir(cwd);
	}
});
