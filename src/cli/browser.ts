/**
 * `helm browser install|uninstall|status`: set up the browser extension's native messaging host
 * (DESIGN.md "Browser extension"). Install writes a wrapper script that starts the host with
 * Node (`<HELM_HOME>/browser/native-host`) and the host manifest `dev.helm.browser.json` into
 * every installed Chromium browser's `NativeMessagingHosts` directory (Chrome's always), builds
 * the extension into `browser/dist`, and prints how to load it unpacked. Nothing else in the
 * browser is touched.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { EXTENSION_ID, NATIVE_HOST_NAME } from "../browser/messages.ts";
import { resolveNodeBinary } from "../client/index.ts";
import { ENV } from "../protocol/env.ts";
import { CliError, type CliIO, cliHome, printJson } from "./io.ts";

export const BROWSER_USAGE = "helm browser install|uninstall|status [--json]";

/** A Chromium browser's user data directory (its `NativeMessagingHosts` goes inside). */
export interface BrowserDir {
	browser: string;
	dir: string;
	/** Chrome's: written even when the directory does not exist yet. */
	always?: boolean;
}

export function browserDirs(home: string, platform = process.platform): BrowserDir[] {
	if (platform === "darwin") {
		const support = join(home, "Library", "Application Support");
		return [
			{ browser: "Google Chrome", dir: join(support, "Google", "Chrome"), always: true },
			{ browser: "Google Chrome Beta", dir: join(support, "Google", "Chrome Beta") },
			{ browser: "Google Chrome Canary", dir: join(support, "Google", "Chrome Canary") },
			{ browser: "Chrome for Testing", dir: join(support, "Google", "Chrome for Testing") },
			{ browser: "Chromium", dir: join(support, "Chromium") },
			{ browser: "Arc", dir: join(support, "Arc", "User Data") },
			{ browser: "Brave", dir: join(support, "BraveSoftware", "Brave-Browser") },
			{ browser: "Microsoft Edge", dir: join(support, "Microsoft Edge") },
			{ browser: "Vivaldi", dir: join(support, "Vivaldi") },
		];
	}
	const config = join(home, ".config");
	return [
		{ browser: "Google Chrome", dir: join(config, "google-chrome"), always: true },
		{ browser: "Google Chrome Beta", dir: join(config, "google-chrome-beta") },
		{ browser: "Chromium", dir: join(config, "chromium") },
		{ browser: "Brave", dir: join(config, "BraveSoftware", "Brave-Browser") },
		{ browser: "Microsoft Edge", dir: join(config, "microsoft-edge") },
		{ browser: "Vivaldi", dir: join(config, "vivaldi") },
	];
}

export function hostManifestPath(dir: string): string {
	return join(dir, "NativeMessagingHosts", `${NATIVE_HOST_NAME}.json`);
}

/** The host manifest Chrome reads (`path` must be absolute; only our extension may connect). */
export function hostManifest(wrapperPath: string): Record<string, unknown> {
	return {
		name: NATIVE_HOST_NAME,
		description: "Helm: connects the Helm browser extension to helmd",
		path: wrapperPath,
		type: "stdio",
		allowed_origins: [`chrome-extension://${EXTENSION_ID}/`],
	};
}

/** The native host's entry (`src/browser/main.ts`, or `dist/browser/main.js` from npm). */
export function hostEntryPath(): string {
	const ext = extname(fileURLToPath(import.meta.url)) || ".ts";
	return fileURLToPath(new URL(`../browser/main${ext}`, import.meta.url));
}

/** The unpacked extension directory in this checkout. */
export function extensionDir(): string {
	return fileURLToPath(new URL("../../browser/dist", import.meta.url));
}

const shellQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * The wrapper Chrome runs. Chrome starts hosts with a minimal environment (no shell profile, a
 * short PATH), so it names Node by absolute path, falling back to `node` on PATH if that one moved.
 */
export function wrapperScript(options: { node: string; entry: string; env: Record<string, string> }): string {
	const exports = Object.entries(options.env).map(([k, v]) => `export ${k}=${shellQuote(v)}\n`);
	return `#!/bin/sh
# Helm browser extension native messaging host (written by \`helm browser install\`).
# A browser started from a Helm session inherits that session's identity: drop it.
unset ${[ENV.role, ENV.token, ENV.threadId, ENV.captainId, ENV.socket].join(" ")}
${exports.join("")}NODE=${shellQuote(options.node)}
[ -x "$NODE" ] || NODE=$(PATH="$PATH:/opt/homebrew/bin:/usr/local/bin" command -v node)
exec "$NODE" ${shellQuote(options.entry)} "$@"
`;
}

interface InstallResult {
	wrapper: string;
	manifests: Array<{ browser: string; path: string }>;
	extensionDir: string;
	extensionBuilt: boolean;
	extensionId: string;
}

async function buildExtensionIfPossible(dir: string): Promise<boolean> {
	const script = fileURLToPath(new URL("../../scripts/browser-build.ts", import.meta.url));
	if (!existsSync(script)) return false;
	try {
		const mod = (await import(script)) as { buildExtension: (out: string) => Promise<string> };
		await mod.buildExtension(dir);
		return true;
	} catch {
		return false;
	}
}

