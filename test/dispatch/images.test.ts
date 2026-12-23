/**
 * Images through Dispatch (DESIGN.md "Images"): image content (RPC, the Helm app) and image file
 * paths in the text (Pi's terminal paste and dragged files) go with the message to the agent the
 * router picks, the transcript says so, and the Orchestrator model sees them when it takes the message.
 */

import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { toDispatchItem } from "../../src/daemon/dispatch-host/index.ts";
import { createMemoryLogger, type RunningDaemon, startDaemon } from "../../src/daemon/index.ts";
import type { RouteClassifier, RouteInput } from "../../src/extension/dispatch/classifier.ts";
import type { Dispatch } from "../../src/extension/dispatch/dispatch.ts";
import { extractImagePaths, isSlashCommand } from "../../src/extension/dispatch/images.ts";
import { registerDispatch } from "../../src/extension/dispatch/index.ts";
import { ROUTE_HINT } from "../../src/extension/dispatch/prompt.ts";
import type { RouteScores } from "../../src/extension/dispatch/router.ts";
import { HELM_MESSAGE, type HelmRoutedDetails } from "../../src/extension/shared/messages.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import { ENV } from "../../src/protocol/env.ts";
import { imageId, type RoutingDecisionRecord } from "../../src/protocol/index.ts";
import { b64, jpeg, png } from "../fixtures/images.ts";
import { tempHome, testEnv, useClassifierRouter, waitFor } from "../helpers.ts";
import { FakeAgents, FakePi, testHelm } from "./helpers.ts";

class ScriptedClassifier implements RouteClassifier {
	readonly label = "clef";
	readonly inputs: RouteInput[] = [];
	lastError: string | undefined;
	answer: (input: RouteInput) => RouteScores | undefined = () => undefined;
	async classify(input: RouteInput): Promise<RouteScores | undefined> {
		this.inputs.push(input);
		return this.answer(input);
	}
	async describe() {
		return { model: "test", endpoint: "test", tried: [] };
	}
}

const scores = (probabilities: Record<string, number>): RouteScores => ({ label: "clef", probabilities });

describe("dispatch: image paths in a message", () => {
	it("reads absolute, ~/, quoted, escaped and file:// image paths; leaves other paths and text alone", () => {
		const { home, cleanup } = tempHome("helm-imgp-");
		useClassifierRouter(home);
		try {
			const dir = join(home, "My Shots");
			mkdirSync(dir);
			const a = join(dir, "a b.png");
			writeFileSync(a, png(10, 20, "a"));
			const c = join(home, "c.jpg");
			writeFileSync(c, jpeg(30, 40, "c"));
			writeFileSync(join(home, "notes.png"), "not an image");

			const escaped = a.replace(/ /gu, "\\ ");
			const r = extractImagePaths(`look at ${escaped} and '${c}', not ${join(home, "notes.png")} or /nope/x.png.`);
			assert.equal(r.images.length, 2);
			const typed = `look at ${escaped} and '${c}', not ${join(home, "notes.png")} or /nope/x.png.`;
			assert.equal(r.text, typed, "typed paths stay as written");
			assert.deepEqual(
				r.images.map((i) => [i.ref.name, i.ref.width, i.ref.height, i.ref.mimeType]),
				[
					["a b.png", 10, 20, "image/png"],
					["c.jpg", 30, 40, "image/jpeg"],
				],
			);
			assert.equal(r.images[0]?.input.data, b64(png(10, 20, "a")));

			const url = extractImagePaths(`file://${encodeURI(a)}`);
			assert.equal(url.images.length, 1);
			assert.equal(url.text, `file://${encodeURI(a)}`);
			assert.equal(url.words, "");

			const quoted = extractImagePaths(`move "${a}" next to ~/nothing.png`);
			assert.equal(quoted.text, `move "${a}" next to ~/nothing.png`);
			assert.equal(quoted.images.length, 1);
			// The same image twice, or also attached as content: one attachment.
			assert.equal(extractImagePaths(`${c} ${c}`).images.length, 1);
			assert.equal(extractImagePaths(c, { already: extractImagePaths(c).images }).images.length, 0);
			// helmd's stored copy for a slash command is no typed path.
			assert.equal(extractImagePaths(`x ${c}`, { attachmentsDir: home }).text, "x [image: c.jpg]");

			// Pi's clipboard paste names the file pi-clipboard-<uuid>.png: shown as "pasted image".
			const pasted = join(home, "pi-clipboard-0f8e2c1a-1111-4222-8333-123456789abc.png");
			writeFileSync(pasted, png(1, 1, "p"));
			assert.equal(extractImagePaths(`@board ${pasted}`).text, "@board [image: pasted image.png]");

			// Limits: past maxImages the path stays as text.
			const limited = extractImagePaths(`${escaped} ${c}`, {
				limits: { maxImages: 1, maxImageBytes: 1000, maxTotalBytes: 1000 },
			});
			assert.equal(limited.images.length, 1);
			assert.equal(limited.text, `${escaped} ${c}`);

			// A URL path is no file path.
			assert.equal(extractImagePaths("see https://example.com/a.png").images.length, 0);
		} finally {
			cleanup();
		}
	});

	it("a message that starts with a path is no slash command", () => {
		assert.equal(isSlashCommand("/to board hi"), true);
		assert.equal(isSlashCommand("/reroute"), true);
		assert.equal(isSlashCommand("/var/folders/x/pi-clipboard-1.png"), false);
		assert.equal(isSlashCommand("/tmp/a.png what is this"), false);
	});
});

