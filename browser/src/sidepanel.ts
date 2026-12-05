/**
 * The side panel (DESIGN.md "Browser extension"): a composer that sends every message to Dispatch
 * as the user's message, with a `[browser]` block (the page, the picked elements, and the captain the
 * native host matched, as a routing hint), and the browser's exchanges from the Dispatch transcript:
 * each message, where the router sent it ("→ Helm"), and the reply (the captain's, or Dispatch's).
 */

import { splitBrowserContext } from "../../src/browser/context-block.ts";
import type { BrowserMethods, BrowserPush, ConversationItem } from "../../src/browser/messages.ts";
import { isSlashCommand } from "./compose-text.ts";
import { Composer } from "./composer.ts";
import { type ConsoleError, composeMessage, type PageContext, type PickedElement } from "./context.ts";
import { HostError, NativeLink } from "./native.ts";
import { PANEL_PORT, type ToPanel, UPDATED_KEY, type UpdatedNote, updatedNoteText } from "./update.ts";

declare const HELM_BUILD_ID: string;

/** `chrome.storage.local` keys: the unsent draft (it survives the panel closing and self-updates), and sent messages for ↑. */
const DRAFT_KEY = "helmDraft";
const HISTORY_KEY = "helmHistory";

type MatchResult = BrowserMethods["match"]["result"];

interface Tab {
	id: number;
	windowId: number;
	url: string;
	title: string;
}

/** A message sent from the panel, or a captain's reply pushed by helmd, shown until the transcript has it. */
interface LiveItem {
	role: "user" | "captain";
	text: string;
	timestamp: string;
	/** Captain replies: who sent it. */
	from?: string;
	/** Sent messages: "sending" until Dispatch took it. */
	status?: "sending" | "sent";
	failed?: string;
}

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const els = {
	status: $("status"),
	matchLine: $("match-line"),
	conversation: $("conversation"),
	picked: $("picked"),
	pick: $<HTMLButtonElement>("pick"),
	optScreenshot: $<HTMLInputElement>("opt-screenshot"),
	optConsole: $<HTMLInputElement>("opt-console"),
	optContext: $<HTMLInputElement>("opt-context"),
	input: $<HTMLTextAreaElement>("input"),
	mentions: $("mentions"),
	address: $("address"),
	attachments: $("attachments"),
	send: $<HTMLButtonElement>("send"),
	error: $("error"),
	notice: $("notice"),
	noticeText: $("notice-text"),
	noticeAction: $<HTMLButtonElement>("notice-action"),
	noticeClose: $<HTMLButtonElement>("notice-close"),
};

const state: {
	tab?: Tab;
	match?: MatchResult;
	conversation: ConversationItem[];
	live: LiveItem[];
	picked: PickedElement[];
	picking: boolean;
	subscribed: boolean;
	/** Until when the panel polls the transcript for a reply (epoch ms). */
	waitUntil: number;
} = { conversation: [], live: [], picked: [], picking: false, subscribed: false, waitUntil: 0 };

const link = new NativeLink({
	onPush: (push) => onPush(push),
	onDisconnect: (message) => {
		state.subscribed = false;
		setStatus("err", hostHelp(message));
	},
});

function hostHelp(message: string): string {
	if (/not found|forbidden/i.test(message)) return "native host missing: run `helm browser install`";
	return message;
}

function setStatus(kind: "ok" | "err" | "wait", text: string): void {
	els.status.className = `status ${kind === "wait" ? "" : kind}`;
	els.status.textContent = text;
	els.status.title = text;
}

function showError(message: string): void {
	els.error.textContent = message;
}

function showNotice(text: string, action?: { label: string; run: () => void }): void {
	els.noticeText.textContent = text;
	els.noticeAction.hidden = !action;
	els.noticeAction.textContent = action?.label ?? "";
	els.noticeAction.onclick = action ? () => action.run() : null;
	els.notice.hidden = false;
}
els.noticeClose.addEventListener("click", () => {
	els.notice.hidden = true;
});

// --- the composer (Dispatch's: `@` mentions, Enter to send, ↑ history, pasted images) ---

