/**
 * Thread model allowlist: the models (and thinking levels) an agent may pick for its threads.
 *
 * The user sets it: `models.threadAllowed` in config.json is the global list; an agent's own
 * `threadAllowed` (set with `helm agent set --allow` or `/agent set --allow`) replaces it for
 * that agent. The models behind the thread kinds (`threadModels`: coding, simple, trivial) are on
 * every agent's list implicitly. `thread.start` (thread_start), `thread.send` (thread_send with a
 * model) and `task.plan`/`task.update` check an agent's choices against it.
 *
 * Pure helpers, no I/O: helmd, the agent extension and the CLI share them.
 */

import * as Schema from "effect/Schema";
import { DEFAULT_CONFIG, formatModelRef, parseModelRef } from "./config.ts";
import {
	THREAD_KINDS,
	ThreadKind,
	ThreadModelChoice,
	ThreadModelPrice,
	type ModelRef,
	THINKING_LEVELS,
	type ThinkingLevel,
	type Thread,
	type ThreadThinking,
} from "./model.ts";
import { MutableStruct } from "./schema.ts";
import { formatCostSplit } from "./usage.ts";
import { neutralProvider } from "./provider-map.ts";

export { ThreadModelChoice, ThreadModelPrice };

/** An entry of an agent's effective list: also the kinds whose default model it is. */
export const AllowedThreadModel = MutableStruct({
	...ThreadModelChoice.fields,
	kinds: Schema.optionalKey(Schema.mutable(Schema.Array(ThreadKind))),
}).annotate({ identifier: "AllowedThreadModel" });
export interface AllowedThreadModel extends Schema.Schema.Type<typeof AllowedThreadModel> {}

/** The order of thinking levels (off = 0). */
export function thinkingRank(level: ThinkingLevel): number {
	return THINKING_LEVELS.indexOf(level);
}

/** The lower of two levels. */
export function minThinking(a: ThinkingLevel, b: ThinkingLevel | undefined): ThinkingLevel {
	return b !== undefined && thinkingRank(b) < thinkingRank(a) ? b : a;
}

/** Whichever login runs it: a list written with `pi-sub-anthropic/…` allows `anthropic/…` too. */
export function sameModel(a: ModelRef, b: ModelRef): boolean {
	return neutralProvider(a.provider) === neutralProvider(b.provider) && a.id === b.id;
}

export function findThreadModel<T extends ThreadModelChoice>(list: readonly T[], model: ModelRef): T | undefined {
	return list.find((entry) => sameModel(entry.model, model));
}

/**
 * An agent's effective list: its own `threadAllowed`, else the global list; entries without a note
 * or price take them from the global entry of the same model; each thread kind's model is added
 * (or marked) as that kind's default.
 */
export function effectiveThreadModels(
	agent: { threadModels: Record<ThreadKind, ModelRef>; threadAllowed?: readonly ThreadModelChoice[] | undefined },
	global: readonly ThreadModelChoice[],
): AllowedThreadModel[] {
	const enrich = (entry: ThreadModelChoice): AllowedThreadModel => {
		const out: AllowedThreadModel = { ...entry, model: { ...entry.model } };
		const fallback = findThreadModel(global, entry.model);
		if (fallback) {
			if (out.goodFor === undefined && fallback.goodFor !== undefined) out.goodFor = fallback.goodFor;
			if (out.price === undefined && fallback.price !== undefined) out.price = { ...fallback.price };
		}
		return out;
	};
	const list: AllowedThreadModel[] = [];
	for (const entry of agent.threadAllowed ?? global) {
		if (!findThreadModel(list, entry.model)) list.push(enrich(entry));
	}
	for (const kind of THREAD_KINDS) {
		const model = agent.threadModels[kind];
		let entry = findThreadModel(list, model);
		if (!entry) {
			entry = enrich({ model });
			list.push(entry);
		}
		entry.kinds = [...(entry.kinds ?? []), kind];
	}
	return list;
}

/** An agent's effective list under a resolved config (`models.threadAllowed`, absent in very old configs: none). */
export function threadChoicesFor(
	agent: { threadModels: Record<ThreadKind, ModelRef>; threadAllowed?: readonly ThreadModelChoice[] | undefined },
	config: { models: { threadAllowed?: readonly ThreadModelChoice[] } },
): AllowedThreadModel[] {
	return effectiveThreadModels(agent, config.models.threadAllowed ?? []);
}

