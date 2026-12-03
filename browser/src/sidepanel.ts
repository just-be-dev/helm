/**
 * The side panel: the captain that owns the current tab's page, its headline and needs-you items,
 * the recent conversation (live through helmd events), and a composer that sends to the captain
 * with the page context and picked elements (DESIGN.md "Browser extension").
 */

import type { BrowserMethods, BrowserPush, CaptainSummary, ConversationItem } from "../../src/browser/messages.ts";
import type { DigestItem } from "../../src/protocol/model.ts";
import { type ConsoleError, composeMessage, type PageContext, type PickedElement } from "./context.ts";
import { HostError, NativeLink } from "./native.ts";

type MatchResult = BrowserMethods["match"]["result"];

interface Tab {
	id: number;
	windowId: number;
	url: string;
	title: string;
}

/** A message sent from the panel, or a reply pushed by helmd, shown until the transcript has it. */
interface LiveItem {
	role: "user" | "captain";
	text: string;
	timestamp: string;
	messageId?: string;
	/** For sent messages: "sending" until helmd took it. */
	status?: "sending" | "sent";
	failed?: string;
}

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const els = {
	status: $("status"),
	select: $<HTMLSelectElement>("captain-select"),
	matchLine: $("match-line"),
	summary: $("summary"),
	state: $("state"),
	headline: $("headline"),
	needsYou: $("needs-you"),
	conversation: $("conversation"),
	picked: $("picked"),
	pick: $<HTMLButtonElement>("pick"),
	optScreenshot: $<HTMLInputElement>("opt-screenshot"),
	optConsole: $<HTMLInputElement>("opt-console"),
	optContext: $<HTMLInputElement>("opt-context"),
	input: $<HTMLTextAreaElement>("input"),
	send: $<HTMLButtonElement>("send"),
	error: $("error"),
};

const state: {
	tab?: Tab;
	captains: CaptainSummary[];
	match?: MatchResult;
	override?: string;
	captainId?: string;
	captain?: CaptainSummary;
	needsYou: DigestItem[];
	conversation: ConversationItem[];
	live: LiveItem[];
	picked: PickedElement[];
	picking: boolean;
	subscribed: boolean;
} = { captains: [], needsYou: [], conversation: [], live: [], picked: [], picking: false, subscribed: false };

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

// --- overrides per origin (chrome.storage.local) ---

function originOf(url: string): string | undefined {
	try {
		const u = new URL(url);
		return u.protocol === "file:" ? `file://${u.pathname.split("/").slice(0, -1).join("/")}` : u.origin;
	} catch {
		return undefined;
	}
}

async function loadOverride(url: string): Promise<string | undefined> {
	const origin = originOf(url);
	if (!origin) return undefined;
	const { overrides } = (await chrome.storage.local.get("overrides")) as { overrides?: Record<string, string> };
	return overrides?.[origin];
}

async function saveOverride(url: string, captainId: string | undefined): Promise<void> {
	const origin = originOf(url);
	if (!origin) return;
	const { overrides = {} } = (await chrome.storage.local.get("overrides")) as { overrides?: Record<string, string> };
	if (captainId) overrides[origin] = captainId;
	else delete overrides[origin];
	await chrome.storage.local.set({ overrides });
}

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

async function loadTab(): Promise<void> {
	const seq = ++loadSeq;
	const tab = await currentTab();
	if (seq !== loadSeq) return;
	const sameUrl = tab && state.tab && tab.url === state.tab.url && tab.id === state.tab.id;
	state.tab = tab;
	if (sameUrl) return;
	if (!state.picking) state.picked = [];
	renderPicked();
	try {
		const { captains } = await link.request("captains");
		state.captains = captains;
		setStatus("ok", "connected");
		if (!state.subscribed) {
			await link.request("subscribe");
			state.subscribed = true;
		}
		state.match = tab ? await link.request("match", { url: tab.url }) : undefined;
		state.override = tab ? await loadOverride(tab.url) : undefined;
		if (state.override && !captains.some((c) => c.id === state.override)) state.override = undefined;
		if (seq !== loadSeq) return;
		await selectCaptain(state.override ?? state.match?.captainId);
	} catch (error) {
		setStatus("err", hostHelp((error as Error).message));
		renderCaptainBar();
	}
}

async function selectCaptain(captainId: string | undefined): Promise<void> {
	if (captainId !== state.captainId) {
		state.live = [];
		state.conversation = [];
	}
	state.captainId = captainId;
	renderCaptainBar();
	await refreshCaptain();
}

let refreshSeq = 0;

