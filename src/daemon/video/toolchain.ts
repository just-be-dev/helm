/**
 * The corte toolchain: one pinned copy of `corte-video` (and its speech runtimes) under
 * `~/.helm/tools/corte/`, installed with Bun, plus the Kokoro speech model in corte's own cache and
 * Helm's `helm-voice` package (the narration voice films are cast with, `voice.ts`).
 *
 * `inspectCorteToolchain` only looks (the doctor uses it, and `video.ensureCorte` with
 * `checkOnly`); `installCorteToolchain` installs what is missing and stamps the pin, so a ready
 * toolchain costs one stat and a file read. Commands run through an injectable `ToolRunner`, so
 * tests never call Bun, mise or the network.
 */

import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { decodeJson } from "../../protocol/schema.ts";
import {
	CORTE_TOOLCHAIN,
	type CorteToolchainStamp,
	CorteToolchainStamp as CorteToolchainStampSchema,
	corteToolchainPackageJson,
	type VideoEnsureCorteResult,
} from "../../protocol/video.ts";
import { writeFileAtomic, writeJsonAtomic } from "../../store/fs.ts";
import { helmVoiceModuleProblems, writeHelmVoiceModule } from "./voice.ts";

export interface RunResult {
	code: number;
	stdout: string;
	stderr: string;
}

/** Run a command; never throws (a missing command is code 127). */
export type ToolRunner = (
	command: string,
	args: readonly string[],
	options: { cwd?: string; env: NodeJS.ProcessEnv; timeoutMs: number },
) => Promise<RunResult>;

export const runTool: ToolRunner = (command, args, options) =>
	new Promise((resolve) => {
		execFile(
			command,
			[...args],
			{ cwd: options.cwd, env: options.env, timeout: options.timeoutMs, maxBuffer: 64 * 1024 * 1024 },
			(error, stdout, stderr) => {
				const code =
					error === null
						? 0
						: (error as NodeJS.ErrnoException).code === "ENOENT"
							? 127
							: typeof error.code === "number"
								? error.code
								: 1;
				resolve({ code, stdout: String(stdout), stderr: String(stderr) || (error?.message ?? "") });
			},
		);
	});

export const STAMP_FILE = "helm-toolchain.json";

/** `~/.helm/tools/corte`. */
export function corteToolchainDir(home: string): string {
	return join(home, "tools", "corte");
}

/** corte's cache: `$CORTE_CACHE`, else `$XDG_CACHE_HOME/corte`, else `~/.cache/corte` (as corte resolves it). */
export function corteCacheDir(env: NodeJS.ProcessEnv): string {
	const explicit = env.CORTE_CACHE;
	if (explicit && explicit.length > 0) return explicit;
	const xdg = env.XDG_CACHE_HOME;
	if (xdg && xdg.length > 0) return join(xdg, "corte");
	return join(env.HOME && env.HOME.length > 0 ? env.HOME : homedir(), ".cache", "corte");
}

/** Is the speech model in corte's cache (`models/<name>-<hash>/`)? */
export function speechModelInstalled(env: NodeJS.ProcessEnv, model: string = CORTE_TOOLCHAIN.speechModel): boolean {
	try {
		return readdirSync(join(corteCacheDir(env), "models")).some((name) => name.startsWith(`${model}-`));
	} catch {
		return false;
	}
}

/** Compare dotted versions: negative, zero or positive. Pre-release tags are ignored. */
export function compareVersions(a: string, b: string): number {
	const parts = (v: string) => v.replace(/^v/, "").split(/[-+]/)[0]!.split(".").map(Number);
	const x = parts(a);
	const y = parts(b);
	for (let i = 0; i < Math.max(x.length, y.length); i++) {
		const d = (x[i] ?? 0) - (y[i] ?? 0);
		if (d !== 0) return d;
	}
	return 0;
}

