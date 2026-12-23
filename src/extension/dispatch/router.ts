/**
 * The router's decision logic, as pure functions of (message, agents, classifier scores,
 * config). No Pi, no socket, no clock: `index.ts` gathers the inputs, calls the classifier when
 * `needsClassifier()` says so, and acts on the decision.
 *
 * Order (DESIGN.md "The router"): explicit address, then the classifier, then escalation to the
 * Orchestrator model. Every doubt escalates: a wrong confident route costs the user more than a turn
 * of the Orchestrator model.
 */

import { hasFormerAlias } from "../../protocol/agent-names.ts";
import type { DeliveryMode } from "../../protocol/model.ts";
import { ROUTE_HELM, ROUTE_UNCLEAR } from "../../protocol/model.ts";
import type { MentionPart } from "./split.ts";
import { findMentions, splitByMentions } from "./split.ts";

/** What the router knows about one active agent. */
export interface RouteAgent {
	id: string;
	name: string;
	alias?: string;
	/** Hidden handles from before a rename (`src/protocol/agent-names.ts`). */
	formerAliases?: string[];
	purpose: string;
	headline?: string;
	/** Open needs-you items (text). */
	needsYou: string[];
}

/** Classifier output: probabilities by label (agent ids, `helm`, `unclear`). */
export interface RouteScores {
	/** Classifier label, e.g. "clef". */
	label: string;
	/** "provider/id" of the model that answered. */
	model?: string;
	probabilities: Record<string, number>;
	latencyMs?: number;
}

export interface RouterThresholds {
	minConfidence: number;
	minMargin: number;
	/**
	 * Auto-split: two or more agents at or above this escalate with reason `split`, so the
	 * Orchestrator model can split the message (`helm_route_split`). Omitted: no auto-split.
	 */
	splitMinScore?: number;
}

/** Delivery modes the user can pick with a directive. `interrupt` is left to /to and the tools. */
const MODE_DIRECTIVES: Record<string, DeliveryMode> = { "!queue": "queue", "!steer": "steer" };

export type AddressOutcome =
	/** No explicit address: the classifier decides. `mode` is set when a `!queue`/`!steer` directive was given. */
	| { kind: "none"; body: string; mode?: DeliveryMode }
	| { kind: "match"; agent: RouteAgent; body: string; mode?: DeliveryMode; ref: string }
	/** More than one agent fits the reference: ask the user to pick. */
	| { kind: "ambiguous"; candidates: RouteAgent[]; body: string; mode?: DeliveryMode; ref: string }
	/**
	 * The address (`@name` or `agent=Name`) names no active agent: Orchestrator creates one by
	 * that name (`src/protocol/auto-agent.ts`). `@types/node` and `@board's` are not addresses.
	 */
	| { kind: "unknown"; body: string; mode?: DeliveryMode; ref: string };

const TRAILING_PUNCTUATION = /[,:;.!?]+$/u;

/**
 * Agents a reference names. An exact alias, id, or full name wins outright; then a former name
 * or alias (from before a rename); otherwise the start of the name (two characters or more) or a
 * whole word of it (case-insensitive).
 */
export function matchAgents(ref: string, agents: readonly RouteAgent[]): RouteAgent[] {
	const needle = ref.trim().toLowerCase();
	if (!needle) return [];
	const exact = agents.filter(
		(c) => c.alias?.toLowerCase() === needle || c.id.toLowerCase() === needle || c.name.toLowerCase() === needle,
	);
	if (exact.length > 0) return exact;
	const former = agents.filter((c) => hasFormerAlias(c, needle));
	if (former.length > 0) return former;
	return agents.filter((c) => {
		const name = c.name.toLowerCase();
		// A one-letter prefix is too easy to hit by accident ("@a").
		if (needle.length >= 2 && name.startsWith(needle)) return true;
		return name.split(/[^\p{L}\p{N}]+/u).some((word) => word === needle);
	});
}

/** Strip a leading `:` or `,` and whitespace left over after an address token. */
function cleanBody(text: string): string {
	return text.replace(/^[\s,:]+/u, "").trim();
}

