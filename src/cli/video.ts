/**
 * `helm doctor`'s video checks and `--fix`: what `artifact_publish` with `film` needs (docs/DESIGN.md
 * "Artifacts", Corte films). Bun and FFmpeg come from the system (Helm installs Bun through mise
 * when it can; never FFmpeg); corte and its Kokoro model are Helm's own, installed by helmd, as is
 * the OmniVoice engine the narration voice needs. Also `helm video voice`: the voices films are
 * narrated with.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { compareVersions, inspectCorteToolchain, speechModelInstalled } from "../daemon/video/toolchain.ts";
import { listVoices, voiceStatus } from "../daemon/video/voice.ts";
import {
	CORTE_TOOLCHAIN,
	OMNIVOICE_TOOLCHAIN,
	type VideoAddVoiceParams,
	type VideoEnsureCorteResult,
} from "../protocol/video.ts";
import { loadConfig } from "../store/config.ts";
import type { Check } from "./doctor.ts";
import { type CliIO, CliError, cliHome, cliPaths, connectCli, printJson } from "./io.ts";
import { run } from "./pi.ts";

/** Bun, FFmpeg, the corte pin and the speech model, as doctor lines (warnings: videos are optional). */
export async function videoChecks(io: CliIO): Promise<Check[]> {
	const checks: Check[] = [];
	const toolchain = inspectCorteToolchain(cliHome(io), io.env);

	if (toolchain.bun) checks.push({ name: "bun", level: "ok", detail: `${toolchain.bun} (corte's)` });
	else {
		const bun = await run("bun", ["--version"], { env: io.env });
		const version = bun.code === 0 ? bun.stdout.trim() : undefined;
		if (version && compareVersions(version, CORTE_TOOLCHAIN.minBun) >= 0)
			checks.push({ name: "bun", level: "ok", detail: version });
		else {
			const mise = await run("mise", ["--version"], { env: io.env });
			checks.push(
				mise.code === 0
					? {
							name: "bun",
							level: "ok",
							detail: `${version ? `${version} is older than ${CORTE_TOOLCHAIN.minBun}` : "not on PATH"}; Helm installs bun@${CORTE_TOOLCHAIN.bun} with mise for videos`,
						}
					: {
							name: "bun",
							level: "warn",
							detail: `videos need Bun ${CORTE_TOOLCHAIN.minBun}+ (or mise to install it): brew install oven-sh/bun/bun`,
						},
			);
		}
	}

	const ffmpeg = await run("ffmpeg", ["-version"], { env: io.env });
	checks.push(
		ffmpeg.code === 0
			? { name: "ffmpeg", level: "ok", detail: ffmpeg.stdout.split("\n")[0]?.trim() ?? "found" }
			: { name: "ffmpeg", level: "warn", detail: "not found; videos need it: brew install ffmpeg" },
	);

	const pinProblems = (toolchain.problems ?? []).filter((p) => !p.includes("speech model"));
	checks.push(
		pinProblems.length === 0
			? { name: "corte", level: "ok", detail: `corte-video ${toolchain.version} in ${toolchain.dir}` }
			: {
					name: "corte",
					level: "warn",
					detail: `${pinProblems.join("; ")}; helm doctor --fix installs it (else the first video does)`,
				},
	);
	checks.push(
		speechModelInstalled(io.env)
			? { name: "speech model", level: "ok", detail: `${CORTE_TOOLCHAIN.speechModel} installed` }
			: {
					name: "speech model",
					level: "warn",
					detail: `${CORTE_TOOLCHAIN.speechModel} not installed; helm doctor --fix installs it`,
				},
	);
	checks.push(narrationVoiceCheck(io));
	return checks;
}

/** The narration voice (`video.voice`) as a doctor line: a fallback to Kokoro is a warning. */
export function narrationVoiceCheck(io: CliIO, machine: { platform?: string; arch?: string } = {}): Check {
	const config = loadConfig(cliPaths(io).config).config;
	const status = voiceStatus(cliHome(io), config, machine);
	if (status.ready)
		return {
			name: "narration voice",
			level: "ok",
			detail:
				status.engine === "omnivoice"
					? `"${status.name}" (OmniVoice, the cloned voice; best of ${status.takes} takes a line)`
					: `"${status.name}" (Kokoro)`,
		};
	const fix = status.needsEngine
		? `; helm doctor --fix installs the engine (${OMNIVOICE_TOOLCHAIN.size}), else the first video does`
		: "";
	return { name: "narration voice", level: "warn", detail: `${(status.problems ?? []).join("; ")}${fix}` };
}

/** What `--fix` needs of helmd. */
export interface VideoFixClient {
	/** `video.ensureCorte` with `retryVoice` (an earlier failed voice install is tried again). */
	ensure(): Promise<VideoEnsureCorteResult>;
	close(): Promise<void>;
}

