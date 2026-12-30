/**
 * The `helm-iroh` sidecar (`sidecar/`, Rust): its stdio JSON-lines client and its supervisor.
 *
 * helmd starts one sidecar per machine with `--dir ~/.helm/iroh`, restarts it with backoff when it
 * exits, and stops it on shutdown. Requests carry an id; replies come back with it, so fetches run
 * concurrently with `status`. See `sidecar/src/main.rs` for the line protocol.
 */

import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { LineReader } from "../../protocol/jsonrpc.ts";
import type { Logger } from "../log.ts";

/** What `import` returns: a file is one raw blob, a directory a collection of its files. */
export interface ImportResult {
	hash: string;
	format: "raw" | "hashseq";
	size: number;
	files: { path: string; size: number; hash: string }[];
}

export interface FetchParams {
	nodeId: string;
	hash: string;
	format: "raw" | "hashseq";
	/** A file (raw) or a directory (hashseq); its parent is created. */
	dest: string;
	/** Direct address hints (`ip:port`), for peers on this host (tests). */
	addrs?: string[];
}

export interface FetchResult {
	size: number;
	/** Payload bytes that came over the network (0 when everything was here already). */
	fetched: number;
	files: { path: string; size: number; hash: string }[];
}

export interface SidecarStatus {
	nodeId: string;
	addrs: string[];
	allowed: string[];
	version: string;
}

/** The sidecar as the transfer service uses it; tests pass a fake. */
export interface Sidecar {
	/**
	 * Resolves once the sidecar is up (its node id). Rejects at once when it cannot be started, also
	 * between attempts; a later call may succeed, as restarts go on.
	 */
	ready(): Promise<string>;
	/** The node id once known. */
	nodeId(): string | undefined;
	/** `ready`, `starting`, or why it is not running. */
	state(): string;
	import(path: string): Promise<ImportResult>;
	fetch(params: FetchParams): Promise<FetchResult>;
	status(): Promise<SidecarStatus>;
	allow(nodeIds: string[]): Promise<void>;
	stop(): Promise<void>;
}

/** Where `mise run sidecar:build` puts the binary in this checkout (release first). */
export function sidecarBinaryCandidates(root = checkoutRoot()): string[] {
	return [
		join(root, "sidecar", "target", "release", "helm-iroh"),
		join(root, "sidecar", "target", "debug", "helm-iroh"),
	];
}

export function checkoutRoot(): string {
	return fileURLToPath(new URL("../../../", import.meta.url)).replace(/\/$/, "");
}

/** `HELM_IROH_BIN`, else this checkout's release binary, else its debug one; undefined when none is built. */
export function resolveSidecarBinary(env: NodeJS.ProcessEnv = process.env): string | undefined {
	const override = env.HELM_IROH_BIN;
	if (override) return override;
	return sidecarBinaryCandidates().find((p) => existsSync(p));
}

export interface ProcessSidecarOptions {
	binary: string;
	/** `~/.helm/iroh`. */
	dir: string;
	/** No relays and no address lookup (loopback tests). */
	local?: boolean;
	log: Logger;
	/** Restart after an unexpected exit (default true). */
	restart?: boolean;
}

interface Pending {
	resolve: (value: Record<string, unknown>) => void;
	reject: (error: Error) => void;
}

const MAX_BACKOFF_MS = 60_000;
/** How long after its exit to wait for the rest of what it said (a child of its own may hold the pipe). */
const LAST_WORDS_MS = 500;
/** How long a sidecar that stopped reading has to exit by itself, so its own exit code is the one reported. */
const DEAF_GRACE_MS = 1_000;
const STDERR_TAIL = 2_000;

