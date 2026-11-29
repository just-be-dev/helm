/**
 * The router's decision logic, as pure functions of (message, captains, classifier scores,
 * config). No Pi, no socket, no clock: `index.ts` gathers the inputs, calls the classifier when
 * `needsClassifier()` says so, and acts on the decision.
 *
 * Order (DESIGN.md "The router"): explicit address, then the classifier, then escalation to the
 * Dispatch model. Every doubt escalates: a wrong confident route costs the user more than a turn
 * of the Dispatch model.
 */

import { hasFormerAlias } from "../../protocol/captain-names.ts";
import type { DeliveryMode } from "../../protocol/model.ts";
import { ROUTE_HELM, ROUTE_UNCLEAR } from "../../protocol/model.ts";
import type { MentionPart } from "./split.ts";
import { findMentions, splitByMentions } from "./split.ts";

/** What the router knows about one active captain. */
export interface RouteCaptain {
	id: string;
	name: string;
	alias?: string;
	/** Hidden handles from before a rename (`src/protocol/captain-names.ts`). */
	formerAliases?: string[];
	purpose: string;
	headline?: string;
	/** Open needs-you items (text). */
	needsYou: string[];
}

/** Classifier output: probabilities by label (captain ids, `helm`, `unclear`). */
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
	 * Auto-split: two or more captains at or above this escalate with reason `split`, so the
	 * Dispatch model can split the message (`helm_route_split`). Omitted: no auto-split.
	 */
	splitMinScore?: number;
}

/** Delivery modes the user can pick with a directive. `interrupt` is left to /to and the tools. */
const MODE_DIRECTIVES: Record<string, DeliveryMode> = { "!queue": "queue", "!steer": "steer" };

export type AddressOutcome =
	/** No explicit address: the classifier decides. `mode` is set when a `!queue`/`!steer` directive was given. */
	| { kind: "none"; body: string; mode?: DeliveryMode }
	| { kind: "match"; captain: RouteCaptain; body: string; mode?: DeliveryMode; ref: string }
	/** More than one captain fits the reference: ask the user to pick. */
	| { kind: "ambiguous"; candidates: RouteCaptain[]; body: string; mode?: DeliveryMode; ref: string }
	/**
	 * The address (`@name` or `captain=Name`) names no active captain: Dispatch creates one by
	 * that name (`src/protocol/auto-captain.ts`). `@types/node` and `@board's` are not addresses.
	 */
	| { kind: "unknown"; body: string; mode?: DeliveryMode; ref: string };

const TRAILING_PUNCTUATION = /[,:;.!?]+$/u;

/**
 * Captains a reference names. An exact alias, id, or full name wins outright; then a former name
 * or alias (from before a rename); otherwise the start of the name (two characters or more) or a
 * whole word of it (case-insensitive).
 */
