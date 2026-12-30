/**
 * Helm extension, ui module (WP4): what the user sees in Orchestrator.
 *
 * - The digest widget above the editor and the footer status (`UI_KEYS`), kept current from
 *   helmd events by `UiSync`.
 * - `/digest [agent]`, `/helm` (dashboard overlay; a text dashboard under an RPC host),
 *   `/thread <id>` (`UI_COMMANDS`).
 * - Message and entry renderers for the Orchestrator module's items (`HELM_MESSAGE`) and our own views.
 *
 * Nothing here opens a socket or starts a timer during the extension factory: the sync starts in
 * `session_start` and stops on shutdown (`helm.onShutdown`). Every handler catches its own
 * errors, so helmd being down, a dropped socket, or a `/reload` never breaks Orchestrator.
 */

import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ThreadReadResult } from "../../protocol/methods.ts";
import type { AgentDigest, Thread } from "../../protocol/model.ts";
import { indexRecords, type NeedsYouRecordIndex } from "../../protocol/needs-you.ts";
import type { HelmExtension } from "../context.ts";
import { HELM_MESSAGE, type HelmRoutedDetails, UI_COMMANDS, UI_KEYS } from "../shared/messages.ts";
import { routerLink } from "../shared/router-link.ts";
import { activityText, formatActivityWidget } from "./activity-model.ts";
import { ActivitySync } from "./activity-sync.ts";
import { ActivityView, ActivityWidget } from "./activity-widget.ts";
import { type DashboardActions, HelmDashboard } from "./dashboard.ts";
import {
	buildDashboardRows,
	buildThreadDetail,
	type DashboardRow,
	dashboardText,
	threadText,
} from "./dashboard-model.ts";
import { agentCompletions, matchAgents, matchThreads, threadCompletions } from "./match.ts";
import { setNeedsLookup } from "./needs-card.ts";
import { NEEDS_SHORTCUT, type NeedEntry, needEntries, needsText } from "./needs-model.ts";
import { type NeedsActions, NeedsView } from "./needs-view.ts";
import {
	type DashboardViewData,
	type DigestViewData,
	registerRenderers,
	type ThreadViewData,
	UI_ENTRY,
} from "./renderers.ts";
import { type SyncClient, UiSync } from "./sync.ts";
import { ago, themeStyle } from "./text.ts";
import { DigestWidget, RPC_WIDTH, widgetLines } from "./widget.ts";
import { footerStatus } from "./widget-model.ts";

/** Transcript items `/thread` prints, and the dashboard tail reads. */
const THREAD_PRINT_LIMIT = 20;
const DASHBOARD_READ_LIMIT = 40;
/** Coalescing delay for plain widget updates sent to an RPC host. */
const RPC_PUSH_MS = 250;

class OfflineError extends Error {}

/** Everything that lives for one session runtime. */
class DispatchUi {
	readonly sync: UiSync;
	readonly activity: ActivitySync;
	private readonly ctx: ExtensionContext;
	private offSync: (() => void) | undefined;
	private rpcTimer: NodeJS.Timeout | undefined;
	private lastRpcLines = "";
	private lastRpcActivity = "";
	private offActivity: (() => void) | undefined;
	private lastStatus = "";
	private stopped = false;

	constructor(helm: HelmExtension, ctx: ExtensionContext) {
		this.ctx = ctx;
		this.sync = new UiSync({ client: () => helm.client(), stoppedOnPurpose: () => existsSync(helm.paths.stopped) });
		this.activity = new ActivitySync(() => helm.client());
	}

	start(): void {
		const ctx = this.ctx;
		if (ctx.hasUI) {
			if (ctx.mode === "tui") {
				this.safe(() =>
					ctx.ui.setWidget(UI_KEYS.digestWidget, (tui, theme) => new DigestWidget(tui, theme, this.sync)),
				);
				this.safe(() =>
					ctx.ui.setWidget(UI_KEYS.activityWidget, (tui, theme) => new ActivityWidget(tui, theme, this.activity)),
				);
				// Needs-you cards in the thread follow their items; the digest widget's
				// requestRender on every picture change redraws them.
				setNeedsLookup(() => this.needsLookup());
			} else {
				this.offActivity = this.activity.onChange(() => this.publishActivity());
			}
			this.offSync = this.sync.onChange(() => this.publish());
			this.publish();
		}
		this.sync.start();
		this.activity.start();
	}