/** `--fix`: have helmd install corte (starting helmd when needed), waiting while it installs. Returns a doctor line. */
export async function fixVideo(
	io: CliIO,
	opts: { quiet?: boolean; connect?: () => Promise<VideoFixClient>; timeoutMs?: number } = {},
): Promise<Check> {
	const connect =
		opts.connect ??
		(async (): Promise<VideoFixClient> => {
			const client = await connectCli(io);
			return {
				ensure: () => client.request("video.ensureCorte", { retryVoice: true }),
				close: () => client.close(),
			};
		});
	let client: VideoFixClient;
	try {
		client = await connect();
	} catch (error) {
		return { name: "fix corte", level: "fail", detail: `helmd is not reachable: ${(error as Error).message}` };
	}
	try {
		let result = await client.ensure();
		const voiceNote = (r: VideoEnsureCorteResult): string =>
			!r.voice
				? ""
				: r.voice.ready
					? `; narration voice "${r.voice.name}" ready (${r.voice.engine})`
					: `; narration voice "${r.voice.name}" not ready: ${(r.voice.problems ?? []).join("; ")}`;
		if (result.ready && !result.installed && !result.installing)
			return { name: "fix corte", level: "ok", detail: `corte was ready already${voiceNote(result)}` };
		if (result.installing && !opts.quiet)
			io.stderr("Installing corte and the narration voice for videos (the first time downloads the speech models)…\n");
		const deadline = Date.now() + (opts.timeoutMs ?? 60 * 60_000);
		while (result.installing && Date.now() < deadline) result = await client.ensure();
		if (result.ready)
			return {
				name: "fix corte",
				level: "ok",
				detail: `${result.installed ? "installed" : "ready:"} corte-video ${result.version}${voiceNote(result)}`,
			};
		return {
			name: "fix corte",
			level: "fail",
			detail: result.installing
				? "still installing; run helm doctor --fix again"
				: (result.problems ?? ["unknown"]).join("; "),
		};
	} catch (error) {
		return { name: "fix corte", level: "fail", detail: (error as Error).message };
	} finally {
		await client.close();
	}
}

export const VIDEO_VOICE_USAGE =
	'helm video voice [list] | helm video voice add <name> --reference <clip.wav> --text "<what it says>"|@<file.txt> [--replace]';

/** `helm video voice …`: list the voices, or set one up from a reference clip (`video.addVoice`). */
export async function videoCommand(
	io: CliIO,
	args: string[],
	opts: { json: boolean; reference?: string; text?: string; replace?: boolean },
): Promise<number> {
	const [what, sub = "list", name, ...extra] = args;
	if (what !== "voice" || extra.length > 0) throw new CliError(`usage: ${VIDEO_VOICE_USAGE}`);
	if (sub === "list") {
		if (name !== undefined) throw new CliError(`usage: ${VIDEO_VOICE_USAGE}`);
		const home = cliHome(io);
		const config = loadConfig(cliPaths(io).config).config;
		const voices = listVoices(home);
		const status = voiceStatus(home, config);
		if (opts.json) {
			printJson(io, { voice: status, voices });
			return 0;
		}
		io.stdout(
			`Films are narrated with "${status.name}": ${status.ready ? (status.engine === "omnivoice" ? "the cloned voice (OmniVoice)" : "Kokoro") : `Kokoro am_michael for now (${(status.problems ?? []).join("; ")})`}.\n`,
		);
		for (const v of voices)
			io.stdout(
				`  ${v.name === status.name ? "*" : " "} ${v.name}  ${v.profile.engine}${v.profile.source ? `  from ${v.profile.source}` : ""}\n`,
			);
		if (voices.length === 0) io.stdout("  (no voices set up)\n");
		return 0;
	}
	if (sub !== "add" || !name) throw new CliError(`usage: ${VIDEO_VOICE_USAGE}`);
	if (!opts.reference || opts.text === undefined) throw new CliError(`usage: ${VIDEO_VOICE_USAGE}`);
	let text = opts.text;
	if (text.startsWith("@")) {
		const file = resolve(text.slice(1).replace(/^~(?=\/)/, homedir()));
		if (!existsSync(file)) throw new CliError(`no such file: ${file}`);
		text = readFileSync(file, "utf8");
	}
	const params: VideoAddVoiceParams = {
		name,
		reference: resolve(opts.reference.replace(/^~(?=\/)/, homedir())),
		referenceText: text.trim(),
		...(opts.replace ? { replace: true } : {}),
	};
	const client = await connectCli(io);
	try {
		const result = await client.request("video.addVoice", params);
		if (opts.json) {
			printJson(io, result);
			return 0;
		}
		io.stdout(`Set up the voice "${result.name}" in ${result.dir} (${result.referenceSeconds} s reference).\n`);
		for (const w of result.warnings ?? []) io.stdout(`  warning: ${w}\n`);
		const config = loadConfig(cliPaths(io).config).config;
		if (config.video.voice !== result.name)
			io.stdout(
				`Films are narrated with "${config.video.voice}"; set "video": { "voice": "${result.name}" } in config.json to use this one.\n`,
			);
		io.stdout("`helm doctor --fix` installs its engine now (else the first film does).\n");
		return 0;
	} finally {
		await client.close();
	}
}
