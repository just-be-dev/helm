/**
 * An in-memory stand-in for `helm-iroh` (tests): sidecars made from one `FakeIrohNetwork` see each
 * other, keep the allowlist rule (a peer serves only node ids it allows), and copy files instead of
 * hashing and streaming them. The hash is a SHA-256 of the content, not BLAKE3: only equality matters.
 */

import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { FetchParams, FetchResult, ImportResult, Sidecar, SidecarStatus } from "./sidecar.ts";

interface Content {
	format: "raw" | "hashseq";
	files: { path: string; data: Buffer; hash: string }[];
}

export class FakeIrohNetwork {
	readonly nodes = new Map<string, FakeSidecar>();
	private next = 1;

	sidecar(): FakeSidecar {
		const id = `${(this.next++).toString(16).padStart(2, "0")}`.repeat(32);
		const node = new FakeSidecar(this, id);
		this.nodes.set(id, node);
		return node;
	}
}

export class FakeSidecar implements Sidecar {
	readonly blobs = new Map<string, Content>();
	allowed: string[] = [];
	readonly fetches: FetchParams[] = [];
	private stopped = false;
	private readonly network: FakeIrohNetwork;
	private readonly id: string;

	constructor(network: FakeIrohNetwork, id: string) {
		this.network = network;
		this.id = id;
	}

	async ready(): Promise<string> {
		if (this.stopped) throw new Error("stopped");
		return this.id;
	}

	nodeId(): string | undefined {
		return this.stopped ? undefined : this.id;
	}

	state(): string {
		return this.stopped ? "stopped" : "ready";
	}

	async import(path: string): Promise<ImportResult> {
		const s = statSync(path);
		const files: Content["files"] = [];
		if (s.isFile()) {
			const data = readFileSync(path);
			files.push({ path: basename(path), data, hash: sha(data) });
		} else {
			const walk = (dir: string, rel: string): void => {
				for (const name of readdirSync(dir).sort()) {
					const full = join(dir, name);
					const r = rel ? `${rel}/${name}` : name;
					if (statSync(full).isDirectory()) walk(full, r);
					else {
						const data = readFileSync(full);
						files.push({ path: r, data, hash: sha(data) });
					}
				}
			};
			walk(path, "");
		}
		const format = s.isFile() ? "raw" : "hashseq";
		const hash = s.isFile()
			? (files[0]?.hash ?? "")
			: sha(Buffer.from(files.map((f) => `${f.path}:${f.hash}`).join("\n")));
		this.blobs.set(hash, { format, files });
		return {
			hash,
			format,
			size: files.reduce((n, f) => n + f.data.length, 0),
			files: files.map((f) => ({ path: f.path, size: f.data.length, hash: f.hash })),
		};
	}

	async fetch(params: FetchParams): Promise<FetchResult> {
		this.fetches.push(params);
		const peer = this.network.nodes.get(params.nodeId);
		if (!peer || peer.stopped) throw new Error(`connecting to ${params.nodeId}: unreachable`);
		if (!peer.allowed.includes(this.id)) throw new Error("io: connection lost");
		const content = peer.blobs.get(params.hash);
		if (!content) throw new Error(`fetching ${params.hash}: not found`);
		this.blobs.set(params.hash, content);
		for (const f of content.files) {
			const target = content.format === "raw" ? params.dest : join(params.dest, f.path);
			mkdirSync(dirname(target), { recursive: true });
			writeFileSync(target, f.data);
		}
		const size = content.files.reduce((n, f) => n + f.data.length, 0);
		return {
			size,
			fetched: size,
			files: content.files.map((f) => ({ path: f.path, size: f.data.length, hash: f.hash })),
		};
	}

	async status(): Promise<SidecarStatus> {
		return { nodeId: this.id, addrs: [], allowed: [...this.allowed], version: "fake" };
	}

	async allow(nodeIds: string[]): Promise<void> {
		this.allowed = [...nodeIds];
	}

	async stop(): Promise<void> {
		this.stopped = true;
	}
}

function sha(data: Buffer): string {
	return createHash("sha256").update(data).digest("hex");
}
