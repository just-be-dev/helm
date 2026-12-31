/**
 * Machine-to-machine transfer (docs/DESIGN.md "Machine-to-machine transfer"): offers travel through
 * the state repo, the bytes peer to peer through the `helm-iroh` sidecar.
 *
 * - Send: the sidecar imports the path (a file: one blob; a directory: a collection), and the offer
 *   goes to the receiver's box `transfers/<machineId>` on the state remote (`mail/refs.ts`: plumbing
 *   only, compare-and-swap pushes). Offline, it waits in the ledger and goes out on a later poll.
 * - Receive: a poll finds new offers in this machine's box and publishes `transfer.changed`.
 *   Accepting writes `accepted` with this sidecar's node id into the offer (so the sender serves it
 *   before the machine record syncs), fetches, installs, then writes `received` or `failed`.
 * - The sender watches the boxes it sent to: it serves the node ids of accepted offers, and removes
 *   an offer once it ended (`received`, `rejected`) or expired.
 * - The sidecar serves only node ids from the other machines' records (`machines/<id>.json`) and
 *   from offers this machine has open.
 *
 * Landing places: a voice in `~/.helm/voices/<name>/` (refused when it exists, unless replacing),
 * anything else in `~/.helm/inbox/<from>/<id>/<name>`.
 *
 * Remote Drive files (`transfer.fetch`): a file of an agent another machine holds is asked of the
 * holder through the mail channel (`askDrive`); the holder imports it (`serveDrive`, only files inside
 * that Drive) and serves the asking node; the file lands in `~/.helm/cache/remote/<hash>/<name>`.
 */

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { ErrorCode, HelmError } from "../../protocol/errors.ts";
import type { Machine } from "../../protocol/machine.ts";
import { Machine as MachineSchema } from "../../protocol/machine.ts";
import { decodeJson } from "../../protocol/schema.ts";
import {
	describeOffer,
	type TransferDirection,
	type TransferEntry,
	type TransferKind,
	TransferOffer,
	type TransferStatus,
} from "../../protocol/transfer.ts";
import type { StateContext } from "../../state/git.ts";
import { writeMachineRecord } from "../../state/layout.ts";
import { readJson, writeJsonAtomic } from "../../store/fs.ts";
import { readMachine } from "../../store/machine.ts";
import type { Clock, ClockTimer } from "../clock.ts";
import type { Logger } from "../log.ts";
import { type Box, changeBox, fetchBox, readBox, remoteRef, remoteTips, validBoxName } from "../mail/refs.ts";
import type { DriveServed } from "./gate.ts";
import type { Sidecar } from "./sidecar.ts";

export const DEFAULT_TRANSFER_POLL_MS = 10_000;
/** How long an offer waits for the receiver. */
export const OFFER_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Delays between fetch attempts after an accept (the sender learns whom to serve on its next poll). */
const FETCH_RETRY_MS = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000];

/** How long the holder serves a node that asked for a Drive file. */
const SERVE_ASKER_MS = 60 * 60_000;
/** How long a cached Drive file counts as current without asking again (artifact versions: always). */
const DRIVE_FRESH_MS = 30_000;
/** Delays between fetch attempts of a Drive file. */
const DRIVE_RETRY_MS = [500, 2_000];
/** Artifact files that never change: a version (`artifacts/<id>/v<n>.<ext>`), an image copy (`…/images/<hash>.<ext>`). */
const IMMUTABLE_DRIVE_PATH = /^artifacts\/[^/]+\/(?:v\d+|images\/[0-9a-f]{16})\.[a-z0-9]+$/;
/** Content hashes as the sidecar gives them (hex): safe as a directory name. */
const HASH = /^[0-9a-f]{16,128}$/;

/**
 * A Drive-relative path as `transfer.fetch` takes it, normalised (`/` separators), or a HelmError:
 * no absolute, home or Windows paths, no `.`/`..` or empty segments, no control characters.
 */
export function driveRelative(path: unknown): string {
	if (typeof path !== "string" || path === "") throw new HelmError(ErrorCode.InvalidParams, "path is required");
	if (path.length > 1024) throw new HelmError(ErrorCode.InvalidParams, "path is too long");
	for (let i = 0; i < path.length; i++) {
		const c = path.charCodeAt(i);
		if (c < 0x20 || c === 0x7f) throw new HelmError(ErrorCode.InvalidParams, "path has control characters");
	}
	if (isAbsolute(path) || path.startsWith("~") || path.includes("\\"))
		throw new HelmError(ErrorCode.InvalidParams, `path must be relative to the Drive: ${path}`);
	const parts = path.split("/");
	if (parts.some((p) => p === "" || p === "." || p === ".."))
		throw new HelmError(ErrorCode.InvalidParams, `path must stay inside the Drive: ${path}`);
	return parts.join("/");
}