/**
 * Read the leading directives of a message: at most one address (`@ref` or `agent=Name`,
 * `agent="Two words"`) and at most one delivery mode (`!queue`, `!steer`), in either order.
 * In Pi's TUI a line that starts with `!` is a shell command, so there the mode goes after the
 * address (`@board !steer stop that`); RPC hosts can use either order.
 */
export function parseAddress(text: string, agents: readonly RouteAgent[]): AddressOutcome {
	let rest = text.trim();
	let mode: DeliveryMode | undefined;
	let ref: string | undefined;

	for (let i = 0; i < 2; i++) {
		const modeMatch = /^(!queue|!steer)(?=\s|$)/iu.exec(rest);
		if (modeMatch && mode === undefined) {
			mode = MODE_DIRECTIVES[modeMatch[1]!.toLowerCase()];
			rest = rest.slice(modeMatch[0].length).trimStart();
			continue;
		}
		if (ref !== undefined) break;
		// The token must end at whitespace, `,` `:` `;` `!` `?`, or the end: `@types/node` or
		// `@board's` is text, not an address.
		const at = /^@([\p{L}\p{N}][\p{L}\p{N}_.-]*)(?=[\s,:;!?]|$)/u.exec(rest);
		if (at) {
			const candidate = at[1]!.replace(TRAILING_PUNCTUATION, "");
			if (!candidate) break;
			ref = candidate;
			rest = rest.slice(at[0].length).replace(/^[\s,:]+/u, "");
			continue;
		}
		// `captain=` is the old spelling, still accepted.
		const eq = /^(?:agent|captain)=(?:"([^"]+)"|'([^']+)'|(\S+))/iu.exec(rest);
		if (eq) {
			ref = (eq[1] ?? eq[2] ?? eq[3] ?? "").replace(TRAILING_PUNCTUATION, "");
			rest = rest.slice(eq[0].length).replace(/^[\s,:]+/u, "");
			continue;
		}
		break;
	}

	const body = cleanBody(rest);
	const withMode = <T extends object>(o: T): T & { mode?: DeliveryMode } => (mode ? { ...o, mode } : o);
	if (ref === undefined) return withMode({ kind: "none" as const, body });
	const matches = matchAgents(ref, agents);
	if (matches.length === 1) return withMode({ kind: "match" as const, agent: matches[0]!, body, ref });
	if (matches.length > 1) return withMode({ kind: "ambiguous" as const, candidates: matches, body, ref });
	return withMode({ kind: "unknown" as const, body, ref });
}

export type MentionOutcome =
	/** No `@name` in the text fits an agent. */
	| { kind: "none" }
	/** Every mention is of this one agent. */
	| { kind: "one"; agent: RouteAgent; ref: string }
	/** One name that fits several agents (and nothing else). */
	| { kind: "ambiguous"; candidates: RouteAgent[]; ref: string }
	/** Two or more different agents (or a name that fits several, besides another mention). */
	| { kind: "several"; candidates: RouteAgent[]; refs: string[] };

/**
 * The agents a message mentions anywhere (`findMentions`): what addresses a message that has no
 * leading address. Only names that fit an agent count; an unknown `@word` is plain text.
 */
export function readMentions(text: string, agents: readonly RouteAgent[]): MentionOutcome {
	const found = findMentions(text, agents);
	if (found.length === 0) return { kind: "none" };
	const candidates = new Map<string, RouteAgent>();
	const refs: string[] = [];
	for (const m of found) {
		for (const c of m.agents) candidates.set(c.id, c);
		if (!refs.some((r) => r.toLowerCase() === m.ref.toLowerCase())) refs.push(m.ref);
	}
	const unique = new Set(found.filter((m) => m.agents.length === 1).map((m) => m.agents[0]!.id));
	const ambiguous = found.filter((m) => m.agents.length > 1);
	if (ambiguous.length === 0 && unique.size === 1) {
		return { kind: "one", agent: found[0]!.agents[0]!, ref: found[0]!.ref };
	}
	if (unique.size === 0 && refs.length === 1) {
		return { kind: "ambiguous", candidates: ambiguous[0]!.agents, ref: ambiguous[0]!.ref };
	}
	return { kind: "several", candidates: [...candidates.values()], refs };
}

