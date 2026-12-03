/**
 * The classifier: what it is asked, how answers are read, and every failure path. The Workers AI
 * tests run Pi's real System One transport (pi-ai 1.5.2) against a fake `fetch` with response
 * shapes from Pi's source and Cloudflare's docs (Clef output schema), since no Cloudflare
 * credentials exist here.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ClassifierApi, ClassifierModel, ClassifierResult } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai";
import { cloudflareWorkersAIProvider } from "@earendil-works/pi-ai/providers/cloudflare-workers-ai";
import {
	addClefSelector,
	buildClassifierContext,
	type ClassifierRegistry,
	PiRegistryClassifier,
	parseClassifierResult,
	type RouteInput,
	unavailableReason,
} from "../../src/extension/dispatch/classifier.ts";

const NOW = Date.parse("2026-03-01T12:00:00Z");

function input(message: string): RouteInput {
	return {
		message,
		now: NOW,
		captains: [
			{
				id: "board",
				name: "Board",
				alias: "b",
				purpose: "The board web app",
				headline: "Inspector restyle done; PR #41 open",
				needsYou: ["Merge PR #41?"],
				lastSpokeAt: NOW - 2 * 60_000,
			},
			{ id: "docs", name: "Docs", purpose: "User documentation", needsYou: [] },
		],
		lastSpeaker: {
			captainId: "board",
			at: NOW - 2 * 60_000,
			text: "Tests are green. Shall I merge PR #41?",
			asked: true,
		},
		recent: [
			{ from: "user", to: "board", text: "finish the inspector restyle", at: NOW - 30 * 60_000 },
			{ from: "board", text: "Tests are green. Shall I merge PR #41?", at: NOW - 2 * 60_000, asked: true },
		],
		corrections: [{ text: "update the changelog", fromCaptainId: "board", toCaptainId: "docs" }],
	};
}

function result(answers: ClassifierResult["answers"], extra: Partial<ClassifierResult> = {}): ClassifierResult {
	return {
		api: "cloudflare-workers-ai-system-one",
		provider: "cloudflare-workers-ai",
		model: "@cf/cloudflare/clef-flash",
		answers,
		stopReason: "stop",
		timestamp: 0,
		...extra,
	};
}

describe("classifier: the question", () => {
	it("asks a choice over captain ids plus helm and unclear, with names, purposes and headlines", () => {
		const ctx = buildClassifierContext(input("yes, merge it"));
		const q = ctx.questions.route;
		assert.equal(q?.type, "choice");
		assert.deepEqual(Object.keys(q?.type === "choice" ? q.criteria : {}), ["board", "docs", "helm", "unclear"]);
		assert.match(q?.type === "choice" ? (q.criteria.board ?? "") : "", /Board: The board web app.*PR #41/u);
	});

	it("gives a short reply what it needs to reach the captain that just asked", () => {
		const state = buildClassifierContext(input("yes, merge it")).state as Record<string, unknown>;
		assert.equal(state.message, "yes, merge it");
		const last = state.last_captain_to_speak as Record<string, unknown>;
		assert.equal(last.label, "board");
		assert.equal(last.minutes_ago, 2);
		assert.equal(last.asked_user_something, true);
		assert.deepEqual(last.open_needs_you, ["Merge PR #41?"]);
		assert.match(String(last.said), /merge PR #41/u);
		const captains = state.captains as Array<Record<string, unknown>>;
		assert.deepEqual(captains[0]?.needs_you, ["Merge PR #41?"]);
		assert.equal(captains[0]?.last_spoke_to_user_minutes_ago, 2);
		const instructions = buildClassifierContext(input("x")).questions.route?.instructions ?? "";
		assert.match(instructions, /short reply/u);
		assert.match(instructions, /last_captain_to_speak/u);
	});

	it("gives a browser message's page and matched captains as strong evidence", () => {
		const plain = buildClassifierContext(input("make it violet"));
		assert.equal((plain.state as Record<string, unknown>).browser_page, undefined);
		assert.doesNotMatch(plain.questions.route?.instructions ?? "", /browser_page/u);
		const browser = input("make it violet");
		browser.browserPage = {
			url: "http://localhost:5173/settings",
			matched: [{ captainId: "docs", name: "Docs", why: "dev server cwd /Users/me/docs (port 5173)" }],
		};
		const ctx = buildClassifierContext(browser);
		assert.deepEqual((ctx.state as Record<string, unknown>).browser_page, {
			url: "http://localhost:5173/settings",
			matched_captains: [{ label: "docs", why: "dev server cwd /Users/me/docs (port 5173)" }],
		});
		assert.match(ctx.questions.route?.instructions ?? "", /matched_captains.*strong evidence/u);
	});

	it("passes recent conversation and corrections", () => {
		const state = buildClassifierContext(input("x")).state as Record<string, unknown>;
		const recent = state.recent_conversation as Array<Record<string, unknown>>;
		assert.deepEqual(recent[0], { from: "user", text: "finish the inspector restyle", minutes_ago: 30, to: "board" });
		assert.deepEqual(state.past_corrections, [
			{ message: "update the changelog", correct_label: "docs", wrongly_sent_to: "board" },
		]);
	});

	it("bounds the state: long messages and replies are cut", () => {
		const big = input("y".repeat(10_000));
		big.lastSpeaker = { captainId: "board", at: NOW, text: "z".repeat(10_000) };
		const state = buildClassifierContext(big).state as Record<string, unknown>;
		assert.ok(String(state.message).length <= 4000);
		assert.ok(String((state.last_captain_to_speak as Record<string, unknown>).said).length <= 400);
	});
});

describe("classifier: reading answers", () => {
	const allowed = new Set(["board", "docs", "helm", "unclear"]);
	it("accepts a choice with probabilities and drops unknown labels", () => {
		const r = parseClassifierResult(
			result({
				route: {
					type: "choice",
					choice: "board",
					probabilities: { board: 0.9, docs: 0.1, ghost: 0.5 },
					confidence: 0.8,
				},
			}),
			allowed,
		);
		assert.deepEqual(r, { probabilities: { board: 0.9, docs: 0.1 } });
	});

	it("rejects errors, missing answers, wrong types, out-of-range or oversummed probabilities", () => {
		const bad: ClassifierResult[] = [
			result({}, { stopReason: "error", errorMessage: "Cloudflare Workers AI error: bad token" }),
			result({}, { stopReason: "aborted" }),
			result({}),
			result({ route: { type: "bool", probability: 0.4 } }),
			result({ route: { type: "choice", choice: "board", probabilities: { board: 1.5 }, confidence: 1 } }),
			result({ route: { type: "choice", choice: "board", probabilities: { board: 0.9, docs: 0.9 }, confidence: 1 } }),
			result({ route: { type: "choice", choice: "ghost", probabilities: { ghost: 1 }, confidence: 1 } }),
		];
		for (const r of bad) assert.ok("error" in parseClassifierResult(r, allowed), JSON.stringify(r));
	});
});

/** A fake registry with one classifier model and a scripted classify(). */
function fakeRegistry(
	classify: ClassifierRegistry["classify"],
	options: { available?: boolean; models?: string[] } = {},
): ClassifierRegistry & { calls: Array<Parameters<ClassifierRegistry["classify"]>> } {
	const calls: Array<Parameters<ClassifierRegistry["classify"]>> = [];
	const ids = options.models ?? ["@cf/cloudflare/clef-flash"];
	const model = (id: string): ClassifierModel<ClassifierApi> =>
		({
			type: "classifier",
			id,
			name: id,
			api: "cloudflare-workers-ai-system-one",
			provider: "cloudflare-workers-ai",
			baseUrl: "https://api.cloudflare.com/client/v4/accounts/{CLOUDFLARE_ACCOUNT_ID}/ai",
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 24576,
		}) as ClassifierModel<ClassifierApi>;
	return {
		calls,
		findOfType: (_t, provider, id) =>
			provider === "cloudflare-workers-ai" && ids.includes(id) ? model(id) : undefined,
		getAvailableOfType: async () => (options.available === false ? [] : ids.map(model)),
		classify: (...args) => {
			calls.push(args);
			return classify(...args);
		},
	};
}