	/** Under an RPC host: the activity lines as a plain string widget (helmd already throttles). */
	private publishActivity(): void {
		if (this.stopped) return;
		const lines = formatActivityWidget(this.activity.threads, RPC_WIDTH, Date.now());
		const key = lines.join("\n");
		if (key === this.lastRpcActivity) return;
		this.lastRpcActivity = key;
		this.safe(() => this.ctx.ui.setWidget(UI_KEYS.activityWidget, lines.length ? lines : undefined));
	}

	private recordIndex: { from: unknown; index: NeedsYouRecordIndex } | undefined;

	/** What the needs-you cards look their items up in, once there is a picture. */
	private needsLookup(): { agents: AgentDigest[]; records: NeedsYouRecordIndex } | undefined {
		const snap = this.sync.snapshot;
		if (snap.syncedAt === undefined) return undefined;
		let cached = this.recordIndex;
		if (!cached || cached.from !== snap.needsHistory) {
			cached = { from: snap.needsHistory, index: indexRecords(snap.needsHistory) };
			this.recordIndex = cached;
		}
		return { agents: snap.agents, records: cached.index };
	}

	async stop(): Promise<void> {
		if (this.stopped) return;
		this.stopped = true;
		setNeedsLookup(undefined);
		if (this.rpcTimer) clearTimeout(this.rpcTimer);
		this.offSync?.();
		this.offActivity?.();
		await Promise.all([this.sync.stop(), this.activity.stop()]);
	}

	/** Push the footer status (both modes) and, under RPC, the plain widget lines. */
	private publish(): void {
		if (this.stopped) return;
		const ctx = this.ctx;
		const tui = ctx.mode === "tui";
		const status = footerStatus(this.sync.snapshot, tui ? themeStyle(ctx.ui.theme) : undefined);
		if (status !== this.lastStatus) {
			this.lastStatus = status;
			this.safe(() => ctx.ui.setStatus(UI_KEYS.digestStatus, status));
		}
		if (!tui && !this.rpcTimer) {
			this.rpcTimer = setTimeout(() => {
				this.rpcTimer = undefined;
				if (this.stopped) return;
				const lines = widgetLines(this.sync.snapshot, RPC_WIDTH);
				const key = lines.join("\n");
				if (key === this.lastRpcLines) return;
				this.lastRpcLines = key;
				this.safe(() => ctx.ui.setWidget(UI_KEYS.digestWidget, lines));
			}, RPC_PUSH_MS);
			this.rpcTimer.unref?.();
		}
	}

	/** A UI call on a context that may have gone stale (session replaced); never throws. */
	private safe(fn: () => void): void {
		try {
			fn();
		} catch {
			// stale context or a host without that UI method
		}
	}

	client(): SyncClient {
		const client = this.sync.connectedClient();
		if (!client) throw new OfflineError(this.offlineText());
		return client;
	}

	offlineText(): string {
		const snap = this.sync.snapshot;
		if (snap.stoppedOnPurpose) return "helmd was stopped (helm daemon stop); `helm daemon start` brings it back.";
		if (snap.syncedAt === undefined) return `helmd is not reachable${snap.error ? ` (${snap.error})` : ""}; retrying.`;
		return `helmd is not reachable; showing what was known ${ago(snap.syncedAt, Date.now())} ago.`;
	}

	async threads(): Promise<Thread[]> {
		return (await this.sync.refreshThreads()) ?? this.sync.snapshot.threads ?? [];
	}

	agents(): AgentDigest[] {
		return this.sync.snapshot.agents;
	}
}

