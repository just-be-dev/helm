/**
 * Deployment links: the pure store helpers (replace by label, removal, rendering), the input
 * checks, and `digest.deployment` in helmd (roles, the digest kept across `digest.set`).
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, it } from "node:test";
import { checkDeploymentUrl, validateDeploymentInput } from "../../src/daemon/supervisor/digests.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import { DEPLOYMENTS_MAX, type Deployment, ErrorCode, type HelmError } from "../../src/protocol/index.ts";
import {
	deploymentsLine,
	normalizeDigest,
	removeDeployment,
	renderCaptainDigest,
	renderGlobalDigest,
	setDeployment,
} from "../../src/store/digest.ts";
import { tempHome, waitFor } from "../helpers.ts";
import { boot, type Harness } from "./harness.ts";

const PROD = "https://podcast-studio-app-prod-qdsmizkik4otp4l5.devtools-fm.workers.dev";

describe("deployments: pure parts", () => {
	it("replaces an entry with the same label (any case) in place and appends new ones", () => {
		let list: Deployment[] = [];
		({ deployments: list } = setDeployment(list, { url: "https://old.example.com", label: "prod" }, "t1"));
		({ deployments: list } = setDeployment(list, { url: "https://docs.example.com", label: "docs" }, "t2"));
		const { deployments, deployment } = setDeployment(list, { url: PROD, label: "Prod", env: "Workers" }, "t3");
		assert.deepEqual(
			deployments.map((d) => [d.label, d.url]),
			[
				["Prod", PROD],
				["docs", "https://docs.example.com"],
			],
		);
		assert.deepEqual(deployment, { url: PROD, label: "Prod", env: "Workers", updatedAt: "t3" });
	});

	it("dedupes unlabeled entries by URL and lets a labeled entry take one over", () => {
		let list: Deployment[] = [];
		({ deployments: list } = setDeployment(list, { url: PROD }, "t1"));
		({ deployments: list } = setDeployment(list, { url: PROD }, "t2"));
		assert.equal(list.length, 1);
		({ deployments: list } = setDeployment(list, { url: PROD, label: "prod" }, "t3"));
		assert.deepEqual(list, [{ url: PROD, label: "prod", updatedAt: "t3" }]);
	});

	it(`keeps at most ${DEPLOYMENTS_MAX}, dropping the oldest`, () => {
		let list: Deployment[] = [];
		for (let i = 0; i < DEPLOYMENTS_MAX + 2; i++) {
			({ deployments: list } = setDeployment(list, { url: `https://e${i}.dev`, label: `l${i}` }, `t${10 + i}`));
		}
		assert.equal(list.length, DEPLOYMENTS_MAX);
		assert.equal(list[0]?.label, "l2");
		assert.equal(list.at(-1)?.label, `l${DEPLOYMENTS_MAX + 1}`);
	});

	it("removes by label (any case) or by URL", () => {
		const { deployments: list } = setDeployment(
			setDeployment([], { url: PROD, label: "prod" }, "t1").deployments,
			{ url: "https://docs.dev" },
			"t2",
		);
		assert.deepEqual(
			removeDeployment(list, "PROD").deployments.map((d) => d.url),
			["https://docs.dev"],
		);
		assert.equal(removeDeployment(list, "https://docs.dev").deployments.length, 1);
		assert.equal(removeDeployment(list, "staging").removed, false);
	});

	it("accepts only absolute http(s) URLs and one-line fields", () => {
		assert.equal(checkDeploymentUrl(`  ${PROD} `), PROD);
		assert.equal(checkDeploymentUrl("http://localhost:8787/x"), "http://localhost:8787/x");
		for (const bad of [
			"",
			"example.com",
			"ftp://example.com",
			"javascript:alert(1)",
			"file:///etc/passwd",
			"https://a b.dev",
		]) {
			assert.throws(
				() => checkDeploymentUrl(bad),
				(e: HelmError) => e.code === ErrorCode.InvalidParams,
				bad,
			);
		}
		assert.deepEqual(validateDeploymentInput({ url: PROD, label: " prod ", env: "Cloudflare\nWorkers", note: "" }), {
			url: PROD,
			label: "prod",
			env: "Cloudflare Workers",
		});
		assert.throws(() => validateDeploymentInput({ url: PROD, label: "x".repeat(25) }), /longer than 24/);
		assert.throws(() => validateDeploymentInput({ label: "prod" }), /set.url is required/);
		assert.throws(() => validateDeploymentInput("https://x.dev"), /must be an object/);
	});

	it("renders a Live at section in DIGEST.md and a Live line in the roll-up", () => {
		const digest = normalizeDigest({
			headline: "Shipped",
			needsYou: [],
			inProgress: [],
			done: [],
			deployments: [{ url: PROD, label: "prod", env: "Cloudflare Workers", updatedAt: "t" }],
		} as never);
		assert.match(
			renderCaptainDigest("Podcast", digest),
			new RegExp(`## Live at\\n\\n- prod: <${PROD}> \\(Cloudflare Workers\\)`),
		);
		assert.equal(deploymentsLine(digest.deployments), `Live: prod <${PROD}>`);
		const global = renderGlobalDigest([{ captainId: "p", name: "Podcast", digest } as never]);
		assert.match(global, new RegExp(`Live: prod <${PROD}>`));
		assert.doesNotMatch(renderCaptainDigest("x", normalizeDigest({ headline: "h" })), /Live at/);
	});

	it("a captain's digest replacement keeps the deployments; captain input cannot set them", () => {
		const prev = normalizeDigest({
			headline: "h",
			deployments: [{ url: PROD, label: "prod", updatedAt: "t" }],
		} as never);
		const next = normalizeDigest(
			{ headline: "new", deployments: [{ url: "https://evil.dev", updatedAt: "t" }] } as never,
			"now",
			prev,
		);
		assert.deepEqual(next.deployments, prev.deployments);
	});
});

describe("deployments: helmd", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness | undefined;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-deploy-"));
	});
	afterEach(async () => {
		await h?.close();
		h = undefined;
		cleanup();
	});

	it("the captain sets, replaces and removes links; digest.set keeps them; the user can too", async () => {
		const world = new FakePiWorld();
		h = await boot(home, { world });
		await h.client.request("captain.create", { name: "Board", purpose: "p", firstMessage: "hi" });
		await waitFor(() => h?.supervisor.thread("board-captain").state === "idle");
		const captain = await h.child("captain", "board-captain");

		const first = await captain.request("digest.deployment", {
			set: { url: "https://old.workers.dev", label: "prod" },
		});
		assert.equal(first.deployment?.label, "prod");
		const changed = h.event("digest.changed", (e) => e.digest.deployments?.[0]?.url === PROD);
		const second = await captain.request("digest.deployment", { set: { url: PROD, label: "prod", note: "main" } });
		assert.deepEqual(
			second.digest.deployments?.map((d) => d.url),
			[PROD],
		);
		await changed;

		await captain.request("digest.set", { digest: { headline: "Deployed" } });
		const md = readFileSync(h.ctx.store.captainPaths("board").digestMd, "utf8");
		assert.match(md, new RegExp(`- prod: <${PROD}> — main`));

		await assert.rejects(
			captain.request("digest.deployment", { set: { url: "ftp://x.dev" } }),
			(e: HelmError) => e.code === ErrorCode.InvalidParams,
		);
		await assert.rejects(captain.request("digest.deployment", {}), /pass set or remove/);

		// The user (a cli connection) adds a docs link and removes prod.
		await h.client.request("digest.deployment", {
			captainId: "board",
			set: { url: "https://docs.dev", label: "docs" },
		});
		const removed = await h.client.request("digest.deployment", { captainId: "board", remove: "PROD" });
		assert.equal(removed.removed, true);
		assert.deepEqual(
			removed.digest.deployments?.map((d) => d.label),
			["docs"],
		);
		const none = await h.client.request("digest.deployment", { captainId: "board", remove: "staging" });
		assert.equal(none.removed, false);
		const got = await h.client.request("digest.get", {});
		assert.match(got.markdown, /Live: docs <https:\/\/docs.dev>/);
	});
});