const CANDIDATES = ["cloudflare-workers-ai/@cf/cloudflare/clef-flash", "typesafe/jev-latest"];
const ok = async () =>
	result({ route: { type: "choice", choice: "board", probabilities: { board: 0.92, docs: 0.08 }, confidence: 0.9 } });

describe("classifier: PiRegistryClassifier", () => {
	it("uses the first available model and returns its scores with label and model", async () => {
		const registry = fakeRegistry(ok);
		const c = new PiRegistryClassifier({ registry, candidates: CANDIDATES, timeoutMs: 1000, env: {} });
		const scores = await c.classify(input("yes, merge it"), new AbortController().signal);
		assert.equal(scores?.label, "clef");
		assert.equal(scores?.model, "cloudflare-workers-ai/@cf/cloudflare/clef-flash");
		assert.deepEqual(scores?.probabilities, { board: 0.92, docs: 0.08 });
		const [, , options] = registry.calls[0]!;
		assert.equal(options?.maxRetries, 0, "no retries inside the routing budget");
		assert.equal(options?.headers, undefined, "no gateway header without CLOUDFLARE_GATEWAY_ID");
	});

	it("sends the cf-aig-gateway-id header when CLOUDFLARE_GATEWAY_ID is set, and says so in describe()", async () => {
		const registry = fakeRegistry(ok);
		const c = new PiRegistryClassifier({
			registry,
			candidates: CANDIDATES,
			timeoutMs: 1000,
			env: { CLOUDFLARE_GATEWAY_ID: "helm-gw" },
		});
		await c.classify(input("x"), new AbortController().signal);
		assert.deepEqual(registry.calls[0]![2]?.headers, { "cf-aig-gateway-id": "helm-gw" });
		const d = await c.describe();
		assert.equal(d.model, "cloudflare-workers-ai/@cf/cloudflare/clef-flash");
		assert.match(d.endpoint ?? "", /AI Gateway "helm-gw"/u);
		assert.deepEqual(
			d.tried.map((t) => t.status),
			["available", "unknown-model"],
		);
	});

	it("sends cf-aig-authorization for an authenticated gateway: CLOUDFLARE_GATEWAY_TOKEN, else Pi's stored gateway credential", async () => {
		const registry = fakeRegistry(ok);
		const c = new PiRegistryClassifier({
			registry,
			candidates: CANDIDATES,
			timeoutMs: 1000,
			env: { CLOUDFLARE_GATEWAY_ID: "helm-gw", CLOUDFLARE_GATEWAY_TOKEN: "gw-token" },
		});
		await c.classify(input("x"), new AbortController().signal);
		assert.deepEqual(registry.calls[0]![2]?.headers, {
			"cf-aig-gateway-id": "helm-gw",
			"cf-aig-authorization": "Bearer gw-token",
		});
		assert.match((await c.describe()).endpoint ?? "", /and cf-aig-authorization/u);

		const stored = fakeRegistry(ok);
		stored.getProviderAuth = async (provider) =>
			provider === "cloudflare-ai-gateway"
				? { auth: { headers: { "cf-aig-authorization": "Bearer stored-key" } }, env: { CLOUDFLARE_GATEWAY_ID: "gw" } }
				: undefined;
		const s = new PiRegistryClassifier({ registry: stored, candidates: CANDIDATES, timeoutMs: 1000, env: {} });
		await s.classify(input("x"), new AbortController().signal);
		assert.equal(stored.calls[0]![2]?.headers?.["cf-aig-authorization"], "Bearer stored-key");

		const none = new PiRegistryClassifier({
			registry: fakeRegistry(ok),
			candidates: CANDIDATES,
			timeoutMs: 1000,
			env: { CLOUDFLARE_GATEWAY_ID: "helm-gw" },
		});
		assert.match((await none.describe()).endpoint ?? "", /no CLOUDFLARE_GATEWAY_TOKEN/u);
	});

	it("reads the gateway id from a stored cloudflare-ai-gateway credential", async () => {
		const registry = fakeRegistry(ok);
		registry.getProviderAuth = async (provider) =>
			provider === "cloudflare-ai-gateway" ? { auth: {}, env: { CLOUDFLARE_GATEWAY_ID: "stored-gw" } } : undefined;
		const c = new PiRegistryClassifier({ registry, candidates: CANDIDATES, timeoutMs: 1000, env: {} });
		await c.classify(input("x"), new AbortController().signal);
		assert.deepEqual(registry.calls[0]![2]?.headers, { "cf-aig-gateway-id": "stored-gw" });
	});

	it("names each skipped candidate and the credentials that would enable it", () => {
		assert.equal(
			unavailableReason([
				{ model: "cloudflare-workers-ai/@cf/cloudflare/clef-flash", status: "no-credentials" },
				{ model: "cloudflare-workers-ai/@cf/cloudflare/clef", status: "no-credentials" },
				{ model: "typesafe/jev-latest", status: "no-credentials" },
				{ model: "nope/x", status: "unknown-model" },
			]),
			"no classifier available: cloudflare-workers-ai/@cf/cloudflare/clef-flash (no credentials), " +
				"cloudflare-workers-ai/@cf/cloudflare/clef (no credentials), typesafe/jev-latest (no credentials), " +
				"nope/x (not in Pi's catalog); set CLOUDFLARE_API_KEY and CLOUDFLARE_ACCOUNT_ID (or run helm cloudflare login), or TYPESAFE_API_KEY " +
				"in Dispatch's environment or in the Helm app's Settings",
		);
		assert.equal(unavailableReason([]), "no classifier available (router.classifiers is empty)");
	});

	it("is unavailable without credentials or without any known model", async () => {
		const noCreds = new PiRegistryClassifier({
			registry: fakeRegistry(ok, { available: false }),
			candidates: CANDIDATES,
			timeoutMs: 1000,
			env: {},
		});
		assert.equal(await noCreds.classify(input("x"), new AbortController().signal), undefined);
		assert.match(noCreds.lastError ?? "", /no classifier available/u);
		assert.match(noCreds.lastError ?? "", /\(no credentials\)/u);
		const none = new PiRegistryClassifier({
			registry: fakeRegistry(ok),
			candidates: ["nope/x"],
			timeoutMs: 1000,
			env: {},
		});
		assert.equal(await none.classify(input("x"), new AbortController().signal), undefined);
	});

	it("gives up after timeoutMs even if the provider ignores the signal", async () => {
		const hang = () => new Promise<ClassifierResult>(() => undefined);
		const c = new PiRegistryClassifier({
			registry: fakeRegistry(hang),
			candidates: CANDIDATES,
			timeoutMs: 50,
			env: {},
		});
		const started = Date.now();
		assert.equal(await c.classify(input("x"), new AbortController().signal), undefined);
		assert.ok(Date.now() - started < 1000);
		assert.match(c.lastError ?? "", /timed out/u);
	});

	it("is unavailable on an error answer, a malformed answer, or a throwing registry", async () => {
		const cases: Array<ClassifierRegistry["classify"]> = [
			async () => result({}, { stopReason: "error", errorMessage: "Cloudflare Workers AI returned 401" }),
			async () => result({ route: { type: "choice", choice: "board", probabilities: {}, confidence: 0 } }),
			async () => {
				throw new Error("boom");
			},
		];
		for (const classify of cases) {
			const c = new PiRegistryClassifier({
				registry: fakeRegistry(classify),
				candidates: CANDIDATES,
				timeoutMs: 500,
				env: {},
			});
			assert.equal(await c.classify(input("x"), new AbortController().signal), undefined);
			assert.ok(c.lastError);
		}
	});
});

