/**
 * `helm-voice`: the narration voice Helm's films are cast with (docs/DESIGN.md "Corte films").
 *
 * helmd writes this package into its corte toolchain (`~/.helm/tools/corte/node_modules/helm-voice`),
 * so a film imports it as it imports `corte-video`:
 *
 *   import { helmVoice } from "helm-voice";
 *   const cast = [Narrator.toLayer(helmVoice())] as const;
 *
 * It reads the voice the user configured (`video.voice` in `$HELM_HOME/config.json`, default `me`),
 * whose profile is `$HELM_HOME/voices/<name>/voice.json`:
 *
 * - `engine: "omnivoice"`: the user's cloned voice. Lines are said by Helm's OmniVoice engine
 *   (`$HELM_HOME/tools/omnivoice/`), best of `video.takes` takes each, and kept in corte's speech
 *   cache (`Speech.cached`), keyed by the line's text and the voice, so a render says only new lines.
 * - `engine: "kokoro"`: one of corte's Kokoro voices.
 *
 * When the cloned voice cannot be used (no profile, no reference, the engine not installed) the
 * film is narrated by Kokoro `am_michael` and the reason is written to `out/voice.helm.json` (and
 * stderr), where Helm's render picks it up as a warning. Nothing here writes Helm state.
 *
 * Runs under Bun inside corte: Node built-ins, `effect` and `corte-video` only.
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Speech } from "corte-video";
import { Effect } from "effect";
import { ENGINE_REVISION, type ResolvedVoice, resolveVoice } from "./resolve.ts";

export {
	DEFAULT_TAKES,
	DEFAULT_VOICE,
	ENGINE_REVISION,
	FALLBACK_KOKORO_VOICE,
	helmHome,
	type ResolvedVoice,
	resolveVoice,
	type VoiceProfile,
} from "./resolve.ts";

/** What one generated line cost and how its kept take measured (from the engine). */
export interface GeneratedLine {
	text: string;
	seconds: number;
	take: number;
	score: number;
	similarity: number;
	wer: number;
	takes: unknown[];
}

/** `out/voice.helm.json`: what narrated this film, and the lines said in this process. */
export interface VoiceReport {
	voice: string;
	engine: "omnivoice" | "kokoro";
	takes?: number;
	warning?: string;
	generated: GeneratedLine[];
}

const REPORT = join("out", "voice.helm.json");

/**
 * Write the report, keeping the lines an earlier run of the film in this directory said (corte runs
 * the film in more than one process: a render's workers load it too). Helm deletes it before a render.
 */
function writeReport(report: VoiceReport): void {
	try {
		let generated = report.generated;
		try {
			const before = JSON.parse(readFileSync(REPORT, "utf8")) as Partial<VoiceReport>;
			if (before.voice === report.voice && before.engine === report.engine && Array.isArray(before.generated)) {
				const fresh = new Set(generated.map((g) => g.text));
				generated = [...before.generated.filter((g) => !fresh.has(g.text)), ...generated];
			}
		} catch {
			// No report yet.
		}
		mkdirSync("out", { recursive: true });
		writeFileSync(REPORT, `${JSON.stringify({ ...report, generated }, null, 2)}\n`);
	} catch {
		// A film run from elsewhere than its directory: the report is a convenience.
	}
}

function cacheId(v: Extract<ResolvedVoice, { engine: "omnivoice" }>): string {
	const h = createHash("sha256");
	h.update(readFileSync(v.reference));
	h.update(`\0${v.referenceText ?? ""}\0${v.language}\0${v.model}\0${v.asr}\0${v.takes}\0${ENGINE_REVISION}`);
	return `helm/omnivoice/${v.name}/${h.digest("hex").slice(0, 16)}`;
}

function runEngine(
	v: Extract<ResolvedVoice, { engine: "omnivoice" }>,
	texts: readonly string[],
): Promise<{ lines: (GeneratedLine & { file: string })[] }> {
	return new Promise((resolve, reject) => {
		const out = mkdtempSync(join(tmpdir(), "helm-voice-"));
		const child = spawn(v.python, [v.script], { stdio: ["pipe", "pipe", "pipe"], env: process.env });
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (c: Buffer) => {
			stdout += c.toString("utf8");
		});
		child.stderr.on("data", (c: Buffer) => {
			const text = c.toString("utf8");
			stderr += text;
			for (const line of text.split("\n")) if (line.startsWith("helm-voice:")) process.stderr.write(`${line}\n`);
		});
		child.on("error", (e) => reject(e));
		child.on("close", (code) => {
			if (code !== 0) {
				rmSync(out, { recursive: true, force: true });
				reject(new Error(`OmniVoice exited ${code}: ${stderr.trim().split("\n").slice(-8).join("\n")}`));
				return;
			}
			try {
				const parsed = JSON.parse(stdout) as { lines: (GeneratedLine & { file: string })[] };
				resolve({
					lines: parsed.lines.map((l) => ({ ...l, file: l.file })),
				});
			} catch (e) {
				reject(e);
			}
		});
		// The engine may exit before it reads its lines (EPIPE); its exit code and stderr say why.
		child.stdin.on("error", () => undefined);
		child.stdin.end(
			JSON.stringify({
				model: v.model,
				asr: v.asr,
				reference: v.reference,
				referenceText: v.referenceText,
				language: v.language,
				takes: v.takes,
				out,
				lines: texts.map((text) => ({ text })),
			}),
		);
	});
}

/**
 * The configured narration voice, for `Narrator.toLayer(helmVoice())`. Keep it: the user chose the
 * voice in Helm's config, so a film does not name one.
 */
export function helmVoice(options: { env?: NodeJS.ProcessEnv } = {}) {
	const v = resolveVoice(options.env ?? process.env);
	if (v.engine === "kokoro") {
		writeReport({
			voice: v.name,
			engine: "kokoro",
			...(v.warning ? { warning: v.warning } : {}),
			generated: [],
		});
		if (v.warning) process.stderr.write(`helm-voice: warning: ${v.warning}; narrating with Kokoro ${v.voice}\n`);
		return Speech.model("kokoro", { voice: v.voice as "am_michael", speed: v.speed });
	}
	const report: VoiceReport = { voice: v.name, engine: "omnivoice", takes: v.takes, generated: [] };
	writeReport(report);
	return Speech.cached(cacheId(v), {
		language: "en",
		speak: (lines) =>
			Effect.tryPromise({
				try: async () => {
					const result = await runEngine(
						v,
						lines.map((l) => l.text),
					);
					const takes = result.lines.map((l) => new Uint8Array(readFileSync(l.file)));
					const dir = result.lines[0]?.file ? join(result.lines[0].file, "..") : undefined;
					if (dir) rmSync(dir, { recursive: true, force: true });
					for (const { file: _file, ...line } of result.lines) report.generated.push(line);
					writeReport(report);
					return takes;
				},
				catch: (cause) =>
					new Speech.SpeechError({
						message: `Helm's OmniVoice engine could not say ${lines.length} line(s) in the voice "${v.name}": ${cause instanceof Error ? cause.message : String(cause)}`,
						cause,
					}),
			}),
	});
}