describe("dispatch: routing messages with images", () => {
	let home: string;
	let cleanup: () => void;
	let daemon: RunningDaemon | undefined;
	let world: FakeAgents;
	let pi: FakePi;
	let helm: ReturnType<typeof testHelm>;
	let classifier: ScriptedClassifier;
	let dispatch: Dispatch;

	const decisions = (): RoutingDecisionRecord[] =>
		daemon!.ctx.routing.recent(100, "decision") as RoutingDecisionRecord[];
	const routedDetails = (i = 0) => pi.messagesOf(HELM_MESSAGE.routed)[i]?.details as HelmRoutedDetails | undefined;

	beforeEach(async () => {
		({ home, cleanup } = tempHome("helm-brimg-"));
		useClassifierRouter(home);
		world = new FakeAgents();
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
		pi = new FakePi();
		helm = testHelm(home);
		dispatch = registerDispatch(pi.api, helm, { createClassifier: () => classifier, catchUpTimeoutMs: 300 });
		await pi.emit("session_start", { type: "session_start", reason: "startup" });
		await dispatch.eventsReady;
	});

	afterEach(async () => {
		await helm.dispose();
		await daemon?.shutdown("test end");
		daemon = undefined;
		cleanup();
	});

	it("an addressed message with image content goes to the agent with its images; the item says so", async () => {
		const shot = png(1280, 720, "s");
		const result = await pi.input("@board this is broken", {
			images: [{ type: "image", mimeType: "image/png", data: b64(shot) }],
			source: "rpc",
		});
		assert.equal(result.action, "handled");
		const send = world.sends[0]!;
		assert.equal(send.text, "this is broken");
		assert.deepEqual(send.images, [{ mimeType: "image/png", data: b64(shot) }]);
		const details = routedDetails();
		assert.equal(details?.images?.[0]?.id, imageId(shot));
		assert.equal(details?.images?.[0]?.width, 1280);
		assert.equal(pi.messagesOf(HELM_MESSAGE.routed)[0]?.content, "→ Board: this is broken (🖼 1 image · PNG 1280×720)");
		const logged = await waitFor(() => decisions()[0]);
		assert.equal(logged.images?.[0]?.id, imageId(shot), "the routing log keeps the references for /reroute");
	});

	it("a typed image path routes with the classifier and stays in the message", async () => {
		const file = join(home, "shot.png");
		writeFileSync(file, png(4, 4, "t"));
		classifier.answer = () => scores({ board: 0.92, docs: 0.04, unclear: 0.04 });
		assert.equal((await pi.input(`the header overlaps ${file}`)).action, "handled");
		assert.equal(classifier.inputs[0]?.message, `the header overlaps ${file}`);
		const send = world.sends[0]!;
		assert.equal(send.agentId, "board");
		assert.equal(send.text, `the header overlaps ${file}`);
		assert.equal(send.images?.[0]?.name, "shot.png");
		assert.equal((send.images?.[0] as { data?: string } | undefined)?.data, b64(png(4, 4, "t")));
	});

	it("a message that is only an image path (a terminal paste) is routed, not taken for a command", async () => {
		const file = join(home, "only.png");
		writeFileSync(file, png(2, 2, "o"));
		assert.equal((await pi.input(`@board ${file}`)).action, "handled");
		assert.equal(world.sends[0]?.text, file, "the typed path is the text");
		assert.equal(world.sends[0]?.images?.length, 1);
		// No address and no words: the Orchestrator model takes it, and sees the image attached.
		const alone = (await pi.input(file)) as { action: string; text?: string; images?: unknown[] };
		assert.equal(alone.action, "transform");
		assert.equal(alone.text, file, "the model keeps the path it can read");
		assert.equal(alone.images?.length, 1);
		assert.match(String(pi.messagesOf(ROUTE_HINT).at(-1)?.content), /images without text/u);
	});

	it("an unknown @name creates the agent with the images as its first message", async () => {
		const img = png(6, 6, "c");
		await pi.input("@designs", { images: [{ type: "image", mimeType: "image/png", data: b64(img) }], source: "rpc" });
		const create = world.creates.at(-1);
		assert.equal(create?.name, "designs");
		assert.equal(create?.firstMessage, "(an image)");
		assert.deepEqual(create?.images, [{ mimeType: "image/png", data: b64(img) }]);
		assert.equal(routedDetails()?.images?.[0]?.id, imageId(img));
	});

	it("an escalated message keeps its images for helm_route and helm_agent_create", async () => {
		classifier.answer = () => scores({ board: 0.5, docs: 0.5 });
		const img = png(5, 5, "e");
		assert.equal(
			(await pi.input("which one is better?", { images: [{ type: "image", mimeType: "image/png", data: b64(img) }] }))
				.action,
			"continue",
			"image content reaches the Orchestrator model as it is",
		);
		await pi.tools.get("helm_route")!.execute("t1", { agent: "docs", message: "Which layout is better?" });
		assert.deepEqual(world.sends[0]?.images, [{ mimeType: "image/png", data: b64(img) }]);
		assert.equal(routedDetails()?.images?.length, 1);

		const other = png(7, 7, "f");
		await pi.input("set up an agent for the logo work", {
			images: [{ type: "image", mimeType: "image/png", data: b64(other) }],
		});
		await pi.tools
			.get("helm_agent_create")!
			.execute("t2", { name: "Logo", purpose: "The logo", firstMessage: "set up an agent for the logo work" });
		assert.deepEqual(world.creates.at(-1)?.images, [{ mimeType: "image/png", data: b64(other) }]);
	});

	it("/to reads image paths in its text and keeps them", async () => {
		const file = join(home, "to.jpg");
		writeFileSync(file, jpeg(9, 9, "to"));
		await pi.commands.get("to")!.handler(`docs ${file} put this in the guide`, pi.ctx());
		const send = world.sends[0]!;
		assert.equal(send.agentId, "docs");
		assert.equal(send.text, `${file} put this in the guide`);
		assert.equal(send.images?.[0]?.mimeType, "image/jpeg");
		assert.equal(routedDetails()?.images?.[0]?.name, "to.jpg");
	});
});