export function register(pi: ExtensionAPI, helm: HelmExtension): void {
	let ui: DispatchUi | undefined;

	const startUi = (ctx: ExtensionContext): DispatchUi => {
		if (!ui) {
			ui = new DispatchUi(helm, ctx);
			ui.start();
		}
		return ui;
	};

	registerRenderers(pi);

	pi.on("session_start", (_event, ctx) => {
		try {
			// Print and JSON modes have nothing to draw; the commands still connect on first use.
			if (ctx.hasUI) startUi(ctx);
		} catch {
			// never break session startup
		}
	});

	helm.onShutdown(async () => {
		const current = ui;
		ui = undefined;
		await current?.stop();
	});

	/** Put a view into the Orchestrator thread. Entries stay out of the model's context. */
	const show: Show = (ctx, type, data, text) => {
		pi.appendEntry(type, data);
		// RPC hosts do not run renderers: give them the text too.
		if (ctx.mode !== "tui" && ctx.hasUI) ctx.ui.notify(text, "info");
	};

	const fail = (ctx: ExtensionContext, error: unknown): void => {
		const text = error instanceof Error ? error.message : String(error);
		if (ctx.hasUI) ctx.ui.notify(text, error instanceof OfflineError ? "warning" : "error");
	};

	const [digestCmd, helmCmd, threadCmd, activityCmd, needsCmd] = UI_COMMANDS;

	pi.registerCommand(needsCmd, {
		description: `Answer what agents need from you (/needs [item] [answer]; also ${NEEDS_SHORTCUT})`,
		getArgumentCompletions: (prefix) => {
			const items = needEntries(ui?.agents() ?? [])
				.filter((e) => e.item.id.startsWith(prefix.trim()))
				.map((e) => ({ value: e.item.id, label: e.item.id, description: `${e.agentName}: ${e.item.text}` }));
			return items.length ? items : null;
		},
		handler: async (args, ctx) => {
			try {
				await needsCommand(startUi(ctx), ctx, args.trim(), show);
			} catch (error) {
				fail(ctx, error);
			}
		},
	});

	pi.registerShortcut(NEEDS_SHORTCUT, {
		description: "Open what agents need from you (/needs)",
		handler: async (ctx) => {
			try {
				if (ctx.mode !== "tui") return;
				await needsCommand(startUi(ctx), ctx, "", show);
			} catch (error) {
				fail(ctx, error);
			}
		},
	});

	pi.registerCommand(digestCmd, {
		description: "Show the Helm digest: all agents, or one (/digest <agent>)",
		getArgumentCompletions: (prefix) => {
			const items = agentCompletions(ui?.agents() ?? [], prefix);
			return items.length ? items : null;
		},
		handler: async (args, ctx) => {
			try {
				await digestCommand(startUi(ctx), ctx, args.trim(), show);
			} catch (error) {
				fail(ctx, error);
			}
		},
	});

	pi.registerCommand(helmCmd, {
		description: "Open the Helm dashboard: agents, threads, transcripts; message, stop, archive",
		handler: async (_args, ctx) => {
			try {
				await helmCommand(pi, helm, startUi(ctx), ctx, show);
			} catch (error) {
				fail(ctx, error);
			}
		},
	});

	pi.registerCommand(activityCmd, {
		description: "Show what running agents and threads are doing now (/activity [thread] for one thread's steps)",
		getArgumentCompletions: (prefix) => {
			const items = threadCompletions(ui?.sync.snapshot.threads ?? [], prefix);
			return items.length ? items : null;
		},
		handler: async (args, ctx) => {
			try {
				await activityCommand(startUi(ctx), ctx, args.trim());
			} catch (error) {
				fail(ctx, error);
			}
		},
	});

	pi.registerCommand(threadCmd, {
		description: "Show a thread's recent transcript (/thread <id>)",
		getArgumentCompletions: (prefix) => {
			const items = threadCompletions(ui?.sync.snapshot.threads ?? [], prefix);
			return items.length ? items : null;
		},
		handler: async (args, ctx) => {
			try {
				await threadCommand(startUi(ctx), ctx, args.trim(), show);
			} catch (error) {
				fail(ctx, error);
			}
		},
	});
}