function readStamp(dir: string): CorteToolchainStamp | undefined {
	try {
		const r = decodeJson(CorteToolchainStampSchema, JSON.parse(readFileSync(join(dir, STAMP_FILE), "utf8")));
		return r.ok ? r.value : undefined;
	} catch {
		return undefined;
	}
}

function paths(home: string) {
	const dir = corteToolchainDir(home);
	const nodeModules = join(dir, "node_modules");
	return {
		dir,
		nodeModules,
		corte: join(nodeModules, "corte-video", "cli.js"),
		skills: join(nodeModules, "corte-video", "skills"),
		command: join(dir, "bin", "corte"),
	};
}

/** The toolchain's state without changing anything. */
export function inspectCorteToolchain(home: string, env: NodeJS.ProcessEnv = process.env): VideoEnsureCorteResult {
	const p = paths(home);
	const base = { dir: p.dir, version: CORTE_TOOLCHAIN.corteVideo, nodeModules: p.nodeModules, skills: p.skills };
	const problems: string[] = [];
	const stamp = readStamp(p.dir);
	if (!stamp) problems.push(`the corte toolchain is not installed (${p.dir})`);
	else if (stamp.pin !== corteToolchainPackageJson())
		problems.push(`the corte toolchain is at an older pin (Helm now pins corte-video ${CORTE_TOOLCHAIN.corteVideo})`);
	else if (!existsSync(p.corte)) problems.push(`${p.corte} is missing`);
	else if (!existsSync(stamp.bun)) problems.push(`the Bun it was installed with is gone (${stamp.bun})`);
	else if (!sameText(p.command, corteWrapper(stamp.bun, p.corte, home)))
		problems.push(`${p.command} is missing or outdated`);
	else problems.push(...helmVoiceModuleProblems(p.nodeModules));
	if (!speechModelInstalled(env)) problems.push(`the ${CORTE_TOOLCHAIN.speechModel} speech model is not installed`);
	if (problems.length > 0 || !stamp) return { ...base, ready: false, installed: false, problems };
	return { ...base, ready: true, installed: false, bun: stamp.bun, corte: p.corte, command: p.command };
}

/** A Bun at least `minBun`: the one on PATH, else mise's pinned one (installed when missing). */
export async function resolveBun(
	run: ToolRunner,
	env: NodeJS.ProcessEnv,
): Promise<{ bun: string; version: string } | { error: string }> {
	const onPath = await run("bun", ["-e", "console.log(process.execPath + '\\n' + Bun.version)"], {
		env,
		timeoutMs: 30_000,
	});
	if (onPath.code === 0) {
		const [bun, version] = onPath.stdout.trim().split("\n");
		if (bun && version && compareVersions(version, CORTE_TOOLCHAIN.minBun) >= 0) return { bun, version };
	}
	const spec = `bun@${CORTE_TOOLCHAIN.bun}`;
	let where = await run("mise", ["where", spec], { env, timeoutMs: 30_000 });
	if (where.code !== 0) {
		if (where.code === 127)
			return {
				error: `corte needs Bun ${CORTE_TOOLCHAIN.minBun} or newer and neither it nor mise is on PATH (install one: \`brew install oven-sh/bun/bun\` or \`brew install mise\`)`,
			};
		const installed = await run("mise", ["install", spec], { env, timeoutMs: 10 * 60_000 });
		if (installed.code !== 0) return { error: `mise install ${spec} failed: ${installed.stderr.trim()}` };
		where = await run("mise", ["where", spec], { env, timeoutMs: 30_000 });
		if (where.code !== 0) return { error: `mise where ${spec} failed: ${where.stderr.trim()}` };
	}
	return { bun: join(where.stdout.trim(), "bin", "bun"), version: CORTE_TOOLCHAIN.bun };
}

/** The environment corte runs in: Bun's directory first on PATH (corte spawns `bun` for children). */
export function corteEnv(bun: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const binDir = join(bun, "..");
	return { ...env, PATH: [binDir, env.PATH ?? ""].filter((s) => s.length > 0).join(delimiter) };
}

