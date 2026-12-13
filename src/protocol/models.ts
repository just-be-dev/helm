/**
 * `models.list`: the models an agent's profile can use, for the app's model dropdowns.
 *
 * helmd asks Pi (`pi --list-models`, run with the profile's agent directory), so the list is
 * Pi's model registry filtered to the providers that profile has credentials for, extension
 * providers included.
 */

import * as Schema from "effect/Schema";
import { ThinkingLevel } from "./model.ts";
import { MutableStruct } from "./schema.ts";

/** One model Pi can run. */
export const AvailableModel = MutableStruct({
	/** "provider/id", the form every model setting takes. */
	id: Schema.String,
	provider: Schema.String,
	/** The model id within its provider. */
	name: Schema.String,
	/** Highest thinking level the model takes; absent when it reasons (any level). `off`: no reasoning. */
	thinkingCap: Schema.optionalKey(ThinkingLevel),
	/** Context window in tokens, when Pi says. */
	contextWindow: Schema.optionalKey(Schema.Finite),
}).annotate({ identifier: "AvailableModel" });
export interface AvailableModel extends Schema.Schema.Type<typeof AvailableModel> {}

export const ModelsListParams = MutableStruct({
	/** Whose profile decides the providers. Absent: `main` (Pi's own login). */
	agentId: Schema.optionalKey(Schema.String),
	/** A profile by id instead (wins over `agentId`), e.g. the one `helm agent set --profile` is about to set. */
	profileId: Schema.optionalKey(Schema.String),
	/** Skip the cache (answers up to five minutes old are reused). */
	refresh: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "ModelsListParams" });
export interface ModelsListParams extends Schema.Schema.Type<typeof ModelsListParams> {}

export const ModelsListResult = MutableStruct({
	/** Sorted by provider, then id. Empty when Pi could not be run (see `error`). */
	models: Schema.mutable(Schema.Array(AvailableModel)),
	/** The profile whose credentials filtered the list. */
	profileId: Schema.String,
	/** Why the list is empty or stale, when Pi failed. */
	error: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "ModelsListResult" });
export interface ModelsListResult extends Schema.Schema.Type<typeof ModelsListResult> {}

/** "1M" → 1_000_000, "200K" → 200_000, "8192" → 8192; undefined otherwise. */
function parseTokens(text: string | undefined): number | undefined {
	const m = /^(\d+(?:\.\d+)?)([KM]?)$/i.exec(text ?? "");
	if (!m?.[1]) return undefined;
	const scale: Record<string, number> = { M: 1_000_000, K: 1000 };
	return Math.round(Number(m[1]) * (scale[m[2]?.toUpperCase() ?? ""] ?? 1));
}

/**
 * Parse `pi --list-models` (a table: provider, model, context, max-out, thinking, images) into
 * models, sorted by provider then id, without duplicates. Pure.
 */
export function parsePiModelTable(text: string): AvailableModel[] {
	const byId = new Map<string, AvailableModel>();
	for (const line of text.split("\n")) {
		const [provider, name, context, , thinking] = line.trim().split(/\s+/);
		if (!provider || !name || provider === "provider") continue;
		const id = `${provider}/${name}`;
		const model: AvailableModel = { id, provider, name };
		if (thinking === "no") model.thinkingCap = "off";
		const contextWindow = parseTokens(context);
		if (contextWindow !== undefined) model.contextWindow = contextWindow;
		byId.set(id, model);
	}
	return [...byId.values()].sort((a, b) => a.provider.localeCompare(b.provider) || a.name.localeCompare(b.name));
}
