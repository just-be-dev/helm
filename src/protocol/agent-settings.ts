/**
 * An agent's settings as the user changes them (`/agent set` in Orchestrator, `helm agent set`
 * in a shell): its own model and thinking level, the model behind each thread kind, its threads
 * limit, and its profile. Both turn the same options into a `agent.update` patch and print the same summary.
 */

import * as Schema from "effect/Schema";
import { formatModelRef, parseModelRef } from "./config.ts";
import type { AgentUpdateParams } from "./methods.ts";
import {
	type Agent,
	THINKING_LEVELS,
	THREAD_KINDS,
	type ThinkingLevel,
	type ThreadKind,
	type ThreadThinkingPatch,
} from "./model.ts";
import { PROFILE_ID_PATTERN } from "./profiles.ts";
import { MutableStruct } from "./schema.ts";
import { parseAllowSpec, type ThreadModelChoice } from "./thread-models.ts";
import { formatLocalTime } from "./time.ts";

/** The thinking level an agent without its own runs at (helmd's default). */
export const DEFAULT_AGENT_THINKING: ThinkingLevel = "medium";

export const AgentSettingsInput = MutableStruct({
	/** What the agent owns: replaces its purpose. */
	purpose: Schema.optionalKey(Schema.String),
	/** The agent's own model, "provider/id". */
	model: Schema.optionalKey(Schema.String),
	thinking: Schema.optionalKey(Schema.String),
	/** Thread models by kind, "provider/id[:thinking]"; ":default" follows config's thinking level again. */
	coding: Schema.optionalKey(Schema.String),
	simple: Schema.optionalKey(Schema.String),
	trivial: Schema.optionalKey(Schema.String),
	/** A whole number ≥ 1, or "default" to follow `limits.maxThreadsPerAgent`. */
	maxThreads: Schema.optionalKey(Schema.String),
	/** Profile id (`helm profile list`); callers resolve a name to the id first. */
	profile: Schema.optionalKey(Schema.String),
	/** Add to the thread model allowlist: "provider/id[:maxThinking]", comma-separated. */
	allow: Schema.optionalKey(Schema.String),
	/** Remove from the thread model allowlist: "provider/id", comma-separated. */
	disallow: Schema.optionalKey(Schema.String),
	/** Replace the allowlist ("provider/id[:maxThinking]", comma-separated), or "default" for config's list. */
	allowed: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "AgentSettingsInput" });
export interface AgentSettingsInput extends Schema.Schema.Type<typeof AgentSettingsInput> {}

export const AGENT_SETTINGS_USAGE =
	"[--purpose text] [--model provider/id] [--thinking off|minimal|low|medium|high|xhigh|max] [--coding provider/id[:thinking|default]] [--simple …] [--trivial …] [--max-threads n|default] [--profile id] [--allow provider/id[:maxThinking],…] [--disallow provider/id,…] [--allowed provider/id[:maxThinking],…|default]";

