/**
 * Renderers for the Helm items in the Orchestrator thread: the four shared types the Orchestrator module
 * emits (`HELM_MESSAGE`, see `../shared/messages.ts`) and the ui module's own views (`/digest`,
 * `/thread`, the text dashboard). Each is registered both as a message renderer (for
 * `pi.sendMessage`) and as an entry renderer (for `pi.appendEntry`).
 *
 * Renderers must never throw on odd data (old sessions, a newer Orchestrator module): every field is
 * read defensively and a missing shape falls back to the message `content` as plain text.
 */

import { getMarkdownTheme, type Theme } from "@earendil-works/pi-coding-agent";
import { type Component, Container, Markdown, Text, visibleWidth } from "@earendil-works/pi-tui";
import { describeImages } from "../../protocol/attachments.ts";
import type { Thread, TranscriptItem } from "../../protocol/model.ts";
import {
	HELM_MESSAGE,
	type HelmAnswerDetails,
	type HelmNeedsYouDetails,
	type HelmHandoffDetails,
	type HelmNoticeDetails,
	type HelmReplyDetails,
	type HelmRoutedDetails,
} from "../shared/messages.ts";
import { buildThreadDetail, clampLines } from "./dashboard-model.ts";
import {
	answerPhrase,
	answerWords,
	currentNeedsLookup,
	itemStatusLine,
	type NeedsCardModel,
	needsCardModel,
} from "./needs-card.ts";
import { NEEDS_SHORTCUT } from "./needs-model.ts";
import { fit, oneLine, type Style, themeStyle } from "./text.ts";

/** Entry types the ui module appends itself (TUI-only views that stay out of the model's context). */
export const UI_ENTRY = {
	digest: "helm-ui-digest",
	thread: "helm-ui-thread",
	dashboard: "helm-ui-dashboard",
} as const;

export interface DigestViewData {
	/** Agent id, or undefined for the global digest. */
	agentId?: string;
	title: string;
	markdown: string;
	fetchedAt: string;
}

export interface ThreadViewData {
	thread: Thread;
	items: TranscriptItem[];
	truncated?: boolean;
	fetchedAt: string;
}

export interface DashboardViewData {
	lines: string[];
	fetchedAt: string;
}

export interface RenderOptions {
	expanded: boolean;
	/** Horizontal padding (`outputPad` for messages; 1 for entries). */
	pad: number;
}

type Renderer<T> = (data: Partial<T> | undefined, opts: RenderOptions, theme: Theme, fallback: string) => Component;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.filter(
				(c): c is { type: "text"; text: string } => isRecord(c) && c.type === "text" && typeof c.text === "string",
			)
			.map((c) => c.text)
			.join("\n");
	}
	return "";
}

function markdown(text: string, pad: number, theme: Theme, paddingY = 0): Markdown {
	return new Markdown(text, pad, paddingY, getMarkdownTheme(), { color: (t) => theme.fg("text", t) });
}

function fallbackText(text: string, pad: number, s: Style, label: string): Component {
	return new Text(`${s.fg("dim", `[${label}]`)} ${text || s.fg("dim", "(empty)")}`, pad, 0);
}