/**
 * `/activity [thread]`: what running threads are doing. In the TUI a live overlay (Enter shows a
 * thread's steps); elsewhere the same as text through `ui.notify` (nothing goes into the thread).
 */
async function activityCommand(ui: DispatchUi, ctx: ExtensionCommandContext, arg: string): Promise<void> {
	ui.client(); // fail fast when offline
	if (ui.activity.unsupported)
		throw new Error("This helmd has no activity yet; restart it (helm daemon stop, then start).");
	let threadId: string | undefined;
	if (arg) {
		const matches = matchThreads(await ui.threads(), ui.agents(), arg);
		threadId = matches.length === 1 ? matches[0]?.id : matches.length === 0 ? arg : undefined;
		if (!threadId) {
			const chosen = await pick(ctx, "Which thread?", matches, (t) => `${t.id} · ${t.name} · ${t.state}`);
			if (!chosen) return;
			threadId = chosen.id;
		}
	}
	if (ctx.mode === "tui") {
		await ctx.ui.custom<void>(
			(tui, theme, keybindings, done) => new ActivityView(tui, theme, keybindings, ui.activity, () => done(), threadId),
			{ overlay: true, overlayOptions: { width: "88%", minWidth: 40, maxHeight: "85%", anchor: "center" } },
		);
		return;
	}
	const threads = threadId ? await ui.activity.get(threadId) : await ui.activity.get();
	if (ctx.hasUI) ctx.ui.notify(activityText(threads, Date.now(), threadId !== undefined).join("\n"), "info");
}

/** Answer one item through helmd; the confirmation the overlay and the command show. */
async function answerNeed(
	ui: DispatchUi,
	entry: NeedEntry,
	answer: { option?: string; text?: string },
): Promise<string> {
	const params: { agentId: string; itemId: string; option?: string; text?: string; mergeCommit?: string } = {
		agentId: entry.agentId,
		itemId: entry.item.id,
	};
	if (answer.option) params.option = answer.option;
	if (answer.text) params.text = answer.text;
	const { merge } = entry.item;
	if (merge && !merge.state && answer.option === merge.option) params.mergeCommit = merge.commit;
	const result = await ui.client().request("needsYou.answer", params);
	if (result.item.merge?.state === "merging")
		return `Merging ${result.item.merge.branch} into ${result.item.merge.into}…`;
	// The overlay and the widget update from the digest.changed event that follows.
	const kept = result.send.delivery === "waiting" ? " (kept for its next run)" : "";
	return `Sent to ${entry.agentName}${kept}.`;
}

/**
 * `/needs [item] [answer…]` and its shortcut. No argument: the overlay with every item (text
 * through \`ui.notify\` outside the TUI). An item id: the overlay on that item. An id and words:
 * answer at once, as the option whose label the words match, else as text.
 */
async function needsCommand(ui: DispatchUi, ctx: ExtensionContext, arg: string, show: Show): Promise<void> {
	const [ref = "", ...words] = arg.split(/\s+/).filter(Boolean);
	const entries = needEntries(ui.agents());
	const entry = ref ? entries.find((e) => e.item.id === ref) : undefined;
	if (ref && !entry) throw new Error(`No open needs-you item "${ref}". /needs lists them.`);
	if (entry && words.length > 0) {
		const said = words.join(" ");
		const option = entry.item.options?.find((o) => o.label.toLowerCase() === said.toLowerCase());
		const text = await answerNeed(ui, entry, option ? { option: option.label } : { text: said });
		if (ctx.hasUI) ctx.ui.notify(text, "info");
		return;
	}
	if (ctx.mode !== "tui") {
		const lines = needsText(entry ? [entry] : entries, Date.now());
		if (ctx.hasUI) ctx.ui.notify(lines.join("\n"), "info");
		return;
	}
	const actions: NeedsActions = {
		snapshot: () => ui.sync.snapshot,
		onChange: (listener) => ui.sync.onChange(() => listener()),
		answer: (e, answer) => answerNeed(ui, e, answer),
		showThread: (threadId) => {
			void printThread(ui, ctx, threadId, show).catch((error: unknown) => {
				if (ctx.hasUI) ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
			});
		},
	};
	await ctx.ui.custom<string | undefined>(
		(tui, theme, keybindings, done) =>
			new NeedsView(tui, theme, keybindings, actions, done, entry ? { itemId: entry.item.id } : {}),
		{ overlay: true, overlayOptions: { width: "80%", minWidth: 40, maxHeight: "80%", anchor: "center" } },
	);
}

