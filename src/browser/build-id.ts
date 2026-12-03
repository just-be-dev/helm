/**
 * The browser extension's build id (DESIGN.md "Browser extension", "Updates"): a hash of
 * everything a build of `browser/dist` is made from. `scripts/browser-build.ts` computes it, bakes it
 * into the bundles (`HELM_BUILD_ID`) and writes it to `dist/build.json` with the list of inputs;
 * helmd (`src/daemon/browser-sync/`) recomputes it from the same inputs to see whether dist is stale,
 * and the extension compares its baked-in id with the one in `build.json` on disk to see whether
 * Chrome runs an old copy.
 *
 * Node built-ins only: helmd imports it.
 */

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

/** The file in dist that names the build (served to the extension as `build.json`). */
export const BUILD_INFO_FILE = "build.json";

export interface BuildInfo {
	/** Short hash of the inputs; the same sources give the same id. */
	buildId: string;
	/** `browser/manifest.json`'s `version`. */
	version: string;
	builtAt: string;
	/**
	 * The files the bundles were made from (esbuild's inputs, relative to the checkout root, `/`
	 * separators). The static files, the manifest and the build scripts are added at hash time.
	 */
	inputs: string[];
}

/** Inputs every build has besides the bundled modules. */
const FIXED_INPUTS = ["browser/manifest.json", "scripts/browser-build.ts", "scripts/browser-icons.ts"];

function listFiles(root: string, dir: string): string[] {
	const abs = join(root, dir);
	if (!existsSync(abs)) return [];
	const out: string[] = [];
	for (const entry of readdirSync(abs, { withFileTypes: true })) {
		const rel = `${dir}/${entry.name}`;
		if (entry.isDirectory()) out.push(...listFiles(root, rel));
		else out.push(rel);
	}
	return out;
}

/** The full input set: the bundled modules, the static files as they are now, and the fixed ones. */
export function buildInputs(root: string, bundled: readonly string[]): string[] {
	const all = new Set<string>([...bundled, ...FIXED_INPUTS, ...listFiles(root, "browser/static")]);
	return [...all].map((p) => p.replaceAll("\\", "/")).sort();
}

/**
 * Hash the inputs (path and content of each; a missing file hashes as missing). `salt` lets a test
 * force a new id from the same sources.
 */
export function hashInputs(root: string, inputs: readonly string[], salt = ""): string {
	const h = createHash("sha256");
	h.update(`helm-browser-build\0${salt}\0`);
	for (const path of inputs) {
		h.update(`${path}\0`);
		const abs = join(root, path);
		h.update(existsSync(abs) ? readFileSync(abs) : "\0missing\0");
		h.update("\0");
	}
	return h.digest("hex").slice(0, 12);
}

/** `dist/build.json`, or undefined when missing or unreadable. */
export function readBuildInfo(distDir: string): BuildInfo | undefined {
	try {
		const info = JSON.parse(readFileSync(join(distDir, BUILD_INFO_FILE), "utf8")) as Partial<BuildInfo>;
		if (typeof info.buildId !== "string" || !Array.isArray(info.inputs)) return undefined;
		return {
			buildId: info.buildId,
			version: String(info.version ?? ""),
			builtAt: String(info.builtAt ?? ""),
			inputs: info.inputs.map(String),
		};
	} catch {
		return undefined;
	}
}

export type Staleness =
	| { stale: false; buildId: string }
	/** `expected`: the id a build would get now (undefined when dist has no build info at all). */
	| { stale: true; reason: string; current?: string; expected?: string };

/**
 * Whether `distDir` was built from the sources as they are now. Bundled inputs are taken from the
 * last build's list: a new module only enters the bundle through an import in a listed one, whose
 * content then changed.
 */
export function distStaleness(root: string, distDir: string): Staleness {
	const info = readBuildInfo(distDir);
	if (!info) return { stale: true, reason: `no ${BUILD_INFO_FILE} in ${relative(root, distDir) || distDir}` };
	const bundled = info.inputs.filter((p) => !p.startsWith("browser/static/") && !FIXED_INPUTS.includes(p));
	const expected = hashInputs(root, buildInputs(root, bundled));
	if (expected === info.buildId) return { stale: false, buildId: info.buildId };
	return { stale: true, reason: "sources changed", current: info.buildId, expected };
}
