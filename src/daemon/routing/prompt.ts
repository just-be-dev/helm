/**
 * The one-call router's prompt and answer (docs/proposals/dispatch-routing.md): what Helm knows
 * at the moment of a message (each agent's purpose, headline, open needs-you items and recent
 * done items, when it last spoke, the last few turns, recent corrections) in, one line of JSON
 * out. Pure functions; `index.ts` gathers the facts and runs the call.
 *
 * The system prompt is the one the replay measured (Sonnet 5.5: 64 of 68 right, 4 `unclear`, 0
 * wrong), plus `new`, and `dispatch` for messages meant for Helm's own agent (managing agents,
 * questions about Helm or all agents; `router.mode` "hybrid" sends them to the Orchestrator agent).
 * Change it with a replay, not by feel.
 */

import { ROUTE_UNCLEAR } from "../../protocol/model.ts";

export const ROUTE_NEW = "new";
/** The message is for Orchestrator, Helm's own agent, not for one of the agents. */
export const ROUTE_DISPATCH = "dispatch";

export const ROUTE_SYSTEM_PROMPT = `You route the user's messages in Helm, a tool where several "agents" (long-running AI agents, each owning one area of work) work for one user. Helm itself has an agent too, "Orchestrator", which manages the agents and answers questions about Helm. Decide who should receive the message.

Answer with JSON only, on one line, nothing else: {"route": "<agent id>", "why": "<few words>"} or {"route": "dispatch", "why": "..."} or {"route": "unclear", "why": "..."} or {"route": "new", "why": "..."}.
- An agent id when the message is about that agent's area, or continues the conversation with it. Short replies ("yes", "go for it", "try again", "resume") almost always go to the agent the user was just talking to.
- "dispatch" when the message is for Helm rather than for one agent's work: it asks to create, rename, archive, restart or otherwise manage agents ("make an agent for…", "archive the blog agent"); it asks about Helm or about the agents as a whole ("what's everyone doing?", "which agent owns X?", "what needs me?"); or it is addressed to Orchestrator or Helm. Never pick an agent for these, even when the message names one.
- "new" only when the message clearly asks for work in an area no agent owns.
- "unclear" when it could fit several agents equally, or you would have to guess.
- An agent's purpose may still name its first job; "now" and "recently done" say what it works on today.
- A message sent from the Helm browser extension ends with "[browser]" lines: the page the user is on, and "Helm matched this page to agent <id>" when an agent's deployment URL or dev-server directory is that page. That match is strong evidence: route to it unless the message clearly concerns another agent's area.`;

export interface PromptAgent {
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
	/** `user` or an agent id. */
	from: string;
	/** For a user turn: the agent it went to. */
	to?: string;
	text: string;
}

export interface PromptCorrection {
	text: string;
	fromAgentId?: string;
	toAgentId: string;
}

export interface RoutePromptInput {
	now: number;
	agents: PromptAgent[];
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
	const lines = ["Agents:"];
	for (const c of input.agents) {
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
	if (input.agents.length === 0) lines.push("(none yet)");
	if (input.corrections.length > 0) {
		lines.push("\nMessages the user moved to another agent (learn from them):");
		for (const c of input.corrections)
			lines.push(`- "${excerpt(c.text, 160)}": ${c.fromAgentId ? `not ${c.fromAgentId}, ` : ""}${c.toAgentId}`);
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
	| { route: typeof ROUTE_NEW; why?: string }
	| { route: typeof ROUTE_DISPATCH; why?: string };

/**
 * The model's line of JSON: a known agent (by id, name or alias, any case), `unclear`, `new` or
 * `dispatch` (an agent of that id or name still wins: the user named it).
 * Anything else (prose, an unknown agent) is an error: the caller falls back as for `unclear`.
 */
export function parseRouteAnswer(
	text: string,
	agents: readonly { id: string; name: string; alias?: string }[],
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
	const agent =
		agents.find((c) => c.id === route) ??
		agents.find((c) => c.id.toLowerCase() === key || c.name.toLowerCase() === key || c.alias?.toLowerCase() === key);
	if (!agent && (key === ROUTE_DISPATCH || key === "helm"))
		return { ok: true, answer: withWhy({ route: ROUTE_DISPATCH }) };
	if (!agent) return { ok: false, error: `unknown agent "${excerpt(route, 40)}"` };
	return { ok: true, answer: withWhy({ route: agent.id }) };
}
