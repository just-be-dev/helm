import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
	type ExtensionAPI,
	type ExtensionCommandContext,
	initTheme,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { HelmClient } from "../../src/client/client.ts";
import { createMemoryLogger, type RunningDaemon, startDaemon } from "../../src/daemon/index.ts";
import type { HelmExtension } from "../../src/extension/context.ts";
import { HELM_MESSAGE, UI_COMMANDS, UI_KEYS } from "../../src/extension/shared/messages.ts";
import { setRouterLink } from "../../src/extension/shared/router-link.ts";
import { register, sendFromDashboard } from "../../src/extension/ui/index.ts";
import { RENDERED_TYPES, UI_ENTRY } from "../../src/extension/ui/renderers.ts";
import type { ThreadActivity } from "../../src/protocol/activity.ts";
import { readHelmEnv } from "../../src/protocol/env.ts";
import { helmPaths } from "../../src/store/paths.ts";
import { tempHome, testEnv, waitFor } from "../helpers.ts";
import { type FixtureWorld, fixtureDaemon } from "./fixture-daemon.ts";
import { designCaptains, thread } from "./fixtures.ts";

type Handler = (...args: unknown[]) => unknown;

/** A stand-in for Pi's ExtensionAPI that records what the module registers and appends. */
function fakePi() {
	const commands = new Map<string, { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }>();
	const handlers = new Map<string, Handler[]>();
	const shortcuts = new Map<string, { handler: (ctx: unknown) => Promise<void> }>();
	const messageRenderers = new Set<string>();
	const entryRenderers = new Set<string>();
	const entries: Array<{ type: string; data: Record<string, unknown> }> = [];
	const api = {
		registerCommand: (
			name: string,
			options: { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> },
		) => commands.set(name, options),
		registerShortcut: (key: string, options: { handler: (ctx: unknown) => Promise<void> }) =>
			shortcuts.set(key, options),
		registerMessageRenderer: (type: string) => messageRenderers.add(type),
		registerEntryRenderer: (type: string) => entryRenderers.add(type),
		on: (event: string, handler: Handler) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
		appendEntry: (type: string, data: Record<string, unknown>) => entries.push({ type, data }),
		sendMessage: () => undefined,
	};
	return {
		// SAFETY: the ui module only calls the methods implemented above.
		pi: api as unknown as ExtensionAPI,
		commands,
		handlers,
		shortcuts,
		messageRenderers,
		entryRenderers,
		entries,
	};
}

/** A command context in the given mode that records UI calls. */
function fakeCtx(mode: "tui" | "rpc") {
	const widgets = new Map<string, unknown>();
	const statuses = new Map<string, string | undefined>();
	const notes: Array<{ text: string; level: string | undefined }> = [];
	let customCalls = 0;
	const theme = { fg: (_c: string, t: string) => t, bg: (_c: string, t: string) => t, bold: (t: string) => t };
	const ui = {
		setWidget: (key: string, content: unknown) => widgets.set(key, content),
		setStatus: (key: string, text: string | undefined) => statuses.set(key, text),
		notify: (text: string, level?: string) => notes.push({ text, level }),
		select: async (_title: string, options: string[]) => options[0],
		custom: async () => {
			customCalls++;
			return undefined;
		},
		theme,
	};
	return {
		// SAFETY: the ui module only uses mode, hasUI and the ui methods above.
		ctx: { mode, hasUI: true, ui } as unknown as ExtensionCommandContext,
		widgets,
		statuses,
		notes,
		customCalls: () => customCalls,
	};
}

