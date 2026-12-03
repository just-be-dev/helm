/**
 * Crew model allowlist: the models (and thinking levels) a captain may pick for its crew threads.
 *
 * The user sets it: `models.crewAllowed` in config.json is the global list; a captain's own
 * `crewAllowed` (set with `helm captain set --allow` or `/captain set --allow`) replaces it for
 * that captain. The models behind the crew kinds (`crewModels`: coding, simple, trivial) are on
 * every captain's list implicitly. `thread.start` (crew_start), `thread.send` (crew_send with a
 * model) and `task.plan`/`task.update` check a captain's choices against it.
 *
 * Pure helpers, no I/O: helmd, the captain extension and the CLI share them.
 */

import { formatModelRef, parseModelRef } from "./config.ts";
import type { CrewKind, ModelRef, ThinkingLevel, Thread } from "./model.ts";
import { CREW_KINDS, THINKING_LEVELS } from "./model.ts";
import { formatCostSplit } from "./usage.ts";

/** USD per million tokens. */
export interface CrewModelPrice {
	input: number;
	output: number;
	cacheRead?: number;
	cacheWrite?: number;
}

/** One entry of an allowlist. */
export interface CrewModelChoice {
	model: ModelRef;
	/** Highest thinking level a captain may pick with this model. Absent: any. */
	maxThinking?: ThinkingLevel;
	/** One line: what the model is good for (shown to the captain). */
	goodFor?: string;
	/** Fallback price when Pi's model registry does not know the model. */
	price?: CrewModelPrice;
}

/** An entry of a captain's effective list: also the kinds whose default model it is. */
export interface AllowedCrewModel extends CrewModelChoice {
	kinds?: CrewKind[];
}

/** The order of thinking levels (off = 0). */
export function thinkingRank(level: ThinkingLevel): number {
	return THINKING_LEVELS.indexOf(level);
}

/** The lower of two levels. */
export function minThinking(a: ThinkingLevel, b: ThinkingLevel | undefined): ThinkingLevel {
	return b !== undefined && thinkingRank(b) < thinkingRank(a) ? b : a;
}

export function sameModel(a: ModelRef, b: ModelRef): boolean {
	return a.provider === b.provider && a.id === b.id;
}

export function findCrewModel<T extends CrewModelChoice>(list: readonly T[], model: ModelRef): T | undefined {
	return list.find((entry) => sameModel(entry.model, model));
}

/**
 * A captain's effective list: its own `crewAllowed`, else the global list; entries without a note
 * or price take them from the global entry of the same model; each crew kind's model is added
 * (or marked) as that kind's default.
 */
export function effectiveCrewModels(
	captain: { crewModels: Record<CrewKind, ModelRef>; crewAllowed?: readonly CrewModelChoice[] | undefined },
	global: readonly CrewModelChoice[],
): AllowedCrewModel[] {
	const enrich = (entry: CrewModelChoice): AllowedCrewModel => {
		const out: AllowedCrewModel = { ...entry, model: { ...entry.model } };
		const fallback = findCrewModel(global, entry.model);
		if (fallback) {
			if (out.goodFor === undefined && fallback.goodFor !== undefined) out.goodFor = fallback.goodFor;
			if (out.price === undefined && fallback.price !== undefined) out.price = { ...fallback.price };
		}
		return out;
	};
	const list: AllowedCrewModel[] = [];
	for (const entry of captain.crewAllowed ?? global) {
		if (!findCrewModel(list, entry.model)) list.push(enrich(entry));
	}
	for (const kind of CREW_KINDS) {
		const model = captain.crewModels[kind];
		let entry = findCrewModel(list, model);
		if (!entry) {
			entry = enrich({ model });
			list.push(entry);
		}
		entry.kinds = [...(entry.kinds ?? []), kind];
	}
	return list;
}

/** A captain's effective list under a resolved config (`models.crewAllowed`, absent in very old configs: none). */
export function crewChoicesFor(
	captain: { crewModels: Record<CrewKind, ModelRef>; crewAllowed?: readonly CrewModelChoice[] | undefined },
	config: { models: { crewAllowed?: readonly CrewModelChoice[] } },
): AllowedCrewModel[] {
	return effectiveCrewModels(captain, config.models.crewAllowed ?? []);
}

/** "anthropic/claude-sonnet-5-5 (max thinking high)", for error messages and lists. */
function shortChoice(entry: AllowedCrewModel): string {
	return `${formatModelRef(entry.model)}${entry.maxThinking ? ` (max thinking ${entry.maxThinking})` : ""}`;
}

/** The allowed choices in one line: "a (max thinking high), b, c". */
export function allowedChoicesText(list: readonly AllowedCrewModel[]): string {
	return list.map(shortChoice).join(", ");
}

/**
 * Check a model and an explicitly chosen thinking level against a list. Returns the entry; throws
 * an Error naming the allowed choices when the model is not on the list or the level is above the
 * entry's cap.
 */
export function checkCrewChoice(
	list: readonly AllowedCrewModel[],
	model: ModelRef,
	thinking: ThinkingLevel | undefined,
	where = "model",
): AllowedCrewModel {
	const entry = findCrewModel(list, model);
	if (!entry)
		throw new Error(
			`${where} ${formatModelRef(model)} is not on this captain's crew model list (the user sets it). Allowed: ${allowedChoicesText(list)}`,
		);
	if (
		thinking !== undefined &&
		entry.maxThinking !== undefined &&
		thinkingRank(thinking) > thinkingRank(entry.maxThinking)
	)
		throw new Error(
			`thinking ${thinking} is above the cap for ${formatModelRef(model)} (max ${entry.maxThinking}). Allowed: ${allowedChoicesText(list)}`,
		);
	return entry;
}

