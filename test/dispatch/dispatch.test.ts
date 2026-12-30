/**
 * The Dispatch module end to end inside one process: a real helmd (socket, event log, routing log)
 * with WP2's agent handlers faked at the protocol boundary (`FakeAgents`), a recording
 * stand-in for Pi's ExtensionAPI, and a scripted classifier.
 */

import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { DaemonPlugin } from "../../src/daemon/context.ts";
import { createMemoryLogger, type RunningDaemon, startDaemon } from "../../src/daemon/index.ts";
import { usagePlugin } from "../../src/daemon/usage/index.ts";
import type { RouteClassifier, RouteInput } from "../../src/extension/dispatch/classifier.ts";
import type { Dispatch } from "../../src/extension/dispatch/dispatch.ts";
import { CURSOR_ENTRY, restoreFromEntries } from "../../src/extension/dispatch/dispatch.ts";
import { DISPATCH_ALLOWED_TOOLS, registerDispatch } from "../../src/extension/dispatch/index.ts";
import { ROUTE_HINT } from "../../src/extension/dispatch/prompt.ts";
import type { RouteScores } from "../../src/extension/dispatch/router.ts";
import { HELM_MESSAGE, UI_KEYS } from "../../src/extension/shared/messages.ts";
import { routerLink } from "../../src/extension/shared/router-link.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import { ErrorCode, HelmError } from "../../src/protocol/errors.ts";
import { joinMessageIdMarker } from "../../src/protocol/message-id.ts";
import type { RoutingDecisionRecord } from "../../src/protocol/model.ts";
import { joinReplyMarker } from "../../src/protocol/reply-to.ts";
import { sleep, tempHome, testEnv, useClassifierRouter, waitFor } from "../helpers.ts";
import { FakeAgents, FakePi, testHelm } from "./helpers.ts";

class ScriptedClassifier implements RouteClassifier {
	readonly label = "clef";
	readonly inputs: RouteInput[] = [];
	lastError: string | undefined;
	answer: (input: RouteInput) => RouteScores | undefined | Promise<RouteScores | undefined> = () => undefined;
	async classify(input: RouteInput): Promise<RouteScores | undefined> {
		this.inputs.push(input);
		const scores = await this.answer(input);
		if (!scores) this.lastError = "no credentials";
		return scores;
	}
	async describe() {
		return { model: "cloudflare-workers-ai/@cf/cloudflare/clef-flash", endpoint: "test", tried: [] };
	}
}

const scores = (probabilities: Record<string, number>): RouteScores => ({
	label: "clef",
	model: "cloudflare-workers-ai/@cf/cloudflare/clef-flash",
	probabilities,
	latencyMs: 12,
});

/** Canned `work.recent` / `work.summarize` for /recent (the real plugin needs stored agents). */
const recentCalls: Array<{ method: string; params: unknown }> = [];
const recentStub: DaemonPlugin = (ctx) => {
	ctx.handlers.register("work.recent", (params) => {
		recentCalls.push({ method: "work.recent", params });
		return {
			pending: 0,
			running: false,
			summary: {
				agentId: "board",
				earlier: "Set up CI.",
				throughSeq: 3,
				updatedAt: "2026-11-25T10:00:00.000Z",
				entries: [
					{
						id: "w-1",
						title: "Flaky e2e test",
						summary: "Fixed the race; merged 5be21f0.",
						status: "done",
						outcome: "merged 5be21f0",
						updatedAt: "2026-11-25T10:00:00.000Z",
						sources: {
							logIds: ["e1"],
							messageIds: ["m1"],
							threadIds: ["board-3"],
							needsYouIds: [],
							commits: ["5be21f0"],
						},
						context: {
							asks: [{ id: "e1", seq: 1, time: "2026-11-25T09:00:00.000Z", kind: "ask", text: "the e2e test flakes" }],
							briefs: [],
							decisions: [],
						},
					},
				],
			},
		};
	});
	ctx.handlers.register("work.summarize", (params) => {
		recentCalls.push({ method: "work.summarize", params });
		return { started: true };
	});
	return () => undefined;
};