/** Data of one of our view entries (`UI_ENTRY`). */
type ViewData = DigestViewData | ThreadViewData | DashboardViewData;
type Show = (ctx: ExtensionContext, type: string, data: ViewData, text: string) => void;

async function pick<T>(ctx: ExtensionCommandContext, title: string, options: T[], label: (t: T) => string) {
	if (options.length === 1) return options[0];
	if (!ctx.hasUI || options.length === 0) return undefined;
	const labels = options.map(label);
	const choice = await ctx.ui.select(title, labels);
	return choice === undefined ? undefined : options[labels.indexOf(choice)];
}

async function digestCommand(ui: DispatchUi, ctx: ExtensionCommandContext, arg: string, show: Show): Promise<void> {
	let agentId: string | undefined;
	if (arg) {
		const matches = matchAgents(ui.agents(), arg);
		if (matches.length === 0) throw new Error(`No agent matches "${arg}".`);
		const chosen = await pick(ctx, `Which agent?`, matches, (c) => `${c.name} (${c.agentId})`);
		if (!chosen) return;
		agentId = chosen.agentId;
	}
	let markdown: string;
	try {
		const client = ui.client();
		markdown = (await client.request("digest.get", agentId ? { agentId } : {})).markdown;
	} catch (error) {
		if (!(error instanceof OfflineError)) throw error;
		// Offline: show the last picture we have, marked as such.
		const snap = ui.sync.snapshot;
		const agents = snap.agents.filter((c) => !agentId || c.agentId === agentId);
		const rows = buildDashboardRows(agents, [], Date.now());
		markdown = [`_${ui.offlineText()}_`, "", ...dashboardText(rows).map((line) => `- ${line}`)].join("\n");
	}
	const data: DigestViewData = { title: agentId ?? "all", markdown, fetchedAt: new Date().toISOString() };
	if (agentId) data.agentId = agentId;
	show(ctx, UI_ENTRY.digest, data, markdown);
}

async function readThreadView(ui: DispatchUi, threadId: string, limit: number): Promise<ThreadReadResult> {
	return ui.client().request("thread.read", { threadId, transcript: true, limit });
}

async function printThread(ui: DispatchUi, ctx: ExtensionContext, threadId: string, show: Show): Promise<void> {
	const result = await readThreadView(ui, threadId, THREAD_PRINT_LIMIT);
	const items = result.transcript?.items ?? [];
	const data: ThreadViewData = { thread: result.thread, items, fetchedAt: new Date().toISOString() };
	if (result.transcript?.truncated) data.truncated = true;
	const text = threadText(buildThreadDetail(result.thread, items, Date.now())).join("\n");
	show(ctx, UI_ENTRY.thread, data, text);
}

async function threadCommand(ui: DispatchUi, ctx: ExtensionCommandContext, arg: string, show: Show): Promise<void> {
	ui.client(); // fail fast when offline
	const threads = await ui.threads();
	let chosen: Thread | undefined;
	if (arg) {
		const matches = matchThreads(threads, ui.agents(), arg);
		// An id we do not list (archived, or just created) may still be readable.
		if (matches.length === 0) return printThread(ui, ctx, arg, show);
		chosen = await pick(ctx, "Which thread?", matches, (t) => `${t.id} · ${t.name} · ${t.state}`);
	} else {
		if (threads.length === 0) throw new Error("No threads yet.");
		chosen = await pick(ctx, "Show which thread?", threads, (t) => `${t.id} · ${t.name} · ${t.state}`);
	}
	if (chosen) await printThread(ui, ctx, chosen.id, show);
}

