/**
 * Generated Pi agent directories (docs/guide.md "MCP servers per agent"). When the Helm-wide
 * `pi.mcp` (config.json) or an agent's own `pi.mcp` (agent.json) changes something, helmd starts the
 * Pi child with `PI_CODING_AGENT_DIR` pointing at `pi-dirs/<hash>/`: a directory holding the merged
 * `mcp.json` (0600, it may carry headers and env values) and a symlink to every other entry of the
 * base directory (the profile's, or Pi's own `~/.pi/agent` for `main`), `auth.json` and
 * `mcp-auth.json` included, so credentials and MCP sign-ins stay shared and Pi's token refreshes
 * write through to the real files.
 *
 * The name is a hash of the base directory and the merged file, so agents with the same servers
 * share a directory and a change makes a new one instead of rewriting one a running Pi uses. The
 * directory is refreshed on every child start (links follow the base, `mcp.json` is rewritten, so
 * a `/mcp` toggle made inside Pi does not stick). `gcPiDirs` removes directories no running child
 * leases and nothing touched for a day.
 *
 * helmd only.
 */

import { createHash } from "node:crypto";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
} from "node:fs";
import { join } from "node:path";
import { MAIN_PROFILE_ID } from "../protocol/profiles.ts";
import {
	type EffectiveMcpServer,
	isEmptyMcpConfig,
	type McpLayer,
	mergeMcp,
	type PiMcpConfig,
} from "../protocol/pi-mcp.ts";
import { writeFileAtomic } from "./fs.ts";
import type { HelmPaths } from "./paths.ts";
import { linkSharedEntries, PI_AGENT_DIR_ENV, piAgentDir, profileChildEnv } from "./profiles.ts";

/** Marker file in a generated directory: the base it was made from (so a nested helmd finds the user's). */
export const PI_DIR_MARKER = "helm-pi-dir.json";

/** Unused directories older than this are removed. */
export const PI_DIR_GRACE_MS = 24 * 60 * 60 * 1000;

export function piDirsRoot(paths: HelmPaths): string {
	return join(paths.home, "pi-dirs");
}

/**
 * Pi's agent directory for the user: `piAgentDir(env)`, unless that is one of ours (helmd started
 * from inside a Helm child): then the base the generated directory was made from.
 */
export function userPiAgentDir(env: NodeJS.ProcessEnv = process.env): string {
	let dir = piAgentDir(env);
	for (let i = 0; i < 4; i++) {
		let marker: { base?: unknown } | undefined;
		try {
			marker = JSON.parse(readFileSync(join(dir, PI_DIR_MARKER), "utf8")) as { base?: unknown };
		} catch {
			return dir;
		}
		if (typeof marker?.base !== "string") return dir;
		dir = marker.base;
	}
	return dir;
}

/** Read `<dir>/mcp.json`: undefined when there is none, an error message when it cannot be parsed. */
function readMcpFile(dir: string): { file?: Record<string, unknown>; problem?: string } {
	const path = join(dir, "mcp.json");
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch {
		return {};
	}
	try {
		const parsed = JSON.parse(text) as unknown;
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
			return { problem: `${path} is not a JSON object` };
		return { file: parsed as Record<string, unknown> };
	} catch (error) {
		return { problem: `${path} cannot be parsed (${(error as Error).message})` };
	}
}

export interface PiDirPlan {
	/** The directory the layers start from. */
	baseDir: string;
	/** The generated directory; undefined when no layer changes anything (or the user's file is unreadable). */
	dir?: string;
	/** The merged `mcp.json` text, when `dir` is set. */
	mcpText?: string;
	servers: EffectiveMcpServer[];
	warnings: string[];
}

/** Work out the generated directory for a base and the layers, without writing anything. */
export function planPiDir(paths: HelmPaths, baseDir: string, layers: readonly McpLayer[]): PiDirPlan {
	const read = readMcpFile(baseDir);
	const merged = mergeMcp(read.file, layers);
	const warnings = [...merged.warnings];
	if (read.problem) {
		// Pi reports the broken file itself; an overlay would quietly replace it with less.
		warnings.unshift(`${read.problem}: Helm's MCP changes are not applied`);
		return { baseDir, servers: merged.servers, warnings };
	}
	if (layers.every((l) => isEmptyMcpConfig(l.config))) return { baseDir, servers: merged.servers, warnings };
	const mcpText = `${JSON.stringify(merged.file, null, 2)}\n`;
	const hash = createHash("sha256")
		.update(JSON.stringify({ v: 1, baseDir, mcpText }))
		.digest("hex")
		.slice(0, 16);
	return { baseDir, dir: join(piDirsRoot(paths), hash), mcpText, servers: merged.servers, warnings };
}