/** Labels the classifier chooses between: one per agent, plus `helm` and `unclear`. */
export function classifierLabels(agents: readonly RouteAgent[]): Map<string, string> {
	const labels = new Map<string, string>(); // label → agent id
	const reserved = (id: string): boolean => id === ROUTE_HELM || id === ROUTE_UNCLEAR;
	// Agent ids are unique, so the plain ones cannot collide; an agent with a reserved id gets
	// `agent-<id>` (with a suffix when another agent already has that id, e.g. "Agent Helm").
	for (const c of agents) if (!reserved(c.id)) labels.set(c.id, c.id);
	for (const c of agents) {
		if (!reserved(c.id)) continue;
		let label = `agent-${c.id}`;
		for (let n = 2; labels.has(label); n++) label = `agent-${c.id}-${n}`;
		labels.set(label, c.id);
	}
	return labels;
}

export type EscalationReason =
	/** No active agent yet: the Orchestrator model offers to create one. */
	| "no-agents"
	/** No classifier configured or available, it failed, timed out, or answered nonsense. */
	| "classifier-unavailable"
	/** The top agent was below `minConfidence` or within `minMargin` of the runner-up. */
	| "low-confidence"
	/** The classifier picked `helm`: about Helm itself. */
	| "helm"
	/** The classifier picked `unclear`. */
	| "unclear"
	/** Two or more agents scored at least `splitMinScore`: the message may hold parts for each. */
	| "split"
	/**
	 * Orchestrator's own last reply ended with a question that is still open (recent, and this message
	 * is not addressed): the reply is probably the answer, so the Orchestrator model takes it. The hint
	 * still carries the classifier scores, so it can forward other parts to agents.
	 */
	| "followup"
	/**
	 * The message has no leading address and mentions two or more different agents mid-text
	 * ("tell @ops that @board is done"): it may be for one of them, for each, or only name some.
	 */
	| "mentions"
	/** `@ref` or `agent=` fits several agents and the user did not pick one. */
	| "ambiguous-address"
	/** The address named no agent, and creating one failed (archived, invalid name, helmd refused). Set by the caller. */
	| "unknown-agent"
	/**
	 * The message is images without text: there is nothing for the classifier to read. (Images
	 * with text, or addressed to an agent, go to the agent with the message.)
	 */
	| "images"
	/** Sending to the agent failed (helmd down, agent archived, …). Set by the caller. */
	| "send-failed"
	/** Helm could not read the agents (helmd unreachable). Set by the caller. */
	| "helm-unavailable"
	/** `router.mode` "hybrid": helmd's one-call router named no agent (`unclear`). Set by the caller. */
	| "router-unclear"
	/**
	 * "hybrid": the router says the message is for Orchestrator itself (create or manage agents, a
	 * question about Helm or all agents, addressed to Orchestrator), or there are no agents. Set by the caller.
	 */
	| "router-dispatch"
	/** "hybrid": the router call failed or timed out. Set by the caller. */
	| "router-unavailable";

export type RouteDecision =
	| {
			action: "route";
			step: "address" | "classifier";
			agentId: string;
			/** Text to send (directives removed). */
			text: string;
			mode: DeliveryMode;
			/** Probability of the chosen agent (classifier step). */
			probability?: number;
			scores?: RouteScores;
	  }
	| {
			action: "escalate";
			reason: EscalationReason;
			/** The message without directives. */
			text: string;
			mode?: DeliveryMode;
			scores?: RouteScores;
			/** Candidate agent ids, for an ambiguous address or a close classifier call. */
			candidates?: string[];
			/** The typed name of an ambiguous address (nothing is named exactly that: it may be a new agent). */
			ref?: string;
			/** One line for the routing log and the model's hint. */
			note: string;
	  }
	/**
	 * The address names no agent: create one by that name (`ref`) with `text` as its first
	 * message. The caller escalates ("unknown-agent") when creating fails.
	 */
	| { action: "create"; step: "address"; ref: string; text: string; mode: DeliveryMode }
	/**
	 * The message mentions two or more agents at sentence starts (`split.ts`): send each its
	 * part, framed with the whole message (`message`, directives kept as typed).
	 */
	| { action: "split"; step: "address"; preamble: string; parts: MentionPart[]; message: string }
	/** Nothing to send (e.g. `@board` with no text). The caller tells the user; no model turn. */
	| { action: "reject"; text: string; note: string };