/** The real sidecar: a supervised child process. */
export class ProcessSidecar implements Sidecar {
	private child: ChildProcessWithoutNullStreams | undefined;
	private readonly pending = new Map<number, Pending>();
	private nextId = 1;
	private id: string | undefined;
	private why = "starting";
	/** Why the last attempt could not even be started; unset again by the next attempt. */
	private startError: Error | undefined;
	private stopped = false;
	private backoffMs = 1_000;
	private restartTimer: NodeJS.Timeout | undefined;
	private waiters: { resolve: (id: string) => void; reject: (e: Error) => void }[] = [];
	private allowed: string[] | undefined;
	/** Fetch progress by request id (bytes so far). */
	readonly progress = new Map<number, number>();

	private readonly options: ProcessSidecarOptions;

	constructor(options: ProcessSidecarOptions) {
		this.options = options;
		this.spawn();
	}

	ready(): Promise<string> {
		if (this.id && this.child) return Promise.resolve(this.id);
		if (this.stopped) return Promise.reject(new Error("helm-iroh stopped"));
		if (this.startError) return Promise.reject(this.startError);
		return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
	}

	nodeId(): string | undefined {
		return this.id;
	}

	state(): string {
		return this.why;
	}

	private spawn(): void {
		const args = ["--dir", this.options.dir, ...(this.options.local ? ["--local"] : [])];
		this.why = "starting";
		this.startError = undefined;
		let child: ChildProcessWithoutNullStreams;
		try {
			child = spawn(this.options.binary, args, { stdio: ["pipe", "pipe", "pipe"] });
		} catch (error) {
			// Not a program for this machine (ENOEXEC): thrown, not emitted.
			this.startFailed(error as Error);
			return;
		}
		if (child.pid === undefined) {
			// Never started (ENOENT, EACCES): `error` follows and no `exit`, so it is never `this.child`.
			child.once("error", (error) => this.startFailed(error));
			return;
		}
		this.child = child;
		const lines = new LineReader((line) => this.onLine(line));
		child.stdout.on("data", (chunk: Buffer) => lines.push(chunk));
		let stderr = "";
		child.stderr.on("data", (chunk: Buffer) => {
			stderr = (stderr + chunk.toString("utf8")).slice(-STDERR_TAIL);
			const text = chunk.toString("utf8").trim();
			if (text) this.options.log.debug(`helm-iroh: ${text.slice(0, 500)}`);
		});
		// It runs, so this is not a failed start (a signal that could not be sent); its exit is handled below.
		child.on("error", (error) => this.options.log.warn(`helm-iroh: ${error.message}`));
		// Without a listener a write to a sidecar that is gone (EPIPE) would stop helmd. Its exit, below,
		// fails what waits; one that lives on but no longer reads is ended, or its requests wait forever.
		child.stdin.on("error", (error) => {
			this.options.log.debug(`helm-iroh: cannot write to it: ${error.message}`);
			const timer = setTimeout(() => child.kill("SIGKILL"), DEAF_GRACE_MS);
			timer.unref();
			child.once("exit", () => clearTimeout(timer));
		});
		child.on("exit", (code, signal) => {
			if (this.child !== child) return;
			this.child = undefined;
			this.id = undefined;
			const error = new Error(`helm-iroh exited (${signal ?? `code ${code}`})`);
			const pending = [...this.pending.values()];
			this.pending.clear();
			const waiters = this.options.restart === false && !this.stopped ? this.waiters.splice(0) : [];
			// Its last words may arrive after its exit.
			const fail = () => {
				clearTimeout(timer);
				child.off("close", fail);
				const said = stderr.trim().split("\n").slice(-8).join("\n");
				const reason = said ? new Error(`${error.message}: ${said}`) : error;
				for (const p of [...pending, ...waiters]) p.reject(reason);
			};
			const timer = setTimeout(fail, LAST_WORDS_MS);
			child.once("close", fail);
			if (this.stopped) return;
			if (this.why === "starting" || this.why === "ready") this.why = error.message;
			this.scheduleRestart(error.message);
		});
	}

	/** There is no process, so no exit will come: fail what waits now, and try again later. */
	private startFailed(cause: Error): void {
		if (this.stopped) return;
		const error = new Error(`cannot start helm-iroh: ${cause.message}`);
		this.startError = error;
		this.why = error.message;
		for (const w of this.waiters.splice(0)) w.reject(error);
		this.scheduleRestart(error.message);
	}