const composer = new Composer(
	{ input: els.input, list: els.mentions, address: els.address, attachments: els.attachments },
	{
		mentions: (text, cursor) => link.request("mentions", { text, cursor }),
		submit: () => void send(),
		changed: () => saveDraft(),
		historyChanged: (entries) => void chrome.storage.local.set({ [HISTORY_KEY]: entries }).catch(() => undefined),
		error: showError,
	},
);

let draftTimer: ReturnType<typeof setTimeout> | undefined;
/** Keep the unsent text and picked elements (not the images: storage is small) across reloads. */
function saveDraft(): void {
	clearTimeout(draftTimer);
	draftTimer = setTimeout(() => {
		const draft = { text: composer.text, picked: state.picked, url: state.tab?.url };
		void chrome.storage.local.set({ [DRAFT_KEY]: draft }).catch(() => undefined);
	}, 200);
}

async function restore(): Promise<void> {
	const stored = await chrome.storage.local
		.get([DRAFT_KEY, HISTORY_KEY, UPDATED_KEY])
		.catch(() => ({}) as Record<string, unknown>);
	const history = stored[HISTORY_KEY];
	if (Array.isArray(history)) composer.restoreHistory(history.map(String));
	const draft = stored[DRAFT_KEY] as { text?: string; picked?: PickedElement[]; url?: string } | undefined;
	if (draft?.text && !composer.text) composer.setText(draft.text);
	if (draft?.picked?.length) restoredPicked = { url: draft.url, picked: draft.picked };
	const note = updatedNoteText(stored[UPDATED_KEY] as UpdatedNote | undefined);
	if (note) showNotice(note);
	if (stored[UPDATED_KEY]) void chrome.storage.local.remove(UPDATED_KEY).catch(() => undefined);
}

// The service worker reloads the extension when helmd rebuilt it, but not under an open panel:
// it says so here, and reloads when the panel closes (or now, on request).
const worker = chrome.runtime.connect({ name: PANEL_PORT });
worker.onMessage.addListener((message: ToPanel) => {
	if (message.type !== "update-ready") return;
	showNotice("A new version of the Helm extension is ready; it loads when you close this panel.", {
		label: "Reload now",
		run: () => {
			saveDraft();
			setTimeout(() => worker.postMessage({ type: "reload-now" }), 250);
		},
	});
});
document.documentElement.dataset.build = HELM_BUILD_ID;

// Stored per-origin captain choices are from the panel's old captain picker: drop them.
void chrome.storage.local.remove("overrides").catch(() => undefined);

// --- loading ---

/**
 * The page the panel is about: the active tab of the panel's window. When the panel page is open
 * as a tab of its own (popped out, or in the E2E smoke test), the most recently used web page tab.
 */
async function currentTab(): Promise<Tab | undefined> {
	const self = await chrome.tabs.getCurrent();
	let tab: chrome.tabs.Tab | undefined;
	if (self) {
		const tabs = await chrome.tabs.query({});
		tab = tabs
			.filter((t) => t.id !== self.id && t.url && !t.url.startsWith("chrome-extension:"))
			.sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0))[0];
	} else {
		const win = await chrome.windows.getCurrent();
		[tab] = await chrome.tabs.query({ active: true, windowId: win.id });
	}
	if (!tab?.id || tab.url === undefined) return undefined;
	return { id: tab.id, windowId: tab.windowId, url: tab.url, title: tab.title ?? "" };
}

let loadSeq = 0;
/** Picked elements from the saved draft, until the first tab load decides whether they apply. */
let restoredPicked: { url?: string; picked: PickedElement[] } | undefined;

async function loadTab(): Promise<void> {
	const seq = ++loadSeq;
	const tab = await currentTab();
	if (seq !== loadSeq) return;
	const sameUrl = tab && state.tab && tab.url === state.tab.url && tab.id === state.tab.id;
	state.tab = tab;
	if (sameUrl) return;
	if (!state.picking) {
		// The restored draft's elements belong to the page they were picked on.
		state.picked = restoredPicked && restoredPicked.url === tab?.url ? restoredPicked.picked : [];
		restoredPicked = undefined;
	}
	renderPicked();
	try {
		const hello = await link.request("hello");
		setStatus(hello.connected ? "ok" : "err", hello.connected ? "connected" : "helmd offline");
		if (!state.subscribed) {
			await link.request("subscribe");
			state.subscribed = true;
		}
		const match = tab ? await link.request("match", { url: tab.url }) : undefined;
		if (seq !== loadSeq) return;
		state.match = match;
		renderMatch();
		await refreshConversation();
	} catch (error) {
		setStatus("err", hostHelp((error as Error).message));
		state.match = undefined;
		renderMatch();
	}
}

