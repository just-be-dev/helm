/**
 * A captain's settings as the user changes them (`/captain set` in Dispatch, `helm captain set`
 * in a shell): its own model and thinking level, the model behind each crew kind, its crew
 * limit, and its profile. Both turn the same options into a `captain.update` patch and print the same summary.
 */

import * as Schema from "effect/Schema";
import { PROFILE_ID_PATTERN } from "./profiles.ts";
import { formatModelRef, parseModelRef } from "./config.ts";
import { type CrewModelChoice, parseAllowSpec } from "./crew-models.ts";
import type { CaptainUpdateParams } from "./methods.ts";
import { type Captain, CREW_KINDS, type CrewKind, THINKING_LEVELS, type ThinkingLevel } from "./model.ts";
import { MutableStruct } from "./schema.ts";

/** The thinking level a captain without its own runs at (helmd's default). */
export const DEFAULT_CAPTAIN_THINKING: ThinkingLevel = "medium";

export const CaptainSettingsInput = MutableStruct({
	/** The captain's own model, "provider/id". */
	model: Schema.optionalKey(Schema.String),
	thinking: Schema.optionalKey(Schema.String),
	/** Crew models by kind, "provider/id". */
	coding: Schema.optionalKey(Schema.String),
	simple: Schema.optionalKey(Schema.String),
	trivial: Schema.optionalKey(Schema.String),
	/** A whole number ≥ 1, or "default" to follow `limits.maxCrewPerCaptain`. */
	maxCrew: Schema.optionalKey(Schema.String),
	/** Profile id (`helm profile list`); callers resolve a name to the id first. */
	profile: Schema.optionalKey(Schema.String),
	/** Add to the crew model allowlist: "provider/id[:maxThinking]", comma-separated. */
	allow: Schema.optionalKey(Schema.String),
	/** Remove from the crew model allowlist: "provider/id", comma-separated. */
	disallow: Schema.optionalKey(Schema.String),
	/** Replace the allowlist ("provider/id[:maxThinking]", comma-separated), or "default" for config's list. */
	allowed: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "CaptainSettingsInput" });
export interface CaptainSettingsInput extends Schema.Schema.Type<typeof CaptainSettingsInput> {}

export const CAPTAIN_SETTINGS_USAGE =
	"[--model provider/id] [--thinking off|minimal|low|medium|high|xhigh|max] [--coding provider/id] [--simple provider/id] [--trivial provider/id] [--max-crew n|default] [--profile id] [--allow provider/id[:maxThinking],…] [--disallow provider/id,…] [--allowed provider/id[:maxThinking],…|default]";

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
	if (input.profile !== undefined) {
		const profile = input.profile.trim().toLowerCase();
		if (!PROFILE_ID_PATTERN.test(profile)) throw new Error("--profile must be a profile id (helm profile list)");
		patch.profile = profile;
	}
	const specs = (value: string, flag: string): CrewModelChoice[] =>
		value
			.split(",")
			.map((v) => v.trim())
			.filter(Boolean)
			.map((v) => {
				const entry = parseAllowSpec(v);
				if (typeof entry === "string") throw new Error(`${flag}: ${entry}`);
				models.push(formatModelRef(entry.model));
				return entry;
			});
	if (input.allowed !== undefined) {
		if (input.allowed.trim().toLowerCase() === "default") {
			if (input.allow !== undefined || input.disallow !== undefined)
				throw new Error("--allowed default cannot be combined with --allow or --disallow");
			patch.crewAllowed = null;
		} else {
			patch.crewAllowed = specs(input.allowed, "--allowed");
			if (patch.crewAllowed.length === 0) throw new Error('--allowed needs at least one model, or "default"');
		}
	}
	if (input.allow !== undefined) patch.crewAllowedAdd = specs(input.allow, "--allow");
	if (input.disallow !== undefined) {
		patch.crewAllowedRemove = input.disallow
			.split(",")
			.map((v) => v.trim())
			.filter(Boolean)
			.map((v) => {
				const ref = parseModelRef(v);
				if (!ref) throw new Error(`--disallow: "${v}" is not "provider/id"`);
				return ref;
			});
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
		`allowed:  ${captain.crewAllowed ? captain.crewAllowed.map((e) => `${formatModelRef(e.model)}${e.maxThinking ? `:${e.maxThinking}` : ""}`).join(", ") || "(only the crew models)" : "config's models.crewAllowed (default)"}, plus the crew models`,
		`max crew: ${maxText}`,
		...(captain.profile !== undefined
			? [`profile:  ${captain.profile}${captain.profileChoice ? ` (${captain.profileChoice.reason})` : ""}`]
			: []),
	];
}
