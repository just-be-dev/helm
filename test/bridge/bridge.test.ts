/**
 * The bridge module end to end inside one process: a real helmd (socket, event log, routing log)
 * with WP2's captain handlers faked at the protocol boundary (`FakeCaptains`), a recording
 * stand-in for Pi's ExtensionAPI, and a scripted classifier.
 */

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createMemoryLogger, type RunningDaemon, startDaemon } from "../../src/daemon/index.ts";
import type { Bridge } from "../../src/extension/bridge/bridge.ts";
import { CURSOR_ENTRY } from "../../src/extension/bridge/bridge.ts";
import type { RouteClassifier, RouteInput } from "../../src/extension/bridge/classifier.ts";
import { registerBridge } from "../../src/extension/bridge/index.ts";
import { ROUTE_HINT } from "../../src/extension/bridge/prompt.ts";
import type { RouteScores } from "../../src/extension/bridge/router.ts";
import { HELM_MESSAGE, UI_KEYS } from "../../src/extension/shared/messages.ts";
import { ErrorCode, HelmError } from "../../src/protocol/errors.ts";
import type { RoutingDecisionRecord } from "../../src/protocol/model.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import { sleep, tempHome, testEnv, waitFor } from "../helpers.ts";
import { FakeCaptains, FakePi, testHelm } from "./helpers.ts";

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

