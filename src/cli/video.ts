/**
 * `helm doctor`'s video checks and `--fix`: what `artifact_publish` with `film` needs (docs/DESIGN.md
 * "Artifacts", Corte films). Bun and FFmpeg come from the system (Helm installs Bun through mise
 * when it can; never FFmpeg); corte and its Kokoro model are Helm's own, installed by helmd.
 */

import { compareVersions, inspectCorteToolchain, speechModelInstalled } from "../daemon/video/toolchain.ts";
import { CORTE_TOOLCHAIN, type VideoEnsureCorteResult } from "../protocol/video.ts";
import type { Check } from "./doctor.ts";
import { type CliIO, cliHome, connectCli } from "./io.ts";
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
	return checks;
}

/** What `--fix` needs of helmd. */
export interface VideoFixClient {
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
			return { ensure: () => client.request("video.ensureCorte", {}), close: () => client.close() };
		});
	let client: VideoFixClient;
	try {
		client = await connect();
	} catch (error) {
		return { name: "fix corte", level: "fail", detail: `helmd is not reachable: ${(error as Error).message}` };
	}
	try {
		let result = await client.ensure();
		if (result.ready && !result.installed && !result.installing)
			return { name: "fix corte", level: "ok", detail: "corte was ready already" };
		if (result.installing && !opts.quiet)
			io.stderr("Installing corte for videos (the first time downloads the speech model)…\n");
		const deadline = Date.now() + (opts.timeoutMs ?? 30 * 60_000);
		while (result.installing && Date.now() < deadline) result = await client.ensure();
		if (result.ready) return { name: "fix corte", level: "ok", detail: `installed corte-video ${result.version}` };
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
