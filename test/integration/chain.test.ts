/**
 * The first test where the real parts run together and only Pi is faked:
 *
 * - helmd with the real supervisor plugin, its Pi children played by a `FakePiWorld`;
 * - the real Dispatch module (`registerDispatch`) on a recording `FakePi`, connected to that helmd,
 *   with a scripted classifier;
 * - inside each fake child, the real agent or thread module (`register`), its tools called the way
 *   a model would call them, over a connection made from the environment helmd gave the child
 *   (`HELM_ROLE`, `HELM_THREAD_ID`, `HELM_TOKEN`, `HELM_HOME`, `HELM_SOCKET`).
 *
 * Assertions are on what Dispatch shows (its messages and entries) and on helmd's state.
 */

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { connectHelm, type HelmClient } from "../../src/client/index.ts";
import { register as registerAgent } from "../../src/extension/agent/index.ts";
import type { RouteClassifier, RouteInput } from "../../src/extension/dispatch/classifier.ts";
import type { Dispatch } from "../../src/extension/dispatch/dispatch.ts";
import { registerDispatch } from "../../src/extension/dispatch/index.ts";
import type { RouteScores } from "../../src/extension/dispatch/router.ts";
import {
	HELM_MESSAGE,
	type HelmNeedsYouDetails,
	type HelmNoticeDetails,
	type HelmReplyDetails,
	type HelmRoutedDetails,
} from "../../src/extension/shared/messages.ts";
import { register as registerThread } from "../../src/extension/thread/index.ts";
import { type FakePiChild, FakePiWorld, type FakeReply } from "../../src/pi-child/fake.ts";
import { readHelmEnv } from "../../src/protocol/env.ts";
import type { HelmEvent } from "../../src/protocol/events.ts";
import type { Digest, Thread } from "../../src/protocol/model.ts";
import { beforeAgentStart, fakeHelm, fakePi, runTool } from "../agent/harness.ts";
import { FakePi, testHelm } from "../dispatch/helpers.ts";
import { tempHome, useClassifierRouter, waitFor } from "../helpers.ts";
import { boot, type Harness, roleOf } from "../supervisor/harness.ts";

class ScriptedClassifier implements RouteClassifier {
	readonly label = "clef";
	readonly inputs: RouteInput[] = [];
	lastError: string | undefined;
	answer: (input: RouteInput) => RouteScores | undefined = () => undefined;
	async classify(input: RouteInput): Promise<RouteScores | undefined> {
		this.inputs.push(input);
		const scores = this.answer(input);
		if (!scores) this.lastError = "no answer scripted";
		return scores;
	}
}

const scores = (probabilities: Record<string, number>): RouteScores => ({
	label: "clef",
	model: "cloudflare-workers-ai/@cf/cloudflare/clef-flash",
	probabilities,
	latencyMs: 7,
});

/** One fake Pi child as the Helm extension sees it: the real role module on a fake ExtensionAPI. */
interface RoleProcess {
	role: "agent" | "thread";
	threadId: string;
	child: FakePiChild;
	/** Every message this process got, in order. */
	received: string[];
	/** Prompt sections the module set on the last run. */
	sections: Record<string, string>;
	tool(name: string, params: unknown): Promise<{ text: string; details: unknown }>;
	/** Fire a Pi event at the module's handlers. */
	fire(event: string, payload: unknown): Promise<unknown[]>;
	close(): Promise<void>;
}

type Turn = (text: string, p: RoleProcess) => FakeReply | Promise<FakeReply>;

const SETUP_NOTE = "[helm] You are the new agent";
const REPORT = "[helm] Thread report";
/** Generous: a wait ends as soon as its event arrives; this only bounds a failure under load. */
const WAIT_MS = 10_000;