describe("bridge module", () => {
	let home: string;
	let cleanup: () => void;
	let daemon: RunningDaemon | undefined;
	let world: FakeCaptains;
	let pi: FakePi;
	let helm: ReturnType<typeof testHelm>;
	let classifier: ScriptedClassifier;
	let bridge: Bridge;

	async function startBridge(entries: FakePi["entries"] = []): Promise<void> {
		pi = new FakePi();
		pi.entries.push(...entries);
		helm = testHelm(home);
		bridge = registerBridge(pi.api, helm, {
			createClassifier: () => classifier,
			catchUpTimeoutMs: 300,
			connectTimeoutMs: 1000,
		});
		await pi.emit("session_start", { type: "session_start", reason: "startup" });
		await bridge.eventsReady;
	}

	function decisions(): RoutingDecisionRecord[] {
		return daemon!.ctx.routing.recent(100, "decision") as RoutingDecisionRecord[];
	}

	beforeEach(async () => {
		({ home, cleanup } = tempHome("helm-br-"));
		world = new FakeCaptains();
		world.add("board", "Board", "The board web app: UI, e2e tests, inspector", "b");
		world.add("docs", "Docs", "User documentation and the changelog");
		daemon = await startDaemon({
			home,
			env: testEnv(home),
			plugins: [world.plugin],
			logger: createMemoryLogger(),
			piChildFactory: new FakePiWorld().factory,
		});
		classifier = new ScriptedClassifier();
		await startBridge();
	});

	afterEach(async () => {
		await helm.dispose();
		await daemon?.shutdown("test end");
		daemon = undefined;
		cleanup();
	});

	it("routes an @address to the captain without a model turn and shows it in the thread", async () => {
		const result = await pi.input("@board fix the flaky e2e test");
		assert.equal(result.action, "handled");
		assert.equal(classifier.inputs.length, 0, "an address skips the classifier");
		assert.equal(world.sends.length, 1);
		const send = world.sends[0]!;
		assert.equal(send.captainId, "board");
		assert.equal(send.text, "fix the flaky e2e test");
		assert.equal(send.mode, "queue");
		assert.equal(send.fromUser, true);
		assert.deepEqual(send.route, { step: "address" });
		const [routed] = pi.messagesOf(HELM_MESSAGE.routed);
		assert.equal(routed?.content, "→ Board: fix the flaky e2e test");
		assert.deepEqual(routed?.options, { triggerTurn: false }, "never starts a bridge model turn");
		assert.ok(routed);
		assert.equal((routed.details as { messageId: string }).messageId, send.messageId);
		const logged = await waitFor(() => decisions().find((d) => d.messageId === send.messageId));
		assert.equal(logged.step, "address");
		assert.equal(logged.target, "board");
		assert.equal(pi.rec.status.get(UI_KEYS.routerStatus), "→ Board · started");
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

	it("escalates a low-confidence call to the bridge model with a hidden hint, and logs it", async () => {
		classifier.answer = () => scores({ board: 0.55, docs: 0.4, unclear: 0.05 });
		assert.equal((await pi.input("write up what changed")).action, "continue");
		assert.equal(world.sends.length, 0);
		const [hint] = pi.messagesOf(ROUTE_HINT);
		assert.equal(hint?.display, false);
		assert.deepEqual(hint?.options, { deliverAs: "nextTurn" }, "goes into the model turn the message starts");
		assert.match(String(hint?.content), /not confident enough/u);
		assert.match(String(hint?.content), /board 0\.55, docs 0\.40/u);
		const logged = await waitFor(() => decisions()[0]);
		assert.equal(logged.step, "escalation");
		assert.equal(logged.target, undefined);
		assert.deepEqual(logged.scores, { board: 0.55, docs: 0.4, unclear: 0.05 });
	});

	it("escalates when the classifier is unavailable, recording why", async () => {
		assert.equal((await pi.input("fix the thing")).action, "continue");
		const logged = await waitFor(() => decisions()[0]);
		assert.equal(logged.classifier?.error, "clef: no credentials");
		assert.match(String(pi.messagesOf(ROUTE_HINT)[0]?.content), /classifier is unavailable/u);
	});

	it("with no captains, a plain message escalates and the hint asks the model to offer one", async () => {
		world.captains.clear();
		assert.equal((await pi.input("I want to build a CLI for my notes")).action, "continue");
		assert.equal(classifier.inputs.length, 0);
		assert.match(String(pi.messagesOf(ROUTE_HINT)[0]?.content), /no captains yet.*Offer to create one/su);
	});

	it("while the bridge model streams: a routed message is still handled; an escalation follows Pi's queue", async () => {
		assert.equal((await pi.input("@docs !steer add the 0.3 notes", { streamingBehavior: "steer" })).action, "handled");
		assert.equal(world.sends[0]?.mode, "steer");
		assert.equal((await pi.input("hmm, what about that", { streamingBehavior: "followUp" })).action, "continue");
		assert.deepEqual(pi.messagesOf(ROUTE_HINT)[0]?.options, { deliverAs: "followUp" });
	});

	it("never loses a message: a failed send escalates with the reason and a visible notice", async () => {
		world.sendError = new HelmError(ErrorCode.InvalidState, "captain is archived");
		assert.equal((await pi.input("@board fix it")).action, "continue");
		assert.equal(pi.messagesOf(HELM_MESSAGE.routed).length, 0, "nothing claims it was routed");
		assert.match(String(pi.messagesOf(ROUTE_HINT)[0]?.content), /sending it to the captain failed/u);
		assert.ok(pi.rec.entries.some((e) => e.customType === HELM_MESSAGE.notice));
		assert.ok(pi.rec.notifications.some((n) => n.type === "warning" && /Could not send to Board/u.test(n.message)));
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

	it("shows captain replies to the user and needs-you changes, not internal turns; persists the cursor", async () => {
		await pi.input("@board fix it");
		const messageId = world.sends[0]!.messageId!;
		world.reply("board", "Read the crew report; updated notes."); // internal turn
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

	it("a short answer reaches the captain that just asked: the classifier gets the last speaker and its needs-you", async () => {
		world.reply("board", "Tests are green. Shall I merge PR #41?", { inReplyTo: "m-0", needsYouChanged: true });
		world.setNeedsYou("board", ["Merge PR #41?"]);
		await waitFor(() => pi.messagesOf(HELM_MESSAGE.needsYou).length === 1);
		classifier.answer = (input) =>
			input.lastSpeaker?.captainId === "board" && input.captains.find((c) => c.id === "board")?.needsYou.length
				? scores({ board: 0.93, docs: 0.04, unclear: 0.03 })
				: scores({ unclear: 0.9 });
		assert.equal((await pi.input("yes, merge it")).action, "handled");
		const input = classifier.inputs[0]!;
		assert.equal(input.lastSpeaker?.captainId, "board");
		assert.equal(input.lastSpeaker?.asked, true);
		assert.deepEqual(input.captains.find((c) => c.id === "board")?.needsYou, ["Merge PR #41?"]);
		assert.equal(world.sends[0]?.captainId, "board");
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
		await startBridge([
			entry(HELM_MESSAGE.routed, {
				messageId: "m-old",
				text: "ship the inspector",
				captainId: "board",
				captainName: "Board",
				step: "address",
				delivery: "queue",
			}),
			entry(HELM_MESSAGE.reply, {
				captainId: "board",
				captainName: "Board",
				threadId: "board-captain",
				text: "Shipped. Tag a release?",
				seq: daemon!.ctx.events.headSeq,
			}),
		]);
		classifier.answer = () => scores({ unclear: 0.9 });
		await pi.input("sure");
		const input = classifier.inputs[0]!;
		assert.equal(input.lastSpeaker?.captainId, "board");
		assert.equal(input.lastSpeaker?.at, Date.parse(twoHoursAgo));
		assert.deepEqual(
			input.recent.map((t) => [t.from, t.to]),
			[
				["user", "board"],
				["board", undefined],
			],
		);
		assert.equal(bridge.state.lastUserMessage?.text, "sure", "the new message is the one /reroute would move");
	});

	it("passes recent /reroute corrections to the classifier", async () => {
		await pi.input("@board update the changelog");
		await pi.commands.get("reroute")!.handler("docs", pi.ctx());
		classifier.answer = () => scores({ docs: 0.9 });
		await pi.input("changelog for 0.4 please");
		const corrections = classifier.inputs[0]!.corrections;
		assert.deepEqual(corrections, [{ text: "update the changelog", fromCaptainId: "board", toCaptainId: "docs" }]);
	});

	it("/reroute moves the last message, records the correction, and shows where it went", async () => {
		await pi.input("@board update the changelog");
		const messageId = world.sends[0]!.messageId;
		await pi.commands.get("reroute")!.handler("docs", pi.ctx());
		assert.deepEqual(world.corrections, [{ messageId, toCaptainId: "docs", resend: true }]);
		const moved = pi.messagesOf(HELM_MESSAGE.routed).at(-1);
		assert.equal(moved?.content, "→ Docs (/to) (moved from Board): update the changelog");
		assert.equal(bridge.state.lastUserMessage?.routedTo, "docs");
	});

	it("/reroute falls back to a plain resend when helmd has no routing.correct", async () => {
		await helm.dispose();
		await daemon!.shutdown("restart without routing.correct");
		world = new FakeCaptains();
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
		await startBridge();
		await pi.input("@board update the changelog");
		await pi.commands.get("reroute")!.handler("docs", pi.ctx());
		assert.deepEqual(
			world.sends.map((s) => s.captainId),
			["board", "docs"],
		);
		assert.ok(pi.rec.notifications.some((n) => /could not record the correction/u.test(n.message)));
	});

	it("/to sends with a delivery mode; /captain new and list work from an empty state", async () => {
		await pi.commands.get("to")!.handler("docs !steer stop and summarize", pi.ctx());
		assert.equal(world.sends[0]?.mode, "steer");
		assert.equal(world.sends[0]?.text, "stop and summarize");
		assert.deepEqual(world.sends[0]?.route, { step: "command" });

		world.captains.clear();
		await pi.commands.get("captain")!.handler("list", pi.ctx());
		assert.match(pi.rec.notifications.at(-1)?.message ?? "", /No captains yet/u);
		await pi.commands.get("captain")!.handler("new Notes: A CLI for my notes --alias n --dir /tmp/notes", pi.ctx());
		assert.equal(world.captains.get("notes")?.captain.alias, "n");
		assert.match(pi.rec.notifications.at(-1)?.message ?? "", /Created captain Notes/u);
	});

	it("escalation tools: helm_route sends the escalated message once; helm_captain_create creates", async () => {
		classifier.answer = () => scores({ board: 0.5, docs: 0.5 });
		await pi.input("polish the release notes");
		const hint = pi.messagesOf(ROUTE_HINT)[0]?.details as { messageId: string };
		const route = pi.tools.get("helm_route")!;
		const first = (await route.execute("t1", { captain: "docs" })) as { isError?: boolean; terminate?: boolean };
		assert.equal(first.isError, undefined);
		assert.equal(first.terminate, true, "the model needs no further turn after routing");
		assert.equal(world.sends[0]?.messageId, hint.messageId, "same id as the escalated message");
		assert.deepEqual(world.sends[0]?.route, { step: "escalation" });
		const again = (await route.execute("t2", { captain: "board" })) as {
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
		await route.execute("t4", { captain: "docs", message: "Tidy the onboarding docs.", messageId: hint2.messageId });
		assert.equal(world.sends[1]?.messageId, hint2.messageId);
		assert.equal(world.sends[1]?.text, "Tidy the onboarding docs.");
		const again2 = (await route.execute("t5", { captain: "docs", message: "Tidy docs!" })) as { isError?: boolean };
		assert.equal(again2.isError, true);
		assert.equal(world.sends.length, 2);

		const create = pi.tools.get("helm_captain_create")!;
		await create.execute("t3", { name: "Gatekeeper", purpose: "Auth service", alias: "gk" });
		assert.ok(world.captains.has("gatekeeper"));
	});

	it("tells the bridge model to route and manage, and takes away write tools", async () => {
		assert.ok(
			!pi.activeTools.includes("bash") && !pi.activeTools.includes("edit") && !pi.activeTools.includes("write"),
		);
		assert.ok(pi.activeTools.includes("read") && pi.activeTools.includes("helm_route"));
		const options = { sections: {} as Record<string, string>, selectedTools: ["read", "bash", "write", "helm_route"] };
		await pi.emit("before_agent_start", { type: "before_agent_start", systemPromptOptions: options });
		assert.match(options.sections.helm_bridge ?? "", /Do not do project work yourself/u);
		assert.deepEqual(options.selectedTools, ["read", "helm_route"]);
	});

	it("/helm-doctor reports the connection and the classifier", async () => {
		await pi.commands.get("helm-doctor")!.handler("", pi.ctx());
		const report = pi.rec.notifications.at(-1)?.message ?? "";
		assert.match(report, /connection: connected/u);
		assert.match(report, /classifier: cloudflare-workers-ai\/@cf\/cloudflare\/clef-flash via test/u);
	});
});

describe("bridge catch-up", () => {
	let home: string;
	let cleanup: () => void;
	let daemon: RunningDaemon;
	let world: FakeCaptains;
	const helms: Array<ReturnType<typeof testHelm>> = [];

	beforeEach(async () => {
		({ home, cleanup } = tempHome("helm-bc-"));
		world = new FakeCaptains();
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
		const bridge = registerBridge(pi.api, helm, {
			createClassifier: () => new ScriptedClassifier(),
			catchUpTimeoutMs: 300,
		});
		await pi.emit("session_start", { type: "session_start", reason: "startup" });
		await bridge.eventsReady;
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

	it("a new bridge session starts at the head: no replay of old history, but open items are listed", async () => {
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

	it("summarizes when a lot happened while the bridge was closed", async () => {
		const head = daemon.ctx.events.headSeq;
		for (let i = 1; i <= 6; i++) world.reply("board", `reply ${i}`, { inReplyTo: `m${i}` });
		world.setNeedsYou("docs", ["Approve the outline?"]);
		const pi = await open([cursorAt(head)]);
		await waitFor(() => pi.messagesOf(HELM_MESSAGE.notice).length === 1);
		assert.equal(pi.messagesOf(HELM_MESSAGE.reply).length, 0);
		const text = String(pi.messagesOf(HELM_MESSAGE.notice)[0]?.content);
		assert.match(text, /While the bridge was closed \(7 updates\)/u);
		assert.match(text, /Board replied 6 times\. Latest: "reply 6"/u);
		assert.match(text, /Docs needs you: Approve the outline\?/u);
		// Live events after the catch-up are shown normally.
		world.reply("board", "live", { inReplyTo: "m9" });
		await waitFor(() => pi.messagesOf(HELM_MESSAGE.reply).length === 1);
	});
});
