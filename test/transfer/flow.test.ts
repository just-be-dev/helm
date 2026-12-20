/**
 * Machine-to-machine transfer through helmd (fake sidecars, a real state remote): alpha offers a
 * voice and a file to beta; beta sees the offers as `transfer.changed` events, accepts them, and the
 * files land in `voices/<name>/` and `inbox/<from>/<id>/<name>`. alpha serves beta's node (the offer's
 * `acceptNode`), learns the outcome, and clears the offers from beta's box.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, afterEach, describe, it } from "node:test";
import { runCli } from "../../src/cli/main.ts";
import type { DaemonPlugin } from "../../src/daemon/context.ts";
import { leasePlugin } from "../../src/daemon/lease/index.ts";
import { fetchBox, readBox } from "../../src/daemon/mail/refs.ts";
import { FakeIrohNetwork, type FakeSidecar } from "../../src/daemon/transfer/fake.ts";
import { transferPlugin } from "../../src/daemon/transfer/index.ts";
import type { TransferService } from "../../src/daemon/transfer/service.ts";
import type { HelmError } from "../../src/protocol/errors.ts";
import type { TransferChangedEvent } from "../../src/protocol/events.ts";
import { stateClone, stateSync } from "../../src/state/git.ts";
import { tempHome, waitFor } from "../helpers.ts";
import { context, io, world } from "../mail/helpers.ts";
import { boot, type Harness } from "../supervisor/harness.ts";

describe("machine-to-machine transfer", () => {
	const dirs = tempHome("helm-xfer-");
	const open: Harness[] = [];
	afterEach(async () => {
		for (const h of open.splice(0)) await h.close();
	});
	after(() => dirs.cleanup());

	it("offers, accepts, lands, and clears the offer", { timeout: 90_000 }, async () => {
		const remote = join(dirs.home, "state.git");
		const a = context(join(dirs.home, "a"), "alpha");
		const b = context(join(dirs.home, "b"), "beta");
		execFileSync("git", ["init", "--bare", "--quiet", "--initial-branch=main", remote], { env: a.env });
		assert.equal(await runCli(["state", "init", "--remote", remote], io(a.env)), 0);
		await stateSync(a);
		await stateClone(b, remote);
		await stateSync(b);
		await stateSync(a); // alpha now has beta's machine record

		const network = new FakeIrohNetwork();
		const sidecars = new Map<string, FakeSidecar>();
		const services = new Map<string, TransferService>();
		const plugins = (env: NodeJS.ProcessEnv, name: string): DaemonPlugin[] => [
			leasePlugin({ env }),
			transferPlugin({
				env,
				pollMs: 100,
				sidecar: () => {
					const s = network.sidecar();
					sidecars.set(name, s);
					return s;
				},
				onService: (s) => {
					if (s) services.set(name, s);
				},
			}),
		];
		const A = await boot(a.home, { world: world(), plugins: plugins(a.env, "alpha") });
		open.push(A);
		const B = await boot(b.home, { world: world(), plugins: plugins(b.env, "beta") });
		open.push(B);

		// Both sidecars start (shared state remote) and publish their node ids in machine.json.
		await waitFor(() => sidecars.size === 2);
		await waitFor(() => JSON.parse(readFileSync(join(a.home, "machine.json"), "utf8")).irohNodeId !== undefined);

		// ---- a voice: a directory under alpha's ~/.helm/voices/
		const voice = join(a.home, "voices", "me");
		mkdirSync(join(voice, "clips"), { recursive: true });
		writeFileSync(join(voice, "reference.wav"), Buffer.alloc(5000, 3));
		writeFileSync(join(voice, "clips", "a.txt"), "clip");
		const sent = await A.client.request("transfer.send", { path: voice, to: "beta" });
		assert.equal(sent.offer.kind, "voice");
		assert.equal(sent.offer.format, "hashseq");
		assert.equal(sent.offer.files.length, 2);
		assert.equal(sent.offer.status, "offered");

		// beta's feed gets the offer.
		const offered = (await B.event(
			"transfer.changed",
			(e) => e.offer.id === sent.id && e.direction === "in",
		)) as TransferChangedEvent;
		assert.match(offered.text, /^alpha sent voice me \(2 files, 5(\.0)? KB\)$/);
		const inbox = await B.client.request("transfer.list", { direction: "in" });
		assert.deepEqual(
			inbox.transfers.map((t) => [t.offer.id, t.offer.status]),
			[[sent.id, "offered"]],
		);

		const sa = sidecars.get("alpha");
		const sb = sidecars.get("beta");
		assert.ok(sa && sb);

		await B.client.request("transfer.accept", { id: sent.id });
		await services.get("beta")?.settled(sent.id);
		const landed = (await B.event(
			"transfer.changed",
			(e) => e.offer.id === sent.id && e.offer.status === "received",
		)) as TransferChangedEvent;
		assert.equal(landed.offer.landedAt, join(b.home, "voices", "me"));
		assert.equal(readFileSync(join(b.home, "voices", "me", "clips", "a.txt"), "utf8"), "clip");
		assert.equal(readFileSync(join(b.home, "voices", "me", "reference.wav")).length, 5000);
		assert.ok(sa.allowed.includes(await sb.ready()), "alpha serves beta once it accepted");

		// alpha learns it landed and clears the offer from beta's box.
		await A.event("transfer.changed", (e) => e.offer.id === sent.id && e.offer.status === "received");
		await waitFor(async () => {
			const box = { kind: "transfers" as const, owner: "beta" };
			const files = await readBox(a, box, await fetchBox(a, box));
			return files.length === 0;
		});

		// ---- the same voice again: refused while it exists, unless replacing.
		const again = await A.client.request("transfer.send", { path: voice, to: "beta" });
		await B.event("transfer.changed", (e) => e.offer.id === again.id && e.direction === "in");
		await assert.rejects(B.client.request("transfer.accept", { id: again.id }), (e: HelmError) =>
			/exists here/.test(e.message),
		);
		writeFileSync(join(voice, "clips", "a.txt"), "clip v1"); // alpha's copy changes; the offer does not
		await B.client.request("transfer.accept", { id: again.id, replace: true });
		await services.get("beta")?.settled(again.id);
		assert.equal(readFileSync(join(b.home, "voices", "me", "clips", "a.txt"), "utf8"), "clip");
		assert.ok(!existsSync(join(b.home, "voices", `.incoming-${again.id}`)));

		// ---- a plain file lands in inbox/<from>/<id>/; a dismissed one never fetches.
		const notes = join(dirs.home, "notes.md");
		writeFileSync(notes, "# notes\n");
		const file = await A.client.request("transfer.send", { path: notes, to: "beta" });
		assert.equal(file.offer.kind, "file");
		const other = await A.client.request("transfer.send", { path: notes, to: "beta" });
		await B.event("transfer.changed", (e) => e.offer.id === other.id && e.direction === "in");
		await B.client.request("transfer.accept", { id: file.id });
		await services.get("beta")?.settled(file.id);
		assert.equal(readFileSync(join(b.home, "inbox", "alpha", file.id, "notes.md"), "utf8"), "# notes\n");
		const fetchesBefore = sb.fetches.length;
		await B.client.request("transfer.reject", { id: other.id });
		await A.event("transfer.changed", (e) => e.offer.id === other.id && e.offer.status === "rejected");
		assert.equal(sb.fetches.length, fetchesBefore);

		// ---- refused sends
		await assert.rejects(A.client.request("transfer.send", { path: notes, to: "gamma" }), (e: HelmError) =>
			/no machine gamma/.test(e.message),
		);
		await assert.rejects(A.client.request("transfer.send", { path: "relative/path", to: "beta" }), (e: HelmError) =>
			/absolute/.test(e.message),
		);
	});
});
