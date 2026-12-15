/**
 * The user's latest request quoted verbatim in an agent's compaction summary
 * (src/extension/compaction/user-request.ts): open, answered, cut, carried forward, and the swap.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CompactionController } from "../../src/extension/compaction/controller.ts";
import type { ProjectedLike } from "../../src/extension/compaction/plan.ts";
import { finishSummary, recallNote, stripHelmBlocks } from "../../src/extension/compaction/prompt.ts";
import {
	formatRequestBlock,
	parseRequestBlock,
	quotedRequests,
	REQUEST_BLOCK_END,
	REQUEST_BLOCK_START,
	REQUEST_QUOTE_MAX_CHARS,
} from "../../src/extension/compaction/user-request.ts";
import { FakeSession, FakeSummarizer, SETTINGS, templateSummary, text } from "./helpers.ts";

const THREAD = "board-agent";

/** A session built message by message; ids e1, e2, … */
class Session {
	entries: ProjectedLike[] = [];
	private push(role: string, message: Record<string, unknown>): string {
		const id = `e${this.entries.length + 1}`;
		this.entries.push({ sourceEntry: { type: "message", id, message: { role } }, messages: [{ role, ...message }] });
		return id;
	}
	user(body: string): string {
		return this.push("user", { content: [{ type: "text", text: body }] });
	}
	/** An assistant message calling `tools`, with their results. */
	calls(...tools: string[]): void {
		this.push("assistant", {
			content: tools.map((name, i) => ({ type: "toolCall", id: `c${i}`, name, arguments: {} })),
			stopReason: "toolUse",
		});
		for (const name of tools)
			this.push("toolResult", { toolCallId: "c", toolName: name, content: [{ type: "text", text: "ok" }] });
	}
	/** The final message of a turn. */
	reply(body: string, stopReason = "stop"): string {
		return this.push("assistant", { content: [{ type: "text", text: body }], stopReason });
	}
}

const quote = (s: Session, cutEntryId?: string, previous?: string) =>
	quotedRequests(s.entries, {
		historyThreadId: THREAD,
		...(cutEntryId ? { cutEntryId } : {}),
		...(previous ? { previous } : {}),
	});

/** The final summary as the controller builds it at the swap. */
const summaryOf = (s: Session, cutEntryId?: string) =>
	finishSummary(
		templateSummary("work"),
		recallNote("agent", THREAD),
		"## Helm state\n- none",
		formatRequestBlock(quote(s, cutEntryId)),
	);

