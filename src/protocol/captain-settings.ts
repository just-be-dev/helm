/**
 * A captain's settings as the user changes them (`/captain set` in the bridge, `helm captain set`
 * in a shell): its own model and thinking level, the model behind each crew kind, its crew
 * limit, and its charter. Both turn the same options into a `captain.update` patch and print the same summary.
 */

import { CHARTER_ID_PATTERN } from "./charters.ts";
import { formatModelRef, parseModelRef } from "./config.ts";
import type { CaptainUpdateParams } from "./methods.ts";
import { type Captain, CREW_KINDS, type CrewKind, THINKING_LEVELS, type ThinkingLevel } from "./model.ts";

/** The thinking level a captain without its own runs at (helmd's default). */
export const DEFAULT_CAPTAIN_THINKING: ThinkingLevel = "medium";

export interface CaptainSettingsInput {
	/** The captain's own model, "provider/id". */
	model?: string | undefined;
	thinking?: string | undefined;
	/** Crew models by kind, "provider/id". */
	coding?: string | undefined;
	simple?: string | undefined;
	trivial?: string | undefined;
	/** A whole number ≥ 1, or "default" to follow `limits.maxCrewPerCaptain`. */
	maxCrew?: string | undefined;
	/** Charter id (`helm charter list`); callers resolve a name to the id first. */
	charter?: string | undefined;
}

export const CAPTAIN_SETTINGS_USAGE =
	"[--model provider/id] [--thinking off|minimal|low|medium|high|xhigh|max] [--coding provider/id] [--simple provider/id] [--trivial provider/id] [--max-crew n|default] [--charter id]";

/** The patch for `captain.update`, and every model it names (to check before sending). Throws on bad input. */
export function captainSettingsPatch(input: CaptainSettingsInput): {
	patch: CaptainUpdateParams["patch"];
	models: string[];
} {
	const patch: CaptainUpdateParams["patch"] = {};
	const models: string[] = [];
	const model = (value: string, what: string) => {
		const ref = parseModelRef(value.trim());
		if (!ref) throw new Error(`${what} must be "provider/id", e.g. anthropic/claude-sonnet-5-5`);
		models.push(formatModelRef(ref));
		return ref;
	};
	if (input.model !== undefined) patch.model = model(input.model, "--model");
	if (input.thinking !== undefined) {
		const level = input.thinking.trim().toLowerCase() as ThinkingLevel;
		if (!THINKING_LEVELS.includes(level)) throw new Error(`--thinking must be one of ${THINKING_LEVELS.join(", ")}`);
		patch.thinking = level;
	}
	const crew: Partial<Record<CrewKind, ReturnType<typeof model>>> = {};
	for (const kind of CREW_KINDS) {
		const value = input[kind];
		if (value !== undefined) crew[kind] = model(value, `--${kind}`);
	}
	if (Object.keys(crew).length > 0) patch.crewModels = crew;
	if (input.maxCrew !== undefined) {
		const value = input.maxCrew.trim().toLowerCase();
		if (value === "default") patch.limits = null;
		else {
			const n = Number(value);
			if (!Number.isInteger(n) || n < 1)
				throw new Error('--max-crew must be a whole number of at least 1, or "default"');
			patch.limits = { maxCrew: n };
		}
	}
	if (input.charter !== undefined) {
		const charter = input.charter.trim().toLowerCase();
		if (!CHARTER_ID_PATTERN.test(charter)) throw new Error("--charter must be a charter id (helm charter list)");
		patch.charter = charter;
	}
	if (Object.keys(patch).length === 0) throw new Error(`nothing to change; give one of ${CAPTAIN_SETTINGS_USAGE}`);
	return { patch, models };
}

/** One line per setting, for `/captain show`, `/captain set` and `helm captain set`. */
export function describeCaptainSettings(captain: Captain, defaultMaxCrew?: number): string[] {
	const max = captain.limits?.maxCrew;
	let maxText = defaultMaxCrew !== undefined ? `${defaultMaxCrew} (default)` : "default";
	if (max !== undefined) maxText = String(max);
	return [
		`model:    ${formatModelRef(captain.model)} · thinking ${captain.thinking ?? DEFAULT_CAPTAIN_THINKING}`,
		`crew:     coding ${formatModelRef(captain.crewModels.coding)} · simple ${formatModelRef(captain.crewModels.simple)} · trivial ${formatModelRef(captain.crewModels.trivial)}`,
		`max crew: ${maxText}`,
		...(captain.charter !== undefined
			? [`charter:  ${captain.charter}${captain.charterChoice ? ` (${captain.charterChoice.reason})` : ""}`]
			: []),
	];
}
