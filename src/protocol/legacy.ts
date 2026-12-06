/**
 * Names from before captains became agents and crew threads became threads
 * (docs/design/agents-rename.md), in one table that drives both directions:
 *
 * - **up** (v1 → v2): a protocol-v1 client's requests, and Helm state written before the rename
 *   (mutable JSON on its first migration, append-only logs on every read);
 * - **down** (v2 → v1): what helmd sends a protocol-v1 client (the Helm app or browser host built
 *   before the rename, a Pi child started by an older helmd).
 *
 * The renames are systematic: object keys (`captainId` → `agentId`), method and event names
 * (`captain.list` → `agent.list`), role values in known fields (`role: "crew"` → `"thread"`), and
 * the agent's own thread id (`<agent>-captain` → `<agent>-agent`, for known agents only). Text is
 * never touched. Removed with the v1 adapter one release after the rename (stage 7); the readers
 * of append-only logs keep using it for good.
 *
 * This file is skipped by the rename codemod (`scripts/rename-agents.ts`): its old names are data.
 */

/** The protocol version from before the rename; helmd still accepts it through the adapter. */
export const V1_PROTOCOL_VERSION = 1;

/** Object keys, v1 → v2. Each v2 key comes from exactly one v1 key, so the map inverts. */
export const V1_KEYS: Readonly<Record<string, string>> = {
	byCaptain: "byAgent",
	captain: "agent",
	captainArgs: "agentArgs",
	captainId: "agentId",
	captainThreadState: "agentThreadState",
	captainWaitingForNetwork: "agentWaitingForNetwork",
	captains: "agents",
	crewAllowed: "threadAllowed",
	crewAllowedAdd: "threadAllowedAdd",
	crewAllowedRemove: "threadAllowedRemove",
	crewArgs: "threadArgs",
	crewChoices: "threadChoices",
	crewExcludeSkills: "threadExcludeSkills",
	crewExcludeTools: "threadExcludeTools",
	crewModels: "threadModels",
	crewThreads: "workThreads",
	fromCaptainId: "fromAgentId",
	maxCrew: "maxThreads",
	maxCrewPerCaptain: "maxThreadsPerAgent",
	toCaptainId: "toAgentId",
};

/**
 * Keys renamed in v2 whose v1 name is ambiguous, so they only go down: `CaptainInfo.crew` (the
 * thread counts; `crew` → `thread` would collide with the agent's own `thread`). The config's
 * role-keyed `crew` sections (`models.crew`, `compaction.crew`…) go both ways through
 * `LEGACY_CONFIG_KEYS` in config.ts instead.
 */
const V2_KEYS_DOWN_ONLY: Readonly<Record<string, string>> = { threadCounts: "crew" };

const V2_KEYS: Readonly<Record<string, string>> = {
	...Object.fromEntries(Object.entries(V1_KEYS).map(([v1, v2]) => [v2, v1])),
	...V2_KEYS_DOWN_ONLY,
};

/** Role and actor values in the fields that hold them. */
const V1_ROLES: Readonly<Record<string, string>> = { captain: "agent", crew: "thread" };
const V2_ROLES: Readonly<Record<string, string>> = { agent: "captain", thread: "crew" };
const ROLE_FIELDS = new Set(["role", "createdBy"]);

/**
 * Method and event names: `captain.*` → `agent.*`; the methods `crew.ask`/`crew.report` →
 * `thread.ask`/`thread.report` (the event `thread.report` kept its name).
 */
const V1_NAME_PREFIX = "captain.";
const V2_NAME_PREFIX = "agent.";
const V1_CREW_METHODS: Readonly<Record<string, string>> = { "crew.ask": "thread.ask", "crew.report": "thread.report" };

/** The suffix of an agent's own thread id, before and after the rename. */
export const V1_OWN_THREAD_SUFFIX = "-captain";
export const V2_OWN_THREAD_SUFFIX = "-agent";

/** An event type from before the rename, as v2 knows it. */
export function upgradeEventType(type: string): string {
	return type.startsWith(V1_NAME_PREFIX) ? V2_NAME_PREFIX + type.slice(V1_NAME_PREFIX.length) : type;
}