async function refreshCaptain(): Promise<void> {
	const seq = ++refreshSeq;
	const captainId = state.captainId;
	if (!captainId) {
		state.captain = undefined;
		state.needsYou = [];
		state.conversation = [];
		render();
		return;
	}
	try {
		const r = await link.request("captain", { captainId, limit: 40 });
		if (seq !== refreshSeq || captainId !== state.captainId) return;
		state.captain = r.captain;
		state.needsYou = r.needsYou;
		state.conversation = r.conversation;
		state.live = state.live.filter((item) => item.failed || !inTranscript(item, r.conversation));
		render();
	} catch (error) {
		showError((error as Error).message);
	}
}

/** Whether the transcript has caught up with a live item (pushed replies are cut, sent text may gain a prefix). */
function inTranscript(item: LiveItem, conversation: ConversationItem[]): boolean {
	const text = item.text.trim().replace(/…$/, "");
	return conversation.some(
		(c) =>
			c.role === item.role && (item.role === "user" ? c.text.trim().endsWith(text) : c.text.trim().startsWith(text)),
	);
}

let refreshTimer: ReturnType<typeof setTimeout> | undefined;
function scheduleRefresh(): void {
	clearTimeout(refreshTimer);
	refreshTimer = setTimeout(() => void refreshCaptain(), 250);
}

function onPush(push: BrowserPush): void {
	if (push.push === "status") {
		setStatus(push.status === "connected" ? "ok" : "err", push.status === "connected" ? "connected" : "helmd offline");
		if (push.status === "connected") scheduleRefresh();
		return;
	}
	const event = push.event;
	if (event.type === "captain.changed") {
		void link.request("captains").then(({ captains }) => {
			state.captains = captains;
			renderCaptainBar();
		});
		return;
	}
	if (!("captainId" in event) || event.captainId !== state.captainId) return;
	if (event.type === "captain.reply" && event.text.trim()) {
		const item: LiveItem = { role: "captain", text: event.text, timestamp: event.time };
		if (!inTranscript(item, state.conversation)) state.live.push(item);
		renderConversation();
	}
	if (event.type === "thread.state") {
		if (state.captain && event.threadId === state.captain.threadId) {
			state.captain.state = event.state;
			renderSummary();
		}
		return;
	}
	scheduleRefresh();
}

// --- rendering ---

function captainLabel(c: CaptainSummary): string {
	return c.alias && c.alias !== c.name ? `${c.name} (@${c.alias})` : c.name;
}

function renderCaptainBar(): void {
	const select = els.select;
	select.replaceChildren();
	const none = new Option(state.captains.length ? "— pick a captain —" : "no captains", "");
	select.append(none);
	const matched = new Set(state.match?.candidates.map((c) => c.captainId) ?? []);
	const sorted = [...state.captains].sort(
		(a, b) => Number(matched.has(b.id)) - Number(matched.has(a.id)) || a.name.localeCompare(b.name),
	);
	for (const c of sorted) select.append(new Option(`${matched.has(c.id) ? "★ " : ""}${captainLabel(c)}`, c.id));
	select.value = state.captainId ?? "";

	const line = els.matchLine;
	line.replaceChildren();
	const m = state.match;
	if (state.override) {
		line.append(`Your choice for ${originOf(state.tab?.url ?? "") ?? "this page"}. `);
		const reset = document.createElement("a");
		reset.textContent = m?.captainId ? "Use the match" : "Forget";
		reset.addEventListener("click", () => void choose(undefined));
		line.append(reset);
	} else if (m?.captainId) {
		const how =
			m.reason === "deployment" ? "deployment" : m.reason === "worktree" ? "crew worktree" : "project directory";
		line.textContent = `Matched by ${how}: ${m.detail ?? ""}`;
	} else if (m?.local) {
		line.textContent = m.serverCwd
			? `No captain owns ${m.serverCwd} (port ${m.localPort}). Pick one; Helm remembers it for this origin.`
			: `Local page on port ${m.localPort}: no dev server process found. Pick a captain.`;
	} else if (state.tab) {
		line.textContent = "No captain lists this site as a deployment. Pick one; Helm remembers it for this origin.";
	}
}

function renderSummary(): void {
	const c = state.captain;
	els.summary.hidden = !c;
	if (!c) return;
	els.state.textContent = c.state.replace("_", " ");
	els.state.className = `chip ${c.state}`;
	els.headline.textContent = c.headline || c.name;
	els.needsYou.replaceChildren();
	for (const item of state.needsYou) {
		const li = document.createElement("li");
		const span = document.createElement("span");
		span.textContent = item.text;
		li.append(span);
		els.needsYou.append(li);
	}
}

const CONTEXT_PREFIX = "[browser] ";

