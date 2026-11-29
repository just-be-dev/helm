/**
 * helmd's one-call router (`routing.suggest`, docs/proposals/dispatch-routing.md phase 1): the
 * prompt and answer parsing, the plugin (model answer, `unclear` with and without the sticky
 * fallback, failures and timeouts, no captains, the suggestion record), and `helm routing report`.
 */

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { formatRoutingReport, routingReport } from "../../src/cli/routing.ts";
import { buildRoutePrompt, parseRouteAnswer, routerPlugin } from "../../src/daemon/routing/index.ts";
import type { ModelCall, ModelRunner } from "../../src/daemon/work/summarize.ts";
import { ErrorCode, type HelmError, METHOD_ROLES } from "../../src/protocol/index.ts";
import type { RoutingSuggestionRecord } from "../../src/protocol/model.ts";
import { tempHome } from "../helpers.ts";
import { boot, type Harness } from "../supervisor/harness.ts";

const captains = [
	{ id: "board", name: "Board", alias: "b" },
	{ id: "docs", name: "Docs" },
];

describe("router prompt", () => {
	it("parses a captain by id, name or alias, unclear, new, and rejects the rest", () => {
		assert.deepEqual(parseRouteAnswer('{"route":"board","why":"e2e"}', captains), {
			ok: true,
			answer: { route: "board", why: "e2e" },
		});
		assert.deepEqual(parseRouteAnswer('Sure: {"route": "@B"}', captains), { ok: true, answer: { route: "board" } });
		assert.deepEqual(parseRouteAnswer('{"route":"Docs"}', captains), { ok: true, answer: { route: "docs" } });
		assert.deepEqual(parseRouteAnswer('{"route":"unclear"}', captains), { ok: true, answer: { route: "unclear" } });
		assert.deepEqual(parseRouteAnswer('{"route":"new"}', captains), { ok: true, answer: { route: "new" } });
		assert.equal(parseRouteAnswer('{"route":"garden"}', captains).ok, false);
		assert.equal(parseRouteAnswer("board", captains).ok, false);
		assert.equal(parseRouteAnswer('{"why":"x"}', captains).ok, false);
	});

	it("shows every captain's purpose, headline, needs-you and done items, the turns and corrections", () => {
		const now = Date.parse("2026-11-25T10:00:00Z");
		const prompt = buildRoutePrompt({
			now,
			captains: [
				{
					id: "helm",
					name: "Helm",
					purpose: "Set up Cloudflare OAuth",
					headline: "Feed polish",
					needsYou: ["pick a colour"],
					done: ["merged the feed"],
					lastSpokeAt: now - 120_000,
				},
				{ id: "docs", name: "Docs", purpose: "User docs", needsYou: [], done: [] },
			],
			recent: [
				{ at: now - 300_000, from: "user", to: "helm", text: "make the feed compact" },
				{ at: now - 200_000, from: "helm", text: "Done: compact cards." },
			],
			corrections: [{ text: "the changelog", fromCaptainId: "helm", toCaptainId: "docs" }],
			message: "and the dark theme",
		});
		for (const want of [
			"Set up Cloudflare OAuth",
			"Feed polish",
			"pick a colour",
			"merged the feed",
			"make the feed compact",
			"Done: compact cards.",
			"the changelog",
			"and the dark theme",
		])
			assert.ok(prompt.includes(want), `prompt has "${want}"`);
	});
});