/** A v2 event type as a v1 client knows it. */
export function downgradeEventType(type: string): string {
	return type.startsWith(V2_NAME_PREFIX) ? V1_NAME_PREFIX + type.slice(V2_NAME_PREFIX.length) : type;
}

/** A method name a v1 client called, as v2 knows it. */
export function upgradeMethod(method: string): string {
	return V1_CREW_METHODS[method] ?? upgradeEventType(method);
}

/** A role value (`HELM_ROLE`, `hello`'s role) from before the rename, as v2 knows it. */
export function upgradeRole(role: string): string {
	return V1_ROLES[role] ?? role;
}

/** Which agents exist, to tell `<agent>-captain` (an own thread id) from any other string. */
export interface AgentIds {
	has(agentId: string): boolean;
}

/** A thread id from before the rename (`<agent>-captain`) as v2 knows it. */
export function upgradeThreadId(id: string, agents: AgentIds): string {
	if (!id.endsWith(V1_OWN_THREAD_SUFFIX)) return id;
	const agent = id.slice(0, -V1_OWN_THREAD_SUFFIX.length);
	return agents.has(agent) ? agent + V2_OWN_THREAD_SUFFIX : id;
}

/** A v2 own-thread id (`<agent>-agent`) as a v1 client knows it. */
export function downgradeThreadId(id: string, agents: AgentIds): string {
	if (!id.endsWith(V2_OWN_THREAD_SUFFIX)) return id;
	const agent = id.slice(0, -V2_OWN_THREAD_SUFFIX.length);
	return agents.has(agent) ? agent + V1_OWN_THREAD_SUFFIX : id;
}

interface Direction {
	keys: Readonly<Record<string, string>>;
	roles: Readonly<Record<string, string>>;
	name: (name: string) => string;
	id: (id: string) => string;
}

/** Whether a raw JSON line may hold a v1 name (a cheap test before walking a parsed value). */
export function mayHoldV1(line: string): boolean {
	return line.includes("aptain") || line.includes("crew");
}

/**
 * A JSON value with its v1 keys, role values and event types in their v2 form, deep; every other
 * string (values and keys) goes through `strings`, by default the own-thread ids of `agents`.
 * Returns the same object when nothing changed.
 */
export function upgradeV1<T>(value: T, strings: AgentIds | ((s: string) => string)): T {
	return walk(value, {
		keys: V1_KEYS,
		roles: V1_ROLES,
		name: upgradeEventType,
		id: typeof strings === "function" ? strings : (id) => upgradeThreadId(id, strings),
	});
}

/** For `upgradeV1` where ids stay as they are (no list of agents at hand). */
export const sameString = (s: string): string => s;

/** A v2 JSON value as a v1 client expects it (the reverse of `upgradeV1`). */
export function downgradeToV1<T>(value: T, agents: AgentIds): T {
	return walk(value, {
		keys: V2_KEYS,
		roles: V2_ROLES,
		name: downgradeEventType,
		id: (id) => downgradeThreadId(id, agents),
	});
}

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

function walk<T>(value: T, dir: Direction): T {
	// SAFETY: walkJson only renames keys and replaces strings with strings; callers hold JSON
	// values (decoded lines, results about to be encoded), so T's runtime shape stays JSON.
	return walkJson(value as unknown as Json, dir, undefined) as unknown as T;
}

function walkJson(value: Json, dir: Direction, key: string | undefined): Json {
	if (typeof value === "string") {
		if (key !== undefined && ROLE_FIELDS.has(key)) return dir.roles[value] ?? value;
		if (key === "type") return dir.name(value);
		return dir.id(value);
	}
	if (Array.isArray(value)) {
		let changed = false;
		const out = value.map((v) => {
			const w = walkJson(v, dir, undefined);
			if (w !== v) changed = true;
			return w;
		});
		return changed ? out : value;
	}
	if (value && typeof value === "object") {
		let changed = false;
		const entries = Object.entries(value).map(([k, v]): [string, Json] => {
			const nk = dir.keys[k] ?? dir.id(k);
			const w = walkJson(v, dir, nk);
			if (nk !== k || w !== v) changed = true;
			return [nk, w];
		});
		return changed ? Object.fromEntries(entries) : value;
	}
	return value;
}