/** The default thinking level of a kind: the agent's own, else config's. */
export function kindThinking(
	agent: { threadThinking?: ThreadThinking },
	config: { models: { threadThinking?: ThreadThinking } },
	kind: ThreadKind,
): ThinkingLevel {
	return (
		agent.threadThinking?.[kind] ?? config.models.threadThinking?.[kind] ?? DEFAULT_CONFIG.models.threadThinking[kind]
	);
}

/** "anthropic/claude-sonnet-5-5 (max thinking high)", for error messages and lists. */
function shortChoice(entry: AllowedThreadModel): string {
	return `${formatModelRef(entry.model)}${entry.maxThinking ? ` (max thinking ${entry.maxThinking})` : ""}`;
}

/** The allowed choices in one line: "a (max thinking high), b, c". */
export function allowedChoicesText(list: readonly AllowedThreadModel[]): string {
	return list.map(shortChoice).join(", ");
}

/**
 * Check a model and an explicitly chosen thinking level against a list. Returns the entry; throws
 * an Error naming the allowed choices when the model is not on the list or the level is above the
 * entry's cap.
 */
export function checkThreadChoice(
	list: readonly AllowedThreadModel[],
	model: ModelRef,
	thinking: ThinkingLevel | undefined,
	where = "model",
): AllowedThreadModel {
	const entry = findThreadModel(list, model);
	if (!entry)
		throw new Error(
			`${where} ${formatModelRef(model)} is not on this agent's thread model list (the user sets it). Allowed: ${allowedChoicesText(list)}`,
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
export function formatPrice(price: ThreadModelPrice): string {
	const parts = [`${formatPerMTok(price.input)} in`, `${formatPerMTok(price.output)} out`];
	if (price.cacheRead !== undefined) parts.push(`${formatPerMTok(price.cacheRead)} cache read`);
	if (price.cacheWrite !== undefined) parts.push(`${formatPerMTok(price.cacheWrite)} cache write`);
	return `${parts.join(" / ")} per MTok`;
}

/** One line per entry, for the agent prompt and `agent set`. */
export function formatThreadModelLine(entry: AllowedThreadModel): string {
	const bits: string[] = [];
	if (entry.kinds?.length) bits.push(`default for ${entry.kinds.join(", ")}`);
	bits.push(entry.maxThinking ? `thinking up to ${entry.maxThinking}` : "any thinking level");
	if (entry.price) bits.push(formatPrice(entry.price));
	const note = entry.goodFor ? `: ${entry.goodFor}` : "";
	return `\`${formatModelRef(entry.model)}\` (${bits.join("; ")})${note}`;
}

/**
 * What a thread ran on and spent so far, one line: thread reports, thread_list, task records.
 * "anthropic/claude-sonnet-5-5 (simple), thinking low, 3 turns, $0.42".
 */
export function formatRunLine(thread: Pick<Thread, "model" | "thinking" | "kind" | "usage">): string {
	const turns = thread.usage.turns;
	return `${formatModelRef(thread.model)}${thread.kind ? ` (${thread.kind})` : ""}, thinking ${thread.thinking}, ${turns} turn${turns === 1 ? "" : "s"}, ${formatCostSplit(thread.usage.costUsd, thread.usage.subscriptionUsd)}`;
}

// ---------------------------------------------------------------- parsing (config, CLI)

function isPrice(value: unknown): value is ThreadModelPrice {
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
export function parseThreadModelChoice(value: unknown): ThreadModelChoice | string {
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
	const out: ThreadModelChoice = { model };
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
export function parseAllowSpec(spec: string): ThreadModelChoice | string {
	const value = spec.trim();
	const colon = value.lastIndexOf(":");
	const level = colon > 0 ? value.slice(colon + 1).toLowerCase() : "";
	const hasLevel = colon > 0 && THINKING_LEVELS.includes(level as ThinkingLevel);
	const model = parseModelRef(hasLevel ? value.slice(0, colon) : value);
	if (!model) return `"${spec}" is not "provider/id[:maxThinking]"`;
	return hasLevel ? { model, maxThinking: level as ThinkingLevel } : { model };
}