function inside(path: string, root: string): boolean {
	const rel = relative(root, path);
	return rel !== "" && !rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel);
}

/** The holder's answer to a Drive file request, as the mail channel brings it. */
export interface DriveReply {
	from: string;
	served?: DriveServed;
	error?: string;
	code?: number;
}

interface DriveCacheEntry {
	hash: string;
	path: string;
	from: string;
	at: number;
}

/** Names that may become a directory or file name here (a voice's name, a sent file's name). */
const SAFE_NAME = /^[A-Za-z0-9_][A-Za-z0-9 ._+()-]*$/;

export function safeName(name: string): boolean {
	return SAFE_NAME.test(name) && !name.includes("..") && name.length <= 200;
}

interface LedgerEntry {
	direction: TransferDirection;
	offer: TransferOffer;
	/** Out: not on the remote yet (sent offline). */
	queued?: boolean;
}

interface Ledger {
	version: 1;
	transfers: Record<string, LedgerEntry>;
}

export interface TransferServiceOptions {
	state: StateContext;
	/** `~/.helm/machine.json`. */
	machinePath: string;
	/** The ledger (`run/transfers.json`). */
	ledgerPath: string;
	/**
	 * Starts the sidecar; undefined when no sidecar binary is built here. Called once, when this
	 * machine shares a state remote (or a send or accept needs it), so a single-machine helmd never
	 * runs it.
	 */
	sidecar: (() => Sidecar | undefined) | undefined;
	/**
	 * Keeps the sidecar binary built (`build.ts`); resolves true when it built a new one, which the
	 * service then starts once no fetch runs. Called at most once per poll, never awaited by it.
	 */
	maintain?: () => Promise<boolean>;
	/** Why the binary is not there yet (a build running or failed). */
	buildStatus?: () => string | undefined;
	/** Why there is no sidecar (shown by `transfer.list`). */
	sidecarMissing?: string;
	/** Whether the state remote is set up (the lease plugin's `shared` mode). */
	shared: () => boolean;
	clock: Clock;
	log: Logger;
	publish: (event: {
		type: "transfer.changed";
		direction: TransferDirection;
		offer: TransferOffer;
		text: string;
	}) => void;
	pollMs?: number;
	/** Put the sidecar's direct addresses in offers (peers on the same host: tests). */
	addrHints?: boolean;
	/** An agent's Drive directory on this machine. */
	drivePath?: (agentId: string) => string;
	/** The machine holding an agent's lease when that is another one (its Drive lives there). */
	holderOf?: (agentId: string) => string | undefined;
	/** Ask the holder for a Drive file (the mail channel); undefined without the mail plugin. */
	askDrive?: () =>
		| ((agentId: string, holder: string, path: string, node: string | undefined) => Promise<DriveReply>)
		| undefined;
}

const OPEN: readonly TransferStatus[] = ["offered", "accepted", "failed"];

export class TransferService {
	private readonly options: TransferServiceOptions;
	private readonly me: string;
	private readonly home: string;
	private ledger: Ledger;
	private readonly seen = new Map<string, string>();
	private timer: ClockTimer | undefined;
	private stopped = false;
	private ticking = false;
	private again = false;
	private chain: Promise<void> = Promise.resolve();
	private allowed = "";
	private sidecar: Sidecar | undefined;
	private maintaining = false;
	private restartWanted = false;
	/** Accepts whose fetch is running, by offer id. */
	private readonly running = new Map<string, Promise<void>>();
	/** Nodes that asked for a Drive file here, served until the time given. */
	private readonly askers = new Map<string, number>();
	/** Drive files fetched here, by `<agent>/<path>` (a cache index; the files are content-addressed). */
	private readonly driveCache = new Map<string, DriveCacheEntry>();
	/** Drive fetches running, by `<agent>/<path>`: a second view waits on the first. */
	private readonly driveFetches = new Map<string, Promise<{ path: string; hash: string; from: string }>>();

	constructor(options: TransferServiceOptions) {
		this.options = options;
		this.me = options.state.machine.id;
		this.home = options.state.home;
		this.ledger = this.load();
		this.loadDriveCache();
	}

