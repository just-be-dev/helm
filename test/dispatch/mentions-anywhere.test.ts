import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { decideRoute, needsClassifier, type RouteAgent, readMentions } from "../../src/extension/dispatch/router.ts";
import { routeHintContent, routeHintDetails } from "../../src/extension/dispatch/prompt.ts";
import { findMentions } from "../../src/extension/dispatch/split.ts";

const ops: RouteAgent = { id: "ops", name: "Ops", alias: "o", purpose: "Servers", needsYou: [] };
const board: RouteAgent = { id: "board", name: "Board", alias: "brd", purpose: "The board app", needsYou: [] };
const warp: RouteAgent = { id: "warp-agent", name: "Warp agent", purpose: "Codemode in Warp", needsYou: [] };
const warpUi: RouteAgent = { id: "warp-ui", name: "Warp UI", purpose: "Warp's UI", needsYou: [] };
const agents = [ops, board, warp, warpUi];
const config = { minConfidence: 0.7, minMargin: 0.2 };

/** The agent ids each found mention fits. */
const found = (text: string): string[][] => findMentions(text, agents).map((m) => m.agents.map((c) => c.id));
const route = (text: string) => decideRoute({ text, agents, scores: undefined, config });

describe("findMentions: where a mention is one", () => {
	it("at the start, in the middle and at the end", () => {
		assert.deepEqual(found("@ops rotate the keys"), [["ops"]]);
		assert.deepEqual(found("can you ask @ops to rotate the keys"), [["ops"]]);
		assert.deepEqual(found("rotate the keys @ops"), [["ops"]]);
	});
	it("after punctuation or a newline, and before closing punctuation", () => {
		assert.deepEqual(found("keys expire soon,@ops"), [["ops"]]);
		assert.deepEqual(found("rotate the keys (cc @ops)"), [["ops"]]);
		assert.deepEqual(found('she said "@ops" should'), [["ops"]]);
		assert.deepEqual(found("rotate the keys.\n@ops"), [["ops"]]);
		assert.deepEqual(found("is that yours, @ops?"), [["ops"]]);
		assert.deepEqual(found("thanks @ops."), [["ops"]]);
	});
	it("by alias or name, case-insensitively, like a leading address", () => {
		assert.deepEqual(found("ask @O about it"), [["ops"]]);
		assert.deepEqual(found("ask @BRD about it"), [["board"]]);
		assert.deepEqual(found("ask @warp-agent about it"), [["warp-agent"]]);
		assert.deepEqual(found("ask @warp about it"), [["warp-agent", "warp-ui"]], "fits two");
	});
	it("not in an email, a URL, code, a path, or before an apostrophe", () => {
		assert.deepEqual(found("mail me@ops.com or ops@ops"), []);
		assert.deepEqual(found("see https://x.dev/@ops and www.x.dev/@ops"), []);
		assert.deepEqual(found("run `deploy @ops` now"), []);
		assert.deepEqual(found("```\nnpm i @ops\n```\ndone"), []);
		assert.deepEqual(found("import @ops/sdk"), []);
		assert.deepEqual(found("@ops's keys"), []);
	});
	it("an unknown name is plain text", () => {
		assert.deepEqual(found("ping @here about @nobody"), []);
	});
});

describe("readMentions", () => {
	it("one agent, mentioned once or twice", () => {
		assert.equal(readMentions("ask @ops", agents).kind, "one");
		const twice = readMentions("ask @ops, or @o", agents);
		assert.equal(twice.kind === "one" && twice.agent.id, "ops");
	});
	it("several agents, or one name that fits several", () => {
		const several = readMentions("tell @ops that @brd is done", agents);
		assert.equal(several.kind, "several");
		assert.deepEqual(several.kind === "several" && several.candidates.map((c) => c.id), ["ops", "board"]);
		assert.deepEqual(several.kind === "several" && several.refs, ["ops", "brd"]);
		const ambiguous = readMentions("ask @warp", agents);
		assert.equal(ambiguous.kind, "ambiguous");
		assert.equal(readMentions("ask @warp and @ops", agents).kind, "several");
	});
	it("none: no @, or only unknown names", () => {
		assert.equal(readMentions("rotate the keys", agents).kind, "none");
		assert.equal(readMentions("ask @nobody", agents).kind, "none");
	});
});