export interface DecideInput {
	text: string;
	agents: readonly RouteAgent[];
	/**
	 * Classifier result: scores, `"unavailable"` when it was asked and failed, or `undefined` when
	 * it was not asked (`needsClassifier` was false).
	 */
	scores: RouteScores | "unavailable" | undefined;
	config: RouterThresholds;
	/** The message carries images. They go wherever the text goes; only images alone escalate. */
	hasImages?: boolean;
	/** The text is only the paths of its images: nothing to classify. */
	wordless?: boolean;
	/** Orchestrator's own question is open (see `EscalationReason` "followup"). Addressed messages ignore it. */
	pendingQuestion?: boolean;
}

/**
 * Whether the classifier should be asked for this message. It reads the text only: images go along
 * with whatever it decides, and images without text are left to the Orchestrator model.
 */
export function needsClassifier(text: string, agents: readonly RouteAgent[]): boolean {
	if (agents.length === 0) return false;
	if (splitByMentions(text, agents)) return false;
	const address = parseAddress(text, agents);
	return address.kind === "none" && address.body.length > 0 && readMentions(text, agents).kind === "none";
}

export interface RankedLabel {
	/** The classifier label. */
	label: string;
	/** Agent id, when the label stands for an agent. */
	agentId?: string;
	p: number;
}

/** Known labels with finite probabilities, most likely first. */
export function rankScores(scores: RouteScores, agents: readonly RouteAgent[]): RankedLabel[] {
	const labels = classifierLabels(agents);
	const ranked: RankedLabel[] = [];
	for (const [label, p] of Object.entries(scores.probabilities)) {
		if (typeof p !== "number" || !Number.isFinite(p)) continue;
		const agentId = labels.get(label);
		if (agentId !== undefined) ranked.push({ label, agentId, p });
		else if (label === ROUTE_HELM || label === ROUTE_UNCLEAR) ranked.push({ label, p });
	}
	return ranked.sort((a, b) => b.p - a.p);
}

/** Float slack for threshold comparisons (0.7 - 0.5 is 0.19999999999999996). */
const EPSILON = 1e-9;

const pct = (p: number): string => p.toFixed(2);