	start(): void {
		if (this.timer || this.stopped) return;
		this.timer = this.options.clock.setInterval(
			() => void this.tick(),
			this.options.pollMs ?? DEFAULT_TRANSFER_POLL_MS,
		);
	}

	/** The sidecar, started on first use. */
	private ensureSidecar(): Sidecar | undefined {
		if (this.sidecar || this.stopped || !this.options.sidecar) return this.sidecar;
		const sidecar = this.options.sidecar();
		if (!sidecar) return undefined;
		this.sidecar = sidecar;
		sidecar.ready().then(
			(nodeId) => {
				this.publishNodeId(nodeId);
				this.poke();
			},
			(error: Error) => this.options.log.warn(`helm-iroh did not start: ${error.message}`),
		);
		return sidecar;
	}

	poke(): void {
		if (!this.stopped) void this.tick();
	}

	async stop(): Promise<void> {
		this.stopped = true;
		this.timer?.clear();
		this.timer = undefined;
		await Promise.allSettled([this.chain, ...this.running.values()]);
		await this.sidecar?.stop();
	}

	sidecarState(): string {
		if (this.sidecar) return this.sidecar.state();
		const building = this.options.buildStatus?.();
		if (building) return building;
		if (!this.options.sidecar) return this.options.sidecarMissing ?? "not built";
		return this.options.shared() ? (this.options.sidecarMissing ?? "not built") : "not started (no state remote yet)";
	}

	/** Write this sidecar's node id into `machine.json` and the state repo's machine record (synced by `helm state sync`). */
	private publishNodeId(nodeId: string): void {
		const machine = readMachine(this.options.machinePath);
		if (!machine || machine.irohNodeId === nodeId) return;
		const updated: Machine = { ...machine, irohNodeId: nodeId };
		writeJsonAtomic(this.options.machinePath, updated);
		if (existsSync(join(this.home, ".git"))) writeMachineRecord(this.home, updated);
		this.options.log.info(`helm-iroh node ${nodeId}`);
	}

	// ---- reading ----------------------------------------------------------------------------

	list(filter: { direction?: TransferDirection; status?: TransferStatus } = {}): TransferEntry[] {
		return Object.values(this.ledger.transfers)
			.filter((e) => !filter.direction || e.direction === filter.direction)
			.filter((e) => !filter.status || e.offer.status === filter.status)
			.map((e) => ({ direction: e.direction, offer: e.offer }))
			.sort((a, b) => (a.offer.created < b.offer.created ? 1 : a.offer.created > b.offer.created ? -1 : 0));
	}

	/** The other machines' records in the state repo checkout. */
	machines(): Machine[] {
		const dir = join(this.home, "machines");
		let names: string[];
		try {
			names = readdirSync(dir).filter((n) => n.endsWith(".json"));
		} catch {
			return [];
		}
		const out: Machine[] = [];
		for (const name of names) {
			const decoded = decodeJson(MachineSchema, readJson<unknown>(join(dir, name)));
			if (decoded.ok && decoded.value.id !== this.me) out.push(decoded.value);
		}
		return out;
	}

	/** A machine by id or display name (case-insensitive). */
	resolveMachine(to: string): Machine {
		const machines = this.machines();
		const lower = to.toLowerCase();
		const hit =
			machines.find((m) => m.id === to) ??
			machines.find((m) => m.id.toLowerCase() === lower || m.name.toLowerCase() === lower);
		if (hit) return hit;
		if (to === this.me || to.toLowerCase() === this.options.state.machine.name.toLowerCase())
			throw new HelmError(ErrorCode.InvalidParams, "that is this machine");
		const known = machines.map((m) => m.name).join(", ");
		throw new HelmError(
			ErrorCode.NotFound,
			`no machine ${to}${known ? ` (known: ${known})` : "; run helm state sync on both machines first"}`,
		);
	}

	// ---- sending ----------------------------------------------------------------------------

