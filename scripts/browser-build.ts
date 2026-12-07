/**
 * Build the browser extension (`browser/`) into `browser/dist/`, the directory to load unpacked:
 * the manifest, the static side panel files, icons, and one bundle per entry (esbuild).
 *
 * Every build has a build id (`src/browser/build-id.ts`): a hash of its inputs, baked into the
 * bundles as `HELM_BUILD_ID` and written to `dist/build.json` with the input list, and shown in
 * chrome://extensions as the manifest's `version_name`. The extension reloads itself when the id on
 * disk differs from its own (DESIGN.md "Browser extension", "Updates").
 *
 *   node scripts/browser-build.ts [--out dir]   (mise run browser:build)
 */

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { BUILD_INFO_FILE, type BuildInfo, buildInputs, hashInputs } from "../src/browser/build-id.ts";
import { writeIcons } from "./browser-icons.ts";

export const BROWSER_DIR = fileURLToPath(new URL("../browser/", import.meta.url));
export const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));
export const DEFAULT_OUT = join(BROWSER_DIR, "dist");

const ENTRIES = {
	background: "src/background.ts",
	sidepanel: "src/sidepanel.ts",
	picker: "src/picker.ts",
	selection: "src/selection-page.ts",
	"console-hook": "src/console-hook.ts",
} as const;

/** Replaced in the bundles by the build id once the inputs are known. */
const PLACEHOLDER = "__HELM_BUILD_ID_PLACEHOLDER__";

export interface BuildOptions {
	/** Mixed into the build id (tests: a new id from the same sources). */
	salt?: string;
}

export async function buildExtension(outDir = DEFAULT_OUT, options: BuildOptions = {}): Promise<string> {
	const esbuild = await import("esbuild");
	const result = await esbuild.build({
		entryPoints: Object.fromEntries(Object.entries(ENTRIES).map(([name, path]) => [name, join(BROWSER_DIR, path)])),
		outdir: outDir,
		absWorkingDir: REPO_ROOT,
		bundle: true,
		write: false,
		metafile: true,
		// Page scripts run as classic scripts (chrome.scripting, content_scripts): IIFE everywhere.
		format: "iife",
		target: "chrome116",
		platform: "browser",
		legalComments: "none",
		logLevel: "warning",
		define: { HELM_BUILD_ID: JSON.stringify(PLACEHOLDER) },
	});
	const inputs = buildInputs(REPO_ROOT, Object.keys(result.metafile.inputs));
	const buildId = hashInputs(REPO_ROOT, inputs, options.salt);

	// Write next to the target, then swap: Chrome may read the loaded directory at any moment, so it
	// never sees a half-written build (build.json, which the extension checks, appears last).
	const staging = `${outDir}.next-${process.pid}`;
	rmSync(staging, { recursive: true, force: true });
	mkdirSync(staging, { recursive: true });
	for (const file of result.outputFiles) {
		const target = join(staging, relative(outDir, file.path));
		mkdirSync(dirname(target), { recursive: true });
		writeFileSync(target, file.text.replaceAll(PLACEHOLDER, buildId));
	}
	buildStatic(staging, inputs, buildId);
	const old = `${outDir}.old-${process.pid}`;
	rmSync(old, { recursive: true, force: true });
	if (existsSync(outDir)) renameSync(outDir, old);
	renameSync(staging, outDir);
	rmSync(old, { recursive: true, force: true });
	return outDir;
}

function buildStatic(outDir: string, inputs: string[], buildId: string): void {
	const staticDir = join(BROWSER_DIR, "static");
	for (const rel of inputs.filter((p) => p.startsWith("browser/static/"))) {
		const target = join(outDir, rel.slice("browser/static/".length));
		mkdirSync(dirname(target), { recursive: true });
		writeFileSync(target, readFileSync(join(staticDir, rel.slice("browser/static/".length))));
	}
	const manifest = JSON.parse(readFileSync(join(BROWSER_DIR, "manifest.json"), "utf8")) as Record<string, unknown>;
	const version = String(manifest.version ?? "0.0.0");
	manifest.version_name = `${version} (${buildId})`;
	writeFileSync(join(outDir, "manifest.json"), `${JSON.stringify(manifest, null, "\t")}\n`);
	writeIcons(outDir);
	const info: BuildInfo = { buildId, version, builtAt: new Date().toISOString(), inputs };
	writeFileSync(join(outDir, BUILD_INFO_FILE), `${JSON.stringify(info, null, "\t")}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const i = process.argv.indexOf("--out");
	const out = i > 0 && process.argv[i + 1] ? resolve(process.argv[i + 1]!) : DEFAULT_OUT;
	if (!existsSync(dirname(out))) mkdirSync(dirname(out), { recursive: true });
	console.log(`built ${await buildExtension(out)}`);
}
