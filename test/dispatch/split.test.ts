import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	decideRoute,
	needsClassifier,
	type RouteCaptain,
	type RouteScores,
} from "../../src/extension/dispatch/router.ts";
import { type MentionSplit, maskCode, partText, splitByMentions } from "../../src/extension/dispatch/split.ts";
import { frameSplitPart } from "../../src/protocol/split.ts";

const helm: RouteCaptain = { id: "helm", name: "Helm", purpose: "The Helm codebase", needsYou: [] };
const cantrip: RouteCaptain = { id: "cantrip", name: "cantrip", purpose: "The cantrip library", needsYou: [] };
const ops: RouteCaptain = { id: "ops", name: "Ops", alias: "o", purpose: "Servers", needsYou: [] };
const warp: RouteCaptain = { id: "warp-agent", name: "Warp agent", purpose: "Codemode in Warp", needsYou: [] };
const warpUi: RouteCaptain = { id: "warp-ui", name: "Warp UI", purpose: "Warp's UI", needsYou: [] };
const captains = [helm, cantrip, ops, warp, warpUi];

/** [target, segment, mode?] per part: captain id, or `new:<name>`. */
function parts(split: MentionSplit | undefined): Array<[string, string, string?]> | undefined {
	return split?.parts.map((p) => {
		const target = p.target.kind === "captain" ? p.target.captain.id : `new:${p.target.name}`;
		return p.mode ? [target, p.segment, p.mode] : [target, p.segment];
	});
}
const split = (text: string) => splitByMentions(text, captains);

describe("split by mentions: what splits", () => {
	it("splits at mentions that start sentences", () => {
		const s = split("@helm fix the modal wrap. @cantrip bump the deps.");
		assert.equal(s?.preamble, "");
		assert.deepEqual(parts(s), [
			["helm", "fix the modal wrap."],
			["cantrip", "bump the deps."],
		]);
	});

	it("splits at mentions that start lines, with or without list markers", () => {
		assert.deepEqual(parts(split("@helm fix the wrap\n@cantrip bump the deps")), [
			["helm", "fix the wrap"],
			["cantrip", "bump the deps"],
		]);
		assert.deepEqual(parts(split("Two things:\n- @helm fix the wrap\n- @cantrip bump the deps")), [
			["helm", "fix the wrap"],
			["cantrip", "bump the deps"],
		]);
		assert.deepEqual(parts(split("1. @helm one\n2) @ops two\n  * @cantrip three")), [
			["helm", "one"],
			["ops", "two"],
			["cantrip", "three"],
		]);
	});

	it("after ! ? and closing quotes or brackets", () => {
		assert.deepEqual(parts(split("@helm is it broken? @ops restart it!")), [
			["helm", "is it broken?"],
			["ops", "restart it!"],
		]);
		assert.deepEqual(parts(split('@helm say "done." @ops ok')), [
			["helm", 'say "done."'],
			["ops", "ok"],
		]);
		assert.deepEqual(parts(split("@helm (see the log.) @ops ok")), [
			["helm", "(see the log.)"],
			["ops", "ok"],
		]);
	});

	it("text before the first mention is a shared preamble; it is not a part", () => {
		const s = split("Release day. @helm tag v2. @cantrip publish.");
		assert.equal(s?.preamble, "Release day.");
		assert.deepEqual(parts(s), [
			["helm", "tag v2."],
			["cantrip", "publish."],
		]);
		assert.equal(partText(s!.preamble, s!.parts[0]!.segment), "Release day.\n\ntag v2.");
		assert.equal(partText("", "tag v2."), "tag v2.");
	});

	it("a segment runs to the next mention of a different captain; repeats of the same captain stay in it", () => {
		assert.deepEqual(parts(split("@helm fix it. @helm then test it. @ops deploy.")), [
			["helm", "fix it. @helm then test it."],
			["ops", "deploy."],
		]);
	});

	it("two separate segments for one captain become one part", () => {
		assert.deepEqual(parts(split("@helm a. @cantrip b. @helm c.")), [
			["helm", "a.\n\nc."],
			["cantrip", "b."],
		]);
	});

	it("mid-sentence mentions stay in the text as references", () => {
		assert.deepEqual(parts(split("@helm fix the wrap and ask @cantrip later. @ops restart.")), [
			["helm", "fix the wrap and ask @cantrip later."],
			["ops", "restart."],
		]);
	});

	it("matches captains like an address: alias, slug, a word of the name, trailing punctuation", () => {
		assert.deepEqual(parts(split("@o: restart. @warp-agent, rebuild.")), [
			["ops", "restart."],
			["warp-agent", "rebuild."],
		]);
		assert.deepEqual(parts(split("@agent rebuild\n@Helm review")), [
			["warp-agent", "rebuild"],
			["helm", "review"],
		]);
	});

	it("unknown names are new captains (created as for a leading @name)", () => {
		assert.deepEqual(parts(split("@helm fix it. @newbie start the docs.")), [
			["helm", "fix it."],
			["new:newbie", "start the docs."],
		]);
		assert.deepEqual(parts(split("@alpha one\n@beta two")), [
			["new:alpha", "one"],
			["new:beta", "two"],
		]);
		assert.deepEqual(parts(split("@NewOne one. @newone two. @ops three.")), [
			["new:NewOne", "one. @newone two."],
			["ops", "three."],
		]);
	});

	it("!queue / !steer after a mention set that part's mode; one at the start applies to the rest", () => {
		assert.deepEqual(parts(split("@helm !steer stop that. @ops restart.")), [
			["helm", "stop that.", "steer"],
			["ops", "restart."],
		]);
		const lead = split("!steer @helm stop. @ops !queue later.");
		assert.equal(lead?.preamble, "");
		assert.deepEqual(parts(lead), [
			["helm", "stop.", "steer"],
			["ops", "later.", "queue"],
		]);
	});
});

