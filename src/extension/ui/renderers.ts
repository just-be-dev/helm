/**
 * Renderers for the Helm items in the bridge thread: the four shared types the bridge module
 * emits (`HELM_MESSAGE`, see `../shared/messages.ts`) and the ui module's own views (`/digest`,
 * `/thread`, the text dashboard). Each is registered both as a message renderer (for
 * `pi.sendMessage`) and as an entry renderer (for `pi.appendEntry`).
 *
 * Renderers must never throw on odd data (old sessions, a newer bridge module): every field is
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
	type HelmNoticeDetails,
	type HelmReplyDetails,
	type HelmRoutedDetails,
} from "../shared/messages.ts";
import { buildThreadDetail, clampLines } from "./dashboard-model.ts";
import { NEEDS_SHORTCUT } from "./needs-model.ts";
import { fit, oneLine, type Style, themeStyle } from "./text.ts";

/** Entry types the ui module appends itself (TUI-only views that stay out of the model's context). */
export const UI_ENTRY = {
	digest: "helm-ui-digest",
	thread: "helm-ui-thread",
	dashboard: "helm-ui-dashboard",
} as const;

export interface DigestViewData {
	/** Captain id, or undefined for the global digest. */
	captainId?: string;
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
 * is drawn (with a quote of what was sent when the bridge model reworded it); `/reroute` moves a
 * message shown before, so it gets the line and a short dim quote.
 */
export const renderRouted: Renderer<HelmRoutedDetails> = (d, opts, theme, fallback) => {
	const s = themeStyle(theme);
	// "🖼 2 images · screenshot.png 1280×720, …" under the message (the images went with it).
	const images = Array.isArray(d?.images) && d.images.length > 0 ? describeImages(d.images) : "";
	// Images alone are a message: no text to draw then.
	const text = str(d?.text) || (images ? "" : fallback);
	const captain = oneLine(str(d?.captainName)) || str(d?.captainId);
	if (!captain) return fallbackText(text, opts.pad, s, "routed");
	const how: string[] = [];
	if (d?.step === "classifier") {
		const conf = typeof d.confidence === "number" ? ` ${d.confidence.toFixed(2)}` : "";
		how.push(`${str(d.classifier) || "classifier"}${conf}`);
	} else if (d?.step === "address") how.push("addressed");
	else if (d?.step === "escalation") how.push("bridge model");
	if (d?.rerouted) how.push(d.reroutedFrom ? `moved from ${oneLine(d.reroutedFrom)}` : "moved");
	else if (d?.reroutedFrom) how.push(`rerouted from ${oneLine(d.reroutedFrom)}`);
	if (d?.delivery && d.delivery !== "queue") how.push(d.delivery);
	if (opts.expanded && d?.messageId) how.push(`id ${d.messageId}`);
	const label = `${s.fg("muted", "→")} ${s.bold(s.fg("accent", captain))}${how.length ? s.fg("dim", `  ${how.join(" · ")}`) : ""}`;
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
	const captain = oneLine(str(d?.captainName)) || str(d?.captainId);
	if (!captain) return fallbackText(text, opts.pad, s, "reply");
	const tags: string[] = [];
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
			`${s.bold(s.fg("accent", captain))}${failed ? `  ${s.fg("error", "✗ incomplete: the run failed")}` : ""}${tags.length ? s.fg("dim", `  ${tags.join(" · ")}`) : ""}`,
			opts.pad,
			0,
		),
	);
	container.addChild(markdown(text || "_(empty reply)_", opts.pad, theme));
	if (failed) container.addChild(new Text(s.fg("error", `  ${oneLine(failed)}`), opts.pad, 0));
	return container;
};

