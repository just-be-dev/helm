/**
 * `helm browser install|uninstall|status`: set up the browser extension's native messaging host
 * (DESIGN.md "Browser extension"). Install writes a wrapper script that starts the host with
 * Node (`<HELM_HOME>/browser/native-host`) and the host manifest `dev.helm.browser.json` into
 * every installed Chromium browser's `NativeMessagingHosts` directory (Chrome's always), builds
 * the extension into `browser/dist`, and prints how to load it unpacked. Nothing else in the
 * browser is touched.
 */

import { existsSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { browserDirs, extensionDir, hostManifestPath, wrapperPath, writeHostFiles } from "../browser/host-files.ts";
import { EXTENSION_ID, NATIVE_HOST_NAME } from "../browser/messages.ts";

export {
	type BrowserDir,
	browserDirs,
	extensionDir,
	hostEntryPath,
	hostManifest,
	hostManifestPath,
	wrapperScript,
} from "../browser/host-files.ts";

import { resolveNodeBinary } from "../client/index.ts";
import { ENV } from "../protocol/env.ts";
import { CliError, type CliIO, cliHome, printJson } from "./io.ts";

export const BROWSER_USAGE = "helm browser install|uninstall|status [--json]";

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
	const wrapper = wrapperPath(helmHome);
	const env: Record<string, string> = {};
	for (const name of [ENV.home, ENV.socket, ENV.node]) {
		const value = io.env[name];
		if (value) env[name] = value;
	}
	if (!env[ENV.home]) env[ENV.home] = helmHome;
	const { manifests } = writeHostFiles({
		helmHome,
		userHome,
		node: resolveNodeBinary({ env: io.env }),
		env,
		platform: options.platform,
	});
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