/**
 * Install what is missing: Bun (through mise), the pinned packages (`bun install`), the speech
 * model (`corte install speech kokoro`). Idempotent; not safe to run twice at once (the plugin
 * serializes calls).
 */
export async function installCorteToolchain(
	home: string,
	options: { run?: ToolRunner; env?: NodeJS.ProcessEnv; now?: () => Date } = {},
): Promise<VideoEnsureCorteResult> {
	const run = options.run ?? runTool;
	const env = options.env ?? process.env;
	const before = inspectCorteToolchain(home, env);
	if (before.ready) return before;
	const p = paths(home);
	const fail = (problem: string): VideoEnsureCorteResult => ({
		...before,
		ready: false,
		installed: false,
		problems: [problem],
	});

	const pin = corteToolchainPackageJson();
	const stamp = readStamp(p.dir);
	let bunPath: string;
	let bunVersion: string;
	if (stamp && stamp.pin === pin && existsSync(p.corte) && existsSync(stamp.bun)) {
		bunPath = stamp.bun; // only the speech model is missing
		bunVersion = stamp.bunVersion;
	} else {
		const bun = await resolveBun(run, env);
		if ("error" in bun) return fail(bun.error);
		bunPath = bun.bun;
		bunVersion = bun.version;
		mkdirSync(p.dir, { recursive: true });
		writeFileAtomic(join(p.dir, "package.json"), pin);
		const installed = await run(bunPath, ["install", "--no-progress"], {
			cwd: p.dir,
			env: corteEnv(bunPath, env),
			timeoutMs: 15 * 60_000,
		});
		if (installed.code !== 0) return fail(`bun install failed in ${p.dir}: ${lastLines(installed.stderr)}`);
		if (!existsSync(p.corte)) return fail(`bun install finished but ${p.corte} is missing`);
	}
	if (!speechModelInstalled(env)) {
		const speech = await run(bunPath, [p.corte, "install", "speech", CORTE_TOOLCHAIN.speechModel], {
			cwd: p.dir,
			env: corteEnv(bunPath, env),
			timeoutMs: 15 * 60_000,
		});
		if (speech.code !== 0)
			return fail(`corte install speech ${CORTE_TOOLCHAIN.speechModel} failed: ${lastLines(speech.stderr)}`);
	}
	writeHelmVoiceModule(p.nodeModules);
	mkdirSync(join(p.dir, "bin"), { recursive: true });
	writeFileAtomic(p.command, corteWrapper(bunPath, p.corte, home), { mode: 0o755 });
	const next: CorteToolchainStamp = {
		pin,
		bun: bunPath,
		bunVersion,
		installedAt: (options.now ?? (() => new Date()))().toISOString(),
	};
	writeJsonAtomic(join(p.dir, STAMP_FILE), next);
	const after = inspectCorteToolchain(home, env);
	return { ...after, installed: after.ready };
}

/**
 * The `bin/corte` script: corte's CLI under the toolchain's Bun, with that Bun first on PATH and
 * `HELM_HOME` set (unless set already), so `helm-voice` finds the configured voice.
 */
export function corteWrapper(bun: string, corte: string, home: string): string {
	const q = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
	const binDir = join(bun, "..");
	return `#!/bin/sh\n# Written by helmd (video.ensureCorte): corte from Helm's pinned toolchain.\nHELM_HOME="\${HELM_HOME:-${home.replace(/["\\$`]/g, "\\$&")}}" PATH=${q(binDir)}:"$PATH" exec ${q(bun)} ${q(corte)} "$@"\n`;
}

function sameText(path: string, text: string): boolean {
	try {
		return readFileSync(path, "utf8") === text;
	} catch {
		return false;
	}
}

function lastLines(text: string, n = 8): string {
	return text.trim().split("\n").slice(-n).join("\n");
}
