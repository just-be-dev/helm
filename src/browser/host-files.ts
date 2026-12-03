/**
 * The files that connect Chrome to the native host (DESIGN.md "Browser extension"): the wrapper
 * script Chrome runs (`<HELM_HOME>/browser/native-host`) and the host manifest
 * `dev.helm.browser.json` in each Chromium browser's `NativeMessagingHosts` directory.
 * `helm browser install` writes them; helmd (`src/daemon/browser-sync/`) keeps them current when a
 * new Helm changes what they would say. Node built-ins only.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ENV } from "../protocol/env.ts";
import { EXTENSION_ID, NATIVE_HOST_NAME } from "./messages.ts";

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
	return fileURLToPath(new URL(`./main${ext}`, import.meta.url));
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

/** The wrapper's place in a Helm home. */
export function wrapperPath(helmHome: string): string {
	return join(helmHome, "browser", "native-host");
}

const unquote = (s: string) => s.replace(/^'(.*)'$/su, "$1").replaceAll(`'\\''`, "'");

/** The Node binary and environment an existing wrapper names (to write it again the same way). */
export function readWrapper(script: string): { node: string; env: Record<string, string> } | undefined {
	const node = /^NODE=(.*)$/mu.exec(script)?.[1];
	if (!node) return undefined;
	const env: Record<string, string> = {};
	for (const m of script.matchAll(/^export ([A-Z_][A-Z0-9_]*)=(.*)$/gmu)) env[m[1]!] = unquote(m[2]!);
	return { node: unquote(node), env };
}

export interface HostFilesResult {
	wrapper: string;
	manifests: Array<{ browser: string; path: string }>;
	/** The files whose content changed (written). */
	written: string[];
}

function writeIfChanged(path: string, content: string, written: string[], mode?: number): void {
	let current: string | undefined;
	try {
		current = readFileSync(path, "utf8");
	} catch {
		current = undefined;
	}
	if (current === content) return;
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content);
	if (mode !== undefined) chmodSync(path, mode);
	written.push(path);
}

/**
 * Write the wrapper and the host manifests (Chrome's always, other browsers' when installed), each
 * only when its content differs from what is there.
 */
export function writeHostFiles(options: {
	helmHome: string;
	userHome: string;
	node: string;
	env: Record<string, string>;
	platform?: NodeJS.Platform;
}): HostFilesResult {
	const wrapper = wrapperPath(options.helmHome);
	const written: string[] = [];
	writeIfChanged(
		wrapper,
		wrapperScript({ node: options.node, entry: hostEntryPath(), env: options.env }),
		written,
		0o755,
	);
	const json = `${JSON.stringify(hostManifest(wrapper), null, 2)}\n`;
	const manifests: HostFilesResult["manifests"] = [];
	for (const b of browserDirs(options.userHome, options.platform)) {
		if (!b.always && !existsSync(b.dir)) continue;
		const path = hostManifestPath(b.dir);
		writeIfChanged(path, json, written);
		manifests.push({ browser: b.browser, path });
	}
	return { wrapper, manifests, written };
}

/**
 * Bring the host files of an earlier `helm browser install` up to date with this Helm (helmd, at
 * start): the same Node and environment, this Helm's host entry and manifest. Nothing when the host
 * was never installed in this Helm home.
 */
export function syncHostFiles(options: {
	helmHome: string;
	userHome: string;
	platform?: NodeJS.Platform;
}): HostFilesResult | undefined {
	const wrapper = wrapperPath(options.helmHome);
	let parsed: ReturnType<typeof readWrapper>;
	try {
		parsed = readWrapper(readFileSync(wrapper, "utf8"));
	} catch {
		return undefined;
	}
	if (!parsed) return undefined;
	return writeHostFiles({ ...options, node: parsed.node, env: parsed.env });
}
