import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { CURSOR_ENTRY, LEGACY_CURSOR_ENTRY, restoreFromEntries } from "../../src/extension/dispatch/dispatch.ts";
import {
	asksQuestion,
	type Display,
	EMPTY_REPLY_TEXT,
	interpretEvent,
	shortDuration,
	summarizeCatchUp,
} from "../../src/extension/dispatch/events.ts";
import { DispatchState } from "../../src/extension/dispatch/state.ts";
import type { HelmEvent } from "../../src/protocol/events.ts";
import { makeAgent } from "./helpers.ts";

let seq = 0;
const time = "2026-03-01T12:00:00.000Z";
function reply(agentId: string, text: string, opts: { inReplyTo?: string; needsYouChanged?: boolean } = {}): HelmEvent {
	return {
		type: "agent.reply",
		seq: ++seq,
		time,
		agentId,
		threadId: `${agentId}-agent`,
		text,
		inReplyToUser: opts.inReplyTo !== undefined,
		needsYouChanged: opts.needsYouChanged === true,
		...(opts.inReplyTo ? { inReplyTo: opts.inReplyTo } : {}),
	};
}
function digest(agentId: string, needs: Array<[string, string]>, changed = true): HelmEvent {
	return {
		type: "digest.changed",
		seq: ++seq,
		time,
		agentId,
		digest: {
			headline: "",
			needsYou: needs.map(([id, text]) => ({ id, text })),
			inProgress: [],
			done: [],
			updatedAt: time,
		},
		needsYouChanged: changed,
	};
}

function stateWithBoard(): DispatchState {
	const s = new DispatchState();
	s.upsertAgent({ id: "board", name: "Board", needsYou: [] });
	s.upsertAgent({ id: "docs", name: "Docs", needsYou: [] });
	return s;
}