	async send(params: { path: string; to: string; kind?: TransferKind }): Promise<TransferOffer> {
		const sidecar = this.requireSidecar();
		if (!this.options.shared())
			throw new HelmError(ErrorCode.Unavailable, "no state remote: run helm state init first");
		if (!isAbsolute(params.path)) throw new HelmError(ErrorCode.InvalidParams, "path must be absolute");
		const path = resolve(params.path);
		let stats: ReturnType<typeof statSync>;
		try {
			stats = statSync(path);
		} catch {
			throw new HelmError(ErrorCode.NotFound, `no such file: ${path}`);
		}
		const target = this.resolveMachine(params.to);
		const voices = join(this.home, "voices");
		const underVoices = dirname(path) === voices && stats.isDirectory();
		const kind: TransferKind = params.kind ?? (underVoices ? "voice" : stats.isDirectory() ? "dir" : "file");
		const name = basename(path);
		if (!safeName(name)) throw new HelmError(ErrorCode.InvalidParams, `cannot send a file named ${name}`);
		if (kind === "voice" && !stats.isDirectory())
			throw new HelmError(ErrorCode.InvalidParams, "a voice is a directory");
		const fromNode = await sidecar.ready();
		const imported = await sidecar.import(path);
		const now = this.options.clock.now();
		const offer: TransferOffer = {
			id: newId(now),
			from: this.me,
			fromName: this.options.state.machine.name,
			to: target.id,
			kind,
			name,
			root: imported.hash,
			format: imported.format,
			size: imported.size,
			files: imported.files,
			fromNode,
			created: new Date(now).toISOString(),
			expires: new Date(now + OFFER_TTL_MS).toISOString(),
			status: "offered",
		};
		if (this.options.addrHints) offer.fromAddrs = (await sidecar.status()).addrs;
		const entry: LedgerEntry = { direction: "out", offer, queued: true };
		this.ledger.transfers[offer.id] = entry;
		this.save();
		try {
			await this.push(offer);
			delete entry.queued;
			this.save();
		} catch (error) {
			this.options.log.warn(`offer ${offer.id} queued: ${(error as Error).message}`);
		}
		this.emit("out", offer);
		this.poke();
		return offer;
	}

	private push(offer: TransferOffer): Promise<string> {
		const box: Box = { kind: "transfers", owner: offer.to };
		return changeBox(
			this.options.state,
			box,
			{ add: [{ id: offer.id, body: `${JSON.stringify(offer, null, 2)}\n` }] },
			`transfer ${offer.id} ${offer.status}`,
		);
	}

	// ---- receiving --------------------------------------------------------------------------

	private incoming(id: string): LedgerEntry {
		const entry = this.ledger.transfers[id];
		if (entry?.direction !== "in") throw new HelmError(ErrorCode.NotFound, `no incoming transfer ${id}`);
		return entry;
	}

	/** Where an offer lands here. */
	landing(offer: TransferOffer): string {
		if (offer.kind === "voice") return join(this.home, "voices", offer.name);
		return join(this.home, "inbox", offer.from, offer.id, offer.name);
	}

	async accept(id: string, replace = false): Promise<TransferOffer> {
		const entry = this.incoming(id);
		const offer = entry.offer;
		if (offer.status === "received" || offer.status === "rejected")
			throw new HelmError(ErrorCode.InvalidState, `transfer ${id} is ${offer.status}`);
		if (this.running.has(id)) return offer;
		if (Date.parse(offer.expires) < this.options.clock.now())
			throw new HelmError(ErrorCode.InvalidState, `transfer ${id} expired`);
		const dest = this.landing(offer);
		if (offer.kind === "voice" && existsSync(dest) && !replace)
			throw new HelmError(ErrorCode.Conflict, `voice ${offer.name} exists here; accept with replace to overwrite it`);
		const sidecar = this.requireSidecar();
		const nodeId = await sidecar.ready();
		this.update(entry, { status: "accepted", acceptNode: nodeId });
		await this.push(offer).catch((error: Error) => this.options.log.warn(`transfer ${id}: ${error.message}`));
		const run = this.receive(entry, dest, replace).finally(() => this.running.delete(id));
		this.running.set(id, run);
		return offer;
	}

	/** Wait for a running accept (tests). */
	settled(id: string): Promise<void> {
		return this.running.get(id) ?? Promise.resolve();
	}

