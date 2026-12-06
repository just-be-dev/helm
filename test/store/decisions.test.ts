/**
 * Live decisions in a markdown artifact (DESIGN.md "Artifacts", Decisions): the `::decision`
 * parser and its YAML subset, the answers in decisions.json (drafts, carry-over, stale), and the
 * message the publishing thread receives.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { decisionItemText } from "../../src/daemon/supervisor/decision-digest.ts";
import { artifactDecisionsMessage } from "../../src/daemon/supervisor/messages.ts";
import { type Artifact, ErrorCode, type HelmError } from "../../src/protocol/index.ts";
import {
	decide,
	decisionSummary,
	draftAnswers,
	markAnswersSent,
	openBlocks,
	readAnswers,
	withStale,
} from "../../src/store/artifact-decisions.ts";
import { publishArtifact } from "../../src/store/artifacts.ts";
import { parseDecisionBlocks } from "../../src/store/decision-blocks.ts";
import { type CaptainPaths, captainPaths, helmPaths } from "../../src/store/paths.ts";
import { tempHome, testEnv } from "../helpers.ts";

const code = (error: unknown): number => (error as HelmError).code;
const F = "```";

function block(id: string, question: string, props: string): string {
	return `::decision{#${id}}\n${question}\n\n${F}yaml [props]\n${props}\n${F}\n::\n`;
}

const CHOOSE = block(
	"link",
	"Which **booking** link model?",
	`type: choose
# a comment
options:
  - key: a
    label: One link per show   # trailing comment
    why: >
      What was asked for and
      what Calendly does.
    recommended: true
  - key: b
    label: "One link: per guest"
    why: |
      Line one.
      Line two.`,
);
const MULTI = block(
	"notify",
	"Who gets notified?",
	`type: multi
options:
  - key: host
    label: The host
    recommended: true
  - key: guest
    label: 'The guest''s inbox'`,
);

describe("decisions: the parser", () => {
	it("parses blocks, their props and byte ranges", () => {
		const doc = `# Plan\n\nIntro, café.\n\n${CHOOSE}\nMiddle.\n\n${MULTI}tail\n`;
		const { blocks, errors } = parseDecisionBlocks(doc);
		assert.deepEqual(errors, []);
		assert.equal(blocks.length, 2);
		const [link, notify] = blocks as [(typeof blocks)[0], (typeof blocks)[0]];
		assert.equal(link.id, "link");
		assert.equal(link.question, "Which **booking** link model?");
		assert.equal(link.type, "choose");
		assert.equal(link.line, 5);
		assert.deepEqual(link.options, [
			{ key: "a", label: "One link per show", why: "What was asked for and what Calendly does.", recommended: true },
			{ key: "b", label: "One link: per guest", why: "Line one.\nLine two." },
		]);
		const bytes = Buffer.from(doc);
		assert.equal(bytes.subarray(link.start, link.end).toString(), CHOOSE, "the range is the block, in bytes");
		assert.equal(bytes.subarray(notify.start, notify.end).toString(), MULTI);
		assert.equal(notify.options[1]?.label, "The guest's inbox");
	});

	it("reads text decisions, settled, optional, flow and block lists, and {id=…}", () => {
		const doc = [
			block("days", "How long?", "type: text\ndefault: 90 days\noptional: true"),
			block("pick", "Pick", "options:\n  - key: x\n    label: X\n  - key: y\n    label: Y\nsettled: [y]"),
			block(
				"many",
				"Many",
				"type: multi\noptions:\n  - key: x\n    label: X\n  - key: y\n    label: Y\nsettled:\n  - x\n  - y",
			),
			'::decision{id="named"}\nQ\n\n```yaml [props]\ntype: text\nsettled: "Ninety days"\n```\n::\n',
		].join("\n");
		const { blocks, errors } = parseDecisionBlocks(doc);
		assert.deepEqual(errors, []);
		assert.deepEqual(
			blocks.map((b) => [b.id, b.type, b.settled, b.optional, b.default]),
			[
				["days", "text", undefined, true, "90 days"],
				["pick", "choose", ["y"], undefined, undefined],
				["many", "multi", ["x", "y"], undefined, undefined],
				["named", "text", ["Ninety days"], undefined, undefined],
			],
		);
	});

	it("takes a comment after | or > and after a flow list, and keeps a literal's inner indent", () => {
		const { blocks, errors } = parseDecisionBlocks(
			block(
				"steps",
				"Which?",
				"type: multi\noptions:\n  - key: a\n    label: >  # folded\n      One link\n      per show\n    why: |  # literal\n      Steps:\n        1. keep this indent\n  - key: b\n    label: B\nsettled: [a] # not [b] yet",
			),
		);
		assert.deepEqual(errors, []);
		assert.deepEqual(blocks[0]?.options[0], {
			key: "a",
			label: "One link per show",
			why: "Steps:\n  1. keep this indent",
		});
		assert.deepEqual(blocks[0]?.settled, ["a"]);
	});

	it("ignores blocks inside code fences, and fences inside a question", () => {
		const doc = [
			"````md",
			CHOOSE,
			"````",
			"",
			"~~~",
			"::decision{#nope}",
			"~~~",
			"",
			"::decision{#q}",
			"Run this?",
			"",
			"```sh",
			"::",
			"```",
			"",
			"```yaml [props]",
			"options:\n  - key: y\n    label: Yes",
			"```",
			"::",
		].join("\n");
		const { blocks, errors } = parseDecisionBlocks(doc);
		assert.deepEqual(errors, []);
		assert.deepEqual(
			blocks.map((b) => b.id),
			["q"],
		);
		assert.match(blocks[0]?.question ?? "", /```sh\n::\n```/);
	});

	it("names the line of each error", () => {
		const doc = [
			"# Doc", // 1
			"", // 2
			"::decision{#a}", // 3
			"Q?", // 4
			"", // 5
			"```yaml [props]", // 6
			"type: pick", // 7
			"color: red", // 8
			"```", // 9
			"::", // 10
			"", // 11
			"::decision{#b}", // 12
			"Q?", // 13
			"```yaml [props]", // 14
			"options:", // 15
			"  - key: a", // 16
			"     label: deeper", // 17
			"```", // 18
			"::", // 19
			"::decision{#a}", // 20
			"Q?", // 21
			"```yaml [props]", // 22
			"options:", // 23
			"  - key: a", // 24
			"    label: A", // 25
			"    recommended: maybe", // 26
			"```", // 27
			"::", // 28
			"::decision", // 29
		].join("\n");
		const { errors } = parseDecisionBlocks(doc);
		const lines = errors.map((e) => Number(/^line (\d+)/.exec(e)?.[1]));
		assert.ok(
			errors.some((e) => e.startsWith("line 8:") && /unknown prop "color"/.test(e)),
			errors.join("\n"),
		);
		assert.ok(errors.some((e) => e.startsWith("line 7:") && /type must be/.test(e)));
		assert.ok(errors.some((e) => e.startsWith("line 17:")));
		assert.ok(errors.some((e) => e.startsWith("line 23:") && /recommended is true or false/.test(e)));
		assert.ok(errors.some((e) => e.startsWith("line 29:")));
		assert.ok(lines.every((n) => n > 0));
	});

	it("rejects duplicate ids, unknown settled keys, unclosed blocks and missing props", () => {
		const twice = parseDecisionBlocks(`${MULTI}\n${MULTI}`).errors;
		assert.ok(twice.some((e) => /"notify" is already used on line 1/.test(e)));
		const settled = parseDecisionBlocks(block("s", "Q", "options:\n  - key: a\n    label: A\nsettled: z")).errors;
		assert.ok(settled.some((e) => /"z", which is not an option key/.test(e)));
		assert.ok(parseDecisionBlocks("::decision{#x}\nQ\n").errors.some((e) => /not closed/.test(e)));
		assert.ok(parseDecisionBlocks("::decision{#x}\nQ\n::\n").errors.some((e) => /needs a ```yaml \[props\]/.test(e)));
		assert.ok(
			parseDecisionBlocks(block("x", "Q", "options:\n  - key: a\n    label: a: b")).errors.some((e) =>
				/quote a value/.test(e),
			),
		);
	});
});

describe("decisions: answers", () => {
	let cp: CaptainPaths;
	let cleanup: () => void;
	let artifact: Artifact;
	const doc = `# Plan\n\n${CHOOSE}\n${MULTI}`;
	const publish = (text: string): Artifact =>
		publishArtifact(cp, { captainId: "board", threadId: "t1", id: "plan", title: "Plan", kind: "markdown", text })
			.artifact;
	beforeEach(() => {
		const t = tempHome("helm-decisions-");
		cleanup = t.cleanup;
		cp = captainPaths(helmPaths(t.home, testEnv(t.home)), "board");
		artifact = publish(doc);
	});
	afterEach(() => cleanup());

	it("refuses a publish with a malformed block, naming the line", () => {
		assert.throws(
			() => publish("# x\n\n::decision{#a}\nQ\n```yaml [props]\ntype: nope\n```\n::\n"),
			(e) => code(e) === ErrorCode.InvalidParams && /line 6: type must be/.test((e as Error).message),
		);
	});

	it("keeps drafts, checks picks, and sends them", () => {
		assert.equal(openBlocks(artifact.versions[0]?.decisions ?? [], []).length, 2);
		assert.throws(
			() => decide(cp, artifact, { version: 1, blockId: "link", picks: ["z"] }),
			(e) => code(e) === ErrorCode.InvalidParams,
		);
		assert.throws(
			() => decide(cp, artifact, { version: 1, blockId: "link", picks: ["a", "b"] }),
			(e) => code(e) === ErrorCode.InvalidParams,
		);
		const a = decide(cp, artifact, { version: 1, blockId: "link", picks: ["b"], text: "guests differ" });
		assert.equal(a?.state, "draft");
		const file = JSON.parse(readFileSync(join(cp.drive, "artifacts/plan/decisions.json"), "utf8"));
		assert.equal(file.answers[0].blockId, "link");
		const blocks = artifact.versions[0]?.decisions ?? [];
		assert.equal(openBlocks(blocks, readAnswers(cp, "plan")).length, 2, "a draft is still open");
		assert.deepEqual(
			draftAnswers(cp, artifact).map((x) => x.blockId),
			["link"],
		);
		markAnswersSent(cp, "plan", ["link"], { threadId: "t1", captainId: "board" });
		assert.equal(openBlocks(blocks, readAnswers(cp, "plan")).length, 1);
		assert.deepEqual(draftAnswers(cp, artifact), []);
	});

	it("a changed sent answer remembers what was sent, and clear goes back to it", () => {
		decide(cp, artifact, { version: 1, blockId: "link", picks: ["a"] });
		markAnswersSent(cp, "plan", ["link"], { threadId: "t1", captainId: "board" });
		const changed = decide(cp, artifact, { version: 1, blockId: "link", picks: ["b"] });
		assert.deepEqual(changed?.previous, { picks: ["a"] });
		assert.equal(changed?.state, "draft");
		const blocks = artifact.versions[0]?.decisions ?? [];
		assert.equal(openBlocks(blocks, readAnswers(cp, "plan")).length, 1, "the sent answer still counts");
		const back = decide(cp, artifact, { version: 1, blockId: "link", picks: [], clear: true });
		assert.equal(back?.state, "sent");
		assert.deepEqual(back?.picks, ["a"]);
		decide(cp, artifact, { version: 1, blockId: "link", picks: ["b"] });
		const [sent] = markAnswersSent(cp, "plan", ["link"], { threadId: "t1", captainId: "board" });
		assert.equal(sent?.changed, true);
	});

	it("carries answers to a new version while the keys exist, else marks them stale", () => {
		decide(cp, artifact, { version: 1, blockId: "link", picks: ["b"] });
		decide(cp, artifact, { version: 1, blockId: "notify", picks: ["host", "guest"] });
		markAnswersSent(cp, "plan", ["link", "notify"], { threadId: "t1", captainId: "board" });
		// v2 rewords the question and a label of `link`, drops option `guest` from `notify`.
		const v2 = publish(
			`# Plan v2\n\n${CHOOSE.replace("Which **booking**", "Which").replace("One link: per guest", "Per guest")}\n${block(
				"notify",
				"Who?",
				"type: multi\noptions:\n  - key: host\n    label: Host",
			)}`,
		);
		const blocks = v2.versions[1]?.decisions ?? [];
		const answers = withStale(readAnswers(cp, "plan"), blocks);
		assert.deepEqual(
			answers.map((a) => [a.blockId, a.stale ?? false]),
			[
				["link", false],
				["notify", true],
			],
		);
		assert.deepEqual(
			openBlocks(blocks, readAnswers(cp, "plan")).map((b) => b.id),
			["notify"],
		);
		assert.throws(
			() => decide(cp, v2, { version: 1, blockId: "link", picks: ["a"] }),
			(e) => code(e) === ErrorCode.InvalidState,
			"older versions are read-only",
		);
	});

	it("counts settled blocks as decided and warns when they differ from the user's answer", () => {
		decide(cp, artifact, { version: 1, blockId: "link", picks: ["b"] });
		markAnswersSent(cp, "plan", ["link"], { threadId: "t1", captainId: "board" });
		const v2 = publish(
			`${CHOOSE.replace("    recommended: true", "    recommended: true\n    #")}`.replace(
				"options:",
				"settled: a\noptions:",
			),
		);
		const blocks = v2.versions[1]?.decisions ?? [];
		assert.deepEqual(blocks[0]?.settled, ["a"]);
		const summary = decisionSummary(blocks, readAnswers(cp, "plan"));
		assert.equal(summary.open, 0);
		assert.equal(summary.settled, 1);
		assert.ok(summary.warnings.some((w) => /settled as a, but the user answered b/.test(w)));
		assert.throws(
			() => decide(cp, v2, { version: 2, blockId: "link", picks: ["b"] }),
			(e) => code(e) === ErrorCode.InvalidState,
		);
	});
});

describe("decisions: the message and the needs-you text", () => {
	it("lists picks against the recommendation, changes, notes and what is open", () => {
		const { blocks } = parseDecisionBlocks(`${CHOOSE}\n${MULTI}\n${block("days", "How long?", "type: text")}`);
		const text = artifactDecisionsMessage({
			artifact: { id: "plan", title: "Plan", version: 3, captainId: "board" },
			blocks,
			answers: [
				{ blockId: "link", version: 3, picks: ["b"], text: "guests differ", state: "draft", answeredAt: "t" },
				{
					blockId: "notify",
					version: 3,
					picks: ["host"],
					state: "draft",
					answeredAt: "t",
					previous: { picks: ["guest"] },
				},
			],
			open: ["days"],
		});
		assert.match(text, /^\[helm\] The user decided in "Plan" \(artifact `plan`, v3, helm:\/\/artifact\/board\/plan\):/);
		assert.match(
			text,
			/- link "Which \*\*booking\*\* link model\?" → b\. One link: per guest {3}\(differs from your recommendation a\)/,
		);
		assert.match(text, / {4}note: "guests differ"/);
		assert.match(
			text,
			/Changed since the last send\n- notify .*→ host\. The host {3}\(as recommended\) {3}\(was: guest\. The guest's inbox\)/,
		);
		assert.match(text, /Still open: days \(1 of 3\)/);
		assert.match(text, /settled: <key>/);
	});

	it("says N of M open", () => {
		assert.equal(decisionItemText("Plan", 1, 2), "Plan: 1 of 2 decisions open");
		assert.equal(decisionItemText("Plan", 1, 1), "Plan: 1 of 1 decision open");
	});
});
