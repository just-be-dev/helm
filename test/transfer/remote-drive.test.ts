/**
 * Remote Drive files (`transfer.fetch`, DESIGN.md "Machine-to-machine transfer"): alpha holds agent
 * `ops`; beta views it. Artifacts alpha publishes after the last state sync are not on beta, so
 * beta's `artifact.get` and `artifact.resolveLink` ask alpha (a `drive-request` through the mail
 * channel), alpha's sidecar serves the file, and beta gets a path in `~/.helm/cache/remote/`.
 * Paths outside the Drive are refused on both sides.
 */

import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, afterEach, describe, it } from "node:test";
import type { DaemonPlugin } from "../../src/daemon/context.ts";
import { handoverPlugin } from "../../src/daemon/handover/index.ts";
import { leasePlugin } from "../../src/daemon/lease/index.ts";
import { mailPlugin } from "../../src/daemon/mail/index.ts";
import { FakeIrohNetwork, type FakeSidecar } from "../../src/daemon/transfer/fake.ts";
import { transferPlugin } from "../../src/daemon/transfer/index.ts";
import { driveRelative } from "../../src/daemon/transfer/service.ts";
import { ErrorCode, type HelmError } from "../../src/protocol/errors.ts";
import { png } from "../fixtures/images.ts";
import { tempHome, waitFor } from "../helpers.ts";
import { alphaHoldsOps, POLL_MS, world } from "../mail/helpers.ts";
import { boot, type Harness } from "../supervisor/harness.ts";

const code = (error: unknown): number => (error as HelmError).code;
/**
 * Calls answered by the other machine: a mail round trip through the git remote, which a loaded test
 * run slows past the client's default 30 s; helmd bounds the wait itself (`DRIVE_WAIT_MS`).
 */
const SLOW = { timeoutMs: 120_000 };

describe("remote Drive files", () => {
	const dirs = tempHome("helm-rdrive-");
	const open: Harness[] = [];
	afterEach(async () => {
		for (const h of open.splice(0)) await h.close();
	});
	after(() => dirs.cleanup());

	it("only plain Drive-relative paths", () => {
		assert.equal(driveRelative("artifacts/x/v1.png"), "artifacts/x/v1.png");
		for (const bad of ["", "/etc/passwd", "~/x", "../x", "a/../../x", "a//b", "./a", "a\\b", "a\nb"]) {
			assert.throws(
				() => driveRelative(bad),
				(e) => code(e) === ErrorCode.InvalidParams,
				bad,
			);
		}
	});

	it("a viewer shows the holder's images and linked files", { timeout: 180_000 }, async () => {
		const { a, b } = await alphaHoldsOps(dirs.home);
		const network = new FakeIrohNetwork();
		const sidecars = new Map<string, FakeSidecar>();
		const plugins = (env: NodeJS.ProcessEnv, name: string): DaemonPlugin[] => [
			leasePlugin({ env }),
			handoverPlugin({ env }),
			mailPlugin({ env, pollMs: POLL_MS }),
			transferPlugin({
				env,
				pollMs: POLL_MS,
				sidecar: () => {
					const s = network.sidecar();
					sidecars.set(name, s);
					return s;
				},
			}),
		];
		const A = await boot(a.home, { world: world(), plugins: plugins(a.env, "alpha") });
		open.push(A);
		const B = await boot(b.home, { world: world(), plugins: plugins(b.env, "beta") });
		open.push(B);
		assert.equal((await B.client.request("lease.status", { agentId: "ops" })).leases[0]?.role, "viewer");

		// alpha publishes after the sync: an image, and a page linking a file in its Drive.
		await waitFor(() => A.supervisor.thread("ops-agent").state === "idle");
		const agent = await A.child("agent", "ops-agent");
		const shot = join(a.home, "shot.png");
		const image = png(8, 6);
		writeFileSync(shot, image);
		await agent.request("artifact.publish", { title: "Screenshot", kind: "image", path: shot });
		const drive = join(a.home, "agents", "ops", "drive");
		mkdirSync(join(drive, "shots"), { recursive: true });
		writeFileSync(join(drive, "shots", "a.png"), image);
		symlinkSync(join(a.home, "machine.json"), join(drive, "shots", "out.png"));
		await agent.request("artifact.publish", {
			id: "page",
			title: "Page",
			kind: "markdown",
			body: "![a](shots/a.png)",
		});

		// beta: the image artifact, through alpha.
		const started = Date.now();
		const got = await B.client.request("artifact.get", { agentId: "ops", id: "screenshot" }, SLOW);
		console.log(`# remote image resolved in ${Date.now() - started} ms`);
		assert.ok(got.path.startsWith(join(b.home, "cache", "remote")), got.path);
		assert.deepEqual(readFileSync(got.path), image);
		assert.equal(got.version.kind, "image");
		assert.ok(sidecars.get("alpha")?.allowed.includes((await sidecars.get("beta")?.ready()) ?? ""));

		// A relative link in a page, resolved against alpha's Drive.
		const page = await B.client.request("artifact.get", { agentId: "ops", id: "page" }, SLOW);
		assert.equal(page.text, "![a](shots/a.png)");
		const link = await B.client.request(
			"artifact.resolveLink",
			{ agentId: "ops", id: "page", href: "shots/a.png" },
			SLOW,
		);
		assert.equal(link.kind, "file");
		assert.ok(link.path.startsWith(join(b.home, "cache", "remote")));
		assert.deepEqual(readFileSync(link.path), image);

		// A document written outside the Drive: its images come from the copies in alpha's Drive.
		const outside = join(a.home, "wt");
		mkdirSync(outside);
		writeFileSync(join(outside, "b.png"), image);
		writeFileSync(join(outside, "doc.md"), "![b](b.png)");
		await agent.request("artifact.publish", { title: "Doc", kind: "markdown", path: join(outside, "doc.md") });
		rmSync(outside, { recursive: true });
		const kept = await B.client.request("artifact.resolveLink", { agentId: "ops", id: "doc", href: "b.png" }, SLOW);
		assert.ok(kept.path.startsWith(join(b.home, "cache", "remote")), kept.path);
		assert.deepEqual(readFileSync(kept.path), image);

		// transfer.fetch itself; a second view of a version file does not ask again.
		const direct = await B.client.request(
			"transfer.fetch",
			{ agent: "ops", path: "artifacts/screenshot/v1.png" },
			SLOW,
		);
		assert.equal(direct.cached, true);
		assert.equal(direct.from, "alpha");

		// Nothing outside the Drive: refused here, and by the holder (a symlink out of it).
		await assert.rejects(
			B.client.request("transfer.fetch", { agent: "ops", path: "../../machine.json" }),
			(e) => code(e) === ErrorCode.InvalidParams,
		);
		await assert.rejects(
			B.client.request("transfer.fetch", { agent: "ops", path: "shots/out.png" }, SLOW),
			(e: HelmError) => /outside the Drive/.test(e.message),
		);
		await assert.rejects(
			B.client.request("transfer.fetch", { agent: "ops", path: "shots/none.png" }, SLOW),
			(e) => code(e) === ErrorCode.NotFound,
		);
		// The holder's own Drive is not fetched.
		await assert.rejects(
			A.client.request("transfer.fetch", { agent: "ops", path: "shots/a.png" }),
			(e) => code(e) === ErrorCode.InvalidState,
		);
	});
});