/** Pi's real Workers AI classifier (pi-ai 1.5.2) behind the registry interface, with a fake fetch. */
function piAiRegistry(fetchImpl: typeof fetch): ClassifierRegistry {
	const models = createModels();
	models.setProvider(cloudflareWorkersAIProvider());
	return {
		findOfType: (_t, provider, id) => models.getModelOfType("classifier", provider, id),
		getAvailableOfType: async (_t, provider) => models.getModelsOfType("classifier", provider),
		classify: (model, context, options) =>
			models.classify(model, context, {
				...options,
				apiKey: "cf-token",
				env: { CLOUDFLARE_ACCOUNT_ID: "acct123" },
				fetch: fetchImpl,
			}),
	};
}

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("classifier: Pi's Workers AI transport through AI Gateway (recorded shapes)", () => {
	it("posts to the account's /ai/run with the gateway header and reads Clef's answer", async () => {
		const requests: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
		const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
			requests.push({
				url: String(url),
				headers: init?.headers as Record<string, string>,
				body: JSON.parse(String(init?.body)),
			});
			// Cloudflare REST envelope around Clef's output (schema-output.json: model, answers, usage).
			return jsonResponse({
				success: true,
				errors: [],
				messages: [],
				result: {
					model: "clef-flash",
					answers: {
						route: {
							type: "choice",
							choice: "board",
							probabilities: { board: 0.88, docs: 0.04, helm: 0.03, unclear: 0.05 },
							confidence: 0.81,
						},
					},
					usage: { input_tokens: 412, output_tokens: 1 },
				},
			});
		}) as typeof fetch;
		const c = new PiRegistryClassifier({
			registry: piAiRegistry(fetchImpl),
			candidates: ["cloudflare-workers-ai/@cf/cloudflare/clef-flash"],
			timeoutMs: 2000,
			env: { CLOUDFLARE_GATEWAY_ID: "helm-gw", CLOUDFLARE_GATEWAY_TOKEN: "gw-token" },
		});
		const scores = await c.classify(input("yes, merge it"), new AbortController().signal);
		assert.deepEqual(scores?.probabilities, { board: 0.88, docs: 0.04, helm: 0.03, unclear: 0.05 });
		const req = requests[0]!;
		assert.equal(req.url, "https://api.cloudflare.com/client/v4/accounts/acct123/ai/run");
		assert.equal(req.headers["cf-aig-gateway-id"], "helm-gw");
		assert.equal(req.headers["cf-aig-authorization"], "Bearer gw-token", "Pi's real transport passes it on");
		assert.equal(req.headers.authorization, "Bearer cf-token");
		assert.equal(req.body.model, "@cf/cloudflare/clef-flash");
		const body = req.body.input as Record<string, unknown>;
		assert.equal(body.model, "clef-flash", "Clef's model selector, as in Cloudflare's REST examples");
		assert.ok(body.state && body.questions);
	});

	it("falls back to unavailable on Cloudflare errors (HTTP and success:false) and on malformed output", async () => {
		const responses = [
			() => jsonResponse({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }, 403),
			() => jsonResponse({ success: false, errors: [{ code: 5006, message: "bad input" }], result: null }),
			() => jsonResponse({ success: true, result: { model: "clef-flash", answers: { route: { type: "choice" } } } }),
			() => new Response("<html>gateway timeout</html>", { status: 504 }),
		];
		for (const make of responses) {
			const c = new PiRegistryClassifier({
				registry: piAiRegistry((async () => make()) as unknown as typeof fetch),
				candidates: ["cloudflare-workers-ai/@cf/cloudflare/clef-flash"],
				timeoutMs: 2000,
				env: {},
			});
			assert.equal(await c.classify(input("x"), new AbortController().signal), undefined);
			assert.ok(c.lastError, "an error is recorded for the routing log");
		}
	});

	it("addClefSelector only touches Clef envelopes without a selector", () => {
		assert.deepEqual(addClefSelector({ model: "@cf/cloudflare/clef", input: { state: {} } }), {
			model: "@cf/cloudflare/clef",
			input: { model: "clef", state: {} },
		});
		assert.equal(addClefSelector({ model: "@cf/cloudflare/clef-omni", input: {} }), undefined);
		assert.equal(addClefSelector({ model: "typesafe/jev", input: {} }), undefined);
		assert.equal(addClefSelector({ model: "@cf/cloudflare/clef", input: { model: "clef" } }), undefined);
	});
});