describe("split by mentions: what does not split", () => {
	it("one captain, or none", () => {
		assert.equal(split("@helm fix the wrap. Then test it."), undefined);
		assert.equal(split("@helm fix it.\n@helm test it."), undefined);
		assert.equal(split("fix the modal wrap"), undefined);
		assert.equal(split("@helm fix it and tell @cantrip"), undefined, "the second is a reference");
	});

	it("emails and handles inside words", () => {
		assert.equal(split("mail me@example.com. @helm do it."), undefined);
		assert.equal(split("Write to ops@example.com\n@helm fix the form"), undefined);
		assert.equal(split("@helm reply to a@b.c. thanks"), undefined);
	});

	it("mentions in code: inline backticks and fenced blocks", () => {
		assert.equal(split("@helm rename `@cantrip` to `@ops`."), undefined);
		assert.equal(split("@helm run this:\n```\n@ops restart\n```"), undefined);
		assert.equal(split("@helm run this:\n~~~sh\n@ops restart\n~~~\nthanks"), undefined);
		assert.equal(split("`code`. @helm fix"), undefined);
		assert.deepEqual(parts(split("@helm see `x`.\n```\n@nobody\n```\n@ops go")), [
			["helm", "see `x`.\n```\n@nobody\n```"],
			["ops", "go"],
		]);
	});

	it("a mention with nothing after it is no part; with fewer than two parts there is no split", () => {
		assert.equal(split("@helm\n@ops restart"), undefined);
		assert.equal(split("@helm fix it. @ops"), undefined);
	});

	it("a name that fits several captains cancels the split (the address asks instead)", () => {
		assert.equal(split("@warp fix it. @helm review."), undefined);
	});

	it("@ followed by no name, or a non-word character", () => {
		assert.equal(split("@ helm fix. @ ops go."), undefined);
		assert.equal(split("@helm fix. @-ops go."), undefined);
		assert.equal(split("@helm fix. @@ops go."), undefined);
	});

	it("masks code with spaces of the same length", () => {
		const text = "a `@b` c\n```\n@d\n```\ne";
		const masked = maskCode(text);
		assert.equal(masked.length, text.length);
		assert.equal(masked.includes("@"), false);
		assert.equal(masked.split("\n").length, text.split("\n").length);
	});
});