	private async receive(entry: LedgerEntry, dest: string, replace: boolean): Promise<void> {
		const offer = entry.offer;
		const sidecar = this.requireSidecar();
		const staging = offer.kind === "voice" ? join(dirname(dest), `.incoming-${offer.id}`) : dest;
		try {
			let lastError: Error | undefined;
			for (let attempt = 0; attempt <= FETCH_RETRY_MS.length && !this.stopped; attempt++) {
				if (attempt > 0) await this.sleep(FETCH_RETRY_MS[attempt - 1] ?? 30_000);
				try {
					rmSync(staging, { recursive: true, force: true });
					await sidecar.fetch({
						nodeId: offer.fromNode,
						hash: offer.root,
						format: offer.format,
						dest: staging,
						...(offer.fromAddrs ? { addrs: offer.fromAddrs } : {}),
					});
					lastError = undefined;
					break;
				} catch (error) {
					lastError = error as Error;
					this.options.log.info(`transfer ${offer.id}: attempt ${attempt + 1} failed: ${lastError.message}`);
				}
			}
			if (lastError) throw lastError;
			if (this.stopped) throw new Error("helmd stopped");
			if (staging !== dest) {
				if (existsSync(dest)) {
					if (!replace) throw new Error(`voice ${offer.name} appeared here meanwhile`);
					rmSync(dest, { recursive: true, force: true });
				}
				renameSync(staging, dest);
			}
			this.update(entry, { status: "received", landedAt: dest, error: undefined });
		} catch (error) {
			if (staging !== dest) rmSync(staging, { recursive: true, force: true });
			this.update(entry, { status: "failed", error: (error as Error).message });
		}
		await this.push(offer).catch((error: Error) => this.options.log.warn(`transfer ${offer.id}: ${error.message}`));
	}

	async reject(id: string): Promise<TransferOffer> {
		const entry = this.incoming(id);
		if (entry.offer.status === "received") throw new HelmError(ErrorCode.InvalidState, `transfer ${id} was received`);
		if (this.running.has(id)) throw new HelmError(ErrorCode.InvalidState, `transfer ${id} is being fetched`);
		if (entry.offer.status === "rejected") return entry.offer;
		this.update(entry, { status: "rejected" });
		await this.push(entry.offer).catch((error: Error) => this.options.log.warn(`transfer ${id}: ${error.message}`));
		return entry.offer;
	}

	private update(entry: LedgerEntry, change: Partial<TransferOffer>): void {
		const offer = entry.offer;
		for (const [key, value] of Object.entries(change)) {
			// SAFETY: keys come from Partial<TransferOffer>; undefined removes an optional field.
			const record = offer as unknown as Record<string, unknown>;
			if (value === undefined) delete record[key];
			else record[key] = value;
		}
		offer.updated = new Date(this.options.clock.now()).toISOString();
		this.save();
		this.emit(entry.direction, offer);
	}

	private emit(direction: TransferDirection, offer: TransferOffer): void {
		this.options.publish({ type: "transfer.changed", direction, offer, text: eventText(direction, offer) });
	}

	// ---- remote Drive files -----------------------------------------------------------------

	/** The machine holding `agentId`'s Drive when it is not this one. */
	driveHolder(agentId: string): string | undefined {
		if (!this.options.shared()) return undefined;
		const holder = this.options.holderOf?.(agentId);
		return holder && holder !== this.me ? holder : undefined;
	}

	private get remoteCache(): string {
		return join(this.home, "cache", "remote");
	}

	/**
	 * `transfer.fetch`: a file of a Drive another machine holds, as a local path. A cached copy is
	 * used without asking when it cannot have changed (an artifact version) or was fetched moments
	 * ago; otherwise the holder is asked for the file's hash, and only new content is fetched.
	 */
	async fetchDrive(
		agentId: string,
		path: string,
	): Promise<{ path: string; hash: string; from: string; cached?: boolean }> {
		if (!validBoxName(agentId)) throw new HelmError(ErrorCode.InvalidParams, `not an agent id: ${agentId}`);
		const rel = driveRelative(path);
		const holder = this.driveHolder(agentId);
		if (!holder) throw new HelmError(ErrorCode.InvalidState, `the Drive of ${agentId} is on this machine`);
		const key = `${agentId}/${rel}`;
		const hit = this.driveCache.get(key);
		if (
			hit &&
			existsSync(hit.path) &&
			(IMMUTABLE_DRIVE_PATH.test(rel) || this.options.clock.now() - hit.at < DRIVE_FRESH_MS)
		)
			return { path: hit.path, hash: hit.hash, from: hit.from, cached: true };
		const running = this.driveFetches.get(key);
		if (running) return running;
		const run = this.fetchDriveNow(agentId, rel, holder).finally(() => this.driveFetches.delete(key));
		this.driveFetches.set(key, run);
		return run;
	}

