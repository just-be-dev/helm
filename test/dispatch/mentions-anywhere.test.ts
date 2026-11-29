import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { decideRoute, needsClassifier, type RouteCaptain, readMentions } from "../../src/extension/dispatch/router.ts";
import { findMentions } from "../../src/extension/dispatch/split.ts";

const ops: RouteCaptain = { id: "ops", name: "Ops", alias: "o", purpose: "Servers", needsYou: [] };
const board: RouteCaptain = { id: "board", name: "Board", alias: "brd", purpose: "The board app", needsYou: [] };
const warp: RouteCaptain = { id: "warp-agent", name: "Warp agent", purpose: "Codemode in Warp", needsYou: [] };
const warpUi: RouteCaptain = { id: "warp-ui", name: "Warp UI", purpose: "Warp's UI", needsYou: [] };
const captains = [ops, board, warp, warpUi];
const config = { minConfidence: 0.7, minMargin: 0.2 };

/** The captain ids each found mention fits. */
const found = (text: string): string[][] => findMentions(text, captains).map((m) => m.captains.map((c) => c.id));
const route = (text: string) => decideRoute({ text, captains, scores: undefined, config });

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
	it("one captain, mentioned once or twice", () => {
		assert.equal(readMentions("ask @ops", captains).kind, "one");
		const twice = readMentions("ask @ops, or @o", captains);
		assert.equal(twice.kind === "one" && twice.captain.id, "ops");
	});
	it("several captains, or one name that fits several", () => {
		const several = readMentions("tell @ops that @brd is done", captains);
		assert.equal(several.kind, "several");
		assert.deepEqual(several.kind === "several" && several.candidates.map((c) => c.id), ["ops", "board"]);
		assert.deepEqual(several.kind === "several" && several.refs, ["ops", "brd"]);
		const ambiguous = readMentions("ask @warp", captains);
		assert.equal(ambiguous.kind, "ambiguous");
		assert.equal(readMentions("ask @warp and @ops", captains).kind, "several");
	});
	it("none: no @, or only unknown names", () => {
		assert.equal(readMentions("rotate the keys", captains).kind, "none");
		assert.equal(readMentions("ask @nobody", captains).kind, "none");
	});
});

describe("decideRoute: mentions anywhere", () => {
	it("a single mid-text mention addresses the message, which is sent as typed", () => {
		const d = route("can you ask @ops to rotate the keys");
		assert.equal(d.action, "route");
		assert.equal(d.action === "route" && d.step, "address");
		assert.equal(d.action === "route" && d.captainId, "ops");
		assert.equal(d.action === "route" && d.text, "can you ask @ops to rotate the keys");
		assert.equal(d.action === "route" && d.mode, "queue");
		assert.equal(needsClassifier("can you ask @ops to rotate the keys", captains), false);
	});
	it("at the end, and with a leading delivery directive", () => {
		const end = route("the keys expire tomorrow @brd");
		assert.equal(end.action === "route" && end.captainId, "board");
		const steer = route("!steer stop, @ops, wrong key");
		assert.equal(steer.action === "route" && steer.captainId, "ops");
		assert.equal(steer.action === "route" && steer.mode, "steer");
		assert.equal(steer.action === "route" && steer.text, "stop, @ops, wrong key");
	});
	it("a leading address still wins and is stripped; later mentions stay references", () => {
		const d = route("@brd ask @ops about the keys");
		assert.equal(d.action === "route" && d.captainId, "board");
		assert.equal(d.action === "route" && d.text, "ask @ops about the keys");
	});
	it("several captains mid-text escalate to the Dispatch model with them as candidates", () => {
		const d = route("tell @ops that @brd is done");
		assert.equal(d.action, "escalate");
		assert.equal(d.action === "escalate" && d.reason, "mentions");
		assert.deepEqual(d.action === "escalate" && d.candidates, ["ops", "board"]);
		assert.equal(d.action === "escalate" && d.text, "tell @ops that @brd is done");
		assert.equal(d.action === "escalate" && d.note, "mentions @ops, @brd");
		assert.equal(needsClassifier("tell @ops that @brd is done", captains), false);
	});
	it("a mid-text name that fits several captains asks which", () => {
		const d = route("ask @warp about it");
		assert.equal(d.action === "escalate" && d.reason, "ambiguous-address");
		assert.deepEqual(d.action === "escalate" && d.candidates, ["warp-agent", "warp-ui"]);
	});
	it("an unknown, email, URL or code mention leaves the message to the classifier", () => {
		for (const text of ["ping @nobody about it", "mail me@ops.com", "see https://x.dev/@ops", "run `deploy @ops`"]) {
			assert.equal(needsClassifier(text, captains), true, text);
			assert.equal(route(text).action, "escalate", text);
			assert.equal((route(text) as { reason: string }).reason, "classifier-unavailable", text);
		}
	});
	it("sentence-start mentions of two captains still split", () => {
		assert.equal(route("@ops rotate the keys. @brd ship the board.").action, "split");
	});
	it("mid-text mentions take priority over Dispatch's open question, like an address", () => {
		const d = decideRoute({ text: "yes, and ask @ops", captains, scores: undefined, config, pendingQuestion: true });
		assert.equal(d.action === "route" && d.captainId, "ops");
	});
});
