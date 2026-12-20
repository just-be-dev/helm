import assert from "node:assert/strict";
import { test } from "node:test";
import { checkGuideRefs } from "../../src/daemon/review/refs.ts";
import {
	parseServices,
	SERVICES_MAX_MESSAGES,
	SERVICES_MAX_PARTICIPANTS,
	servicesHeader,
} from "../../src/daemon/review/services.ts";
import type { ReviewGuide } from "../../src/protocol/review.ts";

const BLOCK = [
	"```services [Create a thread from the app]",
	'participant app "Helm app"',
	"participant helmd",
	'service pi "pi child" [[src/pi-child/spawn.ts]]',
	"participant store",
	"%% a comment",
	"",
	"1. app -> helmd: thread.create(task) [[src/daemon/threads.ts#createThread]]",
	"  store.tasks: +helm-12",
	"helmd->pi: spawn",
	"pi --> helmd: ready",
	"  helmd.threads = helm-12 running",
	"  store.tasks: helm-12 started",
	"```",
].join("\n");

test("servicesHeader reads the title and skips other fences", () => {
	assert.deepEqual(servicesHeader("services [A b]"), { title: "A b" });
	assert.deepEqual(servicesHeader(" services Plain"), { title: "Plain" });
	assert.deepEqual(servicesHeader("services"), {});
	assert.equal(servicesHeader("servicesx"), undefined);
	assert.equal(servicesHeader("services-x"), undefined);
	assert.equal(servicesHeader("mermaid"), undefined);
});

test("parseServices reads participants, numbered messages, replies, refs and deltas", () => {
	const [b, ...rest] = parseServices(`Intro.\n\n${BLOCK}\n\n\`\`\`ts\nparticipant x\n\`\`\``);
	assert.equal(rest.length, 0, "other fences are skipped");
	assert.ok(b);
	assert.equal(b.title, "Create a thread from the app");
	assert.deepEqual(b.issues, []);
	assert.deepEqual(
		b.participants.map((p) => [p.id, p.label]),
		[
			["app", "Helm app"],
			["helmd", "helmd"],
			["pi", "pi child"],
			["store", "store"],
		],
	);
	assert.deepEqual(b.messages[0], {
		from: "app",
		to: "helmd",
		label: "thread.create(task)",
		reply: false,
		refs: ["src/daemon/threads.ts#createThread"],
		deltas: [{ owner: "store", key: "store.tasks", change: "+helm-12" }],
	});
	assert.deepEqual([b.messages[1]?.from, b.messages[1]?.to, b.messages[1]?.label], ["helmd", "pi", "spawn"]);
	assert.equal(b.messages[2]?.reply, true);
	assert.deepEqual(
		b.messages[2]?.deltas.map((d) => [d.key, d.change]),
		[
			["helmd.threads", "helm-12 running"],
			["store.tasks", "helm-12 started"],
		],
	);
});

test("parseServices reports what the author should fix", () => {
	const body = [
		"participant a",
		"participant a",
		"a.state: early",
		"a -> b: hi",
		"ghost.key: x",
		"participant late",
		"a => b: typo",
		"a -> a:",
	];
	const [b] = parseServices(`\`\`\`services\n${body.join("\n")}\n\`\`\``);
	assert.ok(b);
	assert.deepEqual(b.issues, [
		'line 2: participant "a" is declared twice',
		'line 3: the state change "a.state" comes before any message; put it under the message that makes it',
		'line 4: "b" is not a declared participant (add `participant b`)',
		'line 5: the state "ghost.key" does not start with a declared participant (write <participant>.<key>)',
		'line 6: declare participant "late" before the first message',
		'line 7: cannot read "a => b: typo" (want `participant <id> "Label"`, `<from> -> <to>: <label>` or `<participant>.<key>: <change>`)',
		"line 8: the message from a to a has no label",
	]);
	assert.equal(b.messages.length, 2, "a message with an unknown participant still counts");
	assert.deepEqual(b.messages[0]?.deltas, [{ key: "ghost.key", change: "x" }]);
});

test("parseServices warns about empty and oversized blocks", () => {
	const [empty] = parseServices("```services\n```");
	assert.deepEqual(empty?.issues, ["no messages (`<from> -> <to>: <label>`)"]);
	const ids = Array.from({ length: SERVICES_MAX_PARTICIPANTS + 1 }, (_, i) => `p${i}`);
	const msgs = Array.from({ length: SERVICES_MAX_MESSAGES + 1 }, (_, i) => `p0 -> p1: m${i}`);
	const [big] = parseServices(
		`\`\`\`services\n${ids.map((i) => `participant ${i}`).join("\n")}\n${msgs.join("\n")}\n\`\`\``,
	);
	assert.deepEqual(big?.issues, [
		"6 participants; at most 5 columns stay readable in the review panel (merge or drop some)",
		"16 messages; keep a block to one scenario of at most ~15 (split it)",
	]);
	const [bare] = parseServices("```services\na -> b: hi\n```");
	assert.ok(bare?.issues.includes("declare the participants first (`participant <id>`)"));
});

function guideWith(overview: string): ReviewGuide {
	return {
		version: 1,
		threadId: "t-1",
		base: "b",
		head: "h",
		source: "author",
		title: "T",
		overview,
		groups: [],
		mechanical: [],
		checks: [],
		createdAt: "2026-01-01T00:00:00Z",
	};
}

test("checkGuideRefs resolves message refs and passes the block's issues on as warnings", async () => {
	const md = `${BLOCK}\n\n\`\`\`services [Bad]\nparticipant a\na -> b: x [[src/nope.ts#gone]]\n\`\`\``;
	const { refs, warnings } = await checkGuideRefs(guideWith(md), async (wanted) => {
		assert.deepEqual(wanted, ["src/daemon/threads.ts#createThread", "src/nope.ts#gone"]);
		return new Map([
			["src/daemon/threads.ts#createThread", { ok: true, ref: { hunk: "src/daemon/threads.ts#1", line: 3 } }],
			["src/nope.ts#gone", { ok: false, reason: "no such file in the diff" }],
		]);
	});
	assert.deepEqual(refs, { "src/daemon/threads.ts#createThread": { hunk: "src/daemon/threads.ts#1", line: 3 } });
	assert.deepEqual(warnings, [
		'overview, services "Bad": line 2: "b" is not a declared participant (add `participant b`)',
		'overview, services "Bad": [[src/nope.ts#gone]] does not resolve to a hunk (no such file in the diff); its message will not jump',
	]);
});