/**
 * Helm.app regression: a message with pasted images escalated to the Orchestrator model and routed by
 * helm_route showed three times in the app's transcript: the routed entry (appended at once, the
 * model being mid-turn), a `ui.notify` copy of it (a host notice), and the hidden model copy Pi
 * appends after the turn. Each message must show once, whichever path routes it.
 */
describe("dispatch: one routed item per message in the app's transcript", () => {
	let home: string;
	let cleanup: () => void;
	let daemon: RunningDaemon | undefined;
	let world: FakeAgents;
	let pi: FakePi;
	let helm: ReturnType<typeof testHelm>;
	let classifier: ScriptedClassifier;
	const saved = process.env[ENV.dispatchHosted];

	/** What helmd's Dispatch host serves the app: the session's entries as items, plus host notices. */
	const routedItems = () =>
		pi.entries.map((e) => toDispatchItem(e as never)).filter((i) => i?.customType === HELM_MESSAGE.routed);
	const routedNotices = () => pi.rec.notifications.filter((n) => n.message.startsWith("→"));

	beforeEach(async () => {
		({ home, cleanup } = tempHome("helm-brone-"));
		useClassifierRouter(home);
		process.env[ENV.dispatchHosted] = "1";
		world = new FakeAgents();
		world.add("board", "Board", "The board web app: UI, e2e tests, inspector", "b");
		world.add("helm", "Helm", "The Helm codebase");
		daemon = await startDaemon({
			home,
			env: testEnv(home),
			plugins: [world.plugin],
			logger: createMemoryLogger(),
			piChildFactory: new FakePiWorld().factory,
		});
		classifier = new ScriptedClassifier();
		pi = new FakePi();
		// helmd's Dispatch host runs Pi in RPC mode.
		const rpc = pi.ctx({ mode: "rpc" });
		pi.ctx = () => rpc;
		helm = testHelm(home);
		const dispatch = registerDispatch(pi.api, helm, { createClassifier: () => classifier, catchUpTimeoutMs: 300 });
		await pi.emit("session_start", { type: "session_start", reason: "startup" });
		await dispatch.eventsReady;
	});

	afterEach(async () => {
		if (saved === undefined) delete process.env[ENV.dispatchHosted];
		else process.env[ENV.dispatchHosted] = saved;
		await helm.dispose();
		await daemon?.shutdown("test end");
		daemon = undefined;
		cleanup();
	});

	it("a held-image message forwarded by helm_route mid-turn: one routed item, no notice copy", async () => {
		classifier.answer = () => scores({ board: 0.5, helm: 0.5 });
		const images = [png(1576, 194, "a"), png(1584, 586, "b")].map((p) => ({
			type: "image" as const,
			mimeType: "image/png",
			data: b64(p),
		}));
		const text = "When a historical card is resolved, it should collapse in the transcript";
		assert.equal((await pi.input(text, { images, source: "rpc" })).action, "continue");
		pi.streaming = true; // the Orchestrator model's turn: helm_route runs inside it
		await pi.tools.get("helm_route")!.execute("t1", { agent: "helm", message: `${text}, keeping its answer.` });
		assert.equal(world.sends[0]?.images?.length, 2);
		pi.streaming = false; // Pi now appends the hidden copy for the model's context
		const items = routedItems();
		assert.equal(items.length, 1, "shown once");
		assert.equal((items[0]?.details as HelmRoutedDetails | undefined)?.images?.length, 2);
		assert.equal(pi.messagesOf(HELM_MESSAGE.routed).length, 1, "the model still gets its copy");
		assert.deepEqual(routedNotices(), [], "no ui.notify copy: the host shows the entry");
	});

	it("the classifier and @address paths still show one routed item each", async () => {
		classifier.answer = () => scores({ board: 0.95, helm: 0.03, unclear: 0.02 });
		assert.equal((await pi.input("the header overlaps the sidebar")).action, "handled");
		assert.equal(routedItems().length, 1);
		pi.streaming = true; // typed while the Orchestrator model runs
		assert.equal((await pi.input("@helm look at this", { source: "rpc" })).action, "handled");
		pi.streaming = false;
		assert.equal(routedItems().length, 2);
		assert.deepEqual(routedNotices(), []);
	});
});