function messageNode(role: "user" | "captain", text: string, meta: string, extra = ""): HTMLElement {
	const div = document.createElement("div");
	div.className = `msg ${role} ${extra}`.trim();
	const head = document.createElement("div");
	head.className = "meta";
	head.textContent = meta;
	div.append(head);
	let body = text;
	if (role === "user" && text.startsWith(CONTEXT_PREFIX)) {
		const split = text.indexOf("\n\n");
		const block = split >= 0 ? text.slice(0, split) : text;
		body = split >= 0 ? text.slice(split + 2) : "";
		const details = document.createElement("details");
		const summary = document.createElement("summary");
		const picked = /Elements they picked \((\d+)\)/.exec(block)?.[1];
		summary.textContent = picked ? `Page context · ${picked} element${picked === "1" ? "" : "s"}` : "Page context";
		const pre = document.createElement("pre");
		pre.textContent = block;
		details.append(summary, pre);
		div.append(details);
	}
	div.append(body);
	return div;
}

function time(ts: string): string {
	const d = new Date(ts);
	return Number.isNaN(d.getTime()) ? "" : d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function renderConversation(): void {
	const box = els.conversation;
	const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
	box.replaceChildren();
	if (!state.captainId) {
		const p = document.createElement("p");
		p.className = "empty";
		p.textContent = "Pick the captain to talk to about this page.";
		box.append(p);
		return;
	}
	const name = state.captain?.name ?? "Captain";
	for (const item of state.conversation) {
		box.append(messageNode(item.role, item.text, `${item.role === "user" ? "You" : name} · ${time(item.timestamp)}`));
	}
	for (const item of state.live) {
		if (item.role === "captain") {
			box.append(messageNode("captain", item.text, `${name} · ${time(item.timestamp)}`));
			continue;
		}
		const meta = item.failed
			? `Not sent: ${item.failed}`
			: item.status === "sending"
				? "You · sending…"
				: `You · ${time(item.timestamp)}`;
		box.append(messageNode("user", item.text, meta, item.status === "sending" || item.failed ? "pending" : ""));
	}
	if (state.captain?.state === "running") {
		const p = document.createElement("p");
		p.className = "empty";
		p.textContent = `${name} is working…`;
		box.append(p);
	}
	if (state.conversation.length === 0 && state.live.length === 0) {
		const p = document.createElement("p");
		p.className = "empty";
		p.textContent = "No messages yet.";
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
		});
		pill.append(label, remove);
		els.picked.append(pill);
	});
	els.pick.textContent = state.picking ? "Picking… (Esc to cancel)" : "⌖ Pick elements";
	els.pick.classList.toggle("active", state.picking);
}

function render(): void {
	renderCaptainBar();
	renderSummary();
	renderConversation();
	els.send.disabled = !state.captainId;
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

async function send(): Promise<void> {
	const captainId = state.captainId;
	const typed = els.input.value.trim();
	if (!captainId || (!typed && state.picked.length === 0)) return;
	showError("");
	const tab = state.tab;
	let context: PageContext | undefined;
	const images: Array<{ mimeType: string; data: string; name: string }> = [];
	if (tab && els.optContext.checked) {
		const extras = await pageExtras(tab.id);
		context = { url: tab.url, title: tab.title, elements: state.picked };
		if (extras.viewport) context.viewport = extras.viewport;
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
	const text = composeMessage(context, typed || "(see the picked elements)");
	const pending: LiveItem = {
		role: "user",
		text,
		timestamp: new Date().toISOString(),
		messageId: crypto.randomUUID(),
		status: "sending",
	};
	state.live.push(pending);
	els.input.value = "";
	state.picked = [];
	renderPicked();
	renderConversation();
	try {
		await link.request("send", {
			captainId,
			text,
			messageId: pending.messageId,
			...(images.length ? { images } : {}),
		});
		pending.status = "sent";
		renderConversation();
		scheduleRefresh();
	} catch (error) {
		pending.failed = error instanceof HostError ? error.message : String(error);
		renderConversation();
	}
}

async function choose(captainId: string | undefined): Promise<void> {
	const url = state.tab?.url;
	const matched = state.match?.captainId;
	// Picking the matched captain needs no override; anything else is remembered for the origin.
	const override = captainId && captainId !== matched ? captainId : undefined;
	if (url) await saveOverride(url, override);
	state.override = override;
	await selectCaptain(captainId ?? matched);
}

els.select.addEventListener("change", () => void choose(els.select.value || undefined));
els.pick.addEventListener("click", () => void pickElements());
els.send.addEventListener("click", () => void send());
els.input.addEventListener("keydown", (e) => {
	if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
		e.preventDefault();
		void send();
	}
});

chrome.tabs.onActivated.addListener(() => void loadTab());
chrome.tabs.onUpdated.addListener((_id, change, tab) => {
	if (!tab.active || tab.windowId !== state.tab?.windowId) return;
	if (change.url) void loadTab();
	else if (change.title && state.tab) state.tab.title = change.title;
});
chrome.windows.onFocusChanged.addListener(() => void loadTab());

setStatus("wait", "connecting…");
render();
void loadTab();
