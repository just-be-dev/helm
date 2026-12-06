import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	decideRoute,
	matchAgents,
	needsClassifier,
	parseAddress,
	type RouteAgent,
	type RouteScores,
} from "../../src/extension/dispatch/router.ts";

const board: RouteAgent = { id: "board", name: "Board", alias: "b", purpose: "The board web app", needsYou: [] };
const warp: RouteAgent = { id: "warp-agent", name: "Warp agent", purpose: "Codemode in Warp", needsYou: [] };
const gate: RouteAgent = { id: "gatekeeper", name: "Gatekeeper", purpose: "Auth service", needsYou: [] };
const agents = [board, warp, gate];
const config = { minConfidence: 0.7, minMargin: 0.2 };
const scores = (probabilities: Record<string, number>): RouteScores => ({ label: "clef", probabilities });

describe("router: address", () => {
	it("matches alias, slug, start of name, and a whole word of the name", () => {
		assert.deepEqual(
			matchAgents("b", agents).map((c) => c.id),
			["board"],
		);
		assert.deepEqual(
			matchAgents("warp-agent", agents).map((c) => c.id),
			["warp-agent"],
		);
		assert.deepEqual(
			matchAgents("gate", agents).map((c) => c.id),
			["gatekeeper"],
		);
		assert.deepEqual(
			matchAgents("agent", agents).map((c) => c.id),
			["warp-agent"],
		);
		assert.deepEqual(matchAgents("x", agents), []);
	});

	it("an exact alias wins over prefixes; ambiguous prefixes return every match", () => {
		const bo = { ...gate, id: "bonsai", name: "Bonsai", alias: undefined } as RouteAgent;
		assert.deepEqual(
			matchAgents("bo", [board, bo]).map((c) => c.id),
			["board", "bonsai"],
		);
		assert.deepEqual(
			matchAgents("b", [board, bo]).map((c) => c.id),
			["board"],
		);
	});

	it('parses @alias, captain=Name and captain="Two words", with !queue/!steer in either order', () => {
		const a = parseAddress("@board fix the flaky e2e test", agents);
		assert.equal(a.kind, "match");
		assert.equal(a.kind === "match" && a.agent.id, "board");
		assert.equal(a.body, "fix the flaky e2e test");
		assert.equal(a.mode, undefined);

		const b = parseAddress('captain="Warp agent" ship it', agents);
		assert.equal(b.kind === "match" && b.agent.id, "warp-agent");
		assert.equal(b.body, "ship it");

		const c = parseAddress("@b, !steer stop that", agents);
		assert.equal(c.kind === "match" && c.agent.id, "board");
		assert.equal(c.mode, "steer");
		assert.equal(c.body, "stop that");

		const d = parseAddress("!queue captain=gatekeeper: rotate keys", agents);
		assert.equal(d.kind === "match" && d.agent.id, "gatekeeper");
		assert.equal(d.mode, "queue");
		assert.equal(d.body, "rotate keys");

		const e = parseAddress('agent="Warp agent" ship it', agents);
		assert.equal(e.kind === "match" && e.agent.id, "warp-agent", "agent= is the new name; captain= stays an alias");
		assert.equal(e.body, "ship it");
	});

	it("an @name or captain= that names no captain is an unknown address; @types/node and @board's are text", () => {
		const a = parseAddress("@types/node is broken again", agents);
		assert.equal(a.kind, "none");
		assert.equal(a.body, "@types/node is broken again");
		assert.equal(parseAddress("@board's tests fail", agents).kind, "none");
		const b = parseAddress("captain=Nobody do it", agents);
		assert.equal(b.kind, "unknown");
		const c = parseAddress("@release-notes, !steer write them", agents);
		assert.equal(c.kind === "unknown" && c.ref, "release-notes");
		assert.equal(c.body, "write them");
		assert.equal(c.mode, "steer");
	});

	it("needsClassifier: only unaddressed text with captains", () => {
		assert.equal(needsClassifier("fix the test", agents), true);
		assert.equal(needsClassifier("@board fix the test", agents), false);
		assert.equal(needsClassifier("fix the test", []), false);
		assert.equal(needsClassifier("", agents), false);
	});
});