describe("routing.suggest", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness | undefined;
	let clock: number;
	let calls: ModelCall[];
	let answer: (call: ModelCall, signal: AbortSignal) => Promise<{ text: string; costUsd: number }>;

	const runner: ModelRunner = (call, signal) => {
		calls.push(call);
		return answer(call, signal);
	};

	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-rt-"));
		clock = Date.now();
		calls = [];
		answer = async () => ({ text: '{"route":"board","why":"the e2e test is Board\'s"}', costUsd: 0.003 });
	});

	afterEach(async () => {
		await h?.close();
		h = undefined;
		cleanup();
	});

	async function start(config: Record<string, unknown> = {}): Promise<Harness> {
		h = await boot(home, {
			config: { router: { model: "anthropic/claude-sonnet-5-5", suggestTimeoutMs: 300, ...config } },
			plugins: [routerPlugin({ runner, now: () => clock })],
		});
		return h;
	}

	async function suggest(text: string, extra: Record<string, unknown> = {}): Promise<RoutingSuggestionRecord> {
		return (await h!.client.request("routing.suggest", { messageId: `m-${text.length}`, text, ...extra })).record;
	}

	it("is a Dispatch method", () => {
		assert.deepEqual(METHOD_ROLES["routing.suggest"], ["dispatch"]);
	});

	it("routes on the model's answer, with no tools or session, and logs a suggestion record", async () => {
		const h = await start();
		await h.client.request("captain.create", { name: "Board", purpose: "The board app: UI and e2e tests" });
		await h.client.request("captain.create", { name: "Docs", purpose: "User documentation" });
		const record = await suggest("the e2e test flakes", { mode: "shadow", hasImages: true });
		assert.equal(record.target, "board");
		assert.equal(record.modelTarget, "board");
		assert.equal(record.guessed, undefined);
		assert.equal(record.mode, "shadow");
		assert.equal(record.model, "anthropic/claude-sonnet-5-5");
		assert.equal(record.costUsd, 0.003);
		assert.match(String(record.why), /Board's/);
		assert.equal(calls.length, 1);
		assert.equal(calls[0]?.sessionFile, undefined, "a routing call keeps no session");
		assert.match(calls[0]!.prompt, /The board app: UI and e2e tests/);
		assert.match(calls[0]!.prompt, /User documentation/);
		assert.match(calls[0]!.prompt, /the e2e test flakes/);
		const logged = h.ctx.routing.recent(10, "suggestion");
		assert.equal(logged.length, 1);
		assert.deepEqual(logged[0], record);
	});

	it("unclear goes to the captain last written to within router.stickyMinutes, marked guessed", async () => {
		const h = await start({ stickyMinutes: 30 });
		await h.client.request("captain.create", { name: "Board", purpose: "p" });
		await h.client.request("captain.create", { name: "Docs", purpose: "q" });
		await h.client.request("captain.send", { captainId: "docs", text: "update the changelog" });
		await h.event("captain.message", (e) => e.captainId === "docs" && e.source === "user");
		answer = async () => ({ text: '{"route":"unclear"}', costUsd: 0.002 });
		const sticky = await suggest("and the readme too");
		assert.equal(sticky.modelTarget, "unclear");
		assert.equal(sticky.target, "docs");
		assert.equal(sticky.guessed, true);
		assert.match(calls[0]!.prompt, /update the changelog/, "the last turns are in the prompt");

		// 31 minutes later nobody is sticky: unclear stays unclear (Dispatch asks the user).
		clock += 31 * 60_000;
		const later = await suggest("and the other thing");
		assert.equal(later.target, "unclear");
		assert.equal(later.guessed, undefined);
	});

	it("a failed call, a bad answer and a timeout fall back like unclear and record the error", async () => {
		const h = await start({ stickyMinutes: 30 });
		await h.client.request("captain.create", { name: "Board", purpose: "p" });
		await h.client.request("captain.send", { captainId: "board", text: "fix it" });
		await h.event("captain.message", (e) => e.source === "user");

		answer = async () => {
			throw new Error("model down");
		};
		const failed = await suggest("one");
		assert.equal(failed.error, "model down");
		assert.equal(failed.target, "board");
		assert.equal(failed.guessed, true);

		answer = async () => ({ text: '{"route":"garden"}', costUsd: 0 });
		const bad = await suggest("two!");
		assert.match(String(bad.error), /unknown captain/);
		assert.equal(bad.target, "board");

		let aborted = false;
		answer = (_call, signal) =>
			new Promise((_, reject) => {
				signal.addEventListener("abort", () => {
					aborted = true;
					reject(new Error("aborted"));
				});
			});
		const slow = await suggest("three!!");
		assert.match(String(slow.error), /no answer within 300 ms/);
		assert.equal(slow.target, "board");
		assert.ok(aborted, "the call is cancelled on timeout");
	});

	it("`new` and no captains at all are Helm's (the Dispatch model creates a captain)", async () => {
		const h = await start();
		const none = await suggest("start a garden planner");
		assert.equal(none.target, "helm");
		assert.equal(calls.length, 0, "no model call without captains");
		await h.client.request("captain.create", { name: "Board", purpose: "p" });
		answer = async () => ({ text: '{"route":"new"}', costUsd: 0 });
		const fresh = await suggest("start a garden planner");
		assert.equal(fresh.modelTarget, "helm");
		assert.equal(fresh.target, "helm");
	});

	it("rejects a call without messageId or text", async () => {
		const h = await start();
		await assert.rejects(
			// SAFETY: deliberately malformed params; the handler must reject them.
			h.client.request("routing.suggest", { text: "x" } as unknown as { messageId: string; text: string }),
			(e: HelmError) => e.code === ErrorCode.InvalidParams,
		);
	});
});