/**
 * The user messages an agent from the dashboard. Through Orchestrator's router when Orchestrator
 * module runs in this process (it always does in a Orchestrator): one routed item in the thread (so the
 * agent's reply there has its context), a `routing.log` decision (step "command"), and `/reroute`
 * can move it. Without it, send and show the item here. Returns the dashboard's status text.
 */
export async function sendFromDashboard(
	pi: Pick<ExtensionAPI, "appendEntry">,
	helm: WeakKey,
	client: Pick<SyncClient, "request">,
	ctx: ExtensionContext,
	agentId: string,
	name: string,
	text: string,
): Promise<string> {
	const link = routerLink(helm);
	if (link) {
		const result = await link.sendUserMessage(ctx, { agentId, text, note: "/helm dashboard" });
		return `sent to ${name} (${result.kept ? "kept for its next run" : result.delivery})`;
	}
	const messageId = `m-${randomUUID()}`;
	const result = await client.request("agent.send", { agentId, text, fromUser: true, messageId });
	const details: HelmRoutedDetails = {
		messageId: result.messageId,
		text,
		agentId,
		agentName: name,
		step: "command",
		delivery: "queue",
	};
	pi.appendEntry(HELM_MESSAGE.routed, details);
	return `sent to ${name} (${result.delivery})`;
}

function dashboardActions(
	pi: ExtensionAPI,
	helm: HelmExtension,
	ui: DispatchUi,
	ctx: ExtensionContext,
	show: Show,
): DashboardActions {
	return {
		snapshot: () => ui.sync.snapshot,
		onChange: (listener) => ui.sync.onChange(() => listener()),
		refreshThreads: () => ui.sync.refreshThreads(),
		readThread: (threadId) => readThreadView(ui, threadId, DASHBOARD_READ_LIMIT),
		send: async (row: DashboardRow, text: string) => {
			const client = ui.client();
			if (row.kind === "agent") {
				const agent = ui.agents().find((c) => c.agentId === row.agentId);
				return sendFromDashboard(pi, helm, client, ctx, row.agentId, agent?.name ?? row.agentId, text);
			}
			const result = await client.request("thread.send", { threadId: row.threadId, text });
			return `sent to ${row.threadId} (${result.delivery})`;
		},
		stop: async (threadId) => {
			const { thread } = await ui.client().request("thread.stop", { threadId });
			return `${threadId} is ${thread.state}`;
		},
		archive: async (threadId) => {
			await ui.client().request("thread.archive", { threadId });
			await ui.sync.refreshThreads();
			return `archived ${threadId} (worktree kept)`;
		},
		printThread: (threadId) => {
			void printThread(ui, ctx, threadId, show).catch((error: unknown) => {
				if (ctx.hasUI) ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
			});
		},
	};
}

async function helmCommand(
	pi: ExtensionAPI,
	helm: HelmExtension,
	ui: DispatchUi,
	ctx: ExtensionCommandContext,
	show: Show,
): Promise<void> {
	if (ctx.mode === "tui") {
		const actions = dashboardActions(pi, helm, ui, ctx, show);
		await ctx.ui.custom<string | undefined>(
			(tui, theme, keybindings, done) => new HelmDashboard(tui, theme, keybindings, actions, done),
			{ overlay: true, overlayOptions: { width: "92%", minWidth: 40, maxHeight: "90%", anchor: "center" } },
		);
		return;
	}
	// RPC host (no custom components): a text dashboard.
	let header = "";
	try {
		ui.client();
		await ui.threads();
	} catch (error) {
		if (!(error instanceof OfflineError)) throw error;
		header = ui.offlineText();
	}
	const snap = ui.sync.snapshot;
	const lines = [
		...(header ? [header] : []),
		...widgetLines(snap, RPC_WIDTH).slice(0, 1),
		...dashboardText(buildDashboardRows(snap.agents, snap.threads ?? [], Date.now())),
		"",
		"/thread <id> shows a transcript; /to <agent> <message> sends one.",
	];
	const data: DashboardViewData = { lines, fetchedAt: new Date().toISOString() };
	show(ctx, UI_ENTRY.dashboard, data, lines.join("\n"));
}
