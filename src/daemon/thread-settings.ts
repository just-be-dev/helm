/**
 * The thread model settings as a patch changes them: an agent's (`agent.update`) and the defaults in
 * config.json (`settings.setModels`) are checked and merged the same way.
 */

import { mustParseModelRef } from "../protocol/config.ts";
import { invalidParams } from "../protocol/errors.ts";
import type { AgentUpdateParams } from "../protocol/methods.ts";
import {
	type ModelRef,
	THINKING_LEVELS,
	type ThinkingLevel,
	THREAD_KINDS,
	type ThreadModelPolicy,
	type ThreadThinking,
} from "../protocol/model.ts";
import { parseThreadModelChoice, sameModel, type ThreadModelChoice } from "../protocol/thread-models.ts";

export function checkModel(value: unknown, name: string): ModelRef {
	if (typeof value === "string") {
		try {
			return mustParseModelRef(value);
		} catch {
			throw invalidParams(`${name} must be "provider/id"`);
		}
	}
	const m = value as Partial<ModelRef> | undefined;
	if (!m || typeof m.provider !== "string" || !m.provider || typeof m.id !== "string" || !m.id) {
		throw invalidParams(`${name} must be { provider, id }`);
	}
	return { provider: m.provider, id: m.id };
}

export function checkThinking(value: unknown, name: string): ThinkingLevel {
	if (typeof value !== "string" || !THINKING_LEVELS.includes(value as ThinkingLevel)) {
		throw invalidParams(`${name} must be one of ${THINKING_LEVELS.join(", ")}`);
	}
	return value as ThinkingLevel;
}

export function mergeThreadModels(base: ThreadModelPolicy, patch: unknown): ThreadModelPolicy {
	if (patch === undefined) return base;
	if (!patch || typeof patch !== "object") throw invalidParams("threadModels must be an object");
	const out = { ...base };
	for (const kind of THREAD_KINDS) {
		const value = (patch as Record<string, unknown>)[kind];
		if (value !== undefined) out[kind] = checkModel(value, `threadModels.${kind}`);
	}
	return out;
}

/** One list of `ThreadModelChoice` from the protocol, checked. */
export function checkThreadChoices(value: unknown, name: string): ThreadModelChoice[] {
	if (!Array.isArray(value)) throw invalidParams(`${name} must be a list`);
	return value.map((v, i) => {
		const entry = parseThreadModelChoice(v);
		if (typeof entry === "string") throw invalidParams(`${name}[${i}]: ${entry}`);
		return entry;
	});
}

/**
 * The agent's next `threadAllowed` from a `agent.update` patch: undefined when unchanged, null
 * to return to the global list. Adding to or removing from an agent without a list of its own
 * starts from a copy of the global list.
 */
export function mergeThreadAllowed(
	own: ThreadModelChoice[] | undefined,
	global: readonly ThreadModelChoice[],
	patch: Pick<AgentUpdateParams["patch"], "threadAllowed" | "threadAllowedAdd" | "threadAllowedRemove">,
): ThreadModelChoice[] | null | undefined {
	const { threadAllowed, threadAllowedAdd, threadAllowedRemove } = patch;
	if (threadAllowed === undefined && threadAllowedAdd === undefined && threadAllowedRemove === undefined)
		return undefined;
	if (threadAllowed === null) {
		if (threadAllowedAdd !== undefined || threadAllowedRemove !== undefined)
			throw invalidParams(
				"threadAllowed null (back to the global list) cannot be combined with threadAllowedAdd/Remove",
			);
		return null;
	}
	let list = threadAllowed !== undefined ? checkThreadChoices(threadAllowed, "threadAllowed") : [...(own ?? global)];
	if (threadAllowedRemove !== undefined) {
		if (!Array.isArray(threadAllowedRemove)) throw invalidParams("threadAllowedRemove must be a list");
		const gone = threadAllowedRemove.map((m, i) => checkModel(m, `threadAllowedRemove[${i}]`));
		list = list.filter((e) => !gone.some((g) => sameModel(g, e.model)));
	}
	if (threadAllowedAdd !== undefined) {
		for (const entry of checkThreadChoices(threadAllowedAdd, "threadAllowedAdd")) {
			const at = list.findIndex((e) => sameModel(e.model, entry.model));
			const old = list[at];
			if (!old) {
				list.push(entry);
				continue;
			}
			// Re-adding a model replaces its cap (none given: no cap) and keeps a note or price it had.
			const { maxThinking: _cap, ...kept } = old;
			list[at] = { ...kept, ...entry };
		}
	}
	return list;
}

/** The next `threadThinking`: a level sets the kind, `null` drops it. */
export function mergeThreadThinking(base: ThreadThinking | undefined, patch: unknown): ThreadThinking {
	if (!patch || typeof patch !== "object") throw invalidParams("threadThinking must be an object");
	const out: ThreadThinking = { ...base };
	for (const kind of THREAD_KINDS) {
		const value = (patch as Record<string, unknown>)[kind];
		if (value === null) delete out[kind];
		else if (value !== undefined) out[kind] = checkThinking(value, `threadThinking.${kind}`);
	}
	return out;
}