function stamp(iso: string | undefined): string {
	if (!iso) return "";
	const d = new Date(iso);
	if (Number.isNaN(d.getTime())) return "";
	return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

// ------------------------------------------------------------------ shared message types

/** At most this many columns of a message quoted on a routing line. */
const QUOTE_MAX = 80;

/** A routing line with an optional dim quote, kept to one terminal line: the quote is cut to fit. */
class RoutingLine implements Component {
	private readonly label: string;
	private readonly quote: string;
	private readonly pad: number;
	private readonly s: Style;

	constructor(label: string, quote: string, pad: number, s: Style) {
		this.label = label;
		this.quote = quote;
		this.pad = pad;
		this.s = s;
	}

	render(width: number): string[] {
		const inner = Math.max(1, width - 2 * this.pad);
		const room = Math.min(QUOTE_MAX, inner - visibleWidth(this.label) - 4);
		const quote = this.quote && room >= 8 ? this.s.fg("dim", `  "${fit(this.quote, room)}"`) : "";
		return [`${" ".repeat(this.pad)}${fit(`${this.label}${quote}`, inner)}`];
	}

	invalidate(): void {}
}

/**
 * A routed user message. The text is drawn as a user message only when this item is its one copy
 * in the thread (address, classifier, `/to`, dashboard: the router consumed the input). An
 * escalated message is already in the thread as the user's own message, so only the routing line
 * is drawn (with a quote of what was sent when the Orchestrator model reworded it); `/reroute` moves a
 * message shown before, so it gets the line and a short dim quote.
 */
export const renderRouted: Renderer<HelmRoutedDetails> = (d, opts, theme, fallback) => {
	const s = themeStyle(theme);
	// "🖼 2 images · screenshot.png 1280×720, …" under the message (the images went with it).
	const images = Array.isArray(d?.images) && d.images.length > 0 ? describeImages(d.images) : "";
	// Images alone are a message: no text to draw then.
	const text = str(d?.text) || (images ? "" : fallback);
	const agent = oneLine(str(d?.agentName)) || str(d?.agentId);
	if (!agent) return fallbackText(text, opts.pad, s, "routed");
	const how: string[] = [];
	const split = d?.split && typeof d.split.index === "number" ? d.split : undefined;
	if (split) how.push(`part ${split.index}/${split.count}`);
	if (d?.step === "classifier") {
		const conf = typeof d.confidence === "number" ? ` ${d.confidence.toFixed(2)}` : "";
		how.push(`${str(d.classifier) || "classifier"}${conf}`);
	} else if (d?.step === "address") how.push("addressed");
	else if (d?.step === "escalation") how.push("Orchestrator model");
	else if (d?.step === "router") how.push(d.guessed ? "guessed: last agent · /reroute to move" : "router");
	if (d?.rerouted) how.push(d.reroutedFrom ? `moved from ${oneLine(d.reroutedFrom)}` : "moved");
	else if (d?.reroutedFrom) how.push(`rerouted from ${oneLine(d.reroutedFrom)}`);
	if (d?.delivery && d.delivery !== "queue") how.push(d.delivery);
	if (opts.expanded && d?.messageId) how.push(`id ${d.messageId}`);
	const label = `${s.fg("muted", "→")} ${s.bold(s.fg("accent", agent))}${how.length ? s.fg("dim", `  ${how.join(" · ")}`) : ""}`;
	if (split) {
		// A split message: one routing line per part with the part's excerpt; the first item of a
		// message the router split also draws the message itself, above its lines.
		const container = new Container();
		const message = str(split.message);
		if (message.trim()) {
			container.addChild(
				new Markdown(message, opts.pad, 1, getMarkdownTheme(), {
					color: (t) => theme.fg("userMessageText", t),
					bgColor: (t) => theme.bg("userMessageBg", t),
				}),
			);
			if (images) container.addChild(new Text(s.fg("muted", images), opts.pad, 0));
		}
		container.addChild(
			opts.expanded
				? new Text(`${label}${s.fg("dim", `  "${oneLine(text)}"`)}`, opts.pad, 0)
				: new RoutingLine(label, oneLine(text), opts.pad, s),
		);
		return container;
	}
	const lineOnly = d?.rerouted === true || d?.step === "escalation";
	if (lineOnly) {
		const quoted = d?.rerouted === true || d?.reworded === true;
		const flat = quoted ? oneLine(text) : "";
		// Expanded: the whole text (wrapped). Collapsed: one line, the quote cut to what fits.
		const line = opts.expanded
			? new Text(`${label}${flat ? s.fg("dim", `  "${flat}"`) : ""}`, opts.pad, 0)
			: new RoutingLine(label, flat, opts.pad, s);
		if (!images) return line;
		const both = new Container();
		both.addChild(line);
		both.addChild(new Text(s.fg("muted", images), opts.pad, 0));
		return both;
	}
	const container = new Container();
	if (text.trim()) {
		container.addChild(
			new Markdown(text, opts.pad, 1, getMarkdownTheme(), {
				color: (t) => theme.fg("userMessageText", t),
				bgColor: (t) => theme.bg("userMessageBg", t),
			}),
		);
	}
	if (images) container.addChild(new Text(s.fg("muted", images), opts.pad, 0));
	container.addChild(new Text(label, opts.pad, 0));
	return container;
};

export const renderReply: Renderer<HelmReplyDetails> = (d, opts, theme, fallback) => {
	const s = themeStyle(theme);
	const text = str(d?.text) || fallback;
	const agent = oneLine(str(d?.agentName)) || str(d?.agentId);
	if (!agent) return fallbackText(text, opts.pad, s, "reply");
	const tags: string[] = [];
	if (d?.split && typeof d.split.index === "number")
		tags.push(`part ${d.split.index}/${d.split.count} · ${d.split.replied} of ${d.split.count} replied`);
	if (d?.catchUp) tags.push("while you were away");
	if (opts.expanded) {
		if (d?.threadId) tags.push(d.threadId);
		if (typeof d?.seq === "number") tags.push(`seq ${d.seq}`);
		if (d?.inReplyTo) tags.push(`re ${d.inReplyTo}`);
	}
	const failed = str(d?.error);
	const container = new Container();
	container.addChild(
		new Text(
			`${s.bold(s.fg("accent", agent))}${failed ? `  ${s.fg("error", "✗ incomplete: the run failed")}` : ""}${tags.length ? s.fg("dim", `  ${tags.join(" · ")}`) : ""}`,
			opts.pad,
			0,
		),
	);
	container.addChild(markdown(text || "_(empty reply)_", opts.pad, theme));
	if (failed) container.addChild(new Text(s.fg("error", `  ${oneLine(failed)}`), opts.pad, 0));
	return container;
};

const CARD_LOOK = {
	open: { icon: "⚑", tone: "warning" },
	answered: { icon: "✓", tone: "muted" },
	resolved: { icon: "✓", tone: "success" },
	dropped: { icon: "–", tone: "dim" },
	closed: { icon: "·", tone: "dim" },
} as const;

/** The card's lines for the current state of its items (see `needs-card.ts`). */
export function needsCardLines(
	model: NeedsCardModel,
	d: Partial<HelmNeedsYouDetails>,
	agent: string,
	expanded: boolean,
	s: Style,
): string[] {
	const look = CARD_LOOK[model.state];
	const open = model.state === "open";
	const lines = [
		`${s.fg(look.tone, look.icon)} ${open ? s.bold(s.fg(look.tone, model.title)) : s.fg(look.tone, model.title)}`,
	];
	for (const item of model.items) {
		const refs = expanded ? [item.threadId, item.link, item.id].filter(Boolean).join(" · ") : "";
		const mark = item.fresh ? s.fg("warning", `  ${item.fresh}`) : "";
		const itemLook = CARD_LOOK[item.state];
		const bullet =
			item.state === "open" ? s.fg(item.fresh ? "warning" : "muted", "•") : s.fg(itemLook.tone, itemLook.icon);
		const text = item.state === "open" ? item.text : s.fg(item.state === "answered" ? "muted" : "dim", item.text);
		lines.push(`  ${bullet} ${text}${mark}${refs ? s.fg("dim", `  ${refs}`) : ""}`);
		const status = itemStatusLine(item, agent);
		if (status) {
			// The option in bold: "You chose **Merge** · waiting for Board".
			const chosen = item.answer?.verb === "chose" ? item.answer.main : "";
			const at = chosen ? status.indexOf(`chose ${chosen}`) : -1;
			const tone = item.state === "resolved" ? "success" : item.state === "answered" ? "text" : "dim";
			const styled =
				at >= 0
					? `${s.fg(tone, status.slice(0, at + 6))}${s.bold(s.fg(tone, chosen))}${s.fg(tone, status.slice(at + 6 + chosen.length))}`
					: s.fg(tone, status);
			lines.push(`      ${styled}`);
		} else if (item.options.length > 0) {
			lines.push(s.fg("muted", `      ${item.options.map((label, n) => `${n + 1}. ${label}`).join("   ")}`));
		}
	}
	if (open)
		lines.push(s.fg("dim", `  /needs or ${NEEDS_SHORTCUT} to answer here, or reply "@${str(d.agentId) || agent} …"`));
	return lines;
}

/**
 * A needs-you card that follows its items: each frame it looks them up again
 * (`currentNeedsLookup`) and rebuilds its text only when the lines change.
 */
class LiveNeedsCard implements Component {
	private readonly d: Partial<HelmNeedsYouDetails>;
	private readonly agent: string;
	private readonly opts: RenderOptions;
	private readonly s: Style;
	private key = "";
	private text: Text | undefined;

	constructor(d: Partial<HelmNeedsYouDetails>, agent: string, opts: RenderOptions, s: Style) {
		this.d = d;
		this.agent = agent;
		this.opts = opts;
		this.s = s;
	}

	lines(): string[] {
		try {
			const model = needsCardModel(this.d, this.agent, currentNeedsLookup());
			return model ? needsCardLines(model, this.d, this.agent, this.opts.expanded, this.s) : [];
		} catch {
			// Never break a frame on odd data: the snapshot as it was sent.
			return [`${this.agent} needs you`];
		}
	}

	render(width: number): readonly string[] {
		const lines = this.lines();
		// An emptied list shows nothing: the widget and digest already reflect it.
		if (lines.length === 0) return [];
		const key = lines.join("\n");
		if (!this.text || key !== this.key) {
			this.key = key;
			this.text = new Text(key, this.opts.pad, 0);
		}
		return this.text.render(width);
	}

	invalidate(): void {
		this.text?.invalidate();
	}
}

export const renderNeedsYou: Renderer<HelmNeedsYouDetails> = (d, opts, theme, fallback) => {
	const s = themeStyle(theme);
	const agent = oneLine(str(d?.agentName)) || str(d?.agentId);
	if (!agent || !Array.isArray(d?.items)) return fallbackText(fallback, opts.pad, s, "needs you");
	return new LiveNeedsCard(d, agent, opts, s);
};

/**
 * The user answered a needs-you item: the answer is shown inside the card (which updates), so
 * this is only a quiet one-line marker of when, pointing up at the card, so the agent's reply
 * that follows still reads in order. Expanded: the question and item id too.
 */
export const renderAnswer: Renderer<HelmAnswerDetails> = (d, opts, theme, fallback) => {
	const s = themeStyle(theme);
	const agent = oneLine(str(d?.agentName)) || str(d?.agentId);
	if (!agent) return fallbackText(fallback, opts.pad, s, "answer");
	const where = str(d?.by) === "helm-app" ? " in the Helm app" : str(d?.by) === "helm-cli" ? " with helm answer" : "";
	const words = answerWords({ option: str(d?.option), text: str(d?.text) });
	const said = words ? `: ${answerPhrase(words).replace(/^you (chose|wrote) /u, "")}` : "";
	const head = `${s.fg("success", "↩")} ${s.fg("muted", `You answered ${agent}${where}${said}`)}${s.fg("dim", "  ⚑ above")}`;
	if (!opts.expanded) return new Text(head, opts.pad, 0);
	const question = oneLine(str(d?.itemText));
	const tail = [question ? `"${question}"` : "", str(d?.itemId)].filter(Boolean).join(" · ");
	return new Text(`${head}${tail ? `\n  ${s.fg("dim", tail)}` : ""}`, opts.pad, 0);
};

const NOTICE_LOOK = {
	info: { icon: "·", tone: "muted" },
	warning: { icon: "▲", tone: "warning" },
	error: { icon: "✗", tone: "error" },
} as const;

/** Thread lifecycle notices: their own mark; the text already names the thread. */
const LIFECYCLE_LOOK = {
	started: { icon: "▸", tone: "accent" },
	finished: { icon: "✓", tone: "success" },
	failed: { icon: "✗", tone: "warning" },
	asking: { icon: "?", tone: "warning" },
} as const;

export const renderNotice: Renderer<HelmNoticeDetails> = (d, opts, theme, fallback) => {
	const s = themeStyle(theme);
	const text = str(d?.text) || fallback;
	const lifecycle = d?.lifecycle ? LIFECYCLE_LOOK[d.lifecycle] : undefined;
	if (lifecycle) {
		const body = d?.lifecycle === "failed" ? s.fg("warning", text) : s.fg("muted", text);
		return new Text(`${s.fg(lifecycle.tone, lifecycle.icon)} ${body}`, opts.pad, 0);
	}
	const look = NOTICE_LOOK[d?.level ?? "info"] ?? NOTICE_LOOK.info;
	const refs = [d?.agentId, d?.threadId, d?.threadState].filter(Boolean).join(" · ");
	const body = d?.level === "info" || !d?.level ? s.fg("muted", text) : s.fg(look.tone, text);
	return new Text(`${s.fg(look.tone, look.icon)} ${body}${refs ? s.fg("dim", `  ${refs}`) : ""}`, opts.pad, 0);
};

export const renderHandoff: Renderer<HelmHandoffDetails> = (d, opts, theme, fallback) => {
	const s = themeStyle(theme);
	const from = oneLine(str(d?.fromName)) || str(d?.fromAgentId);
	const to = oneLine(str(d?.toName)) || str(d?.toAgentId);
	if (!from || !to) return fallbackText(fallback, opts.pad, s, "handoff");
	const head = `${s.fg("accent", "⇢")} ${s.fg("muted", `${from} → ${to}:`)} ${oneLine(str(d?.title))}`;
	const path = str(d?.path);
	return new Text(opts.expanded && path ? `${head}\n  ${s.fg("dim", path)}` : head, opts.pad, 0);
};

// ------------------------------------------------------------------ ui views

export const renderDigestView: Renderer<DigestViewData> = (d, opts, theme, fallback) => {
	const s = themeStyle(theme);
	const md = str(d?.markdown) || fallback;
	const container = new Container();
	const when = stamp(d?.fetchedAt);
	container.addChild(
		new Text(s.fg("dim", `/digest${d?.agentId ? ` ${d.agentId}` : ""}${when ? ` · ${when}` : ""}`), opts.pad, 0),
	);
	container.addChild(markdown(md || "_No digest._", opts.pad, theme));
	return container;
};

export const renderThreadView: Renderer<ThreadViewData> = (d, opts, theme, fallback) => {
	const s = themeStyle(theme);
	if (!d?.thread || !isRecord(d.thread) || typeof d.thread.id !== "string")
		return fallbackText(fallback, opts.pad, s, "thread");
	const detail = buildThreadDetail(d.thread, Array.isArray(d.items) ? d.items : [], Date.now());
	const when = stamp(d.fetchedAt);
	const lines = [
		`${s.bold(s.fg("accent", detail.title))}${when ? s.fg("dim", `  · ${when}`) : ""}`,
		s.fg("muted", detail.meta),
	];
	if (detail.status) lines.push(s.fg(detail.status.tone, detail.status.text));
	const container = new Container();
	container.addChild(new Text(lines.join("\n"), opts.pad, 0));
	const perItem = opts.expanded ? 400 : 8;
	if (detail.items.length === 0) {
		container.addChild(
			new Text(
				detail.lastReply
					? `${s.fg("success", "last reply")}\n${clampLines(detail.lastReply, perItem * 2)}`
					: s.fg("dim", "No transcript yet."),
				opts.pad,
				0,
			),
		);
		return container;
	}
	if (d.truncated) container.addChild(new Text(s.fg("dim", "… earlier items not shown"), opts.pad, 0));
	for (const item of detail.items) {
		container.addChild(new Text(s.fg(item.labelTone, item.label), opts.pad, 0));
		container.addChild(new Text(s.fg(item.tone, clampLines(item.text, perItem)), opts.pad + 2, 0));
	}
	return container;
};

export const renderDashboardView: Renderer<DashboardViewData> = (d, opts, theme, fallback) => {
	const s = themeStyle(theme);
	const lines = Array.isArray(d?.lines) ? d.lines.filter((l): l is string => typeof l === "string") : [];
	return new Text(lines.length ? lines.join("\n") : fallback || s.fg("dim", "(empty)"), opts.pad, 0);
};

// ------------------------------------------------------------------ registration

const RENDERERS: Record<string, Renderer<never>> = {
	[HELM_MESSAGE.routed]: renderRouted,
	[HELM_MESSAGE.reply]: renderReply,
	[HELM_MESSAGE.needsYou]: renderNeedsYou,
	[HELM_MESSAGE.answer]: renderAnswer,
	[HELM_MESSAGE.notice]: renderNotice,
	[HELM_MESSAGE.handoff]: renderHandoff,
	[UI_ENTRY.digest]: renderDigestView,
	[UI_ENTRY.thread]: renderThreadView,
	[UI_ENTRY.dashboard]: renderDashboardView,
};

export const RENDERED_TYPES = Object.keys(RENDERERS);

/** Render `details` of type `customType`; on any error, a plain line with the fallback text. */
export function renderHelmItem(
	customType: string,
	details: unknown,
	opts: RenderOptions,
	theme: Theme,
	fallback: string,
): Component {
	const renderer = RENDERERS[customType];
	try {
		if (!renderer) throw new Error(`no renderer for ${customType}`);
		// SAFETY: renderers read every field defensively; `never` only erases the per-type data shape.
		return renderer((isRecord(details) ? details : undefined) as never, opts, theme, fallback);
	} catch {
		return new Text(`[${customType}] ${fallback}`, opts.pad, 0);
	}
}

/** Minimal registration surface (the ExtensionAPI methods we call). */
export interface RendererHost {
	registerMessageRenderer(
		customType: string,
		renderer: (
			message: { content: unknown; details?: unknown },
			options: { expanded: boolean; outputPad: number },
			theme: Theme,
		) => Component | undefined,
	): void;
	registerEntryRenderer(
		customType: string,
		renderer: (entry: { data?: unknown }, options: { expanded: boolean }, theme: Theme) => Component | undefined,
	): void;
}

export function registerRenderers(pi: RendererHost): void {
	for (const type of RENDERED_TYPES) {
		pi.registerMessageRenderer(type, (message, options, theme) =>
			renderHelmItem(
				type,
				message.details,
				{ expanded: options.expanded, pad: options.outputPad ?? 1 },
				theme,
				textOf(message.content),
			),
		);
		pi.registerEntryRenderer(type, (entry, options, theme) => {
			const data = entry.data;
			const fallback = isRecord(data) ? str(data.text) || str(data.markdown) : "";
			return renderHelmItem(type, data, { expanded: options.expanded, pad: 1 }, theme, fallback);
		});
	}
}