describe("router: split decisions", () => {
	const config = { minConfidence: 0.7, minMargin: 0.2, splitMinScore: 0.3 };
	const scores = (probabilities: Record<string, number>): RouteScores => ({ label: "clef", probabilities });

	it("a message split by mentions skips the classifier and becomes a split decision", () => {
		const text = "Release day. @helm tag v2. @cantrip publish.";
		assert.equal(needsClassifier(text, captains), false);
		const d = decideRoute({ text, captains, scores: undefined, config });
		assert.equal(d.action, "split");
		if (d.action !== "split") return;
		assert.equal(d.step, "address");
		assert.equal(d.message, text);
		assert.equal(d.preamble, "Release day.");
		assert.equal(d.parts.length, 2);
	});

	it("a single leading address still routes as before", () => {
		const d = decideRoute({ text: "@helm fix it and ask @cantrip later", captains, scores: undefined, config });
		assert.equal(d.action, "route");
		assert.equal(d.action === "route" && d.captainId, "helm");
		assert.equal(d.action === "route" && d.text, "fix it and ask @cantrip later");
	});

	it("auto-split: two captains at or above splitMinScore escalate with reason split", () => {
		const d = decideRoute({
			text: "x",
			captains,
			scores: scores({ "captain-helm": 0.45, cantrip: 0.3, unclear: 0.25 }),
			config,
		});
		assert.equal(d.action === "escalate" && d.reason, "split");
		assert.deepEqual(d.action === "escalate" && d.candidates, ["helm", "cantrip"]);
		assert.match(d.action === "escalate" ? (d.note ?? "") : "", /helm 0\.45, cantrip 0\.30 \(each at least 0\.30\)/u);
		const three = decideRoute({
			text: "x",
			captains,
			scores: scores({ "captain-helm": 0.34, cantrip: 0.33, ops: 0.33 }),
			config,
		});
		assert.deepEqual(three.action === "escalate" && three.candidates, ["helm", "cantrip", "ops"]);
	});

	it("auto-split: one captain above, or the second below the floor, is not a split", () => {
		const one = decideRoute({
			text: "x",
			captains,
			scores: scores({ "captain-helm": 0.5, cantrip: 0.29, unclear: 0.21 }),
			config,
		});
		assert.equal(one.action === "escalate" && one.reason, "low-confidence");
		const notCaptains = decideRoute({
			text: "x",
			captains,
			scores: scores({ "captain-helm": 0.4, unclear: 0.35, ops: 0.25 }),
			config,
		});
		assert.equal(notCaptains.action === "escalate" && notCaptains.reason, "low-confidence", "unclear is no captain");
	});

	it("auto-split: a confident route stays a route (no extra model call)", () => {
		const d = decideRoute({
			text: "x",
			captains,
			scores: scores({ "captain-helm": 0.62, cantrip: 0.38 }),
			config: { ...config, minConfidence: 0.6, minMargin: 0.2 },
		});
		assert.equal(d.action, "route");
	});

	it("auto-split: a top label of unclear or helm with two captains above the floor is still a split", () => {
		const d = decideRoute({
			text: "x",
			captains,
			scores: scores({ unclear: 0.36, "captain-helm": 0.32, cantrip: 0.32 }),
			config,
		});
		assert.equal(d.action === "escalate" && d.reason, "split");
	});

	it("auto-split is off without splitMinScore (or at 0)", () => {
		const s = scores({ "captain-helm": 0.45, cantrip: 0.4, unclear: 0.15 });
		const off = decideRoute({ text: "x", captains, scores: s, config: { minConfidence: 0.7, minMargin: 0.2 } });
		assert.equal(off.action === "escalate" && off.reason, "low-confidence");
		const zero = decideRoute({ text: "x", captains, scores: s, config: { ...config, splitMinScore: 0 } });
		assert.equal(zero.action === "escalate" && zero.reason, "low-confidence");
	});
});

describe("split framing", () => {
	it("names the other captains, the part, and the whole message", () => {
		assert.equal(
			frameSplitPart({
				part: "fix the modal wrap.",
				message: "@helm fix the modal wrap. @cantrip bump.",
				others: ["cantrip"],
			}),
			"You were addressed in a message that also went to cantrip. Do only your part; that captain handles the rest.\n\nYour part:\nfix the modal wrap.\n\nFull message, for context:\n@helm fix the modal wrap. @cantrip bump.",
		);
		assert.match(
			frameSplitPart({ part: "a", message: "m", others: ["Ops", "cantrip", "Ops", "Docs"] }),
			/^You were addressed in a message that also went to Ops, cantrip and Docs\. Do only your part; those captains handle the rest\./u,
		);
		assert.match(
			frameSplitPart({ part: "a", message: "m", others: [] }),
			/^You were addressed in a message that had parts/u,
		);
	});
});