export function matchCaptains(ref: string, captains: readonly RouteCaptain[]): RouteCaptain[] {
	const needle = ref.trim().toLowerCase();
	if (!needle) return [];
	const exact = captains.filter(
		(c) => c.alias?.toLowerCase() === needle || c.id.toLowerCase() === needle || c.name.toLowerCase() === needle,
	);
	if (exact.length > 0) return exact;
	const former = captains.filter((c) => hasFormerAlias(c, needle));
	if (former.length > 0) return former;
	return captains.filter((c) => {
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
 * Read the leading directives of a message: at most one address (`@ref` or `captain=Name`,
 * `captain="Two words"`) and at most one delivery mode (`!queue`, `!steer`), in either order.
 * In Pi's TUI a line that starts with `!` is a shell command, so there the mode goes after the
 * address (`@board !steer stop that`); RPC hosts can use either order.
 */
export function parseAddress(text: string, captains: readonly RouteCaptain[]): AddressOutcome {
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
		const eq = /^captain=(?:"([^"]+)"|'([^']+)'|(\S+))/iu.exec(rest);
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
	const matches = matchCaptains(ref, captains);
	if (matches.length === 1) return withMode({ kind: "match" as const, captain: matches[0]!, body, ref });
	if (matches.length > 1) return withMode({ kind: "ambiguous" as const, candidates: matches, body, ref });
	return withMode({ kind: "unknown" as const, body, ref });
}

export type MentionOutcome =
	/** No `@name` in the text fits a captain. */
	| { kind: "none" }
	/** Every mention is of this one captain. */
	| { kind: "one"; captain: RouteCaptain; ref: string }
	/** One name that fits several captains (and nothing else). */
	| { kind: "ambiguous"; candidates: RouteCaptain[]; ref: string }
	/** Two or more different captains (or a name that fits several, besides another mention). */
	| { kind: "several"; candidates: RouteCaptain[]; refs: string[] };

/**
 * The captains a message mentions anywhere (`findMentions`): what addresses a message that has no
 * leading address. Only names that fit a captain count; an unknown `@word` is plain text.
 */
export function readMentions(text: string, captains: readonly RouteCaptain[]): MentionOutcome {
	const found = findMentions(text, captains);
	if (found.length === 0) return { kind: "none" };
	const candidates = new Map<string, RouteCaptain>();
	const refs: string[] = [];
	for (const m of found) {
		for (const c of m.captains) candidates.set(c.id, c);
		if (!refs.some((r) => r.toLowerCase() === m.ref.toLowerCase())) refs.push(m.ref);
	}
	const unique = new Set(found.filter((m) => m.captains.length === 1).map((m) => m.captains[0]!.id));
	const ambiguous = found.filter((m) => m.captains.length > 1);
	if (ambiguous.length === 0 && unique.size === 1) {
		return { kind: "one", captain: found[0]!.captains[0]!, ref: found[0]!.ref };
	}
	if (unique.size === 0 && refs.length === 1) {
		return { kind: "ambiguous", candidates: ambiguous[0]!.captains, ref: ambiguous[0]!.ref };
	}
	return { kind: "several", candidates: [...candidates.values()], refs };
}

/** Labels the classifier chooses between: one per captain, plus `helm` and `unclear`. */
export function classifierLabels(captains: readonly RouteCaptain[]): Map<string, string> {
	const labels = new Map<string, string>(); // label → captain id
	const reserved = (id: string): boolean => id === ROUTE_HELM || id === ROUTE_UNCLEAR;
	// Captain ids are unique, so the plain ones cannot collide; a captain with a reserved id gets
	// `captain-<id>` (with a suffix when another captain already has that id, e.g. "Captain Helm").
	for (const c of captains) if (!reserved(c.id)) labels.set(c.id, c.id);
	for (const c of captains) {
		if (!reserved(c.id)) continue;
		let label = `captain-${c.id}`;
		for (let n = 2; labels.has(label); n++) label = `captain-${c.id}-${n}`;
		labels.set(label, c.id);
	}
	return labels;
}

export type EscalationReason =
	/** No active captain yet: the Dispatch model offers to create one. */
	| "no-captains"
	/** No classifier configured or available, it failed, timed out, or answered nonsense. */
	| "classifier-unavailable"
	/** The top captain was below `minConfidence` or within `minMargin` of the runner-up. */
	| "low-confidence"
	/** The classifier picked `helm`: about Helm itself. */
	| "helm"
	/** The classifier picked `unclear`. */
	| "unclear"
	/** Two or more captains scored at least `splitMinScore`: the message may hold parts for each. */
	| "split"
	/**
	 * Dispatch's own last reply ended with a question that is still open (recent, and this message
	 * is not addressed): the reply is probably the answer, so the Dispatch model takes it. The hint
	 * still carries the classifier scores, so it can forward other parts to captains.
	 */
	| "followup"
	/**
	 * The message has no leading address and mentions two or more different captains mid-text
	 * ("tell @ops that @board is done"): it may be for one of them, for each, or only name some.
	 */
	| "mentions"
	/** `@ref` or `captain=` fits several captains and the user did not pick one. */
	| "ambiguous-address"
	/** The address named no captain, and creating one failed (archived, invalid name, helmd refused). Set by the caller. */
	| "unknown-captain"
	/**
	 * The message is images without text: there is nothing for the classifier to read. (Images
	 * with text, or addressed to a captain, go to the captain with the message.)
	 */
	| "images"
	/** Sending to the captain failed (helmd down, captain archived, …). Set by the caller. */
	| "send-failed"
	/** Helm could not read the captains (helmd unreachable). Set by the caller. */
	| "helm-unavailable";

export type RouteDecision =
	| {
			action: "route";
			step: "address" | "classifier";
			captainId: string;
			/** Text to send (directives removed). */
			text: string;
			mode: DeliveryMode;
			/** Probability of the chosen captain (classifier step). */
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
			/** Candidate captain ids, for an ambiguous address or a close classifier call. */
			candidates?: string[];
			/** One line for the routing log and the model's hint. */
			note: string;
	  }
	/**
	 * The address names no captain: create one by that name (`ref`) with `text` as its first
	 * message. The caller escalates ("unknown-captain") when creating fails.
	 */
	| { action: "create"; step: "address"; ref: string; text: string; mode: DeliveryMode }
	/**
	 * The message mentions two or more captains at sentence starts (`split.ts`): send each its
	 * part, framed with the whole message (`message`, directives kept as typed).
	 */
	| { action: "split"; step: "address"; preamble: string; parts: MentionPart[]; message: string }
	/** Nothing to send (e.g. `@board` with no text). The caller tells the user; no model turn. */
	| { action: "reject"; text: string; note: string };

export interface DecideInput {
	text: string;
	captains: readonly RouteCaptain[];
	/**
	 * Classifier result: scores, `"unavailable"` when it was asked and failed, or `undefined` when
	 * it was not asked (`needsClassifier` was false).
	 */
	scores: RouteScores | "unavailable" | undefined;
	config: RouterThresholds;
	/** The message carries images. They go wherever the text goes; only images alone escalate. */
	hasImages?: boolean;
	/** Dispatch's own question is open (see `EscalationReason` "followup"). Addressed messages ignore it. */
	pendingQuestion?: boolean;
}

/**
 * Whether the classifier should be asked for this message. It reads the text only: images go along
 * with whatever it decides, and images without text are left to the Dispatch model.
 */
export function needsClassifier(text: string, captains: readonly RouteCaptain[]): boolean {
	if (captains.length === 0) return false;
	if (splitByMentions(text, captains)) return false;
	const address = parseAddress(text, captains);
	return address.kind === "none" && address.body.length > 0 && readMentions(text, captains).kind === "none";
}

export interface RankedLabel {
	/** The classifier label. */
	label: string;
	/** Captain id, when the label stands for a captain. */
	captainId?: string;
	p: number;
}

/** Known labels with finite probabilities, most likely first. */
export function rankScores(scores: RouteScores, captains: readonly RouteCaptain[]): RankedLabel[] {
	const labels = classifierLabels(captains);
	const ranked: RankedLabel[] = [];
	for (const [label, p] of Object.entries(scores.probabilities)) {
		if (typeof p !== "number" || !Number.isFinite(p)) continue;
		const captainId = labels.get(label);
		if (captainId !== undefined) ranked.push({ label, captainId, p });
		else if (label === ROUTE_HELM || label === ROUTE_UNCLEAR) ranked.push({ label, p });
	}
	return ranked.sort((a, b) => b.p - a.p);
}

/** Float slack for threshold comparisons (0.7 - 0.5 is 0.19999999999999996). */
const EPSILON = 1e-9;

const pct = (p: number): string => p.toFixed(2);

export function decideRoute(input: DecideInput): RouteDecision {
	const { captains, config } = input;
	const split = splitByMentions(input.text, captains);
	if (split) return { action: "split", step: "address", ...split, message: input.text.trim() };
	const address = parseAddress(input.text, captains);
	const text = address.body;
	const mode = address.mode;
	const base = mode ? { mode } : {};

	// Images are a message too: `@board` with a screenshot and no words goes to Board.
	const empty = !text && !input.hasImages;
	if (address.kind === "match") {
		if (empty) return { action: "reject", text, note: `nothing to send to ${address.captain.name}` };
		return { action: "route", step: "address", captainId: address.captain.id, text, mode: mode ?? "queue" };
	}
	if (address.kind === "ambiguous") {
		return {
			action: "escalate",
			reason: "ambiguous-address",
			text,
			...base,
			candidates: address.candidates.map((c) => c.id),
			note: `"${address.ref}" matches ${address.candidates.map((c) => c.id).join(", ")}`,
		};
	}
	if (address.kind === "unknown") {
		if (empty) return { action: "reject", text, note: `nothing to send to "${address.ref}"` };
		return { action: "create", step: "address", ref: address.ref, text, mode: mode ?? "queue" };
	}

	// No leading address: a mention anywhere else addresses the message, which is sent as typed
	// ("can you ask @ops to rotate the keys" reads fine to Ops).
	const mentioned = readMentions(input.text, captains);
	if (mentioned.kind === "one") {
		return { action: "route", step: "address", captainId: mentioned.captain.id, text, mode: mode ?? "queue" };
	}
	if (mentioned.kind === "ambiguous") {
		return {
			action: "escalate",
			reason: "ambiguous-address",
			text,
			...base,
			candidates: mentioned.candidates.map((c) => c.id),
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
	if (!text) return { action: "escalate", reason: "images", text, ...base, note: "images without text" };
	if (captains.length === 0) return { action: "escalate", reason: "no-captains", text, ...base, note: "no captains" };

	const scores = input.scores;
	if (input.pendingQuestion) {
		return {
			action: "escalate",
			reason: "followup",
			text,
			...base,
			...(scores && scores !== "unavailable" ? { scores } : {}),
			note: "reply to Dispatch's own open question",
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
	const ranked = rankScores(scores, captains);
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
	const captainCandidates = ranked.flatMap((r) => (r.captainId ? [r.captainId] : []));
	// Auto-split: only for a message that escalates anyway (a confident route stays a route, so
	// the split costs no extra model call), when two or more captains each score `splitMinScore`.
	const splitMin = config.splitMinScore;
	const several =
		splitMin !== undefined && splitMin > 0
			? ranked.filter((r) => r.captainId !== undefined && r.p + EPSILON >= splitMin)
			: [];
	const splitEscalation = (): Extract<RouteDecision, { action: "escalate" }> | undefined =>
		several.length >= 2
			? {
					action: "escalate",
					reason: "split",
					text,
					...withScores,
					candidates: several.flatMap((r) => (r.captainId ? [r.captainId] : [])),
					note: `${several.map((r) => `${r.captainId} ${pct(r.p)}`).join(", ")} (each at least ${pct(splitMin ?? 0)})`,
				}
			: undefined;
	if (top.captainId === undefined) {
		const asSplit = splitEscalation();
		if (asSplit) return asSplit;
		const reason = top.label === ROUTE_HELM ? "helm" : "unclear";
		return {
			action: "escalate",
			reason,
			text,
			...withScores,
			...(reason === "unclear" && captainCandidates.length ? { candidates: captainCandidates.slice(0, 3) } : {}),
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
			candidates: captainCandidates.slice(0, 3),
			note: `top ${top.captainId} ${pct(top.p)}, margin ${pct(margin)} (need ${pct(config.minConfidence)} and ${pct(config.minMargin)})`,
		};
	}
	return {
		action: "route",
		step: "classifier",
		captainId: top.captainId,
		text,
		mode: mode ?? "queue",
		probability: top.p,
		scores,
	};
}