let refreshSeq = 0;

async function refreshConversation(): Promise<void> {
	const seq = ++refreshSeq;
	try {
		const { items } = await link.request("conversation", { limit: 40 });
		if (seq !== refreshSeq) return;
		state.conversation = items;
		state.live = state.live.filter((item) => item.failed || !inTranscript(item, items));
		renderConversation();
	} catch (error) {
		showError((error as Error).message);
	}
}

/** What the user typed, without the `[browser]` block. */
function typedText(text: string): string {
	return (splitBrowserContext(text)?.body ?? text).trim();
}

/** Whether the transcript has caught up with a live item (pushed replies may be cut). */
function inTranscript(item: LiveItem, conversation: ConversationItem[]): boolean {
	if (item.role === "user") {
		const typed = typedText(item.text);
		return conversation.some((c) => c.role === "user" && typedText(c.text) === typed);
	}
	const text = item.text.trim().replace(/…$/, "");
	return conversation.some((c) => c.role !== "user" && c.text.trim().startsWith(text));
}

/** Whether the last message sent from here still waits for its reply. */
function awaitingReply(): boolean {
	if (state.live.some((i) => i.role === "user" && !i.failed)) return true;
	const last = state.conversation.at(-1);
	return last?.role === "user";
}

let refreshTimer: ReturnType<typeof setTimeout> | undefined;
function scheduleRefresh(ms = 250): void {
	clearTimeout(refreshTimer);
	refreshTimer = setTimeout(() => {
		void refreshConversation().then(() => {
			// Dispatch's own reply and the routing label come from the transcript: poll while waiting.
			if (awaitingReply() && Date.now() < state.waitUntil) scheduleRefresh(1500);
			else renderConversation();
		});
	}, ms);
}

function onPush(push: BrowserPush): void {
	if (push.push === "status") {
		setStatus(push.status === "connected" ? "ok" : "err", push.status === "connected" ? "connected" : "helmd offline");
		if (push.status === "connected") scheduleRefresh();
		return;
	}
	const event = push.event;
	if (event.type !== "captain.reply" || !event.text.trim()) return;
	// A reply to a message sent from the browser: show it now, the transcript follows.
	// A later answer to an open question names the message in `question.messageId`.
	const ids = new Set(
		[
			event.inReplyTo,
			...(event.inReplyToAll ?? []),
			event.question?.status === "answered" ? event.question.messageId : undefined,
		].filter(Boolean),
	);
	const mine = state.conversation.some((c) => c.role === "user" && c.messageId && ids.has(c.messageId));
	if (mine) {
		const from = state.conversation.find((c) => c.captainId === event.captainId)?.from;
		const item: LiveItem = { role: "captain", text: event.text, timestamp: event.time, from: from ?? "Captain" };
		if (!inTranscript(item, state.conversation)) state.live.push(item);
		renderConversation();
	}
	if (mine || awaitingReply()) scheduleRefresh();
}

// --- rendering ---

/** "Looks like: Helm": the native host's match, shown as information (Dispatch routes). */
function renderMatch(): void {
	const line = els.matchLine;
	const hints = state.match?.hints ?? [];
	const [top, ...rest] = hints;
	line.title = hints.map((h) => `${h.name}: ${h.why}`).join("\n");
	if (top) {
		line.textContent = `Looks like: ${top.name}${rest.length ? ` (or ${rest.map((h) => h.name).join(", ")})` : ""}`;
	} else if (state.tab) {
		line.textContent = "No captain matched this page; Dispatch decides from the page and your message.";
	} else {
		line.textContent = "";
	}
}

