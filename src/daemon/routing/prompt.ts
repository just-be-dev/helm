/**
 * The one-call router's prompt and answer (docs/proposals/dispatch-routing.md): what Helm knows
 * at the moment of a message (each captain's purpose, headline, open needs-you items and recent
 * done items, when it last spoke, the last few turns, recent corrections) in, one line of JSON
 * out. Pure functions; `index.ts` gathers the facts and runs the call.
 *
 * The system prompt is the one the replay measured (Sonnet 5.5: 64 of 68 right, 4 `unclear`, 0
 * wrong), plus `new` and a line about the Helm app itself. Change it with a replay, not by feel.
 */

import { ROUTE_UNCLEAR } from "../../protocol/model.ts";

export const ROUTE_NEW = "new";

export const ROUTE_SYSTEM_PROMPT = `You route the user's messages in Helm, a tool where several "captains" (long-running AI agents, each owning one area of work) work for one user. Decide which captain should receive the message.

Answer with JSON only, on one line, nothing else: {"route": "<captain id>", "why": "<few words>"} or {"route": "unclear", "why": "..."} or {"route": "new", "why": "..."}.
- A captain id when the message is about that captain's area, or continues the conversation with it. Short replies ("yes", "go for it", "try again", "resume") almost always go to the captain the user was just talking to.
- "new" only when the message clearly asks for work in an area no captain owns, or asks to create a captain.
- "unclear" when it could fit several captains equally, or you would have to guess.
- A captain's purpose may still name its first job; "now" and "recently done" say what it works on today.
- A message sent from the Helm browser extension ends with "[browser]" lines: the page the user is on, and "Helm matched this page to captain <id>" when a captain's deployment URL or dev-server directory is that page. That match is strong evidence: route to it unless the message clearly concerns another captain's area.`;

export interface PromptCaptain {
	id: string;
	name: string;
	alias?: string;
	purpose: string;
	headline?: string;
	needsYou: string[];
	/** Newest first. */
	done: string[];
	/** When it last replied to the user (ms). */
	lastSpokeAt?: number;
}

export interface PromptTurn {
	at: number;
	/** `user` or a captain id. */
	from: string;
	/** For a user turn: the captain it went to. */
	to?: string;
	text: string;
}

export interface PromptCorrection {
	text: string;
	fromCaptainId?: string;
	toCaptainId: string;
}

export interface RoutePromptInput {
	now: number;
	captains: PromptCaptain[];
	/** Oldest first. */
	recent: PromptTurn[];
	corrections: PromptCorrection[];
	message: string;
	hasImages?: boolean;
}

/** Turns of the conversation the model sees, and how much of each. */
export const PROMPT_TURNS = 6;
const TURN_CHARS = 300;
const PURPOSE_CHARS = 400;
const MESSAGE_CHARS = 2000;

function excerpt(text: string, max: number): string {
	const flat = text.split(/\s+/).filter(Boolean).join(" ");
	return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

function ago(now: number, at: number): string {
	const minutes = Math.max(0, Math.round((now - at) / 60_000));
	if (minutes < 120) return `${minutes} min ago`;
	const hours = Math.round(minutes / 60);
	return hours < 48 ? `${hours} h ago` : `${Math.round(hours / 24)} days ago`;
}

export function buildRoutePrompt(input: RoutePromptInput): string {
	const lines = ["Captains:"];
	for (const c of input.captains) {
		let s = `- id "${c.id}", name "${c.name}"${c.alias ? `, alias "${c.alias}"` : ""}`;
		s += `\n  purpose: ${excerpt(c.purpose || "(not set yet)", PURPOSE_CHARS)}`;
		if (c.headline) s += `\n  now: ${excerpt(c.headline, 160)}`;
		if (c.done.length > 0)
			s += `\n  recently done: ${c.done
				.slice(0, 3)
				.map((d) => excerpt(d, 100))
				.join(" | ")}`;
		if (c.needsYou.length > 0)
			s += `\n  waiting on the user: ${c.needsYou
				.slice(0, 4)
				.map((d) => excerpt(d, 120))
				.join(" | ")}`;
		if (c.lastSpokeAt !== undefined) s += `\n  last spoke to the user ${ago(input.now, c.lastSpokeAt)}`;
		lines.push(s);
	}
	if (input.captains.length === 0) lines.push("(none yet)");
	if (input.corrections.length > 0) {
		lines.push("\nMessages the user moved to another captain (learn from them):");
		for (const c of input.corrections)
			lines.push(`- "${excerpt(c.text, 160)}": ${c.fromCaptainId ? `not ${c.fromCaptainId}, ` : ""}${c.toCaptainId}`);
	}
	lines.push("\nRecent conversation (oldest first):");
	const turns = input.recent.slice(-PROMPT_TURNS);
	if (turns.length === 0) lines.push("(nothing yet)");
	for (const t of turns) {
		const who = t.from === "user" ? `user → ${t.to ?? "?"}` : `${t.from} → user`;
		lines.push(`- ${ago(input.now, t.at)}, ${who}: ${excerpt(t.text, TURN_CHARS)}`);
	}
	const message = input.message + (input.hasImages ? " [the user attached an image]" : "");
	lines.push(`\nThe user's new message:\n${excerpt(message, MESSAGE_CHARS)}`);
	return lines.join("\n");
}

export type RouteAnswer =
	| { route: string; why?: string }
	| { route: typeof ROUTE_UNCLEAR; why?: string }
	| { route: typeof ROUTE_NEW; why?: string };

/**
 * The model's line of JSON: a known captain (by id, name or alias, any case), `unclear` or `new`.
 * Anything else (prose, an unknown captain) is an error: the caller falls back as for `unclear`.
 */
export function parseRouteAnswer(
	text: string,
	captains: readonly { id: string; name: string; alias?: string }[],
): { ok: true; answer: RouteAnswer } | { ok: false; error: string } {
	const start = text.indexOf("{");
	const end = text.lastIndexOf("}");
	if (start < 0 || end <= start) return { ok: false, error: `not JSON: ${excerpt(text, 80)}` };
	let parsed: unknown;
	try {
		parsed = JSON.parse(text.slice(start, end + 1));
	} catch {
		return { ok: false, error: `not JSON: ${excerpt(text, 80)}` };
	}
	const obj = parsed as { route?: unknown; why?: unknown } | null;
	if (!obj || typeof obj.route !== "string") return { ok: false, error: "no route in the answer" };
	const why = typeof obj.why === "string" && obj.why.length > 0 ? excerpt(obj.why, 200) : undefined;
	const route = obj.route.trim();
	const key = route.toLowerCase().replace(/^@/, "");
	const withWhy = <T extends RouteAnswer>(a: T): T => (why ? { ...a, why } : a);
	if (key === ROUTE_UNCLEAR) return { ok: true, answer: withWhy({ route: ROUTE_UNCLEAR }) };
	if (key === ROUTE_NEW) return { ok: true, answer: withWhy({ route: ROUTE_NEW }) };
	const captain =
		captains.find((c) => c.id === route) ??
		captains.find((c) => c.id.toLowerCase() === key || c.name.toLowerCase() === key || c.alias?.toLowerCase() === key);
	if (!captain) return { ok: false, error: `unknown captain "${excerpt(route, 40)}"` };
	return { ok: true, answer: withWhy({ route: captain.id }) };
}