	private async fetchDriveNow(
		agentId: string,
		rel: string,
		holder: string,
	): Promise<{ path: string; hash: string; from: string }> {
		const ask = this.options.askDrive?.();
		if (!ask) throw new HelmError(ErrorCode.Unavailable, "cannot reach other machines (no mail plugin)");
		const sidecar = this.requireSidecar();
		const node = await sidecar.ready();
		const reply = await ask(agentId, holder, rel, node);
		const served = reply.served;
		if (!served) {
			const code = reply.code === ErrorCode.NotFound ? ErrorCode.NotFound : ErrorCode.Unavailable;
			throw new HelmError(code, `${reply.from}: ${reply.error ?? "could not send the file"}`);
		}
		if (!HASH.test(served.hash) || served.format !== "raw")
			throw new HelmError(ErrorCode.Unavailable, `${reply.from} answered with an unusable hash`);
		const dir = join(this.remoteCache, served.hash);
		const dest = join(dir, basename(rel));
		if (!existsSync(dest)) {
			const partial = join(dir, `.partial-${randomBytes(4).toString("hex")}`);
			mkdirSync(dir, { recursive: true });
			let lastError: Error | undefined;
			for (let attempt = 0; attempt <= DRIVE_RETRY_MS.length && !this.stopped; attempt++) {
				if (attempt > 0) await this.sleep(DRIVE_RETRY_MS[attempt - 1] ?? 2_000);
				try {
					await sidecar.fetch({
						nodeId: served.nodeId,
						hash: served.hash,
						format: "raw",
						dest: partial,
						...(served.addrs ? { addrs: served.addrs } : {}),
					});
					lastError = undefined;
					break;
				} catch (error) {
					lastError = error as Error;
					this.options.log.info(`drive ${agentId}:${rel}: attempt ${attempt + 1} failed: ${lastError.message}`);
				}
			}
			if (lastError || this.stopped) {
				rmSync(partial, { force: true });
				throw new HelmError(
					ErrorCode.Unavailable,
					`could not fetch ${rel} from ${reply.from}: ${lastError?.message ?? "helmd stopped"}`,
				);
			}
			renameSync(partial, dest);
		}
		const entry: DriveCacheEntry = { hash: served.hash, path: dest, from: reply.from, at: this.options.clock.now() };
		this.driveCache.set(`${agentId}/${rel}`, entry);
		this.saveDriveCache();
		return { path: dest, hash: served.hash, from: reply.from };
	}

	/**
	 * The holder's side of `transfer.fetch`: import a regular file inside `agentId`'s Drive (no
	 * traversal, no symlink out of it) and serve `node` for a while.
	 */
	async serveDrive(agentId: string, path: string, node: string | undefined): Promise<DriveServed> {
		if (!validBoxName(agentId) || !this.options.drivePath)
			throw new HelmError(ErrorCode.NotFound, `no Drive for ${agentId} here`);
		const rel = driveRelative(path);
		const drive = this.options.drivePath(agentId);
		let realDrive: string;
		let real: string;
		try {
			realDrive = realpathSync(drive);
			real = realpathSync(join(drive, ...rel.split("/")));
		} catch {
			throw new HelmError(ErrorCode.NotFound, `File not found: ${rel}`);
		}
		if (!inside(real, realDrive)) throw new HelmError(ErrorCode.Forbidden, `${rel} leads outside the Drive`);
		if (!statSync(real).isFile()) throw new HelmError(ErrorCode.InvalidParams, `${rel} is not a file`);
		const sidecar = this.requireSidecar();
		const nodeId = await sidecar.ready();
		const imported = await sidecar.import(real);
		if (node && /^[0-9a-z]{20,128}$/.test(node)) {
			this.askers.set(node, this.options.clock.now() + SERVE_ASKER_MS);
			await this.refreshAllowlist();
		}
		return {
			hash: imported.hash,
			format: imported.format,
			size: imported.size,
			nodeId,
			...(this.options.addrHints ? { addrs: (await sidecar.status()).addrs } : {}),
		};
	}

	private loadDriveCache(): void {
		let raw: Record<string, DriveCacheEntry> | undefined;
		try {
			raw = readJson<Record<string, DriveCacheEntry>>(join(this.remoteCache, "index.json"));
		} catch {
			return;
		}
		if (!raw || typeof raw !== "object") return;
		for (const [key, e] of Object.entries(raw)) {
			if (typeof e?.hash !== "string" || typeof e.path !== "string" || typeof e.at !== "number") continue;
			if (!HASH.test(e.hash) || dirname(e.path) !== join(this.remoteCache, e.hash)) continue;
			this.driveCache.set(key, e);
		}
	}

	private saveDriveCache(): void {
		writeJsonAtomic(join(this.remoteCache, "index.json"), Object.fromEntries(this.driveCache));
	}

	// ---- polling ----------------------------------------------------------------------------

