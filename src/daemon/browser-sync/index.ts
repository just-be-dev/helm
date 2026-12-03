/**
 * helmd plugin: keeps the browser extension current with the checkout helmd runs from (DESIGN.md
 * "Browser extension", "Updates"), so nobody runs `helm browser install` or reloads Chrome by hand.
 *
 * - At start, the native host's files (wrapper and host manifests) are written again when this Helm
 *   would write them differently (`syncHostFiles`); only when `helm browser install` ran in this
 *   Helm home before.
 * - While it runs, it hashes the extension's inputs every `pollMs` (`distStaleness`): when they no
 *   longer match `browser/dist/build.json` and have stayed the same for one more poll (an edit or a
 *   checkout has settled), it rebuilds dist (`scripts/browser-build.ts`, which swaps the new build in
 *   whole). The extension sees the new build id on disk and reloads itself (`browser/src/update.ts`).
 *
 * Only for a checkout whose dist was built once (the extension is in use) and while `dev.liveReload`
 * is on; never for an npm install (no sources).
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { distStaleness } from "../../browser/build-id.ts";
import { syncHostFiles } from "../../browser/host-files.ts";
import type { DaemonContext, DaemonPlugin } from "../context.ts";
import { defaultCheckoutRoot } from "../live-reload/index.ts";

/** Builds `distDir` from `root`; resolves false on failure (with the output's tail). */
export type ExtensionBuilder = (root: string, distDir: string) => Promise<{ ok: boolean; tail: string }>;

export interface BrowserSyncOptions {
	/** The checkout. Default: the one helmd runs from; null turns the plugin off (tests). */
	root?: string | null;
	/** Default `<root>/browser/dist`. */
	distDir?: string;
	/** Default 3 s. */
	pollMs?: number;
	build?: ExtensionBuilder;
	/** Where browsers keep their native host manifests. Default: the user's home. */
	userHome?: string;
	platform?: NodeJS.Platform;
}

/** `node scripts/browser-build.ts --out <dist>` in the checkout (helmd runs on Node). */
const buildWithNode: ExtensionBuilder = (root, distDir) =>
	new Promise((resolve) => {
		const child = spawn(process.execPath, [join(root, "scripts", "browser-build.ts"), "--out", distDir], {
			cwd: root,
			stdio: ["ignore", "pipe", "pipe"],
		});
		let out = "";
		const keep = (chunk: Buffer) => {
			out = (out + chunk.toString("utf8")).slice(-1500);
		};
		child.stdout.on("data", keep);
		child.stderr.on("data", keep);
		child.on("error", (error) => resolve({ ok: false, tail: error.message }));
		child.on("close", (code) => resolve({ ok: code === 0, tail: out.trim() }));
	});

export class BrowserSync {
	private readonly ctx: DaemonContext;
	private readonly root: string;
	private readonly distDir: string;
	private readonly options: BrowserSyncOptions;
	private timer: ReturnType<typeof setInterval> | undefined;
	/** The id a build would get, as of the last poll (a rebuild waits until it holds for two polls). */
	private seen: string | undefined;
	/** The id whose build failed: not tried again until the sources change. */
	private failed: string | undefined;
	private building: Promise<void> | undefined;

	constructor(ctx: DaemonContext, root: string, options: BrowserSyncOptions) {
		this.ctx = ctx;
		this.root = root;
		this.distDir = options.distDir ?? join(root, "browser", "dist");
		this.options = options;
	}

	start(): void {
		this.syncHost();
		this.timer = setInterval(() => void this.poll(), this.options.pollMs ?? 3000);
		this.timer.unref?.();
		void this.poll();
	}

	stop(): void {
		clearInterval(this.timer);
		this.timer = undefined;
	}

	syncHost(): void {
		try {
			const result = syncHostFiles({
				helmHome: this.ctx.paths.home,
				userHome: this.options.userHome ?? homedir(),
				platform: this.options.platform,
			});
			if (result?.written.length)
				this.ctx.log.info(`browser: updated the native host files: ${result.written.join(", ")}`);
		} catch (error) {
			this.ctx.log.warn(`browser: could not update the native host files: ${(error as Error).message}`);
		}
	}

	/** One check; resolves when a build it started has finished. */
	async poll(): Promise<void> {
		if (this.building) return this.building;
		if (!this.ctx.config().dev.liveReload) return;
		// Only a dist that was built once: a checkout nobody loads the extension from is left alone.
		if (!existsSync(join(this.distDir, "manifest.json"))) return;
		const s = distStaleness(this.root, this.distDir);
		if (!s.stale) {
			this.seen = undefined;
			return;
		}
		const expected = s.expected ?? "unknown";
		const settled = this.seen === expected;
		this.seen = expected;
		if (!settled || this.failed === expected) return;
		this.building = this.rebuild(s.reason, s.current, expected).finally(() => {
			this.building = undefined;
		});
		return this.building;
	}

	private async rebuild(reason: string, from: string | undefined, expected: string): Promise<void> {
		this.ctx.log.info(`browser: rebuilding the extension (${reason}; ${from ?? "none"} → ${expected})`);
		const result = await (this.options.build ?? buildWithNode)(this.root, this.distDir);
		if (result.ok) {
			this.failed = undefined;
			this.seen = undefined;
			this.ctx.log.info(`browser: extension rebuilt in ${this.distDir}; it reloads itself in Chrome`);
		} else {
			this.failed = expected;
			this.ctx.log.error(`browser: the extension did not build; Chrome keeps the last build: ${result.tail}`);
		}
	}
}

export function browserSyncPlugin(options: BrowserSyncOptions = {}): DaemonPlugin {
	return (ctx) => {
		const root = options.root === undefined ? defaultCheckoutRoot() : (options.root ?? undefined);
		if (!root) return undefined;
		const sync = new BrowserSync(ctx, root, options);
		const off = ctx.onEvent((event) => {
			if (event.type !== "daemon.started") return;
			off();
			sync.start();
		});
		return () => {
			off();
			sync.stop();
		};
	};
}

export const defaultBrowserSyncPlugin: DaemonPlugin = browserSyncPlugin();
