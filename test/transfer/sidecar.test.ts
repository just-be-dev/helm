/**
 * The real `helm-iroh` sidecar: two nodes on loopback (`--local`: no relays, direct addresses as
 * hints). A node serves only node ids it allows; a fetch of a file and of a directory lands byte for
 * byte; a second fetch is served from the local store (resume); the node id survives a restart.
 * Skipped when no binary is built (`mise run sidecar:build`).
 */

import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { createMemoryLogger } from "../../src/daemon/log.ts";
import { ProcessSidecar, resolveSidecarBinary } from "../../src/daemon/transfer/sidecar.ts";
import { tempHome } from "../helpers.ts";

const binary = resolveSidecarBinary({});

describe("helm-iroh on loopback", { skip: binary ? false : "helm-iroh is not built" }, () => {
	const dirs = tempHome("helm-iroh-");
	const running: ProcessSidecar[] = [];
	after(async () => {
		for (const s of running) await s.stop();
		dirs.cleanup();
	});
	const node = (name: string) => {
		const s = new ProcessSidecar({
			binary: binary ?? "",
			dir: join(dirs.home, name, "iroh"),
			local: true,
			restart: false,
			log: createMemoryLogger(),
		});
		running.push(s);
		return s;
	};

	it("serves allowed peers only, fetches files and dirs, resumes", { timeout: 60_000 }, async () => {
		const a = node("a");
		const b = node("b");
		const [aid, bid] = await Promise.all([a.ready(), b.ready()]);
		assert.match(aid, /^[0-9a-f]{64}$/);
		const addrs = (await a.status()).addrs;
		assert.ok(addrs.length > 0);

		const src = join(dirs.home, "src");
		mkdirSync(join(src, "voice", "clips"), { recursive: true });
		const big = Buffer.alloc(3_000_000);
		for (let i = 0; i < big.length; i++) big[i] = (i * 31) & 0xff;
		writeFileSync(join(src, "voice", "reference.wav"), big);
		writeFileSync(join(src, "voice", "clips", "a.txt"), "clip");
		writeFileSync(join(src, "notes.md"), "# notes\n");

		const dir = await a.import(join(src, "voice"));
		assert.equal(dir.format, "hashseq");
		assert.deepEqual(dir.files.map((f) => f.path).sort(), ["clips/a.txt", "reference.wav"]);
		const file = await a.import(join(src, "notes.md"));
		assert.equal(file.format, "raw");
		assert.equal(file.size, 8);

		// Not on a's allowlist: refused.
		const dest = join(dirs.home, "b-out");
		await assert.rejects(b.fetch({ nodeId: aid, hash: dir.hash, format: "hashseq", dest: join(dest, "v"), addrs }));

		await a.allow([bid]);
		const got = await b.fetch({ nodeId: aid, hash: dir.hash, format: "hashseq", dest: join(dest, "v"), addrs });
		assert.equal(
			got.files.reduce((n, f) => n + f.size, 0),
			3_000_004,
		);
		assert.ok(got.fetched >= 3_000_004, "the payload came over the network (plus the manifest)");
		assert.ok(readFileSync(join(dest, "v", "reference.wav")).equals(big));
		assert.equal(readFileSync(join(dest, "v", "clips", "a.txt"), "utf8"), "clip");

		const raw = await b.fetch({ nodeId: aid, hash: file.hash, format: "raw", dest: join(dest, "notes.md"), addrs });
		assert.equal(raw.size, 8);
		assert.equal(readFileSync(join(dest, "notes.md"), "utf8"), "# notes\n");

		// Again: everything is in b's store already, nothing crosses the network.
		const again = await b.fetch({ nodeId: aid, hash: dir.hash, format: "hashseq", dest: join(dest, "v2"), addrs });
		assert.equal(again.fetched, 0);
		assert.ok(readFileSync(join(dest, "v2", "reference.wav")).equals(big));

		// The node id persists across a restart; the allowlist does not (helmd sets it again at start),
		// so a restarted node serves nobody until told.
		await a.stop();
		const a2 = node("a");
		assert.equal(await a2.ready(), aid);
		assert.deepEqual((await a2.status()).allowed, []);
	});
});