describe("classifier: Cloudflare OAuth login", () => {
	const token = { token: "oauth-access-FAKE", accountId: "oauth-acct", expires: Date.now() + 3600_000 };

	it("sends the OAuth token as the request's API key with the login's account, for Workers AI only", async () => {
		const registry = fakeRegistry(ok);
		const c = new PiRegistryClassifier({
			registry,
			candidates: CANDIDATES,
			timeoutMs: 1000,
			env: {},
			cloudflareOAuth: async () => token,
		});
		await c.classify(input("x"), new AbortController().signal);
		const options = registry.calls[0]![2];
		assert.equal(options?.apiKey, "oauth-access-FAKE");
		assert.deepEqual(options?.env, { CLOUDFLARE_ACCOUNT_ID: "oauth-acct" });
		assert.match((await c.describe()).auth ?? "", /Cloudflare OAuth login \(account oauth-acct\)/u);
	});

	it("makes Workers AI available with no stored API key", async () => {
		const registry = fakeRegistry(ok, { available: false });
		const without = new PiRegistryClassifier({ registry, candidates: CANDIDATES, timeoutMs: 1000, env: {} });
		assert.equal(await without.classify(input("x"), new AbortController().signal), undefined);
		const c = new PiRegistryClassifier({
			registry: fakeRegistry(ok, { available: false }),
			candidates: CANDIDATES,
			timeoutMs: 1000,
			env: {},
			cloudflareOAuth: async () => token,
		});
		assert.equal((await c.classify(input("x"), new AbortController().signal))?.label, "clef");
	});

	it("falls back to the API key when there is no login or its refresh fails", async () => {
		for (const cloudflareOAuth of [
			async () => undefined,
			async () => {
				throw new Error("token endpoint answered 400 invalid_grant");
			},
		]) {
			const registry = fakeRegistry(ok);
			const c = new PiRegistryClassifier({
				registry,
				candidates: CANDIDATES,
				timeoutMs: 1000,
				env: {},
				cloudflareOAuth,
			});
			assert.equal((await c.classify(input("x"), new AbortController().signal))?.label, "clef");
			assert.equal(registry.calls[0]![2]?.apiKey, undefined, "Pi's stored API key is used");
			assert.match((await c.describe()).auth ?? "", /^Cloudflare API key/u);
		}
	});

	it("reaches Pi's real Workers AI transport as Authorization: Bearer on the login's account", async () => {
		const requests: Array<{ url: string; headers: Record<string, string> }> = [];
		const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
			requests.push({ url: String(url), headers: init?.headers as Record<string, string> });
			return jsonResponse({
				success: true,
				result: {
					model: "clef-flash",
					answers: { route: { type: "choice", choice: "board", probabilities: { board: 0.9 }, confidence: 0.9 } },
				},
			});
		}) as typeof fetch;
		const models = createModels();
		models.setProvider(cloudflareWorkersAIProvider());
		const registry: ClassifierRegistry = {
			findOfType: (_t, provider, id) => models.getModelOfType("classifier", provider, id),
			getAvailableOfType: async () => [],
			classify: (model, context, options) => models.classify(model, context, { ...options, fetch: fetchImpl }),
		};
		const c = new PiRegistryClassifier({
			registry,
			candidates: ["cloudflare-workers-ai/@cf/cloudflare/clef-flash"],
			timeoutMs: 2000,
			env: {},
			cloudflareOAuth: async () => token,
		});
		const scores = await c.classify(input("x"), new AbortController().signal);
		assert.equal(scores?.probabilities.board, 0.9);
		assert.equal(requests[0]?.url, "https://api.cloudflare.com/client/v4/accounts/oauth-acct/ai/run");
		assert.equal(requests[0]?.headers.authorization, "Bearer oauth-access-FAKE");
	});
});