export function decideRoute(input: DecideInput): RouteDecision {
	const { agents, config } = input;
	const split = splitByMentions(input.text, agents);
	if (split) return { action: "split", step: "address", ...split, message: input.text.trim() };
	const address = parseAddress(input.text, agents);
	const text = address.body;
	const mode = address.mode;
	const base = mode ? { mode } : {};

	// Images are a message too: `@board` with a screenshot and no words goes to Board.
	const empty = !text && !input.hasImages;
	if (address.kind === "match") {
		if (empty) return { action: "reject", text, note: `nothing to send to ${address.agent.name}` };
		return { action: "route", step: "address", agentId: address.agent.id, text, mode: mode ?? "queue" };
	}
	if (address.kind === "ambiguous") {
		return {
			action: "escalate",
			reason: "ambiguous-address",
			text,
			...base,
			candidates: address.candidates.map((c) => c.id),
			ref: address.ref,
			note: `"${address.ref}" matches ${address.candidates.map((c) => c.id).join(", ")}`,
		};
	}
	if (address.kind === "unknown") {
		if (empty) return { action: "reject", text, note: `nothing to send to "${address.ref}"` };
		return { action: "create", step: "address", ref: address.ref, text, mode: mode ?? "queue" };
	}

	// No leading address: a mention anywhere else addresses the message, which is sent as typed
	// ("can you ask @ops to rotate the keys" reads fine to Ops).
	const mentioned = readMentions(input.text, agents);
	if (mentioned.kind === "one") {
		return { action: "route", step: "address", agentId: mentioned.agent.id, text, mode: mode ?? "queue" };
	}
	if (mentioned.kind === "ambiguous") {
		return {
			action: "escalate",
			reason: "ambiguous-address",
			text,
			...base,
			candidates: mentioned.candidates.map((c) => c.id),
			ref: mentioned.ref,
			note: `"${mentioned.ref}" matches ${mentioned.candidates.map((c) => c.id).join(", ")}`,
		};
	}
	if (mentioned.kind === "several") {
		return {
			action: "escalate",
			reason: "mentions",
			text,
			...base,
			candidates: mentioned.candidates.map((c) => c.id),
			note: `mentions ${mentioned.refs.map((r) => `@${r}`).join(", ")}`,
		};
	}

	if (empty) return { action: "reject", text, note: "empty message" };
	if (!text || input.wordless)
		return { action: "escalate", reason: "images", text, ...base, note: "images without text" };
	if (agents.length === 0) return { action: "escalate", reason: "no-agents", text, ...base, note: "no agents" };

	const scores = input.scores;
	if (input.pendingQuestion) {
		return {
			action: "escalate",
			reason: "followup",
			text,
			...base,
			...(scores && scores !== "unavailable" ? { scores } : {}),
			note: "reply to Orchestrator's own open question",
		};
	}
	if (scores === undefined || scores === "unavailable") {
		return {
			action: "escalate",
			reason: "classifier-unavailable",
			text,
			...base,
			note: scores === undefined ? "classifier not asked" : "classifier unavailable",
		};
	}
	const ranked = rankScores(scores, agents);
	const [top, second] = ranked;
	if (!top) {
		return {
			action: "escalate",
			reason: "classifier-unavailable",
			text,
			...base,
			scores,
			note: "classifier returned no known labels",
		};
	}
	const withScores = { ...base, scores };
	const agentCandidates = ranked.flatMap((r) => (r.agentId ? [r.agentId] : []));
	// Auto-split: only for a message that escalates anyway (a confident route stays a route, so
	// the split costs no extra model call), when two or more agents each score `splitMinScore`.
	const splitMin = config.splitMinScore;
	const several =
		splitMin !== undefined && splitMin > 0
			? ranked.filter((r) => r.agentId !== undefined && r.p + EPSILON >= splitMin)
			: [];
	const splitEscalation = (): Extract<RouteDecision, { action: "escalate" }> | undefined =>
		several.length >= 2
			? {
					action: "escalate",
					reason: "split",
					text,
					...withScores,
					candidates: several.flatMap((r) => (r.agentId ? [r.agentId] : [])),
					note: `${several.map((r) => `${r.agentId} ${pct(r.p)}`).join(", ")} (each at least ${pct(splitMin ?? 0)})`,
				}
			: undefined;
	if (top.agentId === undefined) {
		const asSplit = splitEscalation();
		if (asSplit) return asSplit;
		const reason = top.label === ROUTE_HELM ? "helm" : "unclear";
		return {
			action: "escalate",
			reason,
			text,
			...withScores,
			...(reason === "unclear" && agentCandidates.length ? { candidates: agentCandidates.slice(0, 3) } : {}),
			note: `${top.label} ${pct(top.p)}`,
		};
	}
	const margin = top.p - (second?.p ?? 0);
	if (top.p + EPSILON < config.minConfidence || margin + EPSILON < config.minMargin) {
		const asSplit = splitEscalation();
		if (asSplit) return asSplit;
		return {
			action: "escalate",
			reason: "low-confidence",
			text,
			...withScores,
			candidates: agentCandidates.slice(0, 3),
			note: `top ${top.agentId} ${pct(top.p)}, margin ${pct(margin)} (need ${pct(config.minConfidence)} and ${pct(config.minMargin)})`,
		};
	}
	return {
		action: "route",
		step: "classifier",
		agentId: top.agentId,
		text,
		mode: mode ?? "queue",
		probability: top.p,
		scores,
	};
}