describe("router: decision", () => {
	it("routes an addressed message without the classifier, default mode queue", () => {
		const d = decideRoute({ text: "@board fix it", agents, scores: undefined, config });
		assert.deepEqual(d, { action: "route", step: "address", agentId: "board", text: "fix it", mode: "queue" });
	});

	it("rejects an address with nothing to send", () => {
		assert.equal(decideRoute({ text: "@board", agents, scores: undefined, config }).action, "reject");
	});

	it("routes on a confident classifier with enough margin", () => {
		const d = decideRoute({
			text: "the e2e test flakes",
			agents,
			scores: scores({ board: 0.9, "warp-agent": 0.05, helm: 0.03, unclear: 0.02 }),
			config,
		});
		assert.equal(d.action, "route");
		assert.equal(d.action === "route" && d.step, "classifier");
		assert.equal(d.action === "route" && d.agentId, "board");
		assert.equal(d.action === "route" && d.probability, 0.9);
	});

	it("escalates below minConfidence or minMargin (fails toward asking)", () => {
		const low = decideRoute({ text: "x", agents, scores: scores({ board: 0.65, unclear: 0.35 }), config });
		assert.equal(low.action === "escalate" && low.reason, "low-confidence");
		const close = decideRoute({ text: "x", agents, scores: scores({ board: 0.72, gatekeeper: 0.55 }), config });
		assert.equal(close.action === "escalate" && close.reason, "low-confidence");
		assert.deepEqual(close.action === "escalate" && close.candidates, ["board", "gatekeeper"]);
		const exact = decideRoute({ text: "x", agents, scores: scores({ board: 0.7, gatekeeper: 0.5 }), config });
		assert.equal(exact.action, "route", "exactly at both thresholds routes");
	});

	it("escalates on helm, unclear, no captains, images without text, and an unavailable classifier", () => {
		assert.equal(
			(decideRoute({ text: "status?", agents, scores: scores({ helm: 0.95 }), config }) as { reason: string }).reason,
			"helm",
		);
		assert.equal(
			(
				decideRoute({ text: "hm", agents, scores: scores({ unclear: 0.8, board: 0.2 }), config }) as {
					reason: string;
				}
			).reason,
			"unclear",
		);
		assert.equal(
			(decideRoute({ text: "build me a thing", agents: [], scores: undefined, config }) as { reason: string }).reason,
			"no-agents",
		);
		assert.equal(
			(
				decideRoute({ text: "", agents, scores: undefined, config, hasImages: true }) as {
					reason: string;
				}
			).reason,
			"images",
		);
		assert.equal(
			(decideRoute({ text: "fix it", agents, scores: "unavailable", config }) as { reason: string }).reason,
			"classifier-unavailable",
		);
	});

	it("ignores labels the question did not ask about and NaN probabilities", () => {
		const d = decideRoute({
			text: "x",
			agents,
			scores: scores({ ghost: 0.99, board: Number.NaN, gatekeeper: 0.8, unclear: 0.1 }),
			config,
		});
		assert.equal(d.action === "route" && d.agentId, "gatekeeper");
		const none = decideRoute({ text: "x", agents, scores: scores({ ghost: 1 }), config });
		assert.equal(none.action === "escalate" && none.reason, "classifier-unavailable");
	});

	it("a captain whose id is a reserved label is still routable", () => {
		const helmAgent: RouteAgent = { id: "helm", name: "Helm dev", purpose: "Working on Helm", needsYou: [] };
		const d = decideRoute({
			text: "x",
			agents: [helmAgent],
			scores: scores({ "agent-helm": 0.9, helm: 0.05 }),
			config,
		});
		assert.equal(d.action === "route" && d.agentId, "helm");
	});

	it("an ambiguous address escalates with candidates; an unknown one creates the captain", () => {
		const bo: RouteAgent = { id: "bonsai", name: "Bonsai", purpose: "Trees", needsYou: [] };
		const d = decideRoute({ text: "@bo hi", agents: [board, bo], scores: undefined, config });
		assert.equal(d.action === "escalate" && d.reason, "ambiguous-address");
		assert.deepEqual(d.action === "escalate" && d.candidates, ["board", "bonsai"]);
		const u = decideRoute({ text: "captain=Nobody hi", agents, scores: undefined, config });
		assert.deepEqual(u, { action: "create", step: "address", ref: "Nobody", text: "hi", mode: "queue" });
		const at = decideRoute({ text: "@notes !steer add a tag", agents: [], scores: undefined, config });
		assert.deepEqual(at, { action: "create", step: "address", ref: "notes", text: "add a tag", mode: "steer" });
		assert.equal(decideRoute({ text: "@notes", agents, scores: undefined, config }).action, "reject");
		const img = decideRoute({ text: "@notes look", agents, scores: undefined, config, hasImages: true });
		assert.deepEqual(img, { action: "create", step: "address", ref: "notes", text: "look", mode: "queue" });
	});
});

describe("router: images", () => {
	it("an addressed message with images routes to the captain, also with no text", () => {
		const d = decideRoute({ text: "@board see this", agents, scores: undefined, config, hasImages: true });
		assert.deepEqual(d, { action: "route", step: "address", agentId: "board", text: "see this", mode: "queue" });
		const only = decideRoute({ text: "@board", agents, scores: undefined, config, hasImages: true });
		assert.deepEqual(only, { action: "route", step: "address", agentId: "board", text: "", mode: "queue" });
		const create = decideRoute({ text: "@designs", agents, scores: undefined, config, hasImages: true });
		assert.deepEqual(create, { action: "create", step: "address", ref: "designs", text: "", mode: "queue" });
	});

	it("a classified message with images routes like one without", () => {
		const d = decideRoute({
			text: "this layout is broken",
			agents,
			scores: scores({ board: 0.9, unclear: 0.1 }),
			config,
			hasImages: true,
		});
		assert.equal(d.action === "route" && d.agentId, "board");
		assert.equal(d.action === "route" && d.step, "classifier");
	});

	it("images with no text and no address go to the Dispatch model; an empty message is rejected", () => {
		const d = decideRoute({ text: "", agents, scores: undefined, config, hasImages: true });
		assert.equal(d.action === "escalate" && d.reason, "images");
		assert.equal(decideRoute({ text: "", agents, scores: undefined, config }).action, "reject");
	});
});