describe("chain: Dispatch → helmd → agent → thread (only Pi faked)", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness;
	let pi: FakePi;
	let helm: ReturnType<typeof testHelm>;
	let dispatch: Dispatch;
	let classifier: ScriptedClassifier;
	let processes: Map<FakePiChild, RoleProcess>;
	/** Tool calls that threw inside a fake turn (they would otherwise only show as a run error). */
	let turnErrors: string[];
	let agentTurn: Turn;
	let threadTurn: Turn;

	function processOf(child: FakePiChild): RoleProcess {
		const known = processes.get(child);
		if (known) return known;
		const role = roleOf(child);
		const env = child.options.env;
		if (!role || !env) throw new Error("a fake child without a Helm role");
		const helmEnv = readHelmEnv(env);
		assert.equal(helmEnv.role, role);
		assert.ok(helmEnv.threadId && helmEnv.token && helmEnv.home === home && helmEnv.socket, "helmd's env is complete");
		// Connect exactly as the extension inside the child would: from the environment helmd set.
		let clientPromise: Promise<HelmClient> | undefined;
		let closed = false;
		const client = () => {
			if (closed) return Promise.reject(new Error("this fake Pi process has shut down"));
			clientPromise ??= connectHelm({ role, env, ensure: false, requestTimeoutMs: 5000 });
			return clientPromise;
		};
		const ext = fakeHelm(role, home, client, helmEnv);
		const api = fakePi();
		if (role === "agent") registerAgent(api.pi, ext);
		else registerThread(api.pi, ext);
		const p: RoleProcess = {
			role,
			threadId: helmEnv.threadId,
			child,
			received: [],
			sections: {},
			tool: (name, params) => runTool(api.tools, name, params),
			fire: (event, payload) => api.fire(event, payload),
			async close() {
				closed = true;
				const pending = clientPromise;
				clientPromise = undefined;
				if (pending) await pending.then((c) => c.close()).catch(() => undefined);
			},
		};
		processes.set(child, p);
		return p;
	}

	async function respond({ text, child }: { text: string; child: FakePiChild }): Promise<FakeReply> {
		const p = processOf(child);
		p.received.push(text);
		try {
			const event = beforeAgentStart();
			// Pi fires before_agent_start once per run; the fake world asks per message, close enough here.
			await p.fire("before_agent_start", event);
			p.sections = event.systemPromptOptions.sections;
			return await (p.role === "agent" ? agentTurn : threadTurn)(text, p);
		} catch (error) {
			turnErrors.push(`${p.threadId}: ${error instanceof Error ? error.message : String(error)}`);
			throw error;
		}
	}

	/** Every process of a thread (a thread gets a new process after an idle stop). */
	function receivedBy(threadId: string): string[] {
		return [...processes.values()].filter((p) => p.threadId === threadId).flatMap((p) => p.received);
	}

	/** Wait until Dispatch has taken in everything up to `seq` (so counts of shown items are final). */
	async function dispatchAt(seq: number): Promise<void> {
		await waitFor(() => dispatch.state.cursor >= seq, WAIT_MS);
	}

	/** Wait for an event after `afterSeq`. */
	function eventAfter<T extends HelmEvent["type"]>(
		afterSeq: number,
		type: T,
		pred: (e: Extract<HelmEvent, { type: T }>) => boolean = () => true,
	): Promise<Extract<HelmEvent, { type: T }>> {
		return h.event(type, (e) => e.seq > afterSeq && pred(e), WAIT_MS);
	}

	const headSeq = () => h.events.at(-1)?.seq ?? 0;
	const routed = () => pi.messagesOf(HELM_MESSAGE.routed).map((m) => m.details as HelmRoutedDetails);
	const replies = () => pi.messagesOf(HELM_MESSAGE.reply).map((m) => m.details as HelmReplyDetails);
	const needsYouShown = () => pi.messagesOf(HELM_MESSAGE.needsYou).map((m) => m.details as HelmNeedsYouDetails);
	const needsYouEntries = () =>
		pi.rec.entries.filter((e) => e.customType === HELM_MESSAGE.needsYou).map((e) => e.data as HelmNeedsYouDetails);
	const notices = (): HelmNoticeDetails[] => [
		...pi.messagesOf(HELM_MESSAGE.notice).map((m) => m.details as HelmNoticeDetails),
		...pi.rec.entries.filter((e) => e.customType === HELM_MESSAGE.notice).map((e) => e.data as HelmNoticeDetails),
	];

	beforeEach(async () => {
		({ home, cleanup } = tempHome("helm-chain-"));
		useClassifierRouter(home);
		processes = new Map();
		turnErrors = [];
		agentTurn = (text) => (text.startsWith(SETUP_NOTE) ? "Ready." : "Noted.");
		threadTurn = () => "Done.";
		const world = new FakePiWorld({ respond: (input) => respond(input) });
		h = await boot(home, { world });
		await h.client.request("agent.create", {
			name: "Board",
			purpose: "The board web app: UI, the inspector, e2e tests",
			alias: "b",
		});
		await h.event("agent.reply", (e) => e.agentId === "board");

		classifier = new ScriptedClassifier();
		pi = new FakePi();
		helm = testHelm(home);
		dispatch = registerDispatch(pi.api, helm, { createClassifier: () => classifier, catchUpTimeoutMs: 300 });
		await pi.emit("session_start", { type: "session_start", reason: "startup" });
		await dispatch.eventsReady;
	});

	afterEach(async () => {
		await helm.dispose();
		for (const p of processes.values()) await p.close();
		await h.close();
		cleanup();
	});

	/**
	 * Scenario 1, shared by the follow-up: an unaddressed message → classifier → agent starts a
	 * thread → the thread's report → the agent asks the user (a needs-you item and a question).
	 */
	async function classifierRouteToNeedsYou(): Promise<{
		messageId: string;
		itemId: string;
		threadId: string;
		reportReplySeq: number;
	}> {
		let workThreadId = "";
		let itemId = "";
		classifier.answer = () => scores({ board: 0.93, helm: 0.03, unclear: 0.04 });
		agentTurn = async (text, p) => {
			if (text.startsWith(REPORT)) {
				const set = await p.tool("digest_set", {
					headline: "Inspector overflow fixed; waiting on merge",
					needsYou: [{ text: "Merge the inspector overflow fix?", threadId: workThreadId }],
					inProgress: [],
				});
				itemId = (set.details as { digest: Digest }).digest.needsYou[0]?.id ?? "";
				return "The overflow fix is ready on its branch. Shall I merge it?";
			}
			if (text === "the inspector panel overflows on mobile") {
				const started = await p.tool("thread_start", {
					name: "Fix inspector overflow",
					task: "The inspector panel overflows on mobile widths. Find the cause and fix it.",
					kind: "simple",
				});
				workThreadId = (started.details as { thread: Thread }).thread.id;
				assert.match(started.text, /Started thread board-\d+/u);
				return "I started a thread on the overflow.";
			}
			return "Noted.";
		};
		threadTurn = (text) => {
			assert.match(text, /overflows on mobile widths/u);
			return "Fixed: the panel had a fixed min-width. Changed panel.css; tests pass.";
		};

		const before = headSeq();
		assert.equal((await pi.input("the inspector panel overflows on mobile")).action, "handled");
		const [first] = routed();
		assert.ok(first, "a routed item");
		assert.equal(first.step, "classifier");
		assert.equal(first.agentId, "board");
		assert.equal(first.confidence, 0.93);
		const messageId = first.messageId;

		const answer = await eventAfter(before, "agent.reply", (e) => e.inReplyTo === messageId);
		assert.equal(answer.text, "I started a thread on the overflow.");
		// The a thread may settle before or after the agent's turn that started it; the report turn follows both.
		const reportReply = await eventAfter(before, "agent.reply", (e) => e.seq !== answer.seq);
		assert.equal(reportReply.inReplyToUser, false, "the report turn answers no user message");
		assert.equal(reportReply.needsYouChanged, true);
		await dispatchAt(reportReply.seq);
		assert.deepEqual(turnErrors, []);
		return { messageId, itemId, threadId: workThreadId, reportReplySeq: reportReply.seq };
	}

	it("classifier route: agent starts thread, thread reports, agent asks the user", async () => {
		const { messageId, itemId, threadId: workThreadId } = await classifierRouteToNeedsYou();

		// The real modules ran against the real helmd.
		const agentProc = [...processes.values()].find((p) => p.role === "agent");
		assert.match(agentProc?.sections.helm_agent ?? "", /The board web app/u, "agent prompt from helmd's self");
		const threadReceived = receivedBy(workThreadId);
		assert.equal(threadReceived.length, 1, "the thread got its task once");
		const reports = receivedBy("board-agent").filter((t) => t.startsWith(REPORT));
		assert.equal(reports.length, 1);
		assert.match(
			reports[0] ?? "",
			new RegExp(`Fix inspector overflow \\(\`${workThreadId}\`\\) finished its turn`, "u"),
		);
		assert.match(reports[0] ?? "", /fixed min-width/u);
		assert.equal(receivedBy("board-agent").filter((t) => t === "the inspector panel overflows on mobile").length, 1);

		// Dispatch: one routed item, the answer to the user's message, the report turn's question
		// (shown only because its needs-you list changed), and one needs-you item.
		assert.equal(routed().length, 1);
		const shown = replies();
		assert.equal(shown.length, 2, JSON.stringify(shown.map((r) => r.text)));
		assert.equal(shown[0]?.inReplyTo, messageId);
		assert.equal(shown[0]?.text, "I started a thread on the overflow.");
		assert.equal(shown[1]?.inReplyTo, undefined);
		assert.equal(shown[1]?.text, "The overflow fix is ready on its branch. Shall I merge it?");
		const needs = needsYouShown();
		assert.equal(needs.length, 1);
		assert.deepEqual(needs[0]?.added, [itemId]);
		assert.deepEqual(
			needs[0]?.items.map((i) => [i.text, i.threadId]),
			[["Merge the inspector overflow fix?", workThreadId]],
		);
		assert.equal(needsYouEntries().length, 0);
		// The thread's lifecycle shows as quiet entries (never model context); nothing else.
		assert.deepEqual(
			notices().map((n) => n.lifecycle),
			["started", "finished"],
		);
		assert.ok(pi.messagesOf(HELM_MESSAGE.notice).every((m) => !(m.details as HelmNoticeDetails).lifecycle));
		assert.equal(dispatch.state.lastSpeaker?.agentId, "board");
		assert.equal(dispatch.state.lastSpeaker?.asked, true);

		// helmd: the widget's data (digest.get, status) carries the needs-you item; the thread is idle.
		const client = await helm.client();
		const digest = await client.request("digest.get", {});
		const board = digest.agents.find((c) => c.agentId === "board");
		assert.deepEqual(
			board?.digest.needsYou.map((i) => [i.id, i.text]),
			[[itemId, "Merge the inspector overflow fix?"]],
		);
		assert.equal(board?.digest.headline, "Inspector overflow fixed; waiting on merge");
		assert.match(digest.markdown, /Merge the inspector overflow fix\?/u);
		const status = await client.request("status", {});
		assert.equal(status.agents[0]?.agentId, "board");
		assert.equal(status.agents[0]?.digest.needsYou.length, 1);
		assert.equal((await client.request("thread.get", { threadId: workThreadId })).thread.state, "idle");

		// The routing log has the classifier's decision.
		const decision = h.daemon.ctx.routing.recent(10, "decision").find((d) => d.messageId === messageId);
		assert.equal(decision?.kind === "decision" ? decision.step : undefined, "classifier");
	});

	it("follow-up: a short answer reaches the agent that asked, which resolves the item", async () => {
		const first = await classifierRouteToNeedsYou();
		classifier.answer = (input) =>
			input.lastSpeaker?.agentId === "board" && input.lastSpeaker.asked
				? scores({ board: 0.88, helm: 0.04, unclear: 0.08 })
				: scores({ unclear: 0.9, board: 0.05, helm: 0.05 });
		agentTurn = async (text, p) => {
			if (text === "yes, go ahead") {
				await p.tool("needs_you", { action: "resolve", itemId: first.itemId });
				return "Merged the overflow fix.";
			}
			return "Noted.";
		};

		const before = headSeq();
		assert.equal((await pi.input("yes, go ahead")).action, "handled");
		const all = routed();
		assert.equal(all.length, 2);
		const second = all[1]!;
		assert.equal(second.agentId, "board");
		assert.equal(second.step, "classifier");
		assert.notEqual(second.messageId, first.messageId);
		assert.equal(classifier.inputs.at(-1)?.lastSpeaker?.asked, true, "the classifier knew the agent asked");

		const reply = await eventAfter(before, "agent.reply", (e) => e.inReplyTo === second.messageId);
		assert.equal(reply.needsYouChanged, true);
		await dispatchAt(reply.seq);
		assert.deepEqual(turnErrors, []);
		assert.equal(receivedBy("board-agent").filter((t) => t === "yes, go ahead").length, 1);

		// One more reply; the removal is an entry (out of the model's context); nothing twice.
		const shown = replies();
		assert.equal(shown.length, 3);
		assert.equal(shown[2]?.inReplyTo, second.messageId);
		assert.equal(shown[2]?.text, "Merged the overflow fix.");
		assert.equal(new Set(shown.map((r) => r.seq)).size, shown.length);
		assert.equal(needsYouShown().length, 1, "the resolve adds no needs-you message");
		const removals = needsYouEntries();
		assert.equal(removals.length, 1);
		assert.deepEqual(removals[0]?.items, []);
		assert.deepEqual(removals[0]?.added, []);
		assert.deepEqual(
			notices().filter((n) => !n.lifecycle),
			[],
		);

		const client = await helm.client();
		const digest = (await client.request("digest.get", { agentId: "board" })).agents[0]?.digest;
		assert.deepEqual(digest?.needsYou, []);
		assert.ok(
			!digest?.done.some((i) => i.text === "Merge the inspector overflow fix?"),
			"resolved items do not go to done",
		);
	});

	it("thread asks: ask_agent leaves the thread needs_input, the agent answers with thread_send", async () => {
		let workThreadId = "";
		const question = "Delete the flaky login test, or fix the fixture's race?";
		agentTurn = async (text, p) => {
			if (text === "the login e2e test flakes; find out why") {
				const started = await p.tool("thread_start", {
					name: "Login flake",
					task: "Find why the login e2e test flakes.",
					kind: "coding",
				});
				workThreadId = (started.details as { thread: Thread }).thread.id;
				return "A thread is on it.";
			}
			if (text.startsWith(REPORT) && text.includes("Question:")) {
				await p.tool("thread_send", { threadId: workThreadId, message: "Fix the fixture's race; keep the test." });
				return "Told the thread to fix the fixture.";
			}
			if (text.startsWith(REPORT) && text.includes("Fixed the fixture's race")) return "The login flake is fixed.";
			return "Noted.";
		};
		threadTurn = async (text, p) => {
			if (text === "Find why the login e2e test flakes.") {
				await p.tool("ask_agent", { question });
				return `I need a decision: ${question}`;
			}
			if (text.startsWith("Fix the fixture")) return "Fixed the fixture's race; the test passes 50/50 runs.";
			return "Done.";
		};

		const before = headSeq();
		assert.equal((await pi.input("@board the login e2e test flakes; find out why")).action, "handled");
		const messageId = routed()[0]?.messageId;

		const waiting = await eventAfter(
			before,
			"thread.state",
			(e) => e.threadId === workThreadId && e.state === "needs_input",
		);
		assert.equal(waiting.needs, question);
		const client = await helm.client();
		const atAsk = (await client.request("thread.get", { threadId: workThreadId })).thread;
		// Not idle at the question; on a loaded machine the agent may already have answered and the
		// rerun finished by the time thread.get is served, which the events below still check in order.
		const answered = receivedBy(workThreadId).length >= 2;
		assert.ok(["needs_input", "running"].includes(atAsk.state) || answered, atAsk.state);

		// The agent's report names the question; its thread_send starts the thread again.
		const rerun = await eventAfter(
			waiting.seq,
			"thread.state",
			(e) => e.threadId === workThreadId && e.state === "running" && e.prev === "needs_input",
		);
		const reports = receivedBy("board-agent").filter((t) => t.startsWith(REPORT));
		assert.ok(reports.length >= 1);
		assert.match(reports[0] ?? "", /needs input/u);
		assert.ok(reports[0]?.includes(`Question: ${question}`), reports[0]);
		const done = await eventAfter(rerun.seq, "thread.state", (e) => e.threadId === workThreadId && e.state === "idle");
		// The thread's second report wakes the agent once more: wait for that turn to settle.
		const lastReply = await eventAfter(before, "agent.reply", (e) => e.text === "The login flake is fixed.");
		assert.ok(lastReply.seq > done.seq);
		await dispatchAt(lastReply.seq);
		assert.deepEqual(turnErrors, []);

		assert.deepEqual(receivedBy(workThreadId), [
			"Find why the login e2e test flakes.",
			"Fix the fixture's race; keep the test.",
		]);
		const thread = (await client.request("thread.get", { threadId: workThreadId })).thread;
		assert.equal(thread.state, "idle");
		assert.equal(thread.lastReply, "Fixed the fixture's race; the test passes 50/50 runs.");

		// Dispatch shows the routed message, the acknowledgement that opened a question (the turn
		// started threads), and the report turn that answers it (DESIGN.md "Open questions"). The
		// report turn that only messaged threads stays out.
		assert.equal(routed().length, 1);
		assert.deepEqual(
			replies().map((r) => [r.inReplyTo, r.text, r.question?.status, r.question?.messageId]),
			[
				[messageId, "A thread is on it.", "open", messageId],
				[undefined, "The login flake is fixed.", "answered", messageId],
			],
		);
		assert.equal(needsYouShown().length + needsYouEntries().length, 0);
	});

	it("duplicate send: a retried messageId is delivered once and shown once", async () => {
		const before = headSeq();
		assert.equal((await pi.input("@board ping")).action, "handled");
		const messageId = routed()[0]?.messageId ?? "";
		assert.ok(messageId);
		const reply = await eventAfter(before, "agent.reply", (e) => e.inReplyTo === messageId);

		// Dispatch resends after a timeout: same id, through the same code path.
		const again = await dispatch.sendToAgent({
			agentId: "board",
			text: "ping",
			mode: "queue",
			messageId,
			step: "address",
		});
		assert.equal(again.duplicate, true);
		assert.equal(again.messageId, messageId);
		const raw = await (await helm.client()).request("agent.send", {
			agentId: "board",
			text: "ping",
			fromUser: true,
			messageId,
		});
		assert.equal(raw.duplicate, true);

		// Two sends of a new id at once (a retry racing the original): one delivery.
		const racedId = "m-raced-1";
		const req = {
			agentId: "board",
			text: "pong",
			mode: "queue" as const,
			messageId: racedId,
			step: "command" as const,
		};
		const both = await Promise.all([dispatch.sendToAgent(req), dispatch.sendToAgent(req)]);
		assert.deepEqual(both.map((r) => r.duplicate === true).sort(), [false, true]);
		const racedReply = await eventAfter(reply.seq, "agent.reply", (e) => e.inReplyTo === racedId);
		await dispatchAt(Math.max(racedReply.seq, headSeq()));
		assert.deepEqual(turnErrors, []);

		assert.equal(receivedBy("board-agent").filter((t) => t === "ping").length, 1);
		assert.equal(receivedBy("board-agent").filter((t) => t === "pong").length, 1);
		assert.equal(h.eventsOf("agent.message").filter((e) => e.messageId === messageId).length, 1);
		assert.equal(h.eventsOf("agent.message").filter((e) => e.messageId === racedId).length, 1);
		assert.deepEqual(
			routed().map((r) => r.messageId),
			[messageId, racedId],
			"one routed item per message",
		);
		assert.deepEqual(
			replies().map((r) => r.inReplyTo),
			[messageId, racedId],
		);
		assert.equal(
			h.daemon.ctx.routing.recent(20, "decision").filter((d) => d.messageId === messageId).length,
			1,
			"logged once",
		);
	});
});