	async tick(): Promise<void> {
		if (this.ticking) {
			this.again = true;
			return this.chain;
		}
		this.ticking = true;
		const run = (async () => {
			try {
				do {
					this.again = false;
					await this.pollOnce();
				} while (this.again && !this.stopped);
			} catch (error) {
				this.options.log.warn(`transfer poll failed: ${(error as Error).message}`);
			} finally {
				this.ticking = false;
			}
		})();
		this.chain = run;
		return run;
	}

	private async pollOnce(): Promise<void> {
		if (this.stopped || !this.options.shared()) return;
		this.maintainBinary();
		if (this.restartWanted && this.running.size === 0 && this.sidecar) {
			this.restartWanted = false;
			const old = this.sidecar;
			this.sidecar = undefined;
			this.allowed = "";
			await old.stop();
		}
		// A sidecar whose first start failed may have come up since: `ensureSidecar` waits for one only once.
		const nodeId = this.ensureSidecar()?.nodeId();
		if (nodeId) this.publishNodeId(nodeId);
		await this.refreshAllowlist();
		for (const entry of Object.values(this.ledger.transfers)) {
			if (entry.direction !== "out" || !entry.queued) continue;
			await this.push(entry.offer);
			delete entry.queued;
			this.save();
		}
		const open = Object.values(this.ledger.transfers).filter(
			(e) => e.direction === "out" && !e.queued && OPEN.includes(e.offer.status),
		);
		const targets = [...new Set(open.map((e) => e.offer.to))].filter(validBoxName);
		const mine = remoteRef({ kind: "transfers", owner: this.me });
		const tips = await remoteTips(this.options.state, [
			mine,
			...targets.map((t) => remoteRef({ kind: "transfers", owner: t })),
		]);
		const myTip = tips.get(mine);
		if (myTip && myTip !== this.seen.get(mine)) {
			await this.readInbox();
			this.seen.set(mine, myTip);
		}
		for (const to of targets) {
			const ref = remoteRef({ kind: "transfers", owner: to });
			const tip = tips.get(ref);
			if (tip === undefined || tip === this.seen.get(ref)) continue;
			await this.watchSent(to);
			this.seen.set(ref, tip);
		}
		await this.refreshAllowlist();
	}

	/** New offers in this machine's box. */
	private async readInbox(): Promise<void> {
		const box: Box = { kind: "transfers", owner: this.me };
		const files = await readBox(this.options.state, box, await fetchBox(this.options.state, box));
		const now = this.options.clock.now();
		for (const file of files) {
			if (this.ledger.transfers[file.id]) continue;
			const offer = parseOffer(file.body);
			if (!offer || offer.id !== file.id || offer.to !== this.me || offer.status !== "offered") continue;
			if (Date.parse(offer.expires) < now) continue;
			if (!safeName(offer.name) || !validBoxName(offer.from) || !validBoxName(offer.id)) {
				this.options.log.warn(`ignoring transfer ${file.id}: unsafe name`);
				continue;
			}
			const entry: LedgerEntry = { direction: "in", offer };
			this.ledger.transfers[offer.id] = entry;
			this.save();
			this.emit("in", offer);
		}
	}

	/** What happened to the offers this machine sent to `to`; ended and expired ones leave the box. */
	private async watchSent(to: string): Promise<void> {
		const box: Box = { kind: "transfers", owner: to };
		const files = await readBox(this.options.state, box, await fetchBox(this.options.state, box));
		const remove: string[] = [];
		const now = this.options.clock.now();
		for (const file of files) {
			const entry = this.ledger.transfers[file.id];
			if (entry?.direction !== "out") continue;
			const theirs = parseOffer(file.body);
			if (!theirs) continue;
			const ours = entry.offer;
			if (
				theirs.status !== ours.status ||
				theirs.acceptNode !== ours.acceptNode ||
				theirs.error !== ours.error ||
				theirs.landedAt !== ours.landedAt
			) {
				const change: Partial<TransferOffer> = {
					status: theirs.status,
					acceptNode: theirs.acceptNode,
					error: theirs.error,
					landedAt: theirs.landedAt,
				};
				this.update(entry, change);
			}
			const expired = Date.parse(ours.expires) < now && ours.status === "offered";
			if (ours.status === "received" || ours.status === "rejected" || expired) remove.push(file.id);
		}
		if (remove.length > 0) await changeBox(this.options.state, box, { remove }, `transfer ${remove.join(" ")} done`);
	}