describe("helm routing report", () => {
	const line = (r: Record<string, unknown>) => JSON.stringify(r);
	const T = (min: number) => new Date(Date.parse("2026-11-25T10:00:00Z") + min * 60_000).toISOString();

	it("compares each suggestion with where the message went; a correction wins", () => {
		const text = [
			// Agrees with the classifier.
			line({
				kind: "suggestion",
				time: T(0),
				messageId: "a",
				text: "fix e2e",
				mode: "shadow",
				target: "board",
				modelTarget: "board",
				model: "m",
				latencyMs: 900,
				costUsd: 0.003,
			}),
			line({ kind: "decision", time: T(0), messageId: "a", text: "fix e2e", step: "classifier", target: "board" }),
			// Unclear, sticky right; the Dispatch model routed it after an escalation.
			line({
				kind: "suggestion",
				time: T(1),
				messageId: "b",
				text: "and docs",
				mode: "shadow",
				target: "docs",
				modelTarget: "unclear",
				guessed: true,
				model: "m",
				latencyMs: 1100,
				costUsd: 0.003,
			}),
			line({ kind: "decision", time: T(1), messageId: "b", text: "and docs", step: "escalation" }),
			line({ kind: "decision", time: T(1), messageId: "b", text: "and docs", step: "escalation", target: "docs" }),
			// Wrong; the user moved it with /reroute.
			line({
				kind: "suggestion",
				time: T(2),
				messageId: "c",
				text: "the modal",
				mode: "shadow",
				target: "docs",
				modelTarget: "docs",
				model: "m",
				latencyMs: 2000,
			}),
			line({ kind: "decision", time: T(2), messageId: "c", text: "the modal", step: "classifier", target: "docs" }),
			line({
				kind: "correction",
				time: T(3),
				messageId: "c",
				text: "the modal",
				fromCaptainId: "docs",
				toCaptainId: "board",
			}),
			// Unclear and nobody to fall back on; the Dispatch model answered itself.
			line({
				kind: "suggestion",
				time: T(4),
				messageId: "d",
				text: "hi",
				mode: "shadow",
				target: "unclear",
				modelTarget: "unclear",
				model: "m",
				latencyMs: 800,
			}),
			line({ kind: "decision", time: T(4), messageId: "d", text: "hi", step: "escalation" }),
			// A split message is not compared; a torn line is skipped.
			line({
				kind: "suggestion",
				time: T(5),
				messageId: "e",
				text: "@a x @b y",
				mode: "shadow",
				target: "board",
				model: "m",
				latencyMs: 700,
				error: "x",
			}),
			line({
				kind: "decision",
				time: T(5),
				messageId: "e",
				text: "x",
				step: "address",
				target: "board",
				part: 1,
				parts: 2,
			}),
			'{"kind":"suggest',
			// Before the range.
			line({
				kind: "suggestion",
				time: "2026-11-01T00:00:00Z",
				messageId: "z",
				text: "old",
				mode: "shadow",
				target: "x",
				model: "m",
				latencyMs: 1,
			}),
		].join("\n");
		const r = routingReport(text, Date.parse("2026-11-20T00:00:00Z"));
		assert.equal(r.suggestions, 5);
		assert.equal(r.compared, 4);
		assert.equal(r.agree, 2);
		assert.equal(r.modelAgree, 1);
		assert.equal(r.unclear, 2);
		assert.equal(r.guessedRight, 1);
		assert.equal(r.asked, 1);
		assert.equal(r.wrong, 1);
		assert.equal(r.errors, 1);
		assert.equal(r.latencyMs.max, 2000);
		assert.ok(Math.abs(r.costUsd - 0.006) < 1e-9);
		assert.deepEqual(r.misses, [{ time: T(2), text: "the modal", router: "docs", actual: "board" }]);
		const out = formatRoutingReport(r);
		assert.match(out, /agrees +2 \(50%\)/);
		assert.match(out, /router docs, actual board: the modal/);
	});

	it("says how to start when there are no router calls", () => {
		assert.match(formatRoutingReport(routingReport("", 0)), /"mode": "shadow"/);
	});
});