/** The patch for `agent.update`, and every model it names (to check before sending). Throws on bad input. */
export function agentSettingsPatch(input: AgentSettingsInput): {
	patch: AgentUpdateParams["patch"];
	models: string[];
} {
	const patch: AgentUpdateParams["patch"] = {};
	const models: string[] = [];
	const model = (value: string, what: string) => {
		const ref = parseModelRef(value.trim());
		if (!ref) throw new Error(`${what} must be "provider/id", e.g. anthropic/claude-sonnet-5-5`);
		models.push(formatModelRef(ref));
		return ref;
	};
	if (input.purpose !== undefined) {
		const purpose = input.purpose.trim();
		if (!purpose) throw new Error("--purpose must not be empty");
		patch.purpose = purpose;
	}
	if (input.model !== undefined) patch.model = model(input.model, "--model");
	if (input.thinking !== undefined) {
		const level = input.thinking.trim().toLowerCase() as ThinkingLevel;
		if (!THINKING_LEVELS.includes(level)) throw new Error(`--thinking must be one of ${THINKING_LEVELS.join(", ")}`);
		patch.thinking = level;
	}
	const thinking: ThreadThinkingPatch = {};
	const workThread: Partial<Record<ThreadKind, ReturnType<typeof model>>> = {};
	for (const kind of THREAD_KINDS) {
		const value = input[kind];
		if (value === undefined) continue;
		const reset = /:default$/i.test(value.trim());
		const spec = parseAllowSpec(reset ? value.trim().slice(0, -":default".length) : value);
		if (typeof spec === "string") model("", `--${kind}`);
		else {
			workThread[kind] = model(formatModelRef(spec.model), `--${kind}`);
			if (reset) thinking[kind] = null;
			else if (spec.maxThinking) thinking[kind] = spec.maxThinking;
		}
	}
	if (Object.keys(thinking).length > 0) patch.threadThinking = thinking;
	if (Object.keys(workThread).length > 0) patch.threadModels = workThread;
	if (input.maxThreads !== undefined) {
		const value = input.maxThreads.trim().toLowerCase();
		if (value === "default") patch.limits = null;
		else {
			const n = Number(value);
			if (!Number.isInteger(n) || n < 1)
				throw new Error('--max-threads must be a whole number of at least 1, or "default"');
			patch.limits = { maxThreads: n };
		}
	}
	if (input.profile !== undefined) {
		const profile = input.profile.trim().toLowerCase();
		if (!PROFILE_ID_PATTERN.test(profile)) throw new Error("--profile must be a profile id (helm profile list)");
		patch.profile = profile;
	}
	const specs = (value: string, flag: string): ThreadModelChoice[] =>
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
			patch.threadAllowed = null;
		} else {
			patch.threadAllowed = specs(input.allowed, "--allowed");
			if (patch.threadAllowed.length === 0) throw new Error('--allowed needs at least one model, or "default"');
		}
	}
	if (input.allow !== undefined) patch.threadAllowedAdd = specs(input.allow, "--allow");
	if (input.disallow !== undefined) {
		patch.threadAllowedRemove = input.disallow
			.split(",")
			.map((v) => v.trim())
			.filter(Boolean)
			.map((v) => {
				const ref = parseModelRef(v);
				if (!ref) throw new Error(`--disallow: "${v}" is not "provider/id"`);
				return ref;
			});
	}
	if (Object.keys(patch).length === 0) throw new Error(`nothing to change; give one of ${AGENT_SETTINGS_USAGE}`);
	return { patch, models };
}

/** One line per setting, for `/agent show`, `/agent set` and `helm agent set`. */
export function describeAgentSettings(agent: Agent, defaultMaxThreads?: number): string[] {
	const max = agent.limits?.maxThreads;
	const kind = (k: ThreadKind) =>
		`${k} ${formatModelRef(agent.threadModels[k])}${agent.threadThinking?.[k] ? ` (thinking ${agent.threadThinking[k]})` : ""}`;
	let maxText = defaultMaxThreads !== undefined ? `${defaultMaxThreads} (default)` : "default";
	if (max !== undefined) maxText = String(max);
	return [
		`model:    ${formatModelRef(agent.model)} · thinking ${agent.thinking ?? DEFAULT_AGENT_THINKING}`,
		`threads:  ${THREAD_KINDS.map(kind).join(" · ")}`,
		`allowed:  ${agent.threadAllowed ? agent.threadAllowed.map((e) => `${formatModelRef(e.model)}${e.maxThinking ? `:${e.maxThinking}` : ""}`).join(", ") || "(only the thread models)" : "config's models.threadAllowed (default)"}, plus the thread models`,
		...(agent.threadAllowed ?? [])
			.filter((e) => e.allowedBy)
			.map(
				(e) =>
					`          ${formatModelRef(e.model)} added by ${e.allowedBy?.name} at ${formatLocalTime(e.allowedBy?.at ?? "")}${e.allowedBy?.request ? ` ("${e.allowedBy.request}")` : ""}`,
			),
		`max threads: ${maxText}`,
		...(agent.profile !== undefined
			? [`profile:  ${agent.profile}${agent.profileChoice ? ` (${agent.profileChoice.reason})` : ""}`]
			: []),
	];
}