	/** Serve the other machines' sidecars and the receivers of open offers; nothing else. */
	private async refreshAllowlist(): Promise<void> {
		const sidecar = this.sidecar;
		if (!sidecar?.nodeId()) return;
		const ids = new Set<string>();
		for (const m of this.machines()) if (m.irohNodeId) ids.add(m.irohNodeId);
		for (const e of Object.values(this.ledger.transfers)) {
			if (e.direction === "out" && OPEN.includes(e.offer.status) && e.offer.acceptNode) ids.add(e.offer.acceptNode);
		}
		const now = this.options.clock.now();
		for (const [node, until] of this.askers) {
			if (until < now) this.askers.delete(node);
			else ids.add(node);
		}
		const key = [...ids].sort().join(",");
		if (key === this.allowed) return;
		try {
			await sidecar.allow([...ids]);
			this.allowed = key;
		} catch (error) {
			this.options.log.warn(`helm-iroh allow failed: ${(error as Error).message}`);
		}
	}

	private maintainBinary(): void {
		const maintain = this.options.maintain;
		if (!maintain || this.maintaining) return;
		this.maintaining = true;
		maintain()
			.then((rebuilt) => {
				if (!rebuilt || this.stopped) return;
				this.restartWanted = this.sidecar !== undefined;
				this.poke();
			})
			.catch((error: Error) => this.options.log.warn(`helm-iroh build: ${error.message}`))
			.finally(() => {
				this.maintaining = false;
			});
	}

	// ---- helpers ----------------------------------------------------------------------------

	private requireSidecar(): Sidecar {
		const sidecar = this.ensureSidecar();
		if (!sidecar)
			throw new HelmError(
				ErrorCode.Unavailable,
				`helm-iroh is not available: ${this.options.sidecarMissing ?? "not built"}`,
			);
		return sidecar;
	}

	private sleep(ms: number): Promise<void> {
		return new Promise((resolve) => this.options.clock.setTimeout(resolve, ms));
	}

	private load(): Ledger {
		const raw = readJson<Ledger>(this.options.ledgerPath);
		if (raw?.version !== 1 || typeof raw.transfers !== "object") return { version: 1, transfers: {} };
		for (const [id, entry] of Object.entries(raw.transfers)) {
			const decoded = decodeJson(TransferOffer, entry?.offer);
			if (!decoded.ok || (entry.direction !== "in" && entry.direction !== "out")) delete raw.transfers[id];
		}
		// A fetch that was running when helmd stopped: accepting again resumes it.
		for (const entry of Object.values(raw.transfers)) {
			if (entry.direction === "in" && entry.offer.status === "accepted") {
				entry.offer.status = "failed";
				entry.offer.error = "interrupted; accept again to resume";
			}
		}
		return raw;
	}

	private save(): void {
		writeJsonAtomic(this.options.ledgerPath, this.ledger);
	}
}

function parseOffer(body: string): TransferOffer | undefined {
	try {
		const decoded = decodeJson(TransferOffer, JSON.parse(body));
		return decoded.ok ? decoded.value : undefined;
	} catch {
		return undefined;
	}
}

/** Sortable, unique, safe in ref paths: `20260101t120000-3fa9c1`. */
function newId(now: number): string {
	const stamp = new Date(now).toISOString().replace(/[-:]/g, "").replace(/\..*$/, "").toLowerCase();
	return `${stamp}-${randomBytes(3).toString("hex")}`;
}

export function eventText(direction: TransferDirection, offer: TransferOffer): string {
	const what = offer.kind === "voice" ? `voice ${offer.name}` : offer.name;
	if (direction === "in") {
		switch (offer.status) {
			case "offered":
				return describeOffer(offer);
			case "accepted":
				return `Fetching ${what} from ${offer.fromName ?? offer.from}`;
			case "received":
				return `Received ${what} from ${offer.fromName ?? offer.from}`;
			case "rejected":
				return `Dismissed ${what} from ${offer.fromName ?? offer.from}`;
			case "failed":
				return `Fetching ${what} failed: ${offer.error ?? "unknown error"}`;
		}
	}
	switch (offer.status) {
		case "offered":
			return `Offered ${what} to ${offer.to}`;
		case "accepted":
			return `${offer.to} is fetching ${what}`;
		case "received":
			return `${offer.to} received ${what}`;
		case "rejected":
			return `${offer.to} dismissed ${what}`;
		case "failed":
			return `${offer.to} could not fetch ${what}: ${offer.error ?? "unknown error"}`;
	}
}