function messageNode(role: "user" | "captain" | "dispatch", text: string, meta: string, extra = ""): HTMLElement {
	const div = document.createElement("div");
	div.className = `msg ${role === "dispatch" ? "captain dispatch" : role} ${extra}`.trim();
	const head = document.createElement("div");
	head.className = "meta";
	head.textContent = meta;
	div.append(head);
	const parts = role === "user" ? splitBrowserContext(text) : undefined;
	if (!parts) {
		div.append(text);
		return div;
	}
	div.append(parts.body);
	const details = document.createElement("details");
	const summary = document.createElement("summary");
	const picked = /Elements they picked \((\d+)\)/.exec(parts.block)?.[1];
	summary.textContent = picked ? `Page context · ${picked} element${picked === "1" ? "" : "s"}` : "Page context";
	const pre = document.createElement("pre");
	pre.textContent = parts.block;
	details.append(summary, pre);
	div.append(details);
	return div;
}

function routeLabel(to: readonly string[]): HTMLElement {
	const span = document.createElement("span");
	span.className = "route";
	span.textContent = `→ ${to.join(", ")}`;
	return span;
}

function time(ts: string): string {
	const d = new Date(ts);
	return Number.isNaN(d.getTime()) ? "" : d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function renderConversation(): void {
	const box = els.conversation;
	const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
	box.replaceChildren();
	for (const item of state.conversation) {
		const who = item.role === "user" ? "You" : item.role === "dispatch" ? "Dispatch" : (item.from ?? "Captain");
		const node = messageNode(item.role, item.text, `${who} · ${time(item.timestamp)}`);
		if (item.role === "user" && item.to?.length) node.querySelector(".meta")?.append(" ", routeLabel(item.to));
		box.append(node);
	}
	for (const item of state.live) {
		if (item.role === "captain") {
			box.append(messageNode("captain", item.text, `${item.from ?? "Captain"} · ${time(item.timestamp)}`));
			continue;
		}
		const meta = item.failed
			? `Not sent: ${item.failed}`
			: item.status === "sending"
				? "You · sending…"
				: `You · ${time(item.timestamp)}`;
		box.append(messageNode("user", item.text, meta, item.status === "sending" || item.failed ? "pending" : ""));
	}
	if (awaitingReply() && Date.now() < state.waitUntil) {
		const p = document.createElement("p");
		p.className = "empty working";
		p.textContent = "Waiting for a reply…";
		box.append(p);
	}
	if (state.conversation.length === 0 && state.live.length === 0) {
		const p = document.createElement("p");
		p.className = "empty";
		p.textContent = "Ask for a change on this page. Dispatch sends it to the right captain.";
		box.append(p);
	}
	if (atBottom || state.live.length > 0) box.scrollTop = box.scrollHeight;
}

function renderPicked(): void {
	els.picked.replaceChildren();
	state.picked.forEach((el, i) => {
		const pill = document.createElement("span");
		pill.className = "pill";
		pill.title = el.text ? `${el.selector}\n${el.text}` : el.selector;
		const label = document.createElement("span");
		label.textContent = el.component ? `${el.component} · ${el.selector}` : el.selector;
		const remove = document.createElement("button");
		remove.textContent = "×";
		remove.title = "Remove";
		remove.addEventListener("click", () => {
			state.picked.splice(i, 1);
			renderPicked();
			saveDraft();
		});
		pill.append(label, remove);
		els.picked.append(pill);
	});
	els.pick.textContent = state.picking ? "Picking… (Esc to cancel)" : "⌖ Pick elements";
	els.pick.classList.toggle("active", state.picking);
}

// --- page access ---

async function pickElements(): Promise<void> {
	const tab = state.tab;
	if (!tab) return;
	if (state.picking) {
		await chrome.scripting
			.executeScript({ target: { tabId: tab.id }, world: "MAIN", func: () => window.__helmPicker?.cancel() })
			.catch(() => undefined);
		return;
	}
	showError("");
	state.picking = true;
	renderPicked();
	try {
		await chrome.scripting.executeScript({ target: { tabId: tab.id }, world: "MAIN", files: ["picker.js"] });
		const [res] = await chrome.scripting.executeScript({
			target: { tabId: tab.id },
			world: "MAIN",
			func: () => window.__helmPicker?.pick() ?? null,
		});
		const picked = res?.result as PickedElement[] | null | undefined;
		if (picked && state.tab?.id === tab.id) state.picked.push(...picked);
		saveDraft();
	} catch (error) {
		showError(`Cannot pick on this page: ${(error as Error).message}`);
	} finally {
		state.picking = false;
		renderPicked();
	}
}

async function pageExtras(tabId: number): Promise<{ viewport?: PageContext["viewport"]; errors: ConsoleError[] }> {
	try {
		const [res] = await chrome.scripting.executeScript({
			target: { tabId },
			world: "MAIN",
			func: () => ({
				viewport: { width: window.innerWidth, height: window.innerHeight },
				errors: window.__helmConsoleErrors ?? [],
			}),
		});
		const r = res?.result as { viewport: { width: number; height: number }; errors: ConsoleError[] } | undefined;
		return r ?? { errors: [] };
	} catch {
		return { errors: [] };
	}
}

async function screenshot(windowId: number): Promise<string> {
	const dataUrl = await chrome.tabs.captureVisibleTab(windowId, { format: "png" });
	return dataUrl.slice(dataUrl.indexOf(",") + 1);
}

// --- sending ---

/** How long the panel polls the transcript for the reply to a message it sent. */
const REPLY_WAIT_MS = 10 * 60_000;

async function send(): Promise<void> {
	const typed = composer.text.trim();
	const pasted = composer.images.map(({ name, mimeType, data }) => ({ name, mimeType, data }));
	if (!typed && state.picked.length === 0 && pasted.length === 0) return;
	showError("");
	// A slash command goes to Dispatch as typed (with pasted images), like one typed in the Helm app.
	if (isSlashCommand(typed)) return deliver(typed, typed, pasted, false);
	const tab = state.tab;
	let context: PageContext | undefined;
	const images: Array<{ mimeType: string; data: string; name: string }> = [];
	if (tab) {
		// URL, origin, title and the matched captain always go: Dispatch routes by them.
		context = { url: tab.url, title: tab.title, elements: [], hints: state.match?.hints ?? [] };
		const extras = await pageExtras(tab.id);
		if (els.optContext.checked) {
			context.elements = state.picked;
			if (extras.viewport) context.viewport = extras.viewport;
		}
		if (els.optConsole.checked && extras.errors.length > 0) context.consoleErrors = extras.errors;
	}
	if (tab && els.optScreenshot.checked) {
		try {
			images.push({ mimeType: "image/png", data: await screenshot(tab.windowId), name: "screenshot.png" });
			if (context) context.screenshot = "screenshot.png";
		} catch (error) {
			showError(`No screenshot: ${(error as Error).message}`);
		}
	}
	images.push(...pasted);
	const fallback = state.picked.length > 0 ? "(see the picked elements)" : "(see the attached image)";
	const text = composeMessage(context, typed || fallback);
	await deliver(text, typed, images, true);
}

async function deliver(
	text: string,
	typed: string,
	images: Array<{ mimeType: string; data: string; name: string }>,
	clearPicked: boolean,
): Promise<void> {
	const pending: LiveItem = { role: "user", text, timestamp: new Date().toISOString(), status: "sending" };
	state.live.push(pending);
	state.waitUntil = Date.now() + REPLY_WAIT_MS;
	composer.sent(typed);
	if (clearPicked) state.picked = [];
	saveDraft();
	renderPicked();
	renderConversation();
	try {
		await link.request("send", { text, ...(images.length ? { images } : {}) });
		pending.status = "sent";
		renderConversation();
		scheduleRefresh(500);
	} catch (error) {
		pending.failed = error instanceof HostError ? error.message : String(error);
		renderConversation();
	}
}

els.pick.addEventListener("click", () => void pickElements());
els.send.addEventListener("click", () => void send());

chrome.tabs.onActivated.addListener(() => void loadTab());
chrome.tabs.onUpdated.addListener((_id, change, tab) => {
	if (!tab.active || tab.windowId !== state.tab?.windowId) return;
	if (change.url) void loadTab();
	else if (change.title && state.tab) state.tab.title = change.title;
});
chrome.windows.onFocusChanged.addListener(() => void loadTab());

setStatus("wait", "connecting…");
renderConversation();
void restore().finally(() => void loadTab());