function formatPerMTok(usd: number): string {
	return `$${Number.isInteger(usd) ? usd : Number(usd.toFixed(3))}`;
}

/** "$3 in / $15 out / $0.3 cache read per MTok". */
export function formatPrice(price: CrewModelPrice): string {
	const parts = [`${formatPerMTok(price.input)} in`, `${formatPerMTok(price.output)} out`];
	if (price.cacheRead !== undefined) parts.push(`${formatPerMTok(price.cacheRead)} cache read`);
	if (price.cacheWrite !== undefined) parts.push(`${formatPerMTok(price.cacheWrite)} cache write`);
	return `${parts.join(" / ")} per MTok`;
}

/** One line per entry, for the captain prompt and `captain set`. */
export function formatCrewModelLine(entry: AllowedCrewModel): string {
	const bits: string[] = [];
	if (entry.kinds?.length) bits.push(`default for ${entry.kinds.join(", ")}`);
	bits.push(entry.maxThinking ? `thinking up to ${entry.maxThinking}` : "any thinking level");
	if (entry.price) bits.push(formatPrice(entry.price));
	const note = entry.goodFor ? `: ${entry.goodFor}` : "";
	return `\`${formatModelRef(entry.model)}\` (${bits.join("; ")})${note}`;
}

/**
 * What a crew thread ran on and spent so far, one line: crew reports, crew_list, task records.
 * "anthropic/claude-sonnet-5-5 (simple), thinking low, 3 turns, $0.42".
 */
export function formatRunLine(thread: Pick<Thread, "model" | "thinking" | "kind" | "usage">): string {
	const turns = thread.usage.turns;
	return `${formatModelRef(thread.model)}${thread.kind ? ` (${thread.kind})` : ""}, thinking ${thread.thinking}, ${turns} turn${turns === 1 ? "" : "s"}, ${formatCostSplit(thread.usage.costUsd, thread.usage.subscriptionUsd)}`;
}

// ---------------------------------------------------------------- parsing (config, CLI)

function isPrice(value: unknown): value is CrewModelPrice {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const p = value as Record<string, unknown>;
	const num = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0;
	if (!num(p.input) || !num(p.output)) return false;
	if (p.cacheRead !== undefined && !num(p.cacheRead)) return false;
	if (p.cacheWrite !== undefined && !num(p.cacheWrite)) return false;
	return Object.keys(p).every((k) => ["input", "output", "cacheRead", "cacheWrite"].includes(k));
}

/**
 * One entry as written in config.json (`{ model, maxThinking?, goodFor?, price? }`) or sent over
 * the protocol (model as a ModelRef). Returns an error message instead of throwing.
 */
export function parseCrewModelChoice(value: unknown): CrewModelChoice | string {
	if (typeof value === "string") return parseAllowSpec(value);
	if (typeof value !== "object" || value === null || Array.isArray(value))
		return 'expected { "model": "provider/id", "maxThinking"?, "goodFor"?, "price"? }';
	const v = value as Record<string, unknown>;
	for (const key of Object.keys(v))
		if (!["model", "maxThinking", "goodFor", "price"].includes(key)) return `unknown key ${key}`;
	let model: ModelRef | undefined;
	if (typeof v.model === "string") model = parseModelRef(v.model.trim());
	else if (typeof v.model === "object" && v.model !== null) {
		const m = v.model as Partial<ModelRef>;
		if (typeof m.provider === "string" && m.provider && typeof m.id === "string" && m.id)
			model = { provider: m.provider, id: m.id };
	}
	if (!model) return 'model must be "provider/id"';
	const out: CrewModelChoice = { model };
	if (v.maxThinking !== undefined) {
		if (!THINKING_LEVELS.includes(v.maxThinking as ThinkingLevel))
			return `maxThinking must be one of ${THINKING_LEVELS.join(", ")}`;
		out.maxThinking = v.maxThinking as ThinkingLevel;
	}
	if (v.goodFor !== undefined) {
		if (typeof v.goodFor !== "string") return "goodFor must be a string";
		const note = v.goodFor.replace(/\s+/g, " ").trim();
		if (note) out.goodFor = note.length > 200 ? `${note.slice(0, 199)}…` : note;
	}
	if (v.price !== undefined) {
		if (!isPrice(v.price)) return "price must be { input, output, cacheRead?, cacheWrite? } in USD per MTok";
		out.price = { ...v.price };
	}
	return out;
}

/** `provider/id[:maxThinking]`, the form `--allow` takes. Returns an error message instead of throwing. */
export function parseAllowSpec(spec: string): CrewModelChoice | string {
	const value = spec.trim();
	const colon = value.lastIndexOf(":");
	const level = colon > 0 ? value.slice(colon + 1).toLowerCase() : "";
	const hasLevel = colon > 0 && THINKING_LEVELS.includes(level as ThinkingLevel);
	const model = parseModelRef(hasLevel ? value.slice(0, colon) : value);
	if (!model) return `"${spec}" is not "provider/id[:maxThinking]"`;
	return hasLevel ? { model, maxThinking: level as ThinkingLevel } : { model };
}