describe("compaction: the user's request, verbatim", () => {
	it("quotes an open request word for word, with its ref, before the recall note", () => {
		const s = new Session();
		s.user("Old question?");
		s.reply("Old answer.");
		const ask = "Ship the OAuth flow.\n\nDone when `helm login` works end to end and check:all passes.";
		const id = s.user(ask);
		// The reply started a thread: the answer is deferred, the request stays open.
		s.calls("thread_start");
		s.reply("Started helm-3; I'll answer when it reports.");
		s.user("[helm] Thread report\n\n## OAuth flow\nhalf done");
		s.calls("read");
		s.calls("thread_send");
		s.reply("Sent helm-3 a follow-up.");
		const cut = s.user("[helm] Tasks: 1 changed");

		const summary = summaryOf(s, cut);
		const block = summary.slice(summary.indexOf(REQUEST_BLOCK_START));
		assert.ok(summary.indexOf(REQUEST_BLOCK_START) > summary.indexOf("## Pointers"), "after the model's part");
		assert.ok(summary.indexOf(REQUEST_BLOCK_END) < summary.indexOf("<helm-recall>"), "before the recall note");
		assert.ok(
			block.startsWith(
				`${REQUEST_BLOCK_START}\n## Open user request (verbatim)\n\nNot answered yet. The user's exact words: the work is done only when what they ask is met.\n\n\`${THREAD}:${id}\` (open):\n> Ship the OAuth flow.\n>\n> Done when \`helm login\` works end to end and check:all passes.\n${REQUEST_BLOCK_END}`,
			),
			block,
		);
		assert.ok(!summary.includes("Old question"), "only the open request");
		// The model never sees the block: it is stripped from the previous summary.
		assert.ok(!stripHelmBlocks(summary).includes(REQUEST_BLOCK_START));
		assert.deepEqual(parseRequestBlock(summary), [{ ref: `${THREAD}:${id}`, text: ask, open: true }]);
	});

	it("quotes an answered request followed by [helm] reports as the latest request, marked answered", () => {
		const s = new Session();
		const id = s.user("Deploy the worker to staging, not prod.");
		s.calls("bash");
		s.reply("Deployed to staging: https://staging.example.dev");
		s.user("[helm] Thread report\n\n## Something else\ndone");
		s.reply("Noted.");
		s.user("[helm] The user ran your proposed command `npm test`: exit 0");
		s.reply("Good.");
		const cut = s.user("[helm] Tasks: 2 changed");

		const block = formatRequestBlock(quote(s, cut))!;
		assert.equal(
			block,
			`${REQUEST_BLOCK_START}\n## Latest user request (verbatim, answered)\n\nAlready answered; the user's exact words for the current direction.\n\n\`${THREAD}:${id}\` (answered):\n> Deploy the worker to staging, not prod.\n${REQUEST_BLOCK_END}`,
		);
	});

	it("cuts a long request at the cap with a marker naming its ref", () => {
		const s = new Session();
		const long = Array.from({ length: 200 }, (_, i) => `line ${i}: ${"x".repeat(40)}`).join("\n");
		const id = s.user(long);
		s.calls("thread_start");
		s.reply("Started.");
		const cut = s.user("[helm] Thread report\n\nwip");

		const [r] = quote(s, cut);
		assert.ok(r && r.open);
		assert.ok(r.text.length <= REQUEST_QUOTE_MAX_CHARS + 60, `${r.text.length}`);
		assert.ok(long.startsWith(r.text.slice(0, r.text.lastIndexOf("\n"))), "a verbatim prefix, cut at a line");
		assert.ok(r.text.endsWith(`\n…(cut, see history_read ${THREAD}:${id})`));
		// The marker survives the round trip through the next compaction.
		assert.equal(parseRequestBlock(formatRequestBlock([r])!)[0]!.text, r.text);
	});

	it("counts needs-you answers, skips other [helm] notes and requests kept verbatim after the cut", () => {
		const s = new Session();
		s.user("Pick a storage backend and build it.");
		s.calls("thread_start");
		s.reply("Asked you on the needs-you list; thread started.");
		const answer = s.user('[helm] The user answered your needs-you item `d1`: "Storage?"\n\nThey picked: **sqlite**');
		s.calls("read");
		const cut = s.user("Also: no new dependencies.");
		s.calls("read");

		const quoted = quote(s, cut);
		assert.deepEqual(
			quoted.map((r) => [r.ref, r.open]),
			[
				[`${THREAD}:e1`, true],
				[`${THREAD}:${answer}`, true],
			],
			"the newest request stays verbatim after the cut and is not repeated",
		);
		// An aborted or errored turn answers nothing; answer_user does.
		s.reply("partial", "aborted");
		assert.equal(quote(s).filter((r) => r.open).length, 3);
		s.calls("answer_user");
		assert.deepEqual(
			quote(s).map((r) => [r.ref, r.open]),
			[[`${THREAD}:${cut}`, false]],
		);
	});

	it("carries the previous block forward when the user wrote nothing since, and closes it once answered", () => {
		const previous = finishSummary(
			templateSummary("old"),
			undefined,
			undefined,
			formatRequestBlock([
				{ ref: `${THREAD}:abc123`, text: "Fix the login bug.\nDone when it is deployed.", open: true },
			]),
		);
		const s = new Session();
		s.user("[helm] Thread report\n\nfixed, not deployed");
		s.calls("thread_send");
		s.reply("Asked helm-4 to deploy.");
		assert.deepEqual(quote(s, undefined, previous), [
			{ ref: `${THREAD}:abc123`, text: "Fix the login bug.\nDone when it is deployed.", open: true },
		]);
		s.user("[helm] Thread report\n\ndeployed");
		s.reply("Fixed and deployed.");
		assert.deepEqual(
			quote(s, undefined, previous).map((r) => r.open),
			[false],
		);
	});

	it("the controller adds the block to an agent's summary at the swap, not a thread's", async () => {
		for (const role of ["agent", "thread"] as const) {
			const s = new FakeSession();
			const sum = new FakeSummarizer();
			const c = new CompactionController({
				role,
				settings: async () => ({ ...SETTINGS, keepRecentTokens: 36_000 }),
				summarize: sum.summarize,
				appendEntry: () => {},
				historyThreadId: THREAD,
			});
			c.onSessionStart(s);
			const id = s.user(1, "Migrate the store. Done when every test passes");
			// A long deferred stretch: thread reports and tool calls, no reply to the user.
			while (s.entries.length < 40) {
				s.entries.push({
					sourceEntry: { type: "message", id: `r${s.entries.length}`, message: { role: "user" } },
					messages: [{ role: "user", content: [{ type: "text", text: `[helm] Thread report\n${text(4_000)}` }] }],
				});
				s.toolResult(4_000);
			}
			s.tokens = 125_000;
			await c.onTurnEnd(s);
			sum.last().resolve(templateSummary("agent work"));
			await c.idle();
			s.tokens = 170_000;
			const [draft] = await c.onBeforeSettle(s, "completed");
			assert.equal(draft?.type, "compaction");
			if (draft?.type !== "compaction") return;
			const quoted = parseRequestBlock(draft.summary);
			if (role === "agent")
				assert.deepEqual(
					quoted.map((r) => [r.ref, r.open]),
					[[`${THREAD}:${id}`, true]],
				);
			else assert.deepEqual(quoted, []);
			c.dispose();
		}
	});
});
