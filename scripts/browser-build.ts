/**
 * Build the browser extension (`browser/`) into `browser/dist/`, the directory to load unpacked:
 * the manifest, the static side panel files, icons, and one bundle per entry (esbuild).
 *
 *   node scripts/browser-build.ts [--out dir]   (mise run browser:build)
 */

import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { writeIcons } from "./browser-icons.ts";

export const BROWSER_DIR = fileURLToPath(new URL("../browser/", import.meta.url));
export const DEFAULT_OUT = join(BROWSER_DIR, "dist");

const ENTRIES = {
	background: "src/background.ts",
	sidepanel: "src/sidepanel.ts",
	picker: "src/picker.ts",
	"console-hook": "src/console-hook.ts",
} as const;

export async function buildExtension(outDir = DEFAULT_OUT): Promise<string> {
	const esbuild = await import("esbuild");
	rmSync(outDir, { recursive: true, force: true });
	mkdirSync(outDir, { recursive: true });
	await esbuild.build({
		entryPoints: Object.fromEntries(Object.entries(ENTRIES).map(([name, path]) => [name, join(BROWSER_DIR, path)])),
		outdir: outDir,
		bundle: true,
		// Page scripts run as classic scripts (chrome.scripting, content_scripts): IIFE everywhere.
		format: "iife",
		target: "chrome116",
		platform: "browser",
		legalComments: "none",
		logLevel: "warning",
	});
	cpSync(join(BROWSER_DIR, "manifest.json"), join(outDir, "manifest.json"));
	cpSync(join(BROWSER_DIR, "static"), outDir, { recursive: true });
	writeIcons(outDir);
	return outDir;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const i = process.argv.indexOf("--out");
	const out = i > 0 && process.argv[i + 1] ? resolve(process.argv[i + 1]!) : DEFAULT_OUT;
	if (!existsSync(dirname(out))) mkdirSync(dirname(out), { recursive: true });
	console.log(`built ${await buildExtension(out)}`);
}