describe("dispatch events", () => {
	it("shows a Claude allowance notice as one inline warning", () => {
		const text = "Claude on Main: extra usage is rising";
		const event: HelmEvent = {
			type: "usage.notice",
			seq: ++seq,
			time,
			notice: "extra_usage_rising",
			profileId: "main",
			provider: "anthropic",
			text,
		};
		assert.deepEqual(interpretEvent(event, stateWithBoard()), [
			{ type: "notice", details: { level: "warning", text, seq: event.seq } },
		]);
	});

	it("shows replies to the user and needs-you changes; other agent turns stay out", () => {
		const s = stateWithBoard();
		assert.deepEqual(interpretEvent(reply("board", "read thread reports"), s), []);
		const shown = interpretEvent(reply("board", "Done. Merge PR #41?", { inReplyTo: "m-1" }), s);
		assert.equal(shown.length, 1);
		assert.equal(shown[0]?.type, "reply");
		assert.equal(shown[0]?.type === "reply" && shown[0].details.agentName, "Board");
		assert.equal(shown[0]?.type === "reply" && shown[0].details.inReplyTo, "m-1");
		assert.equal(s.lastSpeaker?.agentId, "board");
		assert.equal(s.lastSpeaker?.asked, true, "a reply ending in a question counts as asking");
		assert.equal(s.cursor, seq);
	});

	it("a handoff between agents is one line naming both and the file; catch-up summaries keep it", () => {
		const s = stateWithBoard();
		const event: HelmEvent = {
			type: "agent.handoff",
			seq: ++seq,
			time,
			agentId: "board",
			fromAgentId: "research",
			handoff: {
				id: "20260301-120000-research-auth",
				fromAgentId: "research",
				fromName: "Research",
				toAgentId: "board",
				toName: "board",
				title: "Auth tools",
				path: "/d/handoffs/20260301-120000-research-auth.md",
				time,
				sourceThreadId: "research-agent",
				messageId: "h1",
			},
		};
		const shown = interpretEvent(event, s);
		assert.equal(shown.length, 1);
		const d = shown[0]?.type === "handoff" ? shown[0].details : undefined;
		assert.deepEqual(d, {
			fromAgentId: "research",
			fromName: "Research",
			toAgentId: "board",
			toName: "Board",
			title: "Auth tools",
			path: "/d/handoffs/20260301-120000-research-auth.md",
			seq,
		});
		const many: Display[] = [...shown, ...Array.from({ length: 5 }, () => shown[0]!)];
		const summary = summarizeCatchUp(many, s);
		const text = summary[0]?.type === "summary" ? summary[0].details.text : "";
		assert.match(text, /Research handed "Auth tools" to Board/u);
	});

	it("needs-you: reports added items, and a pure removal as a change without additions", () => {
		const s = stateWithBoard();
		const added = interpretEvent(digest("board", [["n1", "Merge PR #41?"]]), s);
		assert.equal(added[0]?.type === "needsYou" && added[0].details.added.length, 1);
		assert.deepEqual(interpretEvent(digest("board", [["n1", "Merge PR #41?"]], false), s), []);
		const removed = interpretEvent(digest("board", []), s);
		assert.equal(removed[0]?.type === "needsYou" && removed[0].details.added.length, 0);
		assert.deepEqual(s.agents.get("board")?.needsYou, []);
	});

	it("needs-you: a agent.list that already saw the change does not swallow the event", () => {
		const s = stateWithBoard();
		// route() refreshed the agents from helmd after the change but before its event arrived
		s.upsertAgent({ id: "board", name: "Board", needsYou: [{ id: "n1", text: "Merge PR #41?" }] });
		const shown = interpretEvent(digest("board", [["n1", "Merge PR #41?"]]), s);
		assert.deepEqual(shown[0]?.type === "needsYou" && shown[0].details.added, ["n1"]);
	});

	it("needs-you: a reworded item under the same id is a change, shown as updated", () => {
		const s = stateWithBoard();
		interpretEvent(digest("board", [["n1", "Merge PR #41?"]]), s);
		const shown = interpretEvent(digest("board", [["n1", "Merge PR #41 or #42?"]]), s);
		assert.equal(shown.length, 1);
		const details = shown[0]?.type === "needsYou" ? shown[0].details : undefined;
		assert.deepEqual(details?.added, []);
		assert.deepEqual(details?.changed, ["n1"]);
		assert.deepEqual(interpretEvent(digest("board", [["n1", "Merge PR #41 or #42?"]]), s), [], "same text: no change");
	});

	it("asked: a reply asks when its turn added a needs-you item, not when it only resolved one", () => {
		const s = stateWithBoard();
		interpretEvent(digest("board", [["n1", "Merge PR #41"]]), s);
		interpretEvent(reply("board", "Tests are green", { inReplyTo: "m1", needsYouChanged: true }), s);
		assert.equal(s.lastSpeaker?.asked, true, "the item was added during this turn");
		interpretEvent(digest("board", []), s);
		interpretEvent(reply("board", "Merged", { inReplyTo: "m2", needsYouChanged: true }), s);
		assert.equal(s.lastSpeaker?.asked, false, "resolving an item is not asking");
		assert.equal(s.recent.at(-1)?.asked, false);
	});

	it("an agent turn that asks the user a question is shown although it answers nothing and the needs-you list did not change", () => {
		const s = stateWithBoard();
		const asked = interpretEvent(
			reply("board", "The thread was killed (SIGKILL). Want me to start a fresh thread to retry?"),
			s,
		);
		assert.equal(asked.length, 1);
		assert.equal(asked[0]?.type, "reply");
		assert.equal(s.lastSpeaker?.asked, true);
		assert.equal(interpretEvent(reply("board", "Should I merge it? The tests pass."), s).length, 1, "mid-text");
		assert.equal(interpretEvent(reply("board", 'Ask: "retry?"'), s).length, 1, "before a closing quote");
		assert.deepEqual(interpretEvent(reply("board", "Report read; nothing changes."), s), []);
		assert.deepEqual(interpretEvent(reply("board", "Checked https://x.test/a?b=1 and it is fine."), s), []);
		assert.equal(asksQuestion("Done.\n\nMerge it?\n"), true);
	});

	it("a reply from a run that ended in an error carries the error", () => {
		const s = stateWithBoard();
		const event = { ...reply("board", "partial", { inReplyTo: "m1" }), error: "overloaded" } as HelmEvent;
		const shown = interpretEvent(event, s);
		assert.equal(shown[0]?.type === "reply" && shown[0].details.error, "overloaded");
	});

	it("a reply without text (the turn ended after tool calls) says so instead of showing nothing", () => {
		const s = stateWithBoard();
		const shown = interpretEvent(reply("board", "  ", { inReplyTo: "m1" }), s);
		assert.equal(shown[0]?.type === "reply" && shown[0].details.text, EMPTY_REPLY_TEXT);
		assert.equal(s.lastSpeaker?.asked, false);
	});

	it("reports a failed agent thread and interrupted threads after a helmd restart", () => {
		const s = stateWithBoard();
		const err = interpretEvent(
			{
				type: "thread.state",
				seq: ++seq,
				time,
				agentId: "board",
				threadId: "board-agent",
				state: "error",
				prev: "running",
				error: "overloaded",
			},
			s,
		);
		assert.match(err[0]?.type === "notice" ? err[0].details.text : "", /Board stopped with an error: overloaded/u);
		const threadErr = interpretEvent(
			{
				type: "thread.state",
				seq: ++seq,
				time,
				agentId: "board",
				threadId: "board-3",
				state: "error",
				prev: "running",
			},
			s,
		);
		// Thread errors go to the agent; the user sees only a quiet lifecycle line, never a warning.
		assert.equal(threadErr.length, 1);
		assert.equal(threadErr[0]?.type === "notice" && threadErr[0].details.lifecycle, "failed");
		assert.equal(threadErr[0]?.type === "notice" && threadErr[0].details.level, "info");
		const restart = interpretEvent(
			{ type: "daemon.started", seq: ++seq, time, pid: 1, version: "x", interrupted: ["board-3"] },
			s,
		);
		assert.equal(restart[0]?.type, "notice");
	});

	it("shows a pending restart once per phase, and the threads it resumed", () => {
		const s = stateWithBoard();
		const pending = {
			reason: "new code",
			since: time,
			waitingFor: ["board-agent", "board-3"],
			phase: "pausing" as const,
		};
		const draining = interpretEvent(
			{ type: "daemon.restart", seq: ++seq, time, phase: "pausing", reason: "new code", pending },
			s,
		);
		assert.equal(draining.length, 1);
		assert.match(
			draining[0]?.type === "notice" ? draining[0].details.text : "",
			/^Restarting helmd: pausing 2 threads/,
		);
		const again = interpretEvent(
			{
				type: "daemon.restart",
				seq: ++seq,
				time,
				phase: "pausing",
				reason: "new code",
				pending: { ...pending, waitingFor: ["board-3"] },
			},
			s,
		);
		assert.deepEqual(again, [], "what it waits for changed: no new line");
		const resumed = interpretEvent(
			{ type: "daemon.started", seq: ++seq, time, pid: 1, version: "x", interrupted: [], resumed: ["board-3"] },
			s,
		);
		assert.equal(resumed.length, 1);
		assert.match(resumed[0]?.type === "notice" ? resumed[0].details.text : "", /paused for it resume now \(board-3\)/);
	});

	it("shows a line when an agent allowed a model for its threads (thread_model_allow)", () => {
		const s = stateWithBoard();
		const agent = makeAgent("plato", "Plato", "p");
		const shown = interpretEvent(
			{
				type: "agent.changed",
				seq: ++seq,
				time,
				agentId: "plato",
				change: "updated",
				agent,
				threadModelAllowed: { model: { provider: "pi-sub-anthropic", id: "claude-fable-5-2" } },
			},
			s,
		);
		assert.equal(shown.length, 1);
		assert.match(
			shown[0]?.type === "summary" ? shown[0].details.text : "",
			/^Plato allowed claude-fable-5-2 for its threads; undo with \/agent set Plato --disallow pi-sub-anthropic\/claude-fable-5-2$/u,
		);
	});

	it("shows a line when an agent created another (agent_create), in the model's context", () => {
		const s = stateWithBoard();
		const agent = {
			...makeAgent("malleable", "Malleable", "A moonframe-like framework"),
			createdBy: { agentId: "board", name: "Old name" },
		};
		const shown = interpretEvent(
			{ type: "agent.changed", seq: ++seq, time, agentId: "malleable", change: "created", agent },
			s,
		);
		assert.equal(shown.length, 1);
		assert.equal(shown[0]?.type, "summary");
		assert.equal(shown[0]?.details.text, "Board created the agent Malleable (malleable): A moonframe-like framework");
		assert.equal(s.agentName("malleable"), "Malleable");
		// The user's own agents get no line.
		const plain = makeAgent("other", "Other", "p");
		assert.deepEqual(
			interpretEvent({ type: "agent.changed", seq: ++seq, time, agentId: "other", change: "created", agent: plain }, s),
			[],
		);
	});

	it("tracks agent renames and user messages sent from elsewhere", () => {
		const s = stateWithBoard();
		const agent = makeAgent("board", "Board v2", "p");
		interpretEvent({ type: "agent.changed", seq: ++seq, time, agentId: "board", change: "updated", agent }, s);
		assert.equal(s.agentName("board"), "Board v2");
		interpretEvent(
			{
				type: "agent.message",
				seq: ++seq,
				time,
				agentId: "board",
				threadId: "board-agent",
				messageId: "cli-1",
				text: "from the CLI",
				source: "user",
				mode: "queue",
				delivery: "started",
			},
			s,
		);
		assert.equal(s.recent.at(-1)?.text, "from the CLI");
	});

	it("catch-up: a few items are shown as they are; many become one summary", () => {
		const s = stateWithBoard();
		const few: Display[] = interpretEvent(reply("board", "one", { inReplyTo: "m" }), s, true);
		assert.equal(summarizeCatchUp(few, s), few);
		assert.equal(few[0]?.type === "reply" && few[0].details.catchUp, true);

		const many: Display[] = [];
		for (let i = 0; i < 5; i++)
			many.push(...interpretEvent(reply("board", `reply ${i}`, { inReplyTo: `m${i}` }), s, true));
		many.push(...interpretEvent(digest("docs", [["d1", "Approve the outline?"]]), s, true));
		const summary = summarizeCatchUp(many, s);
		assert.equal(summary.length, 1);
		assert.equal(summary[0]?.type, "summary");
		const text = summary[0]?.details.text ?? "";
		assert.match(text, /Board replied 5 times\. Latest: "reply 4"/u);
		assert.match(text, /Docs needs you: Approve the outline\?/u);
	});
});