describe("Dispatch module", () => {
	let home: string;
	let cleanup: () => void;
	let daemon: RunningDaemon | undefined;
	let world: FakeAgents;
	let pi: FakePi;
	let helm: ReturnType<typeof testHelm>;
	let classifier: ScriptedClassifier;
	let dispatch: Dispatch;

	async function startDispatch(entries: FakePi["entries"] = []): Promise<void> {
		pi = new FakePi();
		pi.entries.push(...entries);
		helm = testHelm(home);
		dispatch = registerDispatch(pi.api, helm, {
			createClassifier: () => classifier,
			catchUpTimeoutMs: 300,
			connectTimeoutMs: 1000,
		});
		await pi.emit("session_start", { type: "session_start", reason: "startup" });
		await dispatch.eventsReady;
	}

	function decisions(): RoutingDecisionRecord[] {
		return daemon!.ctx.routing.recent(100, "decision") as RoutingDecisionRecord[];
	}

	beforeEach(async () => {
		({ home, cleanup } = tempHome("helm-br-"));
		useClassifierRouter(home);
		world = new FakeAgents();
		world.add("board", "Board", "The board web app: UI, e2e tests, inspector", "b");
		world.add("docs", "Docs", "User documentation and the changelog");
		daemon = await startDaemon({
			home,
			env: testEnv(home),
			plugins: [world.plugin, usagePlugin({ intervalMs: 0 }), recentStub],
			logger: createMemoryLogger(),
			piChildFactory: new FakePiWorld().factory,
		});
		classifier = new ScriptedClassifier();
		await startDispatch();
	});

	afterEach(async () => {
		await helm.dispose();
		await daemon?.shutdown("test end");
		daemon = undefined;
		cleanup();
	});

	it("routes an @address to the agent without a model turn and shows it in the thread", async () => {
		const result = await pi.input("@board fix the flaky e2e test");
		assert.equal(result.action, "handled");
		assert.equal(classifier.inputs.length, 0, "an address skips the classifier");
		assert.equal(world.sends.length, 1);
		const send = world.sends[0]!;
		assert.equal(send.agentId, "board");
		assert.equal(send.text, "fix the flaky e2e test");
		assert.equal(send.mode, "queue");
		assert.equal(send.fromUser, true);
		assert.deepEqual(send.route, { step: "address" });
		const [routed] = pi.messagesOf(HELM_MESSAGE.routed);
		assert.equal(routed?.content, "→ Board: fix the flaky e2e test");
		assert.deepEqual(routed?.options, { triggerTurn: false }, "never starts a Orchestrator model turn");
		assert.ok(routed);
		assert.equal((routed.details as { messageId: string }).messageId, send.messageId);
		const logged = await waitFor(() => decisions().find((d) => d.messageId === send.messageId));
		assert.equal(logged.step, "address");
		assert.equal(logged.target, "board");
		assert.equal(pi.rec.status.get(UI_KEYS.routerStatus), "→ Board · started");
	});

	it("routes a reply to a feed card straight to its agent, with the reference before the text", async () => {
		const marker = {
			agentId: "docs",
			messageId: "m-1",
			replyId: "e9",
			quote: "Here are a few name ideas",
			context: '[Replying to your answer at 4:53 PM to "Ideas?": "Here are a few name ideas"]',
		};
		classifier.answer = () => scores({ board: 0.99, docs: 0.01 });
		const result = await pi.input(joinReplyMarker(marker, "read this and fix any patterns you find"));
		assert.equal(result.action, "handled");
		assert.equal(classifier.inputs.length, 0, "a reply skips the classifier");
		const send = world.sends[0]!;
		assert.equal(send.agentId, "docs");
		assert.equal(send.text, `${marker.context}\n\nread this and fix any patterns you find`);
		const [routed] = pi.messagesOf(HELM_MESSAGE.routed);
		const d = routed?.details as { text: string; replyTo?: unknown };
		assert.equal(d.text, "read this and fix any patterns you find");
		assert.deepEqual(d.replyTo, {
			agentId: "docs",
			messageId: "m-1",
			replyId: "e9",
			quote: "Here are a few name ideas",
		});
	});

	it("an annotation question keeps the app's message id: the routed item and the agent's answer carry it", async () => {
		// The Helm app's Ask mode: `/to <agent> …` with `dispatch.send`'s `messageId` (the host's marker line).
		const text = "UI question from the Helm app: the user asks about one place in Helm's own UI.";
		await pi.commands.get("to")!.handler(joinMessageIdMarker(`board ${text}`, "m-ask-1"), pi.ctx());
		const send = world.sends[0]!;
		assert.equal(send.messageId, "m-ask-1");
		assert.equal(send.text, text, "the marker never reaches the agent");
		const [routed] = pi.messagesOf(HELM_MESSAGE.routed);
		assert.ok(routed);
		assert.equal((routed.details as { messageId: string }).messageId, "m-ask-1");
		world.reply("board", "It counts threads that wait for a slot.", { inReplyTo: send.messageId });
		await waitFor(() => pi.messagesOf(HELM_MESSAGE.reply).length === 1);
		const [reply] = pi.messagesOf(HELM_MESSAGE.reply);
		assert.equal((reply!.details as { inReplyTo?: string }).inReplyTo, "m-ask-1");

		// A plain message with the marker (no slash command) keeps it too.
		await pi.input(joinMessageIdMarker("@board and this?", "m-ask-2"));
		assert.equal(world.sends[1]?.messageId, "m-ask-2");
		assert.equal(world.sends[1]?.text, "and this?");
	});

	it("keeps the @address of a reply and routes as usual when another agent is addressed", async () => {
		const marker = { agentId: "docs", quote: "q", context: "[Replying]" };
		await pi.input(joinReplyMarker(marker, "@docs thanks"));
		assert.equal(world.sends[0]?.text, "[Replying]\n\nthanks");
		await pi.input(joinReplyMarker(marker, "@board other thing"));
		assert.equal(world.sends[1]?.agentId, "board");
		assert.equal(world.sends[1]?.text, "other thing");
	});

	it("adds an @ mention provider: agents from helmd first, a create row for an unknown name", async () => {
		assert.equal(pi.rec.autocomplete.length, 1);
		const current = {
			getSuggestions: async () => null,
			applyCompletion: (lines: string[], cursorLine: number, cursorCol: number) => ({ lines, cursorLine, cursorCol }),
		};
		const provider = pi.rec.autocomplete[0]!(current);
		const signal = new AbortController().signal;
		const all = await provider.getSuggestions(["@"], 0, 1, { signal });
		assert.deepEqual(
			all?.items.map((i) => i.label),
			["@b", "@docs"],
		);
		const unknown = await provider.getSuggestions(["@garden"], 0, 7, { signal });
		assert.deepEqual(
			unknown?.items.map((i) => i.label),
			["Create agent “garden”"],
		);
		const applied = provider.applyCompletion(["@garden"], 0, 7, unknown!.items[0]!, unknown!.prefix);
		assert.deepEqual(applied.lines, ["@garden "]);
	});

	it("routes on a confident classifier and logs its probabilities", async () => {
		classifier.answer = () => scores({ board: 0.91, docs: 0.05, unclear: 0.04 });
		assert.equal((await pi.input("the inspector panel overflows on mobile")).action, "handled");
		assert.deepEqual(world.sends[0]?.route, { step: "classifier", classifier: "clef", probability: 0.91 });
		assert.equal(
			pi.messagesOf(HELM_MESSAGE.routed)[0]?.content,
			"→ Board (clef 0.91): the inspector panel overflows on mobile",
		);
		const logged = await waitFor(() => decisions()[0]);
		assert.equal(logged.step, "classifier");
		assert.deepEqual(logged.scores, { board: 0.91, docs: 0.05, unclear: 0.04 });
		assert.deepEqual(logged.classifier, {
			label: "clef",
			model: "cloudflare-workers-ai/@cf/cloudflare/clef-flash",
			latencyMs: 12,
		});
	});

	it("routes a browser message by what the user typed, gives the classifier the hint, and sends the block on", async () => {
		const block = [
			"[browser] Sent from the Helm browser extension, about this page:",
			"- URL: http://localhost:5173/",
			"- Matched agent (hint): Docs [docs], by dev server cwd /Users/me/docs (port 5173)",
			"- Matched agent (hint): Gone [gone], by deployment URL https://gone.dev",
		].join("\n");
		classifier.answer = () => scores({ docs: 0.9, board: 0.05, unclear: 0.05 });
		assert.equal((await pi.input(`make the header violet\n\n${block}`)).action, "handled");
		const seen = classifier.inputs[0];
		assert.equal(seen?.message, "make the header violet", "the classifier reads what the user typed");
		assert.deepEqual(seen?.browserPage, {
			url: "http://localhost:5173/",
			matched: [{ agentId: "docs", name: "Docs", why: "dev server cwd /Users/me/docs (port 5173)" }],
		});
		assert.equal(world.sends[0]?.agentId, "docs");
		assert.equal(world.sends[0]?.text, `make the header violet\n\n${block}`, "the agent gets the page");

		// An address in the typed text wins over the hint; the block still goes along.
		assert.equal((await pi.input(`@board the button too\n\n${block}`)).action, "handled");
		assert.equal(world.sends[1]?.agentId, "board");
		assert.equal(world.sends[1]?.text, `the button too\n\n${block}`);

		// Not confident: the Orchestrator model decides, with the matched agent as the candidate.
		classifier.answer = () => scores({ docs: 0.5, board: 0.2, unclear: 0.3 });
		assert.equal((await pi.input(`and this?\n\n${block}`)).action, "continue");
		const hints = pi.messagesOf(ROUTE_HINT);
		assert.match(String(hints.at(-1)?.content), /Candidates: docs\b/u);
	});

	it("escalates a low-confidence call to the Orchestrator model with a hidden hint, and logs it", async () => {
		classifier.answer = () => scores({ board: 0.55, docs: 0.25, unclear: 0.2 });
		assert.equal((await pi.input("write up what changed")).action, "continue");
		assert.equal(world.sends.length, 0);
		const [hint] = pi.messagesOf(ROUTE_HINT);
		assert.equal(hint?.display, false);
		assert.deepEqual(hint?.options, { deliverAs: "nextTurn" }, "goes into the model turn the message starts");
		assert.match(String(hint?.content), /not confident enough/u);
		assert.match(String(hint?.content), /board 0\.55, docs 0\.25/u);
		const logged = await waitFor(() => decisions()[0]);
		assert.equal(logged.step, "escalation");
		assert.equal(logged.target, undefined);
		assert.deepEqual(logged.scores, { board: 0.55, docs: 0.25, unclear: 0.2 });
	});

	describe("Dispatch's own open question", () => {
		const ends = (text: string) =>
			pi.emit("agent_end", { type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text }] }] });
		const toHelm = () => scores({ board: 0.1, docs: 0.1, unclear: 0.1, "agent-helm": 0.7 });

		it("sends the reply to Dispatch, not an agent, once; the next message routes normally", async () => {
			classifier.answer = () => scores({ board: 0.1, docs: 0.1, unclear: 0.8 });
			await pi.input("You can set it up in ~/Code/shell. Call it Warp Shell.");
			await ends("~/Code/shell doesn't exist. Should I make the directory first?");
			classifier.answer = () => scores({ board: 0.92, docs: 0.04, unclear: 0.04 });
			assert.equal((await pi.input("Yes. Also tell Board to handle this case")).action, "continue");
			assert.equal(world.sends.length, 0, "Dispatch gets it, and sees the scores");
			const hint = String(pi.messagesOf(ROUTE_HINT).at(-1)?.content);
			assert.match(hint, /your own last reply ended with a question/u);
			assert.match(hint, /helm_route_split/u);
			assert.match(hint, /board 0\.92/u);
			const logged = await waitFor(() => decisions().find((d) => d.text.startsWith("Yes.")));
			assert.equal(logged.step, "escalation");
			assert.match(String(logged.note), /open question/u);
			// Dispatch answered with a statement: the next message is routed as usual.
			await ends("Done, I made the directory.");
			assert.equal((await pi.input("the inspector panel overflows")).action, "handled");
			assert.equal(world.sends.length, 1);
		});

		it("is used up by one message even when Dispatch does not answer with a question again", async () => {
			await ends("Which one?");
			await pi.input("the first");
			classifier.answer = () => scores({ board: 0.92, docs: 0.04, unclear: 0.04 });
			assert.equal((await pi.input("go ahead with Warp Shell")).action, "handled");
			assert.equal(world.sends[0]?.agentId, "board");
		});

		it("an explicit @mention or /to wins and clears it", async () => {
			await ends("Should I proceed?");
			assert.equal((await pi.input("@docs update the changelog")).action, "handled");
			assert.equal(world.sends[0]?.agentId, "docs");
			classifier.answer = () => scores({ board: 0.92, docs: 0.04, unclear: 0.04 });
			assert.equal((await pi.input("the inspector panel overflows")).action, "handled", "cleared");
		});

		it("expires after 30 minutes", async () => {
			await ends("Should I proceed?");
			classifier.answer = () => scores({ board: 0.92, docs: 0.04, unclear: 0.04 });
			const real = Date.now;
			Date.now = () => real() + 31 * 60_000;
			try {
				assert.equal((await pi.input("the inspector panel overflows")).action, "handled");
			} finally {
				Date.now = real;
			}
		});

		it("is not set by an agent's question or a turn without a question", async () => {
			classifier.answer = toHelm;
			await pi.emit("agent_end", { type: "agent_end", messages: [{ role: "toolResult", content: [] }] });
			await ends("All sent.");
			classifier.answer = () => scores({ board: 0.92, docs: 0.04, unclear: 0.04 });
			assert.equal((await pi.input("yes")).action, "handled");
			assert.equal(world.sends.length, 1);
		});
	});

	it("escalates when the classifier is unavailable, recording why", async () => {
		assert.equal((await pi.input("fix the thing")).action, "continue");
		const logged = await waitFor(() => decisions()[0]);
		assert.equal(logged.classifier?.error, "clef: no credentials");
		assert.match(String(pi.messagesOf(ROUTE_HINT)[0]?.content), /classifier is unavailable/u);
	});

	it("drops its cached classifier when helmd announces changed credentials (settings.changed)", async () => {
		let resets = 0;
		const reset = dispatch.resetClassifier.bind(dispatch);
		dispatch.resetClassifier = () => {
			resets++;
			reset();
		};
		daemon?.ctx.publish({ type: "settings.changed", fields: ["cloudflareApiKey"] });
		await waitFor(() => resets === 1);
	});

	it("with no agents, a plain message escalates and the hint asks the model to offer one", async () => {
		world.agents.clear();
		assert.equal((await pi.input("I want to build a CLI for my notes")).action, "continue");
		assert.equal(classifier.inputs.length, 0);
		assert.match(
			String(pi.messagesOf(ROUTE_HINT)[0]?.content),
			/no agents yet\. If the user asked for one, create it; otherwise offer to create one/su,
		);
	});

	it("while the Orchestrator model streams: a routed message is still handled; an escalation follows Pi's queue", async () => {
		assert.equal((await pi.input("@docs !steer add the 0.3 notes", { streamingBehavior: "steer" })).action, "handled");
		assert.equal(world.sends[0]?.mode, "steer");
		assert.equal((await pi.input("hmm, what about that", { streamingBehavior: "followUp" })).action, "continue");
		assert.deepEqual(pi.messagesOf(ROUTE_HINT)[0]?.options, { deliverAs: "followUp" });
	});

	it("never loses a message: a failed send escalates with the reason and a visible notice", async () => {
		world.sendError = new HelmError(ErrorCode.InvalidState, "agent is archived");
		assert.equal((await pi.input("@board fix it")).action, "continue");
		assert.equal(pi.messagesOf(HELM_MESSAGE.routed).length, 0, "nothing claims it was routed");
		assert.match(String(pi.messagesOf(ROUTE_HINT)[0]?.content), /sending it to the agent failed/u);
		const notice = pi.rec.entries.find((e) => e.customType === HELM_MESSAGE.notice);
		assert.match(String((notice?.data as { text: string } | undefined)?.text), /Could not send to Board/u);
		// In the TUI the entry is the one display: Pi's notify would add a second "Warning: …" line.
		assert.equal(pi.rec.notifications.length, 0);
	});

	it("outside the TUI (RPC host, no entry renderers) a warning notice also goes to notify", async () => {
		world.sendError = new HelmError(ErrorCode.InvalidState, "agent is archived");
		const rpc = pi.ctx({ mode: "rpc" });
		const event = { type: "input" as const, text: "@board fix it", source: "rpc" as const };
		const results = await pi.emit("input", event, rpc);
		assert.equal((results[0] as { action: string }).action, "continue");
		assert.equal(pi.rec.entries.filter((e) => e.customType === HELM_MESSAGE.notice).length, 1);
		assert.ok(pi.rec.notifications.some((n) => n.type === "warning" && /Could not send to Board/u.test(n.message)));
	});

	it("a PiError from agent.send counts as sent: helmd kept the message for the agent's next run", async () => {
		world.sendError = new HelmError(ErrorCode.PiError, "board-agent: Pi refused the message: busy");
		assert.equal((await pi.input("@board fix it")).action, "handled", "not escalated: it is not lost");
		assert.equal(pi.messagesOf(ROUTE_HINT).length, 0);
		const routed = pi.messagesOf(HELM_MESSAGE.routed);
		assert.equal(routed.length, 1);
		assert.equal(routed[0]?.content, "→ Board: fix it");
		const notice = pi.rec.entries.find((e) => e.customType === HELM_MESSAGE.notice);
		assert.match(
			String((notice?.data as { text: string } | undefined)?.text),
			/helmd keeps it and delivers it with Board's next run/u,
		);
		assert.equal(dispatch.state.lastUserMessage?.routedTo, "board");
		const logged = await waitFor(() => decisions().find((d) => d.target === "board"));
		assert.equal(logged.step, "address");
	});

	it("never loses a message: helmd down means escalation", async () => {
		await daemon!.shutdown("gone");
		daemon = undefined;
		await sleep(50);
		const started = Date.now();
		assert.equal((await pi.input("@board fix it")).action, "continue");
		assert.ok(Date.now() - started < 3000);
		assert.match(String(pi.messagesOf(ROUTE_HINT)[0]?.content), /helmd is unreachable/u);
	});

	it("leaves messages injected by other extensions alone", async () => {
		assert.equal((await pi.input("@board hi", { source: "extension" })).action, "continue");
		assert.equal(world.sends.length, 0);
		assert.equal(pi.messagesOf(ROUTE_HINT).length, 0);
	});

	it("routes messages in the order they were typed, even when the first classifies slowly", async () => {
		let n = 0;
		classifier.answer = async (input) => {
			if (n++ === 0) await sleep(150);
			return scores(input.message.includes("docs") ? { docs: 0.9 } : { board: 0.9 });
		};
		const [a, b] = await Promise.all([pi.input("first, for board"), pi.input("second, for docs")]);
		assert.equal(a.action, "handled");
		assert.equal(b.action, "handled");
		assert.deepEqual(
			world.sends.map((s) => s.text),
			["first, for board", "second, for docs"],
		);
	});

	it("shows agent replies to the user and needs-you changes, not internal turns; persists the cursor", async () => {
		await pi.input("@board fix it");
		const messageId = world.sends[0]!.messageId!;
		world.reply("board", "Read the thread report; updated notes."); // internal turn
		world.reply("board", "Fixed. PR #41 is green. Merge it?", { inReplyTo: messageId, needsYouChanged: true });
		world.setNeedsYou("board", ["Merge PR #41?"]);
		await waitFor(() => pi.messagesOf(HELM_MESSAGE.needsYou).length === 1);
		const replies = pi.messagesOf(HELM_MESSAGE.reply);
		assert.equal(replies.length, 1);
		assert.equal(replies[0]?.content, "Board: Fixed. PR #41 is green. Merge it?");
		assert.deepEqual(replies[0]?.options, { triggerTurn: false });
		assert.match(
			String(pi.messagesOf(HELM_MESSAGE.needsYou)[0]?.content),
			/Board needs you:\n- Merge PR #41\? \(new\)/u,
		);
		assert.ok(pi.rec.entries.some((e) => e.customType === CURSOR_ENTRY));
	});

	it("a short answer reaches the agent that just asked: the classifier gets the last speaker and its needs-you", async () => {
		world.reply("board", "Tests are green. Shall I merge PR #41?", { inReplyTo: "m-0", needsYouChanged: true });
		world.setNeedsYou("board", ["Merge PR #41?"]);
		await waitFor(() => pi.messagesOf(HELM_MESSAGE.needsYou).length === 1);
		classifier.answer = (input) =>
			input.lastSpeaker?.agentId === "board" && input.agents.find((c) => c.id === "board")?.needsYou.length
				? scores({ board: 0.93, docs: 0.04, unclear: 0.03 })
				: scores({ unclear: 0.9 });
		assert.equal((await pi.input("yes, merge it")).action, "handled");
		const input = classifier.inputs[0]!;
		assert.equal(input.lastSpeaker?.agentId, "board");
		assert.equal(input.lastSpeaker?.asked, true);
		assert.deepEqual(input.agents.find((c) => c.id === "board")?.needsYou, ["Merge PR #41?"]);
		assert.equal(world.sends[0]?.agentId, "board");
	});

	it("after a restart, remembers who spoke last and when, from the session's own entries", async () => {
		await helm.dispose();
		const twoHoursAgo = new Date(Date.now() - 2 * 3600_000).toISOString();
		const entry = (customType: string, details: unknown) =>
			({
				type: "custom_message",
				id: customType,
				parentId: null,
				timestamp: twoHoursAgo,
				customType,
				content: "",
				display: true,
				details,
			}) as FakePi["entries"][number];
		await startDispatch([
			entry(HELM_MESSAGE.routed, {
				messageId: "m-old",
				text: "ship the inspector",
				agentId: "board",
				agentName: "Board",
				step: "address",
				delivery: "queue",
			}),
			entry(HELM_MESSAGE.reply, {
				agentId: "board",
				agentName: "Board",
				threadId: "board-agent",
				text: "Shipped. Tag a release?",
				seq: daemon!.ctx.events.headSeq,
			}),
		]);
		classifier.answer = () => scores({ unclear: 0.9 });
		await pi.input("sure");
		const input = classifier.inputs[0]!;
		assert.equal(input.lastSpeaker?.agentId, "board");
		assert.equal(input.lastSpeaker?.at, Date.parse(twoHoursAgo));
		assert.deepEqual(
			input.recent.map((t) => [t.from, t.to]),
			[
				["user", "board"],
				["board", undefined],
			],
		);
		assert.equal(dispatch.state.lastUserMessage?.text, "sure", "the new message is the one /reroute would move");
	});

	it("after Dispatch died mid-escalation, says on start that the message reached no agent, once", async () => {
		// WP8: a Dispatch killed while its model decided where an escalated message goes left the
		// user's message in the thread, routed nowhere, and said nothing after the restart.
		assert.equal((await pi.input("what does math.js export?")).action, "continue");
		const hint = pi.messagesOf(ROUTE_HINT)[0]!;
		const messageId = (hint.details as { messageId: string }).messageId;
		const entries = [...pi.entries];
		await helm.dispose();
		await startDispatch(entries);
		const notices = pi.rec.entries.filter((e) => e.customType === HELM_MESSAGE.notice);
		const unhandled = notices.filter(
			(e) => (e.data as { unhandledMessageId?: string }).unhandledMessageId === messageId,
		);
		assert.equal(unhandled.length, 1);
		assert.match(String((unhandled[0]!.data as { text: string }).text), /Not sent to any agent.*math\.js export/su);
		// A second restart does not say it again; an answered escalation is never reported.
		const again = [...pi.entries];
		await helm.dispose();
		await startDispatch(again);
		assert.equal(pi.rec.entries.filter((e) => e.customType === HELM_MESSAGE.notice).length, 0);
		const answered = restoreFromEntries([
			...entries,
			{
				type: "message",
				id: "a1",
				parentId: null,
				timestamp: new Date().toISOString(),
				message: { role: "assistant", content: [], timestamp: Date.now() },
			} as unknown as FakePi["entries"][number], // SAFETY: restoreFromEntries reads only type and message.role
		]);
		assert.deepEqual(answered.unhandled, []);
	});

	it("passes recent /reroute corrections to the classifier", async () => {
		await pi.input("@board update the changelog");
		await pi.commands.get("reroute")!.handler("docs", pi.ctx());
		classifier.answer = () => scores({ docs: 0.9 });
		await pi.input("changelog for 0.4 please");
		const corrections = classifier.inputs[0]!.corrections;
		assert.deepEqual(corrections, [{ text: "update the changelog", fromAgentId: "board", toAgentId: "docs" }]);
	});

	it("/reroute moves the last message, records the correction, and shows where it went", async () => {
		await pi.input("@board update the changelog");
		const messageId = world.sends[0]!.messageId;
		await pi.commands.get("reroute")!.handler("docs", pi.ctx());
		assert.deepEqual(world.corrections, [{ messageId, toAgentId: "docs", resend: true }]);
		const moved = pi.messagesOf(HELM_MESSAGE.routed).at(-1);
		assert.equal(moved?.content, '→ Docs (/reroute, moved from Board): "update the changelog"');
		assert.equal(
			(moved?.details as { rerouted?: boolean } | undefined)?.rerouted,
			true,
			"drawn as a line, not a user message",
		);
		assert.equal(dispatch.state.lastUserMessage?.routedTo, "docs");
		assert.match(
			pi.rec.notifications.at(-1)?.message ?? "",
			/^Moved to Docs \(started\); Board was told to drop it\. The correction is recorded/u,
		);
	});

	it("/reroute shows the delivery mode helmd used for the resend", async () => {
		world.correctMode = "steer";
		await pi.input("@board update the changelog");
		await pi.commands.get("reroute")!.handler("docs", pi.ctx());
		const moved = pi.messagesOf(HELM_MESSAGE.routed).at(-1);
		assert.equal((moved?.details as { delivery: string } | undefined)?.delivery, "steer");
		assert.match(String(moved?.content), /^→ Docs \(\/reroute, moved from Board\) \[steer\]/u);
		assert.equal(dispatch.state.lastUserMessage?.mode, "steer");
	});

	it("/reroute falls back to a plain resend when helmd has no routing.correct", async () => {
		await helm.dispose();
		await daemon!.shutdown("restart without routing.correct");
		world = new FakeAgents();
		world.add("board", "Board", "The board app", "b");
		world.add("docs", "Docs", "Docs");
		world.implementCorrect = false;
		daemon = await startDaemon({
			home,
			env: testEnv(home),
			plugins: [world.plugin],
			logger: createMemoryLogger(),
			piChildFactory: new FakePiWorld().factory,
		});
		await startDispatch();
		await pi.input("@board update the changelog");
		await pi.commands.get("reroute")!.handler("docs", pi.ctx());
		assert.deepEqual(
			world.sends.map((s) => s.agentId),
			["board", "docs"],
		);
		assert.ok(pi.rec.notifications.some((n) => /could not record the correction/u.test(n.message)));
	});

	it("an @address to an agent that does not exist creates it, with the message as its first", async () => {
		const result = await pi.input("@release-notes write the notes for 0.4");
		assert.equal(result.action, "handled", "no Orchestrator model turn");
		assert.equal(classifier.inputs.length, 0);
		assert.equal(pi.messagesOf(ROUTE_HINT).length, 0, "not escalated");
		assert.equal(world.creates.length, 1);
		const create = world.creates[0]!;
		assert.equal(create.name, "release-notes");
		assert.match(create.purpose, /^Created on demand .*"write the notes for 0\.4"/u);
		assert.equal(create.firstMessage, "write the notes for 0.4");
		assert.ok(create.messageId, "the reply comes back to this message");
		assert.equal(world.agents.get("release-notes")?.agent.state, "active");
		const routed = pi.messagesOf(HELM_MESSAGE.routed);
		assert.equal(routed.length, 1);
		assert.equal((routed[0]?.details as { agentId: string } | undefined)?.agentId, "release-notes");
		assert.equal(dispatch.state.lastUserMessage?.routedTo, "release-notes");
		const logged = await waitFor(() => decisions().find((d) => d.messageId === create.messageId));
		assert.equal(logged.step, "address");
		assert.equal(logged.target, "release-notes");
		assert.ok(
			pi.rec.entries.some(
				(e) => e.customType === HELM_MESSAGE.notice && /Helm created release-notes/u.test(JSON.stringify(e.data)),
			),
		);
		// Its answer shows; the next message goes to the existing agent, not to a second one.
		world.reply("release-notes", "On it.", { inReplyTo: create.messageId! });
		await waitFor(() => pi.messagesOf(HELM_MESSAGE.reply).length === 1);
		await pi.input("@release-notes also 0.3");
		assert.equal(world.creates.length, 1);
		assert.equal(world.sends.at(-1)?.agentId, "release-notes");
		// An existing agent is unaffected.
		await pi.input("@board fix it");
		assert.equal(world.creates.length, 1);
		assert.equal(world.sends.at(-1)?.agentId, "board");
	});

	it("does not create an agent over an archived one, or for @types/node: the message escalates or classifies", async () => {
		world.agents.get("docs")!.agent.state = "archived";
		const result = await pi.input("@docs fix the changelog");
		assert.equal(result.action, "continue", "escalated to the Orchestrator model");
		assert.equal(world.creates.length, 0);
		const hint = pi.messagesOf(ROUTE_HINT).at(-1)?.details as { reason: string; note: string };
		assert.equal(hint.reason, "unknown-agent");
		assert.match(hint.note, /archived/u);
		await pi.input("@types/node is outdated");
		assert.equal(world.creates.length, 0);
	});

	it("/to and /reroute create an agent that does not exist; ambiguous references still ask", async () => {
		await pi.commands.get("to")!.handler("notes !steer add a tag command", pi.ctx());
		assert.equal(world.creates[0]?.name, "notes");
		assert.equal(world.creates[0]?.firstMessage, "add a tag command");
		assert.equal(world.sends.length, 0, "the first message goes with agent.create");
		assert.equal(dispatch.state.lastUserMessage?.routedTo, "notes");

		await pi.input("@board update the changelog");
		const messageId = world.sends.at(-1)!.messageId;
		await pi.commands.get("reroute")!.handler("changelog", pi.ctx());
		assert.equal(world.creates[1]?.name, "changelog");
		assert.equal(world.creates[1]?.firstMessage, undefined, "the message moves by routing.correct");
		assert.deepEqual(world.corrections.at(-1), { messageId, toAgentId: "changelog", resend: true });

		world.add("bonsai", "Bonsai", "Trees");
		await pi.commands.get("to")!.handler("bo hi", pi.ctx());
		assert.equal(world.creates.length, 2);
		assert.match(pi.rec.notifications.at(-1)?.message ?? "", /matches board, bonsai/u);
	});

	it("an ambiguous address asks with the message and offers to create an agent by the typed name", async () => {
		world.add("bonsai", "Bonsai", "Trees");
		pi.selectAnswer = "Bonsai (bonsai)";
		assert.equal((await pi.input("@bo prune it")).action, "handled");
		assert.equal(world.sends.at(-1)?.agentId, "bonsai");
		assert.equal(world.creates.length, 0);

		pi.selectAnswer = "Create agent “bo”";
		assert.equal((await pi.input("@bo water it twice a week")).action, "handled");
		const asked = pi.selects.at(-1)!;
		assert.match(asked.title, /^Which agent is this for\?\n“water it twice a week”$/u);
		assert.deepEqual(asked.options, ["Board (board)", "Bonsai (bonsai)", "Create agent “bo”"]);
		assert.equal(world.creates.at(-1)?.name, "bo");
		assert.equal(world.creates.at(-1)?.firstMessage, "water it twice a week");
		assert.equal(world.sends.length, 1, "the first message goes with agent.create");
	});

	it("reading, changing or removing an agent that does not exist still fails and creates nothing", async () => {
		for (const args of ["show nobody", "set nobody --thinking low", "archive nobody", "delete nobody --yes"]) {
			await pi.commands.get("agent")!.handler(args, pi.ctx());
			assert.match(pi.rec.notifications.at(-1)?.message ?? "", /no agent "nobody"/u, args);
		}
		for (const [tool, params] of [
			["helm_agent_archive", { agent: "nobody" }],
			["helm_digest", { agent: "nobody" }],
			["helm_route", { agent: "nobody", message: "hi" }],
		] as const) {
			const result = (await pi.tools.get(tool)!.execute("t", params)) as { isError?: boolean };
			assert.equal(result.isError, true, tool);
		}
		assert.equal(world.creates.length, 0);
		assert.equal(world.agents.has("nobody"), false);
	});

	it("/to sends with a delivery mode; /agent new and list work from an empty state", async () => {
		await pi.commands.get("to")!.handler("docs !steer stop and summarize", pi.ctx());
		assert.equal(world.sends[0]?.mode, "steer");
		assert.equal(world.sends[0]?.text, "stop and summarize");
		assert.deepEqual(world.sends[0]?.route, { step: "command" });

		world.agents.clear();
		await pi.commands.get("agent")!.handler("list", pi.ctx());
		assert.match(pi.rec.notifications.at(-1)?.message ?? "", /No agents yet/u);
		await pi.commands.get("agent")!.handler("new Notes: A CLI for my notes --alias n --dir /tmp/notes", pi.ctx());
		assert.equal(world.agents.get("notes")?.agent.alias, "n");
		assert.match(pi.rec.notifications.at(-1)?.message ?? "", /Created agent Notes/u);
	});

	it("/captain set changes a captain's settings after checking the models with Pi; helm_captain_update can too", async () => {
		const ctx = pi.ctx();
		const known = new Set(["anthropic/claude-sonnet-5-5", "other/no-auth"]);
		// SAFETY: the command calls only find and hasConfiguredAuth on the registry.
		(ctx as unknown as { modelRegistry: unknown }).modelRegistry = {
			find: (p: string, id: string) => (known.has(`${p}/${id}`) ? { provider: p, id } : undefined),
			hasConfiguredAuth: (m: { provider: string }) => m.provider === "anthropic",
		};
		const agent = pi.commands.get("agent")!;
		await agent.handler("set board --model anthropic/claude-nope", ctx);
		assert.match(pi.rec.notifications.at(-1)?.message ?? "", /not a model Pi knows/u);
		await agent.handler("set board --trivial other/no-auth", ctx);
		assert.match(pi.rec.notifications.at(-1)?.message ?? "", /no credentials for other/u);
		await agent.handler("set board --max-crew 0", ctx);
		assert.match(pi.rec.notifications.at(-1)?.message ?? "", /at least 1/u);
		await agent.handler("set board --colour red", ctx);
		assert.match(pi.rec.notifications.at(-1)?.message ?? "", /unknown option --colour/u);
		assert.equal(world.updates.length, 0);
		await agent.handler(
			"set b --model anthropic/claude-sonnet-5-5 --thinking=low --coding anthropic/claude-sonnet-5-5",
			ctx,
		);
		assert.deepEqual(world.updates.at(-1), {
			agentId: "board",
			patch: {
				model: { provider: "anthropic", id: "claude-sonnet-5-5" },
				thinking: "low",
				threadModels: { coding: { provider: "anthropic", id: "claude-sonnet-5-5" } },
			},
		});
		assert.match(
			pi.rec.notifications.at(-1)?.message ?? "",
			/Updated Board:\n {2}model: +anthropic\/claude-sonnet-5-5 · thinking low/u,
		);
		const tool = (await pi.tools.get("helm_agent_update")!.execute("t", { agent: "board", maxThreads: "4" })) as {
			content: Array<{ text: string }>;
		};
		assert.deepEqual(world.updates.at(-1)?.patch, { limits: { maxThreads: 4 } });
		assert.match(tool.content[0]?.text ?? "", /max threads: 4/u);

		// Signed in with an account: Claude runs on the plugin, still written anthropic/….
		known.add("pi-sub-anthropic/claude-account-only");
		// SAFETY: the registry set above.
		const registry = (ctx as unknown as { modelRegistry: { hasConfiguredAuth: unknown } }).modelRegistry;
		const auth = registry.hasConfiguredAuth;
		registry.hasConfiguredAuth = (m: { provider: string }) => m.provider === "pi-sub-anthropic";
		await agent.handler("set board --model anthropic/claude-account-only", ctx);
		assert.doesNotMatch(pi.rec.notifications.at(-1)?.message ?? "", /no credentials|not a model/u);
		await agent.handler("set board --model anthropic/claude-sonnet-5-5", ctx);
		assert.match(pi.rec.notifications.at(-1)?.message ?? "", /no credentials for anthropic/u);
		registry.hasConfiguredAuth = auth;
	});

	it("helm_handoff asks the source agent for the escalated message, once; refuses unknown and same agents", async () => {
		classifier.answer = () => scores({ board: 0.5, docs: 0.5 });
		await pi.input("pass what docs found about the release to board");
		const hint = pi.messagesOf(ROUTE_HINT)[0]?.details as { messageId: string };
		const tool = pi.tools.get("helm_handoff")!;
		const bad = (await tool.execute("t0", { from: "docs", to: "nobody", about: "x" })) as { isError?: boolean };
		assert.equal(bad.isError, true);
		const same = (await tool.execute("t0", { from: "docs", to: "Docs", about: "x" })) as { isError?: boolean };
		assert.equal(same.isError, true);
		assert.equal(world.handoffRequests.length, 0);

		const done = (await tool.execute("t1", { from: "docs", to: "board", about: "the release findings" })) as {
			isError?: boolean;
			terminate?: boolean;
		};
		assert.equal(done.isError, undefined);
		assert.equal(done.terminate, true);
		assert.deepEqual(world.handoffRequests, [
			{ from: "docs", to: "board", about: "the release findings", messageId: hint.messageId },
		]);
		// The escalated message is handled: a route to the source agent, so its reply answers it.
		const logged = await waitFor(() => decisions().find((d) => d.messageId === hint.messageId && d.target === "docs"));
		assert.equal(logged.step, "escalation");
		assert.equal(world.sends.length, 0);
	});

	it("escalation tools: helm_route sends the escalated message once; helm_agent_create creates", async () => {
		classifier.answer = () => scores({ board: 0.5, docs: 0.5 });
		await pi.input("polish the release notes");
		const hint = pi.messagesOf(ROUTE_HINT)[0]?.details as { messageId: string };
		const route = pi.tools.get("helm_route")!;
		const first = (await route.execute("t1", { agent: "docs" })) as { isError?: boolean; terminate?: boolean };
		assert.equal(first.isError, undefined);
		assert.equal(first.terminate, true, "the model needs no further turn after routing");
		assert.equal(world.sends[0]?.messageId, hint.messageId, "same id as the escalated message");
		assert.deepEqual(world.sends[0]?.route, { step: "escalation" });
		const again = (await route.execute("t2", { agent: "board" })) as {
			isError?: boolean;
			content: Array<{ text: string }>;
		};
		assert.equal(again.isError, true);
		assert.match(again.content[0]!.text, /already sent to Docs/u);
		assert.equal(world.sends.length, 1);
		const logged = await waitFor(() => {
			const list = decisions().filter((d) => d.messageId === hint.messageId);
			return list.length === 2 ? list : undefined;
		});
		assert.deepEqual(
			logged.map((d) => [d.step, d.target]),
			[
				["escalation", undefined],
				["escalation", "docs"],
			],
		);

		// The real model (live test) rephrases and passes the hint's messageId: still one route per message.
		await pi.input("tidy up the onboarding docs");
		const hint2 = pi.messagesOf(ROUTE_HINT)[1]?.details as { messageId: string };
		await route.execute("t4", { agent: "docs", message: "Tidy the onboarding docs.", messageId: hint2.messageId });
		assert.equal(world.sends[1]?.messageId, hint2.messageId);
		assert.equal(world.sends[1]?.text, "Tidy the onboarding docs.");
		const again2 = (await route.execute("t5", { agent: "docs", message: "Tidy docs!" })) as { isError?: boolean };
		assert.equal(again2.isError, true);
		assert.equal(world.sends.length, 2);

		const create = pi.tools.get("helm_agent_create")!;
		await create.execute("t3", { name: "Gatekeeper", purpose: "Auth service", alias: "gk" });
		assert.ok(world.agents.has("gatekeeper"));
	});

	it("an escalated message routed by the Orchestrator model is not shown again: the item is the routing line only", async () => {
		classifier.answer = () => scores({ board: 0.5, docs: 0.5 });
		await pi.input("polish the release notes");
		const route = pi.tools.get("helm_route")!;
		await route.execute("t1", { agent: "docs" });
		const [routed] = pi.messagesOf(HELM_MESSAGE.routed);
		assert.equal(routed?.content, "→ Docs (Orchestrator model)", "the user's message is already in the thread");
		const details = routed?.details as { step: string; reworded?: boolean; text: string };
		assert.equal(details.step, "escalation");
		assert.equal(details.reworded, undefined);
		assert.equal(details.text, "polish the release notes", "details keep the text (restore, /reroute)");

		// Reworded by the model: the line quotes what was actually sent.
		await pi.input("tidy up the onboarding docs");
		const hint = pi.messagesOf(ROUTE_HINT)[1]?.details as { messageId: string };
		await route.execute("t2", { agent: "docs", message: "Tidy the onboarding docs.", messageId: hint.messageId });
		const reworded = pi.messagesOf(HELM_MESSAGE.routed)[1];
		assert.equal(reworded?.content, '→ Docs (Orchestrator model): sent "Tidy the onboarding docs."');
		assert.equal((reworded?.details as { reworded?: boolean } | undefined)?.reworded, true);
	});

	it("helm_route refuses to guess when more than one escalated message is open", async () => {
		classifier.answer = () => scores({ board: 0.5, docs: 0.5 });
		await pi.input("polish the release notes");
		await pi.input("yes");
		const [first, second] = pi.messagesOf(ROUTE_HINT).map((m) => m.details as { messageId: string });
		const route = pi.tools.get("helm_route")!;
		const refused = (await route.execute("t1", { agent: "docs" })) as {
			isError?: boolean;
			content: Array<{ text: string }>;
		};
		assert.equal(refused.isError, true);
		assert.match(refused.content[0]!.text, /2 escalated messages are not routed yet/u);
		assert.ok(
			refused.content[0]!.text.includes(first!.messageId) && refused.content[0]!.text.includes(second!.messageId),
		);
		assert.equal(world.sends.length, 0);
		const sent = (await route.execute("t2", { agent: "docs", messageId: first!.messageId })) as { isError?: boolean };
		assert.equal(sent.isError, undefined);
		assert.deepEqual(
			world.sends.map((s) => [s.messageId, s.text]),
			[[first!.messageId, "polish the release notes"]],
		);
		// One left open: the default is unambiguous again.
		await route.execute("t3", { agent: "board" });
		assert.deepEqual(world.sends[1]?.messageId, second!.messageId);
	});

	it("a send whose answer was lost escalates; routing it again with the same id is a helmd duplicate, shown once", async () => {
		world.deliverThenFail = new HelmError(ErrorCode.Unavailable, "request timed out");
		assert.equal((await pi.input("@board fix it")).action, "continue");
		assert.equal(world.sends.length, 1, "helmd delivered it");
		assert.equal(pi.messagesOf(HELM_MESSAGE.routed).length, 0);
		const hint = pi.messagesOf(ROUTE_HINT)[0]!;
		assert.match(String(hint.content), /routing it again is safe/u);
		const result = (await pi.tools.get("helm_route")!.execute("t1", { agent: "board" })) as {
			isError?: boolean;
			content: Array<{ text: string }>;
			details: { duplicate?: boolean };
		};
		assert.equal(result.isError, undefined, "a duplicate is a success");
		assert.equal(result.details.duplicate, true);
		assert.match(result.content[0]!.text, /had already reached it/u);
		assert.equal(world.sends.length, 1, "not delivered twice");
		assert.equal(pi.messagesOf(HELM_MESSAGE.routed).length, 1, "shown once");
		assert.equal(dispatch.state.lastUserMessage?.routedTo, "board");
	});

	it("counts a routed message once in the classifier's history (the agent.message echo comes first)", async () => {
		await pi.input("@board fix it");
		await waitFor(() => dispatch.state.cursor >= daemon!.ctx.events.headSeq);
		assert.deepEqual(
			dispatch.state.recent.filter((t) => t.from === "user").map((t) => [t.text, t.to]),
			[["fix it", "board"]],
		);
	});

	it("while the Orchestrator model streams, items show at once as entries and the cursor waits for the run to settle", async () => {
		pi.streaming = true;
		const cursorsBefore = pi.rec.entries.filter((e) => e.customType === CURSOR_ENTRY).length;
		// A message routed mid-turn (Pi would hold a display message until the turn ends).
		assert.equal((await pi.input("@board fix it", { streamingBehavior: "followUp" })).action, "handled");
		const messageId = world.sends[0]!.messageId!;
		world.reply("board", "Fixed it.", { inReplyTo: messageId });
		await waitFor(() => pi.rec.entries.some((e) => e.customType === HELM_MESSAGE.reply));
		for (const type of [HELM_MESSAGE.routed, HELM_MESSAGE.reply]) {
			assert.equal(pi.rec.entries.filter((e) => e.customType === type).length, 1, `${type} shown as an entry`);
			const copies = pi.messagesOf(type);
			assert.equal(copies.length, 1, `${type} has one copy for the model`);
			assert.equal(copies[0]?.display, false, `${type}: the model's copy is hidden (no second display)`);
		}
		assert.equal(pi.rec.notifications.length, 0, "the TUI draws entries itself");
		await sleep(50);
		assert.equal(
			pi.rec.entries.filter((e) => e.customType === CURSOR_ENTRY).length,
			cursorsBefore,
			"no cursor while Pi may still hold messages",
		);
		pi.streaming = false;
		await pi.emit("agent_settled", { type: "agent_settled", aborted: false });
		const cursor = pi.rec.entries.filter((e) => e.customType === CURSOR_ENTRY).at(-1);
		assert.equal((cursor?.data as { seq: number } | undefined)?.seq, dispatch.state.cursor);

		// A restart reads the entries: the reply counts once and the cursor covers it.
		const restored = restoreFromEntries(pi.entries);
		assert.equal(restored.replies.filter((r) => r.text === "Fixed it.").length, 1);
		assert.equal(restored.userMessages.find((u) => u.messageId === messageId)?.routedTo, "board");
		assert.ok(
			(restored.cursor ?? 0) >=
				((pi.rec.entries.find((e) => e.customType === HELM_MESSAGE.reply)?.data as { seq: number } | undefined)?.seq ??
					Number.POSITIVE_INFINITY),
		);
	});

	it("a reply from a run that failed is marked incomplete", async () => {
		await pi.input("@board fix it");
		world.reply("board", "I started on the", { inReplyTo: world.sends[0]!.messageId!, error: "overloaded" });
		await waitFor(() => pi.messagesOf(HELM_MESSAGE.reply).length === 1);
		const reply = pi.messagesOf(HELM_MESSAGE.reply)[0]!;
		assert.equal((reply.details as { error?: string }).error, "overloaded");
		assert.equal(reply.content, "Board (run failed: overloaded; may be incomplete): I started on the");
	});

	it("helm_agent_create sends the user's request with its message id, and only when given", async () => {
		world.agents.clear();
		await pi.input("I'm working on a tiny CLI in /tmp/x. Set up an agent for it");
		const create = pi.tools.get("helm_agent_create")!;
		await create.execute("t1", { name: "Wordcount", purpose: "The wordcount CLI", projectDir: "/tmp/x" });
		assert.equal(world.creates[0]?.firstMessage, undefined, "set up only: no task");
		assert.equal(world.creates[0]?.messageId, undefined);
		assert.equal(pi.messagesOf(HELM_MESSAGE.routed).length, 0);

		await pi.input("make an agent for the docs site and have it fix the broken links");
		const hint = pi.messagesOf(ROUTE_HINT).at(-1)?.details as { messageId: string; text: string };
		const result = (await create.execute("t2", {
			name: "Site",
			purpose: "The docs site",
			firstMessage: hint.text,
			messageId: hint.messageId,
		})) as { isError?: boolean };
		assert.equal(result.isError, undefined);
		assert.equal(world.creates[1]?.firstMessage, hint.text);
		assert.equal(world.creates[1]?.messageId, hint.messageId, "the agent's answer comes back as a reply to it");
		const routed = pi.messagesOf(HELM_MESSAGE.routed);
		assert.equal(routed.length, 1);
		assert.equal(routed[0]?.content, "→ Site (Orchestrator model)");
		assert.equal(dispatch.state.escalations.get(hint.messageId)?.routedTo, "site");
		const logged = await waitFor(() => decisions().find((d) => d.messageId === hint.messageId && d.target));
		assert.equal(logged.target, "site");
		// And its answer shows.
		world.reply("site", "On it.", { inReplyTo: hint.messageId });
		await waitFor(() => pi.messagesOf(HELM_MESSAGE.reply).length === 1);
		// The request is routed: helm_route will not send it again.
		const again = (await pi.tools.get("helm_route")!.execute("t3", { agent: "site", messageId: hint.messageId })) as {
			isError?: boolean;
		};
		assert.equal(again.isError, true);
	});

	it("the Dispatch prompt says: firstMessage is the user's words, create directly when asked", async () => {
		const options = { sections: {} as Record<string, string>, selectedTools: [] as string[] };
		await pi.emit("before_agent_start", { type: "before_agent_start", systemPromptOptions: options });
		const prompt = options.sections.helm_dispatch ?? "";
		assert.match(prompt, /asks you to create an agent[^.]*create it with helm_agent_create right away/u);
		assert.match(prompt, /Never invent or expand a task/u);
		assert.match(prompt, /only asked to set up an agent, leave firstMessage out/u);
	});

	it("the /helm dashboard sends through the router: one routed item, logged, and /reroute moves it", async () => {
		const link = routerLink(helm);
		assert.ok(link, "Dispatch registers its router for the ui module");
		const result = await link.sendUserMessage(pi.ctx(), {
			agentId: "board",
			text: "check the CI",
			note: "/helm dashboard",
		});
		assert.equal(world.sends[0]?.messageId, result.messageId);
		assert.deepEqual(world.sends[0]?.route, { step: "command" });
		assert.equal(pi.messagesOf(HELM_MESSAGE.routed).length, 1);
		assert.equal(pi.rec.entries.filter((e) => e.customType === HELM_MESSAGE.routed).length, 0, "shown once");
		const logged = await waitFor(() => decisions().find((d) => d.messageId === result.messageId));
		assert.deepEqual([logged.step, logged.target], ["command", "board"]);
		assert.equal(dispatch.state.lastUserMessage?.messageId, result.messageId);
		world.reply("board", "CI is green.", { inReplyTo: result.messageId });
		await waitFor(() => pi.messagesOf(HELM_MESSAGE.reply).length === 1);
		await pi.commands.get("reroute")!.handler("docs", pi.ctx());
		assert.deepEqual(world.corrections.at(-1), { messageId: result.messageId, toAgentId: "docs", resend: true });
	});

	it("tells the Orchestrator model to route and manage, and gives it an allowlist of tools", async () => {
		// At session_start: reading and searching files plus Helm's tools, nothing else.
		assert.deepEqual([...pi.activeTools].sort(), [...DISPATCH_ALLOWED_TOOLS].sort());
		// A tool registered later (an MCP server that connected, a subagent manager) is activated by
		// Pi; the next run drops it again.
		pi.registerOtherTool("subagent_spawn");
		pi.registerOtherTool("mcp__github__create_issue");
		const options = {
			sections: {} as Record<string, string>,
			selectedTools: ["read", "bash", "write", "codemode", "helm_route", "subagent_spawn", "mcp__github__create_issue"],
		};
		await pi.emit("before_agent_start", { type: "before_agent_start", systemPromptOptions: options });
		assert.match(options.sections.helm_dispatch ?? "", /Do not do project work yourself/u);
		assert.deepEqual([...options.selectedTools].sort(), [...DISPATCH_ALLOWED_TOOLS].sort());
		// And a call that still reaches a tool outside the list mid-run is blocked.
		for (const toolName of ["bash", "subagent_spawn", "mcp__github__create_issue", "codemode"]) {
			const [result] = await pi.emit("tool_call", { type: "tool_call", toolName, toolCallId: "c1", input: {} });
			assert.equal((result as { block?: boolean } | undefined)?.block, true, toolName);
		}
		for (const toolName of ["read", "grep", "helm_route"]) {
			const [result] = await pi.emit("tool_call", { type: "tool_call", toolName, toolCallId: "c2", input: {} });
			assert.equal(result, undefined, toolName);
		}
	});

	it("/new in Dispatch asks first in the TUI, and goes ahead without a UI", async () => {
		const confirmed = await pi.emit("session_before_switch", { type: "session_before_switch", reason: "new" });
		assert.deepEqual(confirmed, [undefined]);
		const tui = pi.ctx();
		tui.ui.confirm = async () => false;
		assert.deepEqual(await pi.emit("session_before_switch", { type: "session_before_switch", reason: "new" }, tui), [
			{ cancel: true },
		]);
		const headless = pi.ctx({ hasUI: false });
		assert.deepEqual(
			await pi.emit("session_before_switch", { type: "session_before_switch", reason: "new" }, headless),
			[undefined],
		);
		assert.deepEqual(await pi.emit("session_before_switch", { type: "session_before_switch", reason: "resume" }, tui), [
			undefined,
		]);
	});

	it("/helm-doctor reports the connection and the classifier", async () => {
		await pi.commands.get("helm-doctor")!.handler("", pi.ctx());
		const report = pi.rec.notifications.at(-1)?.message ?? "";
		assert.match(report, /connection: connected/u);
		assert.match(report, /classifier: cloudflare-workers-ai\/@cf\/cloudflare\/clef-flash via test/u);
	});

	it("/costs prints a compact breakdown from usage.summary and refuses an unknown range", async () => {
		const sessions = join(home, "dispatch", "sessions");
		mkdirSync(sessions, { recursive: true });
		const turn = {
			type: "message",
			timestamp: new Date().toISOString(),
			message: {
				role: "assistant",
				provider: "anthropic",
				model: "claude-sonnet-5-5",
				usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, cost: { total: 0.12 } },
			},
		};
		writeFileSync(join(sessions, "s.jsonl"), `${JSON.stringify(turn)}\n`);
		await pi.commands.get("costs")!.handler("today", pi.ctx());
		const report = pi.rec.notifications.at(-1)?.message ?? "";
		assert.match(report, /^Costs, today .*: \$0\.12 · 1 model call/u);
		assert.match(report, /dispatch +\$0\.12 +100%/u);
		assert.doesNotMatch(report, /By day/u);
		await pi.commands.get("costs")!.handler("forever", pi.ctx());
		assert.match(pi.rec.notifications.at(-1)?.message ?? "", /Usage: \/costs \[today \| 7d \| 30d \| all\]/u);
	});

	it("/recent shows an agent's recent work with the request behind it, and --update asks for a new summary", async () => {
		recentCalls.length = 0;
		await pi.commands.get("recent")!.handler("@b", pi.ctx());
		const report = pi.rec.notifications.at(-1)?.message ?? "";
		assert.match(report, /^# Recent work: Board/u);
		assert.match(report, /## Flaky e2e test \(done: merged 5be21f0, 2026-11-25\)/u);
		assert.match(report, /> Asked \(2026-11-25\): the e2e test flakes/u);
		assert.match(report, /## Earlier\n\nSet up CI\./u);
		assert.deepEqual(recentCalls, [{ method: "work.recent", params: { agentId: "board", context: true } }]);
		await pi.commands.get("recent")!.handler("board --update", pi.ctx());
		assert.equal(recentCalls[1]?.method, "work.summarize");
		assert.match(pi.rec.notifications.at(-1)?.message ?? "", /A new summary is being written/u);
		await pi.commands.get("recent")!.handler("", pi.ctx());
		assert.match(pi.rec.notifications.at(-1)?.message ?? "", /Usage: \/recent <agent>/u);
		await pi.commands.get("recent")!.handler("nobody", pi.ctx());
		assert.equal(pi.rec.notifications.at(-1)?.type, "warning");
	});

	describe("split messages", () => {
		const routedItems = () => pi.messagesOf(HELM_MESSAGE.routed);
		type Details = { split?: { index: number; count: number; message?: string }; text: string; agentId: string };

		it("splits by mentions: each agent gets its framed part, one routing line and one record per part", async () => {
			const text = "Release day. @board fix the modal wrap. @docs update the changelog.";
			const result = await pi.input(text);
			assert.equal(result.action, "handled");
			assert.equal(classifier.inputs.length, 0, "mentions skip the classifier");
			assert.equal(pi.messagesOf(ROUTE_HINT).length, 0, "no model turn");
			assert.deepEqual(
				world.sends.map((s) => s.agentId),
				["board", "docs"],
			);
			const [toBoard, toDocs] = world.sends;
			assert.equal(toBoard!.messageId, toDocs!.messageId, "one message id for every part");
			assert.equal(
				toBoard!.text,
				`You were addressed in a message that also went to Docs. Do only your part; that agent handles the rest.\n\nYour part:\nRelease day.\n\nfix the modal wrap.\n\nFull message, for context:\n${text}`,
			);
			assert.match(toDocs!.text, /also went to Board\./u);
			assert.match(toDocs!.text, /Your part:\nRelease day\.\n\nupdate the changelog\./u);
			assert.equal(toBoard!.fromUser, true);
			assert.deepEqual(toBoard!.route, { step: "address" });

			const items = routedItems();
			assert.equal(items.length, 2);
			assert.equal(items[0]!.content, `${text}\n→ Board (part 1 of 2): "fix the modal wrap."`);
			assert.equal(items[1]!.content, '→ Docs (part 2 of 2): "update the changelog."');
			const d0 = items[0]!.details as Details;
			const d1 = items[1]!.details as Details;
			assert.deepEqual(d0.split, { index: 1, count: 2, message: text });
			assert.deepEqual(d1.split, { index: 2, count: 2 });
			assert.equal(d0.text, "fix the modal wrap.");

			const logged = await waitFor(() => (decisions().length === 2 ? decisions() : undefined));
			assert.deepEqual(
				logged.map((d) => [d.messageId, d.step, d.target, d.part, d.parts, d.text, d.message]),
				[
					[toBoard!.messageId, "address", "board", 1, 2, "Release day.\n\nfix the modal wrap.", text],
					[toBoard!.messageId, "address", "docs", 2, 2, "Release day.\n\nupdate the changelog.", text],
				],
			);
			assert.equal(dispatch.state.lastUserMessage?.text, text);
			assert.deepEqual(
				dispatch.state.lastUserMessage?.parts?.map((p) => [p.index, p.agentId]),
				[
					[1, "board"],
					[2, "docs"],
				],
			);
		});

		it("replies are tied to the message and count who replied", async () => {
			await pi.input("@board fix the wrap.\n@docs update the changelog.");
			const messageId = world.sends[0]!.messageId!;
			world.reply("docs", "Changelog updated.", { inReplyTo: messageId });
			await waitFor(() => pi.messagesOf(HELM_MESSAGE.reply).length === 1);
			world.reply("board", "Wrap fixed.", { inReplyTo: messageId });
			await waitFor(() => pi.messagesOf(HELM_MESSAGE.reply).length === 2);
			const [first, second] = pi.messagesOf(HELM_MESSAGE.reply);
			assert.equal(first!.content, "Docs (part 2 of 2; 1 of 2 replied): Changelog updated.");
			assert.equal(second!.content, "Board (part 1 of 2; 2 of 2 replied): Wrap fixed.");
			assert.deepEqual((second!.details as { split?: unknown }).split, { index: 1, count: 2, replied: 2 });
			assert.equal((second!.details as { inReplyTo?: string }).inReplyTo, messageId);
		});

		it("creates an agent for an unknown mention, with its part as the first message", async () => {
			await pi.input("@board fix the wrap. @newbie write the onboarding guide.");
			assert.deepEqual(
				world.sends.map((s) => s.agentId),
				["board"],
			);
			assert.equal(world.creates.length, 1);
			const create = world.creates[0]!;
			assert.equal(create.name, "newbie");
			assert.equal(create.messageId, world.sends[0]!.messageId, "the same message id");
			assert.match(create.firstMessage ?? "", /^You were addressed in a message that also went to Board/u);
			assert.match(create.purpose, /Their first message: "write the onboarding guide\."/u);
			const items = routedItems();
			assert.equal(items.length, 2);
			assert.match(String(items[1]!.content), /^→ newbie \(part 2 of 2\)/u);
			const logged = await waitFor(() => (decisions().length === 2 ? decisions() : undefined));
			assert.deepEqual(
				logged.map((d) => [d.target, d.part]),
				[
					["board", 1],
					["newbie", 2],
				],
			);
		});

		it("a part that cannot be sent is reported; the others still go; none sent escalates", async () => {
			world.sendErrorFor.set("docs", new HelmError(ErrorCode.InvalidState, "agent is busy"));
			assert.equal((await pi.input("@board fix the wrap. @docs update the changelog.")).action, "handled");
			assert.deepEqual(
				world.sends.map((s) => s.agentId),
				["board"],
			);
			const notice = pi.rec.entries.findLast((e) => e.customType === HELM_MESSAGE.notice);
			assert.match(
				String((notice?.data as { text?: string } | undefined)?.text),
				/^Part 2 of 2 did not reach Docs \(.*agent is busy\)\. The other parts went\. To send it: \/to Docs update the changelog\./u,
			);
			assert.equal(routedItems().length, 1);

			world.sendErrorFor.set("board", new HelmError(ErrorCode.InvalidState, "agent is busy"));
			assert.equal(
				(await pi.input("@board again. @docs again.")).action,
				"continue",
				"no part went: the model gets it",
			);
			assert.match(String(pi.messagesOf(ROUTE_HINT).at(-1)?.content), /no part could be sent/u);
		});

		it("/reroute <n> moves one part; plain /reroute asks which part", async () => {
			world.add("ops", "Ops", "Servers");
			await pi.input("@board fix the wrap. @docs update the changelog.");
			const messageId = world.sends[0]!.messageId;
			await pi.commands.get("reroute")!.handler("ops", pi.ctx());
			assert.equal(world.corrections.length, 0);
			assert.match(pi.rec.notifications.at(-1)?.message ?? "", /was split \(1 → Board, 2 → Docs\): say which part/u);
			await pi.commands.get("reroute")!.handler("3 ops", pi.ctx());
			assert.match(pi.rec.notifications.at(-1)?.message ?? "", /there is no part 3/u);

			await pi.commands.get("reroute")!.handler("2 ops", pi.ctx());
			assert.deepEqual(world.corrections, [{ messageId, toAgentId: "ops", resend: true, part: 2 }]);
			const moved = routedItems().at(-1)!;
			assert.equal(moved.content, '→ Ops (part 2 of 2, /reroute, moved from Docs): "update the changelog."');
			assert.deepEqual((moved.details as Details).split, { index: 2, count: 2 });
			assert.deepEqual(
				dispatch.state.lastUserMessage?.parts?.map((p) => [p.index, p.agentId]),
				[
					[1, "board"],
					[2, "ops"],
				],
			);
			assert.match(pi.rec.notifications.at(-1)?.message ?? "", /^Moved part 2 to Ops/u);
			await pi.commands.get("reroute")!.handler("#2 ops", pi.ctx());
			assert.match(pi.rec.notifications.at(-1)?.message ?? "", /Part 2 already went to Ops/u);
		});

		it("restores the parts from the session's routed items (for /reroute <n> after a restart)", async () => {
			await pi.input("@board fix the wrap. @docs update the changelog.");
			const restored = restoreFromEntries(
				pi.rec.messages
					.filter((m) => m.customType === HELM_MESSAGE.routed)
					.map((m, i) => ({
						type: "custom_message",
						customType: m.customType,
						content: m.content,
						details: m.details,
						display: true,
						id: `e${i}`,
						parentId: null,
						timestamp: new Date().toISOString(),
						// SAFETY: restoreFromEntries reads type, customType, details and timestamp, all set here.
					})) as unknown as FakePi["entries"],
			);
			const user = restored.userMessages.at(-1)!;
			assert.equal(user.text, "@board fix the wrap. @docs update the changelog.");
			assert.deepEqual(
				user.parts?.map((p) => [p.index, p.agentId, p.segment]),
				[
					[1, "board", "fix the wrap."],
					[2, "docs", "update the changelog."],
				],
			);
		});

		it("auto-split: two agents above splitMinScore escalate with reason split; helm_route_split sends the parts", async () => {
			classifier.answer = () => scores({ board: 0.45, docs: 0.4, unclear: 0.15 });
			const text = "fix the flaky e2e test and add a changelog entry for it";
			assert.equal((await pi.input(text)).action, "continue");
			assert.equal(world.sends.length, 0);
			const hint = pi.messagesOf(ROUTE_HINT)[0]!;
			assert.match(String(hint.content), /may hold separate requests/u);
			assert.match(String(hint.content), /helm_route_split/u);
			const { messageId } = hint.details as { messageId: string };

			const tool = pi.tools.get("helm_route_split")!;
			const same = (await tool.execute("t0", {
				parts: [
					{ agent: "board", text: "fix it" },
					{ agent: "b", text: "and this" },
				],
			})) as { isError?: boolean; content: Array<{ text: string }> };
			assert.equal(same.isError, true);
			assert.match(same.content[0]!.text, /same agent/u);
			const unknown = (await tool.execute("t1", {
				parts: [
					{ agent: "board", text: "fix it" },
					{ agent: "nobody", text: "x" },
				],
			})) as { isError?: boolean };
			assert.equal(unknown.isError, true);
			assert.equal(world.sends.length, 0, "nothing sent when an agent is unknown");

			const ok = (await tool.execute("t2", {
				parts: [
					{ agent: "board", text: "Fix the flaky e2e test." },
					{ agent: "docs", text: "Add a changelog entry for the e2e fix." },
				],
			})) as { isError?: boolean; terminate?: boolean; content: Array<{ text: string }> };
			assert.equal(ok.isError, undefined);
			assert.equal(ok.terminate, true);
			assert.deepEqual(
				world.sends.map((s) => [s.agentId, s.messageId]),
				[
					["board", messageId],
					["docs", messageId],
				],
			);
			assert.match(
				world.sends[0]!.text,
				/Your part:\nFix the flaky e2e test\.\n\nFull message, for context:\nfix the flaky/u,
			);
			assert.deepEqual(world.sends[0]!.route, { step: "escalation" });
			const items = routedItems();
			assert.deepEqual(
				items.map((m) => m.content),
				[
					'→ Board (part 1 of 2, Orchestrator model): "Fix the flaky e2e test."',
					'→ Docs (part 2 of 2, Orchestrator model): "Add a changelog entry for the e2e fix."',
				],
			);
			const logged = await waitFor(() => {
				const list = decisions().filter((d) => d.messageId === messageId);
				return list.length === 3 ? list : undefined;
			});
			assert.deepEqual(
				logged.map((d) => [d.step, d.target, d.part]),
				[
					["escalation", undefined, undefined],
					["escalation", "board", 1],
					["escalation", "docs", 2],
				],
			);
			const again = (await tool.execute("t3", {
				parts: [
					{ agent: "board", text: "x" },
					{ agent: "docs", text: "y" },
				],
			})) as { isError?: boolean };
			assert.equal(again.isError, true, "an escalation is routed once");
		});

		it("auto-split: the model may still route the message to one agent", async () => {
			classifier.answer = () => scores({ board: 0.45, docs: 0.4, unclear: 0.15 });
			await pi.input("fix the e2e test that checks the changelog page");
			await pi.tools.get("helm_route")!.execute("t1", { agent: "board" });
			assert.deepEqual(
				world.sends.map((s) => s.agentId),
				["board"],
			);
			assert.equal(world.sends[0]!.text, "fix the e2e test that checks the changelog page");
		});
	});
});

describe("dispatch catch-up", () => {
	let home: string;
	let cleanup: () => void;
	let daemon: RunningDaemon;
	let world: FakeAgents;
	const helms: Array<ReturnType<typeof testHelm>> = [];

	beforeEach(async () => {
		({ home, cleanup } = tempHome("helm-bc-"));
		useClassifierRouter(home);
		world = new FakeAgents();
		world.add("board", "Board", "The board app", "b");
		world.add("docs", "Docs", "Docs");
		daemon = await startDaemon({
			home,
			env: testEnv(home),
			plugins: [world.plugin],
			logger: createMemoryLogger(),
			piChildFactory: new FakePiWorld().factory,
		});
	});
	afterEach(async () => {
		for (const h of helms.splice(0)) await h.dispose();
		await daemon.shutdown("test end");
		cleanup();
	});

	async function open(entries: FakePi["entries"]): Promise<FakePi> {
		const pi = new FakePi();
		pi.entries.push(...entries);
		const helm = testHelm(home);
		helms.push(helm);
		const dispatch = registerDispatch(pi.api, helm, {
			createClassifier: () => new ScriptedClassifier(),
			catchUpTimeoutMs: 300,
		});
		await pi.emit("session_start", { type: "session_start", reason: "startup" });
		await dispatch.eventsReady;
		return pi;
	}

	const cursorAt = (seq: number) =>
		({
			type: "custom",
			id: "c",
			parentId: null,
			timestamp: "",
			customType: CURSOR_ENTRY,
			data: { seq },
		}) as FakePi["entries"][number];

	it("a new Dispatch session starts at the head: no replay of old history, but open items are listed", async () => {
		world.reply("board", "old reply", { inReplyTo: "m-old" });
		world.setNeedsYou("board", ["Merge PR #41?"]);
		const pi = await open([]);
		await waitFor(() => pi.messagesOf(HELM_MESSAGE.notice).length > 0);
		assert.equal(pi.messagesOf(HELM_MESSAGE.reply).length, 0);
		assert.match(String(pi.messagesOf(HELM_MESSAGE.notice)[0]?.content), /Board needs you: Merge PR #41\?/u);
		assert.ok(pi.rec.entries.some((e) => e.customType === CURSOR_ENTRY));
	});

	it("shows a few missed replies one by one, marked as catch-up, and never twice", async () => {
		const head = daemon.ctx.events.headSeq;
		world.reply("board", "one", { inReplyTo: "m1" });
		world.reply("docs", "two", { inReplyTo: "m2" });
		const pi = await open([cursorAt(head)]);
		await waitFor(() => pi.messagesOf(HELM_MESSAGE.reply).length === 2);
		const details = pi.messagesOf(HELM_MESSAGE.reply).map((m) => m.details as { catchUp?: boolean; text: string });
		assert.deepEqual(
			details.map((d) => [d.text, d.catchUp]),
			[
				["one", true],
				["two", true],
			],
		);
		// Reopen with the same session entries: nothing is shown again.
		const again = await open([...pi.entries]);
		await sleep(400);
		assert.equal(again.messagesOf(HELM_MESSAGE.reply).length, 0);
	});

	it("a cursor older than the compacted event log starts at the head and says so, with the open items", async () => {
		const head = daemon.ctx.events.headSeq;
		for (let i = 1; i <= 3; i++) world.reply("board", `reply ${i}`, { inReplyTo: `m${i}` });
		world.setNeedsYou("docs", ["Approve the outline?"]);
		// helmd compacted events.jsonl: the oldest event still there is after Dispatch's cursor.
		const oldest = daemon.ctx.events.headSeq - 1;
		Object.defineProperty(daemon.ctx.events, "oldestSeq", { get: () => oldest });
		const pi = await open([cursorAt(head)]);
		await waitFor(() => pi.messagesOf(HELM_MESSAGE.notice).length === 1);
		const text = String(pi.messagesOf(HELM_MESSAGE.notice)[0]?.content);
		assert.match(text, /no longer holds what happened meanwhile/u);
		assert.match(text, /Docs needs you: Approve the outline\?/u);
		await sleep(400);
		assert.equal(pi.messagesOf(HELM_MESSAGE.reply).length, 0, "no partial replay");
		world.reply("board", "live", { inReplyTo: "m9" });
		await waitFor(() => pi.messagesOf(HELM_MESSAGE.reply).length === 1);
	});

	it("summarizes when a lot happened while Dispatch was closed", async () => {
		const head = daemon.ctx.events.headSeq;
		for (let i = 1; i <= 6; i++) world.reply("board", `reply ${i}`, { inReplyTo: `m${i}` });
		world.setNeedsYou("docs", ["Approve the outline?"]);
		const pi = await open([cursorAt(head)]);
		await waitFor(() => pi.messagesOf(HELM_MESSAGE.notice).length === 1);
		assert.equal(pi.messagesOf(HELM_MESSAGE.reply).length, 0);
		const text = String(pi.messagesOf(HELM_MESSAGE.notice)[0]?.content);
		assert.match(text, /While Orchestrator was closed \(7 updates\)/u);
		assert.match(text, /Board replied 6 times\. Latest: "reply 6"/u);
		assert.match(text, /Docs needs you: Approve the outline\?/u);
		// Live events after the catch-up are shown normally.
		world.reply("board", "live", { inReplyTo: "m9" });
		await waitFor(() => pi.messagesOf(HELM_MESSAGE.reply).length === 1);
	});
});

/**
 * `router.mode` (docs/proposals/dispatch-routing.md phase 1): "current" never asks helmd's router,
 * "shadow" asks without waiting and routes as before, "direct" routes on its answer. helmd's
 * `routing.suggest` is stubbed here; test/daemon/routing.test.ts covers the router itself.
 */
describe("Dispatch router.mode", () => {
	let home: string;
	let cleanup: () => void;
	let daemon: RunningDaemon | undefined;
	let world: FakeAgents;
	let pi: FakePi;
	let helm: ReturnType<typeof testHelm>;
	let classifier: ScriptedClassifier;
	let asked: Array<{ messageId: string; text: string; mode?: string; hasImages?: boolean }>;
	let answer: { target: string; modelTarget?: string; guessed?: boolean; forDispatch?: boolean; error?: string };

	let suggestFails: string | undefined;

	async function start(mode: "current" | "shadow" | "direct" | "hybrid" | undefined): Promise<void> {
		({ home, cleanup } = tempHome("helm-rm-"));
		if (mode) writeFileSync(join(home, "config.json"), JSON.stringify({ router: { mode } }));
		world = new FakeAgents();
		world.add("board", "Board", "The board web app: UI, e2e tests, inspector", "b");
		world.add("docs", "Docs", "User documentation and the changelog");
		asked = [];
		answer = { target: "docs", modelTarget: "docs" };
		suggestFails = undefined;
		const suggestStub: DaemonPlugin = (ctx) => {
			ctx.handlers.register("routing.suggest", (params) => {
				asked.push(params);
				if (suggestFails) throw new Error(suggestFails);
				return {
					record: {
						kind: "suggestion",
						time: new Date().toISOString(),
						messageId: params.messageId,
						text: params.text,
						mode: params.mode ?? "direct",
						model: "anthropic/claude-sonnet-5-5",
						latencyMs: 900,
						why: "docs work",
						...answer,
					},
				};
			});
			return () => undefined;
		};
		daemon = await startDaemon({
			home,
			env: testEnv(home),
			plugins: [world.plugin, suggestStub],
			logger: createMemoryLogger(),
			piChildFactory: new FakePiWorld().factory,
		});
		classifier = new ScriptedClassifier();
		classifier.answer = () => scores({ board: 0.92, docs: 0.04, unclear: 0.04 });
		pi = new FakePi();
		helm = testHelm(home);
		registerDispatch(pi.api, helm, {
			createClassifier: () => classifier,
			catchUpTimeoutMs: 300,
			connectTimeoutMs: 1000,
		});
		await pi.emit("session_start", { type: "session_start", reason: "startup" });
		await sleep(50);
	}

	function decisions(): RoutingDecisionRecord[] {
		return daemon!.ctx.routing.recent(100, "decision") as RoutingDecisionRecord[];
	}

	afterEach(async () => {
		await helm.dispose();
		await daemon?.shutdown("test end");
		daemon = undefined;
		cleanup();
	});

	it("current: never asks the router", async () => {
		await start("current");
		await pi.input("the inspector panel overflows");
		assert.equal(world.sends[0]?.agentId, "board");
		await sleep(50);
		assert.equal(asked.length, 0);
	});

	it("shadow: routes by the classifier as before and asks the router on the side", async () => {
		await start("shadow");
		assert.equal((await pi.input("the inspector panel overflows")).action, "handled");
		assert.equal(world.sends[0]?.agentId, "board", "the current routing decides");
		const call = await waitFor(() => asked[0]);
		assert.equal(call.mode, "shadow");
		assert.equal(call.messageId, world.sends[0]?.messageId, "same message id, so the report can pair them");
		// An address is decided by the rules: the router is not asked.
		await pi.input("@docs update the changelog");
		await sleep(50);
		assert.equal(asked.length, 1);
	});

	it("direct: sends where the router says, skipping the classifier, and logs step router", async () => {
		await start("direct");
		assert.equal((await pi.input("the inspector panel overflows")).action, "handled");
		assert.equal(classifier.inputs.length, 0);
		assert.equal(asked[0]?.mode, "direct");
		assert.equal(world.sends[0]?.agentId, "docs");
		const logged = await waitFor(() => decisions()[0]);
		assert.equal(logged.step, "router");
		assert.equal(logged.target, "docs");
		assert.equal(logged.guessed, undefined);
		assert.match(String(logged.note), /router anthropic\/claude-sonnet-5-5 900 ms: docs work/);
	});

	it("direct: a sticky guess is marked guessed in the log and the routed item", async () => {
		await start("direct");
		answer = { target: "board", modelTarget: "unclear", guessed: true };
		await pi.input("and that one too");
		assert.equal(world.sends[0]?.agentId, "board");
		const logged = await waitFor(() => decisions()[0]);
		assert.equal(logged.guessed, true);
		const routed = pi.messagesOf(HELM_MESSAGE.routed)[0];
		assert.ok(routed);
		assert.equal((routed.details as { guessed?: boolean }).guessed, true);
	});

	it("direct: unclear with nobody to fall back on asks the user which agent", async () => {
		await start("direct");
		answer = { target: "unclear", modelTarget: "unclear" };
		pi.selectAnswer = "Docs (docs)";
		assert.equal((await pi.input("what about it")).action, "handled");
		assert.equal(world.sends[0]?.agentId, "docs");
		const logged = await waitFor(() => decisions()[0]);
		assert.match(String(logged.note), /the user picked/);
	});

	it("direct: helm (create an agent) goes to the Orchestrator model", async () => {
		await start("direct");
		answer = { target: "helm", modelTarget: "helm" };
		assert.equal((await pi.input("start a garden planner project")).action, "continue");
		assert.equal(world.sends.length, 0);
		const logged = await waitFor(() => decisions()[0]);
		assert.equal(logged.step, "escalation");
	});

	describe("hybrid", () => {
		const hint = () => String(pi.messagesOf(ROUTE_HINT).at(-1)?.content);

		it("is the default: a confident agent goes straight to it, with no classifier call", async () => {
			await start(undefined);
			assert.equal((await pi.input("the changelog is missing 1.2")).action, "handled");
			assert.equal(classifier.inputs.length, 0, "the classifier is not called");
			assert.equal(asked[0]?.mode, "hybrid");
			assert.equal(world.sends[0]?.agentId, "docs");
			assert.equal(world.sends[0]?.messageId, asked[0]?.messageId);
			const logged = await waitFor(() => decisions()[0]);
			assert.equal(logged.step, "router");
			assert.equal(logged.target, "docs");
			assert.equal(pi.messagesOf(HELM_MESSAGE.routed).length, 1, "shown like any routed message");
		});

		it("unclear goes to the Dispatch agent: no picker, no sticky guess", async () => {
			await start("hybrid");
			answer = { target: "unclear", modelTarget: "unclear" };
			pi.selectAnswer = "Docs (docs)";
			assert.equal((await pi.input("and that one too")).action, "continue");
			assert.equal(world.sends.length, 0);
			assert.match(hint(), /router could not tell which agent/u);
			const logged = await waitFor(() => decisions()[0]);
			assert.equal(logged.step, "escalation");
			assert.equal(classifier.inputs.length, 0);
		});

		it("a guess from helmd is not trusted: it goes to the Dispatch agent", async () => {
			await start("hybrid");
			answer = { target: "board", modelTarget: "unclear", guessed: true };
			assert.equal((await pi.input("and that one too")).action, "continue");
			assert.equal(world.sends.length, 0);
		});

		it("intent for Dispatch itself (helm) goes to the Dispatch agent with a hint to act on it", async () => {
			await start("hybrid");
			answer = { target: "helm", modelTarget: "helm" };
			assert.equal((await pi.input("make an agent for my garden planner")).action, "continue");
			assert.equal(world.sends.length, 0);
			assert.match(hint(), /says it is for you/u);
			const logged = await waitFor(() => decisions()[0]);
			assert.equal(logged.step, "escalation");
		});

		it("forDispatch goes to the Dispatch agent even when an agent's id is helm", async () => {
			await start("hybrid");
			world.add("helm", "Helm", "The Helm codebase");
			answer = { target: "helm", modelTarget: "helm", forDispatch: true };
			assert.equal((await pi.input("rename the docs agent")).action, "continue");
			assert.equal(world.sends.length, 0);
			answer = { target: "helm", modelTarget: "helm" };
			assert.equal((await pi.input("the app modal is off")).action, "handled");
			assert.equal(world.sends[0]?.agentId, "helm");
		});

		it("a failed or timed-out router call goes to the Dispatch agent, not the classifier", async () => {
			await start("hybrid");
			answer = { target: "unclear", error: "no answer within 8000 ms" };
			assert.equal((await pi.input("the inspector panel overflows")).action, "continue");
			assert.match(hint(), /router failed or timed out/u);
			assert.match(hint(), /no answer within 8000 ms/u);
			suggestFails = "helmd broke";
			assert.equal((await pi.input("the inspector panel overflows again")).action, "continue");
			assert.match(hint(), /router failed or timed out/u);
			assert.match(hint(), /helmd broke/u);
			assert.equal(world.sends.length, 0);
			assert.equal(classifier.inputs.length, 0);
		});

		it("the rules come first: an address, /to and a mention never ask the router", async () => {
			await start("hybrid");
			await pi.input("@board fix the inspector");
			await pi.commands.get("to")!.handler("docs update the changelog", pi.ctx());
			await pi.input("the inspector bug is fixed, tell @b thanks");
			await sleep(50);
			assert.deepEqual(
				world.sends.map((s) => s.agentId),
				["board", "docs", "board"],
			);
			assert.equal(asked.length, 0);
			assert.equal(classifier.inputs.length, 0);
		});

		it("an answer to Dispatch's own open question goes to the Dispatch agent without asking anyone", async () => {
			await start("hybrid");
			answer = { target: "unclear", modelTarget: "unclear" };
			await pi.input("set up a project in ~/Code/shell");
			await pi.emit("agent_end", {
				type: "agent_end",
				messages: [{ role: "assistant", content: [{ type: "text", text: "Should I make the directory first?" }] }],
			});
			const before = asked.length;
			assert.equal((await pi.input("yes")).action, "continue");
			assert.equal(asked.length, before, "the router is not asked");
			assert.equal(classifier.inputs.length, 0);
			assert.match(hint(), /your own last reply ended with a question/u);
		});
	});
});