describe("decideRoute: mentions anywhere", () => {
	it("a single mid-text mention addresses the message, which is sent as typed", () => {
		const d = route("can you ask @ops to rotate the keys");
		assert.equal(d.action, "route");
		assert.equal(d.action === "route" && d.step, "address");
		assert.equal(d.action === "route" && d.agentId, "ops");
		assert.equal(d.action === "route" && d.text, "can you ask @ops to rotate the keys");
		assert.equal(d.action === "route" && d.mode, "queue");
		assert.equal(needsClassifier("can you ask @ops to rotate the keys", agents), false);
	});
	it("at the end, and with a leading delivery directive", () => {
		const end = route("the keys expire tomorrow @brd");
		assert.equal(end.action === "route" && end.agentId, "board");
		const steer = route("!steer stop, @ops, wrong key");
		assert.equal(steer.action === "route" && steer.agentId, "ops");
		assert.equal(steer.action === "route" && steer.mode, "steer");
		assert.equal(steer.action === "route" && steer.text, "stop, @ops, wrong key");
	});
	it("a leading address still wins and is stripped; later mentions stay references", () => {
		const d = route("@brd ask @ops about the keys");
		assert.equal(d.action === "route" && d.agentId, "board");
		assert.equal(d.action === "route" && d.text, "ask @ops about the keys");
	});
	it("several agents mid-text escalate to the Orchestrator model with them as candidates", () => {
		const d = route("tell @ops that @brd is done");
		assert.equal(d.action, "escalate");
		assert.equal(d.action === "escalate" && d.reason, "mentions");
		assert.deepEqual(d.action === "escalate" && d.candidates, ["ops", "board"]);
		assert.equal(d.action === "escalate" && d.text, "tell @ops that @brd is done");
		assert.equal(d.action === "escalate" && d.note, "mentions @ops, @brd");
		assert.equal(needsClassifier("tell @ops that @brd is done", agents), false);
	});
	it("a mid-text name that fits several agents asks which", () => {
		const d = route("ask @warp about it");
		assert.equal(d.action === "escalate" && d.reason, "ambiguous-address");
		assert.deepEqual(d.action === "escalate" && d.candidates, ["warp-agent", "warp-ui"]);
	});
	it("an unknown, email, URL or code mention leaves the message to the classifier", () => {
		for (const text of ["ping @nobody about it", "mail me@ops.com", "see https://x.dev/@ops", "run `deploy @ops`"]) {
			assert.equal(needsClassifier(text, agents), true, text);
			assert.equal(route(text).action, "escalate", text);
			assert.equal((route(text) as { reason: string }).reason, "classifier-unavailable", text);
		}
	});
	it("sentence-start mentions of two agents still split", () => {
		assert.equal(route("@ops rotate the keys. @brd ship the board.").action, "split");
	});
	it("mid-text mentions take priority over Dispatch's open question, like an address", () => {
		const d = decideRoute({ text: "yes, and ask @ops", agents, scores: undefined, config, pendingQuestion: true });
		assert.equal(d.action === "route" && d.agentId, "ops");
	});
});

describe("the hint for an ambiguous address", () => {
	it("offers the candidates and a new agent by the typed name", () => {
		const d = route("@warp set up the repo");
		assert.ok(d.action === "escalate");
		const hint = routeHintContent(routeHintDetails(d, "m1", agents), agents);
		assert.match(hint, /three choices: warp-agent or warp-ui, or a new agent named "warp"/u);
		assert.match(hint, /helm_agent_create with name "warp"/u);
		assert.match(hint, /helm_route with messageId m1/u);
	});
	it("does not for other reasons", () => {
		const d = route("tell @ops and @board to sync");
		assert.ok(d.action === "escalate");
		assert.doesNotMatch(routeHintContent(routeHintDetails(d, "m1", agents), agents), /three choices/u);
	});
});