describe("dispatch events: thread lifecycle notices", () => {
	const at = (sec: number) => new Date(Date.parse(time) + sec * 1000).toISOString();
	const workThread = { id: "board-3", agentId: "board", role: "thread", name: "Fix login" } as never;
	const created = (): HelmEvent => ({
		type: "thread.created",
		seq: ++seq,
		time,
		agentId: "board",
		threadId: "board-3",
		thread: workThread,
	});
	const st = (state: string, prev: string, sec: number, extra: object = {}): HelmEvent =>
		({
			type: "thread.state",
			seq: ++seq,
			time: at(sec),
			agentId: "board",
			threadId: "board-3",
			state,
			prev,
			...extra,
		}) as never;
	const threadReply = (text: string, costUsd: number): HelmEvent => ({
		type: "thread.reply",
		seq: ++seq,
		time,
		agentId: "board",
		threadId: "board-3",
		role: "thread",
		text,
		aborted: false,
		usage: { turns: 1, inputTokens: 1, outputTokens: 1, costUsd },
	});
	const texts = (ds: Display[]) =>
		ds.map((d) => (d.type === "notice" ? `${d.details.lifecycle}|${d.details.text}` : d.type));

	it("says when a thread starts, finishes (with time, cost and its reply), fails, or asks", () => {
		const s = stateWithBoard();
		assert.deepEqual(texts(interpretEvent(created(), s)), ['started|Board started board-3 "Fix login"']);
		assert.deepEqual(interpretEvent(st("running", "idle", 0), s), []);
		assert.deepEqual(interpretEvent(threadReply("Done: login redirect fixed.\nDetails…", 0.314), s), []);
		const finished = interpretEvent(st("idle", "running", 250), s);
		assert.deepEqual(texts(finished), [
			'finished|board-3 "Fix login" finished (4m, $0.31): Done: login redirect fixed. Details…',
		]);
		assert.equal(finished[0]?.type === "notice" && finished[0].details.level, "info");

		interpretEvent(st("running", "idle", 300), s);
		assert.deepEqual(texts(interpretEvent(st("needs_input", "running", 310, { needs: "Which branch?" }), s)), [
			'asking|board-3 "Fix login" is asking Board: Which branch?',
		]);
		interpretEvent(st("running", "needs_input", 320), s);
		const failed = interpretEvent(st("error", "running", 330, { error: "provider overloaded" }), s);
		assert.deepEqual(texts(failed), ['failed|board-3 "Fix login" failed: provider overloaded']);
		assert.equal(failed[0]?.type === "notice" && failed[0].details.level, "info", "its agent handles it");
	});

	it("stays quiet for agent threads, archiving, and during catch-up", () => {
		const s = stateWithBoard();
		assert.deepEqual(interpretEvent(created(), s, true), [], "catch-up remembers but does not show");
		assert.equal(s.workThreads.get("board-3")?.name, "Fix login");
		assert.deepEqual(interpretEvent(st("archived", "idle", 0), s), []);
		const agentIdle: HelmEvent = {
			type: "thread.state",
			seq: ++seq,
			time,
			agentId: "board",
			threadId: "board-agent",
			state: "idle",
			prev: "running",
		};
		assert.deepEqual(interpretEvent(agentIdle, s), []);
		// Unknown thread (created before Dispatch started): named by id.
		interpretEvent({ ...(st("running", "idle", 0) as object), threadId: "board-9" } as HelmEvent, s);
		const done = interpretEvent({ ...(st("idle", "running", 5) as object), threadId: "board-9" } as HelmEvent, s);
		assert.deepEqual(texts(done), ["finished|board-9 finished (5s)"]);
	});

	it("short durations", () => {
		assert.equal(shortDuration(40_000), "40s");
		assert.equal(shortDuration(4 * 60_000), "4m");
		assert.equal(shortDuration(65 * 60_000), "1h 5m");
		assert.equal(shortDuration(120 * 60_000), "2h");
	});
});