/** Create or refresh a planned directory (idempotent). */
export function preparePiDir(plan: PiDirPlan): void {
	const { dir, mcpText, baseDir } = plan;
	if (!dir || mcpText === undefined) return;
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	linkSharedEntries(dir, baseDir, (name) => name === "mcp.json" || name === PI_DIR_MARKER);
	// State Pi writes later goes to the user's directory even when it has no such file yet
	// (a dangling link: Pi creates the target), so a login or trust decision made here is shared.
	for (const name of SHARED_STATE) {
		const link = join(dir, name);
		try {
			lstatSync(link);
		} catch {
			symlinkSync(join(baseDir, name), link);
		}
	}
	const mcpPath = join(dir, "mcp.json");
	let current: string | undefined;
	try {
		current = readFileSync(mcpPath, "utf8");
	} catch {
		current = undefined;
	}
	if (current !== mcpText) writeFileAtomic(mcpPath, mcpText, { mode: 0o600 });
	const marker = `${JSON.stringify({ base: baseDir }, null, 2)}\n`;
	if (!existsSync(join(dir, PI_DIR_MARKER))) writeFileAtomic(join(dir, PI_DIR_MARKER), marker, { mode: 0o600 });
	const now = new Date();
	utimesSync(dir, now, now);
}

/** Files Pi writes at run time that every generated directory shares with its base. */
const SHARED_STATE = ["auth.json", "mcp-auth.json", "trust.json"] as const;

export interface PiEnvInput {
	/** The agent's profile; undefined or `main` for Pi's own directory. */
	profileId?: string;
	/** config.json `pi.mcp`. */
	helm?: PiMcpConfig;
	/** The agent's `pi.mcp` (undefined for Orchestrator). */
	agent?: PiMcpConfig;
	env?: NodeJS.ProcessEnv;
}

function baseDirFor(paths: HelmPaths, input: PiEnvInput): { baseDir: string; profileEnv: Record<string, string> } {
	const env = input.env ?? process.env;
	const profileEnv = profileChildEnv(paths, input.profileId, env);
	return { baseDir: profileEnv[PI_AGENT_DIR_ENV] ?? userPiAgentDir(env), profileEnv };
}

function layersOf(input: PiEnvInput): McpLayer[] {
	return [
		{ source: "helm", config: input.helm },
		{ source: "agent", config: input.agent },
	];
}

/** Plan (without writing) the directory for an agent or Orchestrator; prepares the profile's directory. */
export function planChildPiDir(paths: HelmPaths, input: PiEnvInput): PiDirPlan {
	return planPiDir(paths, baseDirFor(paths, input).baseDir, layersOf(input));
}

/**
 * The environment a Pi child needs for its profile and MCP servers: `PI_CODING_AGENT_DIR` of the
 * generated directory (prepared), else the profile's (as `profileChildEnv`), else nothing.
 * `dir` is the generated directory, for `leasePiDir`.
 */
export function piChildEnv(
	paths: HelmPaths,
	input: PiEnvInput,
): { env: Record<string, string>; dir?: string; warnings: string[] } {
	const { baseDir, profileEnv } = baseDirFor(paths, input);
	const plan = planPiDir(paths, baseDir, layersOf(input));
	if (!plan.dir) return { env: profileEnv, warnings: plan.warnings };
	preparePiDir(plan);
	return { env: { [PI_AGENT_DIR_ENV]: plan.dir }, dir: plan.dir, warnings: plan.warnings };
}

const leases = new Map<string, number>();

/** Mark a generated directory in use until `release` (idempotent) runs. */
export function leasePiDir(dir: string | undefined): () => void {
	if (!dir) return () => {};
	leases.set(dir, (leases.get(dir) ?? 0) + 1);
	let released = false;
	return () => {
		if (released) return;
		released = true;
		const n = (leases.get(dir) ?? 1) - 1;
		if (n > 0) leases.set(dir, n);
		else leases.delete(dir);
	};
}

/**
 * Remove generated directories no child leases, not in `keep`, and untouched for `graceMs`.
 * Returns the removed paths.
 */
export function gcPiDirs(
	paths: HelmPaths,
	options: { keep?: ReadonlySet<string>; graceMs?: number; now?: number } = {},
): string[] {
	const root = piDirsRoot(paths);
	if (!existsSync(root)) return [];
	const grace = options.graceMs ?? PI_DIR_GRACE_MS;
	const now = options.now ?? Date.now();
	const removed: string[] = [];
	for (const name of readdirSync(root)) {
		const dir = join(root, name);
		if (leases.has(dir) || options.keep?.has(dir)) continue;
		try {
			const stat = statSync(dir);
			if (!stat.isDirectory() || now - stat.mtimeMs < grace) continue;
			rmSync(dir, { recursive: true, force: true });
			removed.push(dir);
		} catch {
			// gone meanwhile
		}
	}
	return removed;
}

/** For Orchestrator: the Helm-wide layer over Pi's own directory. */
export function dispatchPiInput(helm: PiMcpConfig | undefined, env?: NodeJS.ProcessEnv): PiEnvInput {
	return { profileId: MAIN_PROFILE_ID, helm, ...(env ? { env } : {}) };
}
