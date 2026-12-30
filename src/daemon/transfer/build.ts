/**
 * Keeping `helm-iroh` built on every machine that runs Helm from a checkout (macOS and Linux alike):
 * helmd runs `mise run sidecar:build` (cargo, with the Rust toolchain mise pins) when the release
 * binary is missing or older than the sidecar's sources, as after an auto-update pull. A failed
 * build is retried after an hour, or when the sources change again.
 */

import { spawn } from "node:child_process";
import { createWriteStream, existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Logger } from "../log.ts";

const RETRY_FAILED_MS = 60 * 60 * 1000;
/** How long the output may stay open after the build exits (a process it left behind can hold it). */
const OUTPUT_GRACE_MS = 2000;

export function releaseBinary(root: string): string {
	return join(root, "sidecar", "target", "release", "helm-iroh");
}

/** The newest modification time of the sidecar's sources (Cargo.toml, Cargo.lock, src/**). */
export function sourcesMtime(root: string): number {
	const dir = join(root, "sidecar");
	let newest = 0;
	const visit = (path: string): void => {
		const s = statSync(path, { throwIfNoEntry: false });
		if (!s) return;
		if (s.isDirectory()) for (const name of readdirSync(path)) visit(join(path, name));
		else newest = Math.max(newest, s.mtimeMs);
	};
	visit(join(dir, "Cargo.toml"));
	visit(join(dir, "Cargo.lock"));
	visit(join(dir, "src"));
	return newest;
}

/** `missing`, `stale` (sources newer than the binary) or `fresh`. */
export function binaryState(root: string): "missing" | "stale" | "fresh" {
	const bin = statSync(releaseBinary(root), { throwIfNoEntry: false });
	if (!bin) return "missing";
	return sourcesMtime(root) > bin.mtimeMs ? "stale" : "fresh";
}

export interface BuilderOptions {
	/** The checkout helmd runs from. */
	root: string;
	/** Where the build's output goes. */
	logPath: string;
	log: Logger;
	now: () => number;
	/** The build command (default `mise run sidecar:build`). */
	command?: string;
}

export class SidecarBuilder {
	private readonly options: BuilderOptions;
	private running: Promise<boolean> | undefined;
	private failedAt = 0;
	private failedSources = 0;
	private lastError: string | undefined;

	constructor(options: BuilderOptions) {
		this.options = options;
	}

	/** Why the sidecar is not there yet, while a build runs or after one failed. */
	status(): string | undefined {
		if (this.running) return "building helm-iroh (mise run sidecar:build)";
		if (this.lastError) return `building helm-iroh failed: ${this.lastError} (${this.options.logPath})`;
		return undefined;
	}

	/**
	 * Build when needed. Resolves true when a new binary was built (the caller restarts the sidecar),
	 * false when nothing changed or the build failed.
	 */
	maintain(): Promise<boolean> {
		if (this.running) return this.running.then(() => false);
		const root = this.options.root;
		if (!existsSync(join(root, "sidecar", "Cargo.toml"))) return Promise.resolve(false);
		const state = binaryState(root);
		if (state === "fresh") return Promise.resolve(false);
		const sources = sourcesMtime(root);
		if (this.failedAt && sources === this.failedSources && this.options.now() - this.failedAt < RETRY_FAILED_MS)
			return Promise.resolve(false);
		this.options.log.info(`helm-iroh is ${state}; building it (${this.options.logPath})`);
		this.running = this.run().then(
			(ok) => {
				this.running = undefined;
				if (ok) {
					this.failedAt = 0;
					this.lastError = undefined;
					this.options.log.info("helm-iroh built");
				} else {
					this.failedAt = this.options.now();
					this.failedSources = sources;
					this.options.log.warn(`building helm-iroh failed: ${this.lastError} (${this.options.logPath})`);
				}
				return ok;
			},
			() => {
				this.running = undefined;
				return false;
			},
		);
		return this.running;
	}

	private run(): Promise<boolean> {
		const command = this.options.command ?? "mise run sidecar:build";
		return new Promise((resolve) => {
			const out = createWriteStream(this.options.logPath, { flags: "a" });
			// Without a listener, a log that can't be opened or written would end helmd.
			out.on("error", (error) => this.options.log.warn(`can't write helm-iroh's build log: ${error.message}`));
			out.write(`\n=== ${new Date(this.options.now()).toISOString()} ${command}\n`);
			const child = spawn("sh", ["-c", command], { cwd: this.options.root, stdio: ["ignore", "pipe", "pipe"] });
			let tail = "";
			let done = false;
			let grace: NodeJS.Timeout | undefined;
			const keep = (chunk: Buffer) => {
				if (done) return;
				out.write(chunk);
				tail = (tail + chunk.toString("utf8")).slice(-400);
			};
			const finish = (ok: boolean, reason: string) => {
				if (done) return;
				done = true;
				clearTimeout(grace);
				out.end();
				if (!ok) this.lastError = reason;
				resolve(ok);
			};
			const ended = (code: number | null, signal: NodeJS.Signals | null) =>
				finish(code === 0, tail.trim().split("\n").pop() || `exit ${code ?? signal}`);
			child.stdout.on("data", keep);
			child.stderr.on("data", keep);
			child.on("error", (error) => finish(false, error.message));
			// `close`, not `exit`: the output, with the reason in it, can arrive after the process exits.
			child.on("close", ended);
			child.on("exit", (code, signal) => {
				grace = setTimeout(() => ended(code, signal), OUTPUT_GRACE_MS);
			});
		});
	}
}