describe("ui module in a Dispatch", () => {
	let home: string;
	let cleanup: () => void;
	let daemon: RunningDaemon | undefined;
	let fx: ReturnType<typeof fixtureDaemon>;
	let disposers: Array<() => Promise<void>> = [];

	const w = (): FixtureWorld => ({
		captains: designCaptains(),
		threads: [
			thread("board-captain", "board", "captain", "idle"),
			thread("board-1", "board", "e2e flake", "running", { lastReply: "Found the race." }),
			thread("warp-captain", "warp", "captain", "running"),
		],
		transcripts: {
			"board-1": [
				{ entryId: "a", timestamp: "", role: "user", text: "Fix the flaky e2e test" },
				{ entryId: "b", timestamp: "", role: "assistant", text: "Found the race." },
			],
		},
		calls: [],
	});

	/** A HelmExtension whose client connects to the test socket (no ensureDaemon). */
	function helmExt(): HelmExtension & { dispose(): Promise<void> } {
		const env = testEnv(home);
		const cleanups: Array<() => void | Promise<void>> = [];
		let client: Promise<HelmClient> | undefined;
		return {
			role: "dispatch",
			env: readHelmEnv(env),
			paths: helmPaths(home, env),
			client() {
				client ??= HelmClient.connect({
					socketPath: helmPaths(home, env).socket,
					hello: { role: "dispatch" },
					backoff: { initialMs: 20, maxMs: 100 },
					requestTimeoutMs: 2000,
				}).catch((error: unknown) => {
					client = undefined;
					throw error;
				});
				return client;
			},
			onShutdown(fn) {
				cleanups.push(fn);
			},
			async dispose() {
				for (const fn of cleanups.splice(0).reverse()) await fn();
				const c = client;
				client = undefined;
				await c?.then((x) => x.close()).catch(() => undefined);
			},
		};
	}

	async function setup(mode: "tui" | "rpc", withDaemon = true, world: FixtureWorld = w()) {
		if (withDaemon) {
			fx = fixtureDaemon(world);
			daemon = await startDaemon({ home, env: testEnv(home), plugins: [fx.plugin], logger: createMemoryLogger() });
		}
		const pi = fakePi();
		const helm = helmExt();
		disposers.push(() => helm.dispose());
		register(pi.pi, helm);
		const c = fakeCtx(mode);
		for (const h of pi.handlers.get("session_start") ?? []) await h({ reason: "startup" }, c.ctx);
		return { pi, helm, c };
	}

	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-uix-"));
	});
	afterEach(async () => {
		for (const d of disposers.splice(0)) await d();
		disposers = [];
		await daemon?.shutdown("test end");
		daemon = undefined;
		cleanup();
	});

	it("registers its commands and a message and entry renderer for every Helm item type", async () => {
		const pi = fakePi();
		const helm = helmExt();
		disposers.push(() => helm.dispose());
		register(pi.pi, helm);
		assert.deepEqual([...pi.commands.keys()].sort(), [...UI_COMMANDS].sort());
		for (const type of Object.values(HELM_MESSAGE)) {
			assert.ok(pi.messageRenderers.has(type), `message renderer for ${type}`);
			assert.ok(pi.entryRenderers.has(type), `entry renderer for ${type}`);
		}
		assert.deepEqual([...pi.entryRenderers].sort(), [...RENDERED_TYPES].sort());
		assert.deepEqual([...pi.handlers.keys()], ["session_start"], "nothing connects before session_start");
	});

	it("TUI: sets a component widget and a footer status that follows helmd", async () => {
		const { c } = await setup("tui");
		assert.equal(typeof c.widgets.get(UI_KEYS.digestWidget), "function");
		await waitFor(() => c.statuses.get(UI_KEYS.digestStatus)?.includes("running"));
		// The fixture helmd counts from its threads: board-1 and warp-captain are running.
		assert.equal(c.statuses.get(UI_KEYS.digestStatus), "helm ⚑ 1 needs you · ● 2 running");
	});

	it("RPC: degrades the widget to plain lines and the dashboard to text", async () => {
		const { pi, c } = await setup("rpc");
		await waitFor(() => Array.isArray(c.widgets.get(UI_KEYS.digestWidget)));
		const lines = c.widgets.get(UI_KEYS.digestWidget) as string[];
		assert.match(lines[0]!, /^helm {2}1 needs you/);
		assert.ok(lines.every((l) => !l.includes("\x1b")));

		await pi.commands.get("helm")!.handler("", c.ctx);
		assert.equal(c.customCalls(), 0, "no custom component under RPC");
		const view = pi.entries.find((e) => e.type === UI_ENTRY.dashboard);
		assert.ok(view);
		assert.match((view.data.lines as string[]).join("\n"), /board-1 e2e flake — running/);
		assert.match(c.notes.at(-1)!.text, /Board @board/);
	});

	it("/needs: lists items as text under RPC, answers one by option label or text, and has a TUI shortcut", async () => {
		const world = w();
		world.captains[0]!.digest.needsYou[0]!.options = [
			{ label: "Merge", description: "CI is green" },
			{ label: "Wait" },
		];
		const { pi, c } = await setup("rpc", true, world);
		await waitFor(() => Array.isArray(c.widgets.get(UI_KEYS.digestWidget)));
		assert.ok(pi.shortcuts.has("alt+n"));
		await pi.commands.get("needs")!.handler("", c.ctx);
		const listed = c.notes.at(-1)!.text;
		assert.match(listed, /⚑ Board \(@board\) needs you[\s\S]*merge #41\?[\s\S]*- Merge: CI is green\n {2}- Wait/);
		await pi.commands.get("needs")!.handler("n0 merge", c.ctx);
		assert.match(world.calls.at(-1)!, /^needsYou.answer:\{"captainId":"board","itemId":"n0","option":"Merge"\}$/);
		assert.match(c.notes.at(-1)!.text, /Sent to Board\. It shows as answered until Board resolves it\./);
		await pi.commands.get("needs")!.handler("n0 after the release", c.ctx);
		assert.match(world.calls.at(-1)!, /"text":"after the release"/);
		await pi.commands.get("needs")!.handler("nope yes", c.ctx);
		assert.match(c.notes.at(-1)!.text, /No open needs-you item "nope"/);
		// The answered item shows in the widget once the digest event arrives.
		await waitFor(() => (c.widgets.get(UI_KEYS.digestWidget) as string[]).some((l) => l.startsWith("✓ Board")));
		const tui = fakeCtx("tui");
		await pi.commands.get("needs")!.handler("", tui.ctx);
		assert.equal(tui.customCalls(), 1, "the TUI opens the overlay");
	});

	it("activity: the TUI gets a component widget for it", async () => {
		const { c } = await setup("tui", true, { ...w(), activity: [] });
		assert.equal(typeof c.widgets.get(UI_KEYS.activityWidget), "function");
	});

	it("activity: plain lines under RPC while something runs, and /activity as text", async () => {
		const running: ThreadActivity = {
			threadId: "board-1",
			captainId: "board",
			role: "crew",
			name: "e2e flake",
			state: "running",
			runStartedAt: new Date(Date.now() - 125_000).toISOString(),
			doing: "running npx playwright test",
			doingSince: new Date().toISOString(),
			toolCalls: 4,
			costUsd: 0.5,
			recent: [{ at: new Date().toISOString(), text: "running npx playwright test", tool: "bash" }],
		};
		const { pi, c } = await setup("rpc", true, { ...w(), activity: [] });
		assert.equal(c.widgets.get(UI_KEYS.activityWidget), undefined, "nothing while nothing runs");
		fx.setActivity([running]);
		await waitFor(() => Array.isArray(c.widgets.get(UI_KEYS.activityWidget)));
		const lines = c.widgets.get(UI_KEYS.activityWidget) as string[];
		assert.match(lines[0]!, /^● board-1 e2e flake {2}running npx playwright test +2m · \$0\.50$/);
		fx.setActivity([]);
		await waitFor(() => c.widgets.get(UI_KEYS.activityWidget) === undefined);

		fx.setActivity([running]);
		await pi.commands.get("activity")!.handler("", c.ctx);
		assert.equal(c.customCalls(), 0);
		assert.match(c.notes.at(-1)!.text, /now: running npx playwright test · 4 tool calls/);
	});

	it("/digest and /thread put views into the thread", async () => {
		const { pi, c } = await setup("tui");
		await waitFor(() => c.statuses.get(UI_KEYS.digestStatus)?.includes("running"));

		await pi.commands.get("digest")!.handler("", c.ctx);
		const all = pi.entries.find((e) => e.type === UI_ENTRY.digest);
		assert.match(String(all?.data.markdown), /# Helm digest/);

		await pi.commands.get("digest")!.handler("@board", c.ctx);
		const one = pi.entries.filter((e) => e.type === UI_ENTRY.digest).at(-1);
		assert.equal(one?.data.captainId, "board");
		assert.match(String(one?.data.markdown), /# Board/);

		await pi.commands.get("thread")!.handler("board-1", c.ctx);
		const t = pi.entries.find((e) => e.type === UI_ENTRY.thread);
		assert.ok(t);
		assert.equal((t.data.thread as { id: string }).id, "board-1");
		assert.equal((t.data.items as unknown[]).length, 2);

		await pi.commands.get("digest")!.handler("nobody", c.ctx);
		assert.match(c.notes.at(-1)!.text, /No captain matches "nobody"/);

		await pi.commands.get("helm")!.handler("", c.ctx);
		assert.equal(c.customCalls(), 1, "TUI opens the overlay");
	});

	it("never breaks when helmd is unreachable: offline widget, commands explain", async () => {
		const { pi, c } = await setup("tui", false);
		await waitFor(() => c.statuses.get(UI_KEYS.digestStatus) === "helm offline", 5000);
		await pi.commands.get("digest")!.handler("", c.ctx);
		const view = pi.entries.find((e) => e.type === UI_ENTRY.digest);
		assert.match(String(view?.data.markdown), /helmd is not reachable/);
		await pi.commands.get("thread")!.handler("board-1", c.ctx);
		assert.equal(c.notes.at(-1)?.level, "warning");
		assert.match(c.notes.at(-1)!.text, /helmd is not reachable/);
	});

	it("stops cleanly on shutdown (like /reload) and a new instance starts again", async () => {
		const first = await setup("tui");
		await waitFor(() => first.c.statuses.get(UI_KEYS.digestStatus)?.includes("running"));
		await first.helm.dispose();
		const pi = fakePi();
		const helm = helmExt();
		disposers.push(() => helm.dispose());
		register(pi.pi, helm);
		const c = fakeCtx("tui");
		for (const h of pi.handlers.get("session_start") ?? []) await h({ reason: "reload" }, c.ctx);
		await waitFor(() => c.statuses.get(UI_KEYS.digestStatus)?.includes("running"));
	});
});

describe("dashboard messages", () => {
	const ctx = fakeCtx("tui").ctx;

	it("go through Dispatch's router when it runs: no second item, no direct send", async () => {
		const helm = {};
		const calls: unknown[] = [];
		setRouterLink(helm, {
			sendUserMessage: async (_ctx, req) => {
				calls.push(req);
				return { captainId: req.captainId, messageId: "m-1", delivery: "queued" };
			},
		});
		const pi = fakePi();
		const client = {
			request: async () => {
				throw new Error("the router sends, not the dashboard");
			},
		};
		// SAFETY: sendFromDashboard only calls request on the client.
		const status = await sendFromDashboard(pi.pi, helm, client as never, ctx, "board", "Board", "check CI");
		assert.equal(status, "sent to Board (queued)");
		assert.deepEqual(calls, [{ captainId: "board", text: "check CI", note: "/helm dashboard" }]);
		assert.deepEqual(pi.entries, [], "the router shows the routed item");
	});

	it("without the Dispatch module, send with an id and show the item once", async () => {
		const pi = fakePi();
		const sent: Array<{ method: string; params: Record<string, unknown> }> = [];
		const client = {
			request: async (method: string, params: Record<string, unknown>) => {
				sent.push({ method, params });
				return { captainId: "board", threadId: "board-captain", messageId: params.messageId, delivery: "started" };
			},
		};
		// SAFETY: sendFromDashboard only calls request on the client.
		const status = await sendFromDashboard(pi.pi, {}, client as never, ctx, "board", "Board", "check CI");
		assert.equal(status, "sent to Board (started)");
		assert.equal(sent.length, 1);
		assert.match(String(sent[0]?.params.messageId), /^m-/);
		assert.equal(pi.entries.length, 1);
		assert.equal(pi.entries[0]?.type, HELM_MESSAGE.routed);
		assert.equal(pi.entries[0]?.data.messageId, sent[0]?.params.messageId);
	});
});

describe("renderers", () => {
	it("render every item type, and survive missing or malformed details", async () => {
		const { renderHelmItem } = await import("../../src/extension/ui/renderers.ts");
		initTheme("dark"); // Markdown reads Pi's global theme, which Pi initializes before extensions render
		// SAFETY: renderers only call fg, bg and bold on the theme.
		const theme = {
			fg: (_c: string, t: string) => t,
			bg: (_c: string, t: string) => t,
			bold: (t: string) => t,
		} as unknown as Theme;
		const opts = { expanded: false, pad: 1 };
		const text = (type: string, details: unknown, fallback = "fallback") =>
			renderHelmItem(type, details, opts, theme, fallback)
				.render(60)
				.map((l) => stripTerminalSequences(l).trimEnd())
				.join("\n");

		assert.match(
			text(HELM_MESSAGE.routed, {
				messageId: "m1",
				text: "fix the flaky e2e test",
				captainId: "board",
				captainName: "Board",
				step: "classifier",
				classifier: "clef",
				confidence: 0.93,
				delivery: "queue",
			}),
			/fix the flaky e2e test[\s\S]*→ Board {2}clef 0\.93/,
		);
		// Images that went with it: a line under the message.
		const img = { id: "a".repeat(64), mimeType: "image/png", bytes: 1000, name: "shot.png", width: 1280, height: 720 };
		assert.match(
			text(HELM_MESSAGE.routed, {
				messageId: "m3",
				text: "this is broken",
				captainId: "board",
				captainName: "Board",
				step: "address",
				delivery: "queue",
				images: [img],
			}),
			/this is broken[\s\S]*🖼 1 image · shot\.png 1280×720[\s\S]*→ Board {2}addressed/,
		);
		const imageOnly = text(HELM_MESSAGE.routed, {
			messageId: "m4",
			text: "",
			captainId: "board",
			captainName: "Board",
			step: "address",
			delivery: "queue",
			images: [img, { ...img, name: "two.png" }],
		});
		assert.doesNotMatch(imageOnly, /fallback/);
		assert.match(imageOnly, /🖼 2 images · shot\.png 1280×720, two\.png 1280×720/);
		// An escalated message is already in the thread as the user's message: only the routing line.
		const escalated = text(HELM_MESSAGE.routed, {
			messageId: "m2",
			text: "polish the release notes",
			captainId: "docs",
			captainName: "Docs",
			step: "escalation",
			delivery: "queue",
		});
		assert.equal(escalated.trim(), "→ Docs  Dispatch model");
		assert.doesNotMatch(escalated, /polish/);
		assert.match(
			text(HELM_MESSAGE.routed, {
				messageId: "m2",
				text: "Polish the notes.",
				captainId: "docs",
				captainName: "Docs",
				step: "escalation",
				delivery: "queue",
				reworded: true,
			}).trim(),
			/^→ Docs {2}Dispatch model {2}"Polish the notes\."$/,
		);
		// /reroute: the line and a short quote on one line, not the message again.
		const moved = text(HELM_MESSAGE.routed, {
			messageId: "m1",
			text: `update the changelog ${"and more ".repeat(20)}`,
			captainId: "docs",
			captainName: "Docs",
			step: "command",
			delivery: "steer",
			rerouted: true,
			reroutedFrom: "Board",
		});
		assert.equal(moved.trim().split("\n").length, 1);
		assert.match(moved, /→ Docs {2}moved from Board · steer {2}"update the/);
		assert.match(moved, /…"/);
		assert.match(
			text(HELM_MESSAGE.reply, {
				captainId: "board",
				captainName: "Board",
				threadId: "board-captain",
				text: "I started on the",
				seq: 3,
				error: "overloaded",
			}),
			/Board {2}✗ incomplete: the run failed[\s\S]*I started on the[\s\S]*overloaded/,
		);
		assert.match(
			text(HELM_MESSAGE.needsYou, {
				captainId: "board",
				captainName: "Board",
				items: [{ id: "a", text: "merge #41 or #42?" }],
				added: [],
				changed: ["a"],
				seq: 4,
			}),
			/• merge #41 or #42\? {2}updated/,
		);
		assert.match(
			text(HELM_MESSAGE.reply, {
				captainId: "board",
				captainName: "Board",
				threadId: "board-captain",
				text: "Merged **#41**.",
				seq: 3,
				catchUp: true,
			}),
			/Board {2}while you were away[\s\S]*Merged #41\./,
		);
		const needs = text(HELM_MESSAGE.needsYou, {
			captainId: "board",
			captainName: "Board",
			items: [
				{ id: "a", text: "merge #41?" },
				{ id: "b", text: "approve retry policy" },
			],
			added: ["b"],
			seq: 4,
		});
		assert.match(needs, /⚑ Board needs you/);
		assert.match(needs, /• approve retry policy {2}new/);
		assert.equal(
			text(HELM_MESSAGE.needsYou, { captainId: "board", captainName: "Board", items: [], added: [], seq: 5 }).trim(),
			"",
		);
		assert.match(text(HELM_MESSAGE.notice, { level: "error", text: "classifier down" }), /✗ classifier down/);
		assert.match(
			text(UI_ENTRY.digest, { title: "all", markdown: "# Helm digest\n\nhello", fetchedAt: "" }),
			/Helm digest[\s\S]*hello/,
		);
		assert.match(
			text(UI_ENTRY.thread, {
				thread: thread("board-1", "board", "e2e", "running"),
				items: [{ entryId: "1", timestamp: "", role: "user", text: "go" }],
				fetchedAt: "",
			}),
			/board-1 · e2e[\s\S]*user\n\s*go/,
		);

		// Missing or malformed details fall back to the content text.
		for (const type of RENDERED_TYPES) {
			assert.match(text(type, undefined, "plain content"), /plain content/, type);
			assert.doesNotThrow(() => text(type, { items: "nope", thread: 5, lines: 7, text: 9 }));
		}
		assert.match(text("unknown-type", {}, "x"), /\[unknown-type\] x/);
	});
});