describe("dispatch restore", () => {
	it("reads the cursor from cursor entries and shown items, and the user messages in order", () => {
		const e = (x: Partial<SessionEntry> & Record<string, unknown>): SessionEntry =>
			({ id: "x", parentId: null, timestamp: time, ...x }) as SessionEntry;
		const restored = restoreFromEntries([
			e({ type: "custom", customType: CURSOR_ENTRY, data: { seq: 7 } }),
			e({
				type: "custom_message",
				customType: "helm-routed",
				content: "",
				display: true,
				details: {
					messageId: "m1",
					text: "fix it",
					agentId: "board",
					agentName: "Board",
					step: "address",
					delivery: "queue",
				},
			}),
			e({
				type: "custom_message",
				customType: "helm-reply",
				content: "",
				display: true,
				details: { agentId: "board", agentName: "Board", threadId: "board-agent", text: "ok", seq: 9 },
			}),
			e({
				type: "custom_message",
				customType: "helm-route-hint",
				content: "",
				display: false,
				details: { messageId: "m2", text: "what now", reason: "unclear", note: "" },
			}),
		]);
		assert.equal(restored.cursor, 9);
		assert.deepEqual(
			restored.userMessages.map((m) => [m.messageId, m.routedTo]),
			[
				["m1", "board"],
				["m2", undefined],
			],
		);
		assert.equal(restoreFromEntries([]).cursor, undefined);
	});

	it("reads the cursor entries sessions from before the rename hold (helm-bridge-cursor)", () => {
		const e = (x: Partial<SessionEntry> & Record<string, unknown>): SessionEntry =>
			({ id: "x", parentId: null, timestamp: time, ...x }) as SessionEntry;
		const old = restoreFromEntries([e({ type: "custom", customType: LEGACY_CURSOR_ENTRY, data: { seq: 12 } })]);
		assert.equal(LEGACY_CURSOR_ENTRY, "helm-bridge-cursor");
		assert.equal(old.cursor, 12);
		const mixed = restoreFromEntries([
			e({ type: "custom", customType: LEGACY_CURSOR_ENTRY, data: { seq: 12 } }),
			e({ type: "custom", customType: CURSOR_ENTRY, data: { seq: 15 } }),
		]);
		assert.equal(mixed.cursor, 15);
	});

	it("reads items shown as entries while the model streamed, and their hidden copies once", () => {
		const e = (x: Partial<SessionEntry> & Record<string, unknown>): SessionEntry =>
			({ id: "x", parentId: null, timestamp: time, ...x }) as SessionEntry;
		const reply = { agentId: "board", agentName: "Board", threadId: "board-agent", text: "ok", seq: 12 };
		const routed = {
			messageId: "m3",
			text: "fix it",
			agentId: "board",
			agentName: "Board",
			step: "address",
			delivery: "steer",
		};
		const restored = restoreFromEntries([
			e({ type: "custom", customType: CURSOR_ENTRY, data: { seq: 7 } }),
			e({ type: "custom", customType: "helm-routed", data: routed }),
			e({ type: "custom", customType: "helm-reply", data: reply }),
			e({ type: "custom", customType: "helm-notice", data: { level: "warning", text: "Board failed", seq: 14 } }),
			// The model's copies, appended by Pi when the turn ended.
			e({ type: "custom_message", customType: "helm-routed", content: "", display: false, details: routed }),
			e({ type: "custom_message", customType: "helm-reply", content: "", display: false, details: reply }),
		]);
		assert.equal(restored.cursor, 14);
		assert.equal(restored.replies.length, 1);
		assert.deepEqual(
			restored.userMessages.map((m) => [m.messageId, m.routedTo, m.mode]),
			[["m3", "board", "steer"]],
		);
	});
});