	private scheduleRestart(reason: string): void {
		if (this.options.restart === false) return;
		this.options.log.warn(`${reason}; restarting in ${Math.round(this.backoffMs / 1000)}s`);
		this.restartTimer = setTimeout(() => {
			this.restartTimer = undefined;
			if (!this.stopped) this.spawn();
		}, this.backoffMs);
		this.restartTimer.unref();
		this.backoffMs = Math.min(this.backoffMs * 2, MAX_BACKOFF_MS);
	}

	private onLine(line: string): void {
		let msg: Record<string, unknown>;
		try {
			msg = JSON.parse(line) as Record<string, unknown>;
		} catch {
			this.options.log.warn(`helm-iroh: unreadable line ${line.slice(0, 200)}`);
			return;
		}
		if (msg.event === "ready" && typeof msg.nodeId === "string") {
			this.id = msg.nodeId;
			this.why = "ready";
			this.backoffMs = 1_000;
			for (const w of this.waiters.splice(0)) w.resolve(msg.nodeId);
			// A restarted sidecar starts with an empty allowlist: give it the last one again.
			if (this.allowed) void this.allow(this.allowed).catch(() => {});
			return;
		}
		if (msg.event === "error") {
			this.why = `helm-iroh: ${String(msg.error)}`;
			this.options.log.warn(this.why);
			return;
		}
		if (msg.event === "progress") {
			if (typeof msg.id === "number" && typeof msg.bytes === "number") this.progress.set(msg.id, msg.bytes);
			return;
		}
		if (typeof msg.id !== "number") return;
		const pending = this.pending.get(msg.id);
		if (!pending) return;
		this.pending.delete(msg.id);
		this.progress.delete(msg.id);
		if (msg.ok === true) pending.resolve(msg);
		else pending.reject(new Error(typeof msg.error === "string" ? msg.error : "helm-iroh request failed"));
	}

	private async request(op: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
		await this.ready();
		const child = this.child;
		if (!child) throw new Error("helm-iroh is not running");
		const id = this.nextId++;
		return new Promise((resolve, reject) => {
			this.pending.set(id, { resolve, reject });
			child.stdin.write(`${JSON.stringify({ id, op, ...params })}\n`);
		});
	}

	async import(path: string): Promise<ImportResult> {
		// SAFETY: the sidecar's `import` reply has exactly these fields (sidecar/src/main.rs `import`).
		return (await this.request("import", { path })) as unknown as ImportResult;
	}

	async fetch(params: FetchParams): Promise<FetchResult> {
		// SAFETY: the sidecar's `fetch` reply has exactly these fields (sidecar/src/main.rs `fetch`).
		return (await this.request("fetch", { ...params })) as unknown as FetchResult;
	}

	async status(): Promise<SidecarStatus> {
		// SAFETY: the sidecar's `status` reply has exactly these fields (sidecar/src/main.rs `handle`).
		return (await this.request("status")) as unknown as SidecarStatus;
	}

	async allow(nodeIds: string[]): Promise<void> {
		this.allowed = [...nodeIds];
		await this.request("allow", { nodeIds });
	}

	async stop(): Promise<void> {
		this.stopped = true;
		this.why = "stopped";
		if (this.restartTimer) clearTimeout(this.restartTimer);
		for (const w of this.waiters.splice(0)) w.reject(new Error("helm-iroh stopped"));
		const child = this.child;
		if (!child) return;
		await new Promise<void>((resolve) => {
			const timer = setTimeout(() => {
				child.kill("SIGKILL");
				resolve();
			}, 3_000);
			child.once("exit", () => {
				clearTimeout(timer);
				resolve();
			});
			// Closing stdin is the sidecar's signal to shut down cleanly (flushes the blob store).
			child.stdin.end();
		});
		this.child = undefined;
	}
}