export const renderNeedsYou: Renderer<HelmNeedsYouDetails> = (d, opts, theme, fallback) => {
	const s = themeStyle(theme);
	const captain = oneLine(str(d?.captainName)) || str(d?.captainId);
	if (!captain || !Array.isArray(d?.items)) return fallbackText(fallback, opts.pad, s, "needs you");
	const items = d.items.filter((i) => isRecord(i) && typeof i.text === "string");
	const added = new Set(Array.isArray(d.added) ? d.added : []);
	const changed = new Set(Array.isArray(d.changed) ? d.changed : []);
	// An emptied list shows nothing: the widget and digest already reflect it.
	if (items.length === 0) return new Container();
	const open = items.filter((i) => !isRecord(i.answer)).length;
	const title = open > 0 ? `${captain} needs you` : `${captain}: answered, waiting for the captain`;
	const lines = [
		`${s.fg(open > 0 ? "warning" : "success", open > 0 ? "⚑" : "✓")} ${s.bold(s.fg(open > 0 ? "warning" : "success", title))}`,
	];
	for (const item of items) {
		const isNew = added.has(item.id);
		const isChanged = !isNew && changed.has(item.id);
		const refs = opts.expanded ? [item.threadId, item.link, item.id].filter(Boolean).join(" · ") : "";
		const mark = isNew ? s.fg("warning", "  new") : isChanged ? s.fg("warning", "  updated") : "";
		const answer = isRecord(item.answer) ? item.answer : undefined;
		const bullet = answer ? s.fg("success", "✓") : s.fg(isNew || isChanged ? "warning" : "muted", "•");
		lines.push(
			`  ${bullet} ${answer ? s.fg("muted", oneLine(item.text)) : oneLine(item.text)}${mark}${refs ? s.fg("dim", `  ${refs}`) : ""}`,
		);
		if (answer) {
			const said = [str(answer.option), oneLine(str(answer.text))].filter(Boolean).join(" — ");
			lines.push(s.fg("success", `      answered: ${said}`));
		} else if (Array.isArray(item.options) && item.options.length > 0) {
			const labels = item.options
				.filter((o) => isRecord(o) && typeof o.label === "string")
				.map((o, n) => `${n + 1}. ${o.label}`)
				.join("   ");
			lines.push(s.fg("muted", `      ${labels}`));
		}
	}
	if (open > 0)
		lines.push(
			s.fg("dim", `  /needs or ${NEEDS_SHORTCUT} to answer here, or reply "@${str(d.captainId) || captain} …"`),
		);
	return new Text(lines.join("\n"), opts.pad, 0);
};

/** The user answered a needs-you item: one quiet line, then what they said. */
export const renderAnswer: Renderer<HelmAnswerDetails> = (d, opts, theme, fallback) => {
	const s = themeStyle(theme);
	const captain = oneLine(str(d?.captainName)) || str(d?.captainId);
	if (!captain) return fallbackText(fallback, opts.pad, s, "answer");
	const where = str(d?.by) === "helm-app" ? " in the Helm app" : str(d?.by) === "helm-cli" ? " with helm answer" : "";
	const question = oneLine(str(d?.itemText));
	const head = `${s.fg("success", "↩")} ${s.fg("muted", `You answered${where}`)} ${s.bold(s.fg("accent", captain))}${question ? s.fg("dim", `  ⚑ "${question.length > 70 ? `${question.slice(0, 69)}…` : question}"`) : ""}`;
	const option = str(d?.option);
	const text = str(d?.text);
	const body = [option ? s.bold(option) : "", text ? (opts.expanded ? text : oneLine(text)) : ""]
		.filter(Boolean)
		.join(s.fg("dim", " — "));
	const tail = opts.expanded && d?.itemId ? s.fg("dim", `  ${d.itemId}`) : "";
	return new Text(`${head}${body ? `\n  ${body}` : ""}${tail}`, opts.pad, 0);
};

const NOTICE_LOOK = {
	info: { icon: "·", tone: "muted" },
	warning: { icon: "▲", tone: "warning" },
	error: { icon: "✗", tone: "error" },
} as const;

/** Crew lifecycle notices: their own mark; the text already names the thread. */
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
	const refs = [d?.captainId, d?.threadId, d?.threadState].filter(Boolean).join(" · ");
	const body = d?.level === "info" || !d?.level ? s.fg("muted", text) : s.fg(look.tone, text);
	return new Text(`${s.fg(look.tone, look.icon)} ${body}${refs ? s.fg("dim", `  ${refs}`) : ""}`, opts.pad, 0);
};

// ------------------------------------------------------------------ ui views

export const renderDigestView: Renderer<DigestViewData> = (d, opts, theme, fallback) => {
	const s = themeStyle(theme);
	const md = str(d?.markdown) || fallback;
	const container = new Container();
	const when = stamp(d?.fetchedAt);
	container.addChild(
		new Text(s.fg("dim", `/digest${d?.captainId ? ` ${d.captainId}` : ""}${when ? ` · ${when}` : ""}`), opts.pad, 0),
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