export async function browserInstall(
	io: CliIO,
	options: { platform?: NodeJS.Platform; build?: boolean } = {},
): Promise<InstallResult> {
	const helmHome = cliHome(io);
	const userHome = io.env.HOME || homedir();
	const wrapper = join(helmHome, "browser", "native-host");
	const env: Record<string, string> = {};
	for (const name of [ENV.home, ENV.socket, ENV.node]) {
		const value = io.env[name];
		if (value) env[name] = value;
	}
	if (!env[ENV.home]) env[ENV.home] = helmHome;
	mkdirSync(dirname(wrapper), { recursive: true });
	writeFileSync(wrapper, wrapperScript({ node: resolveNodeBinary({ env: io.env }), entry: hostEntryPath(), env }));
	chmodSync(wrapper, 0o755);

	const manifests: InstallResult["manifests"] = [];
	const json = `${JSON.stringify(hostManifest(wrapper), null, 2)}\n`;
	for (const b of browserDirs(userHome, options.platform)) {
		if (!b.always && !existsSync(b.dir)) continue;
		const path = hostManifestPath(b.dir);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, json);
		manifests.push({ browser: b.browser, path });
	}
	const dir = extensionDir();
	const extensionBuilt = options.build === false ? false : await buildExtensionIfPossible(dir);
	if (!extensionBuilt && !existsSync(join(dir, "manifest.json")) && options.build !== false)
		throw new CliError(
			`could not build the extension into ${dir}: run \`mise run browser:build\` in the Helm checkout`,
		);
	return { wrapper, manifests, extensionDir: dir, extensionBuilt, extensionId: EXTENSION_ID };
}

function ours(path: string): boolean {
	try {
		return (JSON.parse(readFileSync(path, "utf8")) as { name?: string }).name === NATIVE_HOST_NAME;
	} catch {
		return false;
	}
}

export function browserUninstall(io: CliIO, options: { platform?: NodeJS.Platform } = {}): { removed: string[] } {
	const removed: string[] = [];
	for (const b of browserDirs(io.env.HOME || homedir(), options.platform)) {
		const path = hostManifestPath(b.dir);
		if (existsSync(path) && ours(path)) {
			rmSync(path);
			removed.push(path);
		}
	}
	const dir = join(cliHome(io), "browser");
	if (existsSync(dir)) {
		rmSync(dir, { recursive: true, force: true });
		removed.push(dir);
	}
	return { removed };
}

export function browserStatus(
	io: CliIO,
	options: { platform?: NodeJS.Platform } = {},
): {
	manifests: Array<{ browser: string; path: string; wrapper: string; wrapperExists: boolean }>;
	extensionDir: string;
	extensionBuilt: boolean;
} {
	const manifests = [];
	for (const b of browserDirs(io.env.HOME || homedir(), options.platform)) {
		const path = hostManifestPath(b.dir);
		if (!existsSync(path) || !ours(path)) continue;
		const wrapper = String((JSON.parse(readFileSync(path, "utf8")) as { path?: string }).path ?? "");
		manifests.push({ browser: b.browser, path, wrapper, wrapperExists: existsSync(wrapper) });
	}
	const dir = extensionDir();
	return { manifests, extensionDir: dir, extensionBuilt: existsSync(join(dir, "manifest.json")) };
}

export async function browserCommand(
	io: CliIO,
	action: string | undefined,
	options: { json: boolean },
): Promise<number> {
	switch (action) {
		case "install": {
			const r = await browserInstall(io);
			if (options.json) {
				printJson(io, r);
				return 0;
			}
			io.stdout(`Native host: ${r.wrapper}\n`);
			for (const m of r.manifests) io.stdout(`  registered for ${m.browser}: ${m.path}\n`);
			io.stdout(
				[
					"",
					`Extension ${r.extensionBuilt ? "built" : "(not rebuilt)"} in ${r.extensionDir}`,
					"Load it once in Chrome (or Arc, Brave, Edge):",
					"  1. open chrome://extensions",
					"  2. turn on Developer mode (top right)",
					`  3. Load unpacked → ${r.extensionDir}`,
					`  The extension's id must be ${r.extensionId}.`,
					"Then click the Helm toolbar button (pin it from the puzzle menu) to open the side panel.",
					"After `git pull`, run `helm browser install` again and press reload on the extension's card.",
					"",
				].join("\n"),
			);
			return 0;
		}
		case "uninstall": {
			const r = browserUninstall(io);
			if (options.json) printJson(io, r);
			else {
				for (const path of r.removed) io.stdout(`removed ${path}\n`);
				if (r.removed.length === 0) io.stdout("nothing to remove\n");
				io.stdout("Remove the extension itself at chrome://extensions.\n");
			}
			return 0;
		}
		case "status": {
			const r = browserStatus(io);
			if (options.json) {
				printJson(io, r);
				return 0;
			}
			if (r.manifests.length === 0) io.stdout("native host: not installed (helm browser install)\n");
			for (const m of r.manifests)
				io.stdout(`${m.browser}: ${m.path}${m.wrapperExists ? "" : ` (missing wrapper ${m.wrapper})`}\n`);
			io.stdout(`extension: ${r.extensionBuilt ? r.extensionDir : "not built (mise run browser:build)"}\n`);
			return 0;
		}
		default:
			throw new CliError(`usage: ${BROWSER_USAGE}`);
	}
}
