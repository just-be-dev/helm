/**
 * Per-agent MCP servers (docs/guide.md "MCP servers per agent"): a diff over the user's own Pi
 * `mcp.json`. Layers apply in order: the user's `<pi agent dir>/mcp.json`, then the Helm-wide
 * `pi.mcp` of config.json (every agent, thread and Orchestrator), then the agent's own `pi.mcp`
 * (agent.json; its threads use it too). helmd writes the merged file into a generated Pi agent
 * directory (`src/store/pi-dirs.ts`) and starts the child with `PI_CODING_AGENT_DIR` pointing at it.
 *
 * The merge is pure and lives here so helmd, the CLI and tests share it.
 */

import * as Schema from "effect/Schema";
import { MutableStruct } from "./schema.ts";

/** How a server's tools reach the model (Pi's `exposure`). */
export const MCP_EXPOSURES = ["direct", "codemode", "deferred", "hidden"] as const;
export const McpExposure = Schema.Literals(MCP_EXPOSURES).annotate({ identifier: "McpExposure" });
export type McpExposure = typeof McpExposure.Type;

/**
 * One layer's change to the MCP servers. Absent or `{}`: no change. Applied in this order:
 * `inherit`, `only`, `add`, `disable`, `enable`, `exposure`.
 */
export const PiMcpConfig = MutableStruct({
	/** `false`: start from no servers (only `add` and later layers count). Default true. */
	inherit: Schema.optionalKey(Schema.Boolean),
	/** Keep only these servers on; every other inherited one is turned off (new ones too). */
	only: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
	/**
	 * Servers to add or replace, in Pi's `mcp.json` shape (`command`/`args`/`env` or `url`/`headers`).
	 * An entry without `command`, `url` or `type` changes only `enabled`, `exposure` and
	 * `toolExposure` of the inherited server of that name (as Pi's project files do).
	 */
	add: Schema.optionalKey(Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown))),
	/** Turn these servers off (by name): Pi does not connect them or start their process. */
	disable: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
	/** Turn these servers on, also when an earlier layer (or the user's file) turned them off. */
	enable: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
	/** Exposure per server name. */
	exposure: Schema.optionalKey(Schema.Record(Schema.String, Schema.mutableKey(McpExposure))),
}).annotate({ identifier: "PiMcpConfig" });
export interface PiMcpConfig extends Schema.Schema.Type<typeof PiMcpConfig> {}

/** An agent's own Pi config (agent.json `pi`). Only MCP servers for now. */
export const AgentPiConfig = MutableStruct({
	mcp: Schema.optionalKey(PiMcpConfig),
}).annotate({ identifier: "AgentPiConfig" });
export interface AgentPiConfig extends Schema.Schema.Type<typeof AgentPiConfig> {}

/** Where a server's definition or state came from. */
export const McpSource = Schema.Literals(["user", "helm", "agent"]).annotate({ identifier: "McpSource" });
export type McpSource = typeof McpSource.Type;

/** The agent's own setting for one server, as the app's toggle shows it. */
export const McpAgentSetting = Schema.Literals(["inherit", "on", "off"]).annotate({ identifier: "McpAgentSetting" });
export type McpAgentSetting = typeof McpAgentSetting.Type;

/** One server of the merged list. */
export const EffectiveMcpServer = MutableStruct({
	name: Schema.String,
	/** "stdio" (a process), "http", or "other". */
	transport: Schema.String,
	enabled: Schema.Boolean,
	/** Pi's `exposure`; absent means Pi's default (`codemode`). */
	exposure: Schema.optionalKey(Schema.String),
	/** The layer that defined the server. */
	from: McpSource,
	/** The last layer that changed its state or exposure (absent: as defined). */
	changedBy: Schema.optionalKey(McpSource),
	/** The agent's own setting for it (the app's inherited/on/off toggle). */
	agent: McpAgentSetting,
	/** `settings.mcp` only: the agents (by name) whose own `pi.mcp` turns it on or off. */
	overriddenBy: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
}).annotate({ identifier: "EffectiveMcpServer" });
export interface EffectiveMcpServer extends Schema.Schema.Type<typeof EffectiveMcpServer> {}

export interface McpLayer {
	source: "helm" | "agent";
	config: PiMcpConfig | undefined;
}

export interface MergedMcp {
	/** The merged `mcp.json` (the user's other top-level keys kept). */
	file: Record<string, unknown>;
	servers: EffectiveMcpServer[];
	/** Names a layer refers to that no earlier layer defines, and the like. */
	warnings: string[];
}

type ServerDef = Record<string, unknown>;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** True when the config changes nothing. */
export function isEmptyMcpConfig(config: PiMcpConfig | undefined): boolean {
	if (!config) return true;
	return (
		config.inherit !== false &&
		config.only === undefined &&
		Object.keys(config.add ?? {}).length === 0 &&
		(config.disable ?? []).length === 0 &&
		(config.enable ?? []).length === 0 &&
		Object.keys(config.exposure ?? {}).length === 0
	);
}

function transportOf(def: ServerDef): string {
	if (typeof def.url === "string") return "http";
	if (typeof def.command === "string") return "stdio";
	return "other";
}

/** The agent's own setting for a server: what its `pi.mcp` says about the name. */
export function agentSetting(config: PiMcpConfig | undefined, name: string): McpAgentSetting {
	if (!config) return "inherit";
	if (config.enable?.includes(name)) return "on";
	if (config.disable?.includes(name)) return "off";
	if (config.only) return config.only.includes(name) ? "on" : "off";
	return "inherit";
}

/**
 * Merge the user's `mcp.json` (parsed; undefined when there is none) with the layers, in order.
 * Pure: the inputs are not changed.
 */
export function mergeMcp(userFile: Record<string, unknown> | undefined, layers: readonly McpLayer[]): MergedMcp {
	const file: Record<string, unknown> = structuredClone(userFile ?? {});
	let servers: Record<string, ServerDef> = {};
	const meta = new Map<string, { from: McpSource; changedBy?: McpSource }>();
	const warnings: string[] = [];
	if (isRecord(file.mcpServers))
		for (const [name, def] of Object.entries(file.mcpServers)) {
			if (!isRecord(def)) continue;
			servers[name] = def;
			meta.set(name, { from: "user" });
		}
	const known = (source: McpSource, what: string, name: string): ServerDef | undefined => {
		const def = servers[name];
		if (!def) warnings.push(`${source} pi.mcp.${what}: no server named "${name}"`);
		return def;
	};
	const changed = (name: string, source: McpSource): void => {
		const m = meta.get(name);
		if (m) m.changedBy = source;
	};
	const setEnabled = (def: ServerDef, on: boolean): void => {
		if (on) delete def.enabled;
		else def.enabled = false;
	};
	let agentConfig: PiMcpConfig | undefined;
	for (const { source, config } of layers) {
		if (source === "agent") agentConfig = config;
		if (!config) continue;
		if (config.inherit === false) {
			servers = {};
			meta.clear();
		}
		if (config.only) {
			for (const name of config.only) known(source, "only", name);
			for (const [name, def] of Object.entries(servers)) {
				setEnabled(def, config.only.includes(name));
				changed(name, source);
			}
		}
		for (const [name, raw] of Object.entries(config.add ?? {})) {
			if (!isRecord(raw)) {
				warnings.push(`${source} pi.mcp.add.${name}: expected an object`);
				continue;
			}
			if ("command" in raw || "url" in raw || "type" in raw) {
				servers[name] = structuredClone(raw);
				meta.set(name, { from: source });
				continue;
			}
			const def = known(source, "add", name);
			if (!def) continue;
			for (const key of ["enabled", "exposure", "toolExposure"]) if (key in raw) def[key] = structuredClone(raw[key]);
			changed(name, source);
		}
		for (const name of config.disable ?? []) {
			const def = known(source, "disable", name);
			if (!def) continue;
			setEnabled(def, false);
			changed(name, source);
		}
		for (const name of config.enable ?? []) {
			const def = known(source, "enable", name);
			if (!def) continue;
			setEnabled(def, true);
			changed(name, source);
		}
		for (const [name, exposure] of Object.entries(config.exposure ?? {})) {
			const def = known(source, "exposure", name);
			if (!def) continue;
			def.exposure = exposure;
			changed(name, source);
		}
	}
	file.mcpServers = servers;
	const list: EffectiveMcpServer[] = Object.entries(servers).map(([name, def]) => {
		const m = meta.get(name) ?? { from: "user" as const };
		const entry: EffectiveMcpServer = {
			name,
			transport: transportOf(def),
			enabled: def.enabled !== false,
			from: m.from,
			agent: agentSetting(agentConfig, name),
		};
		if (typeof def.exposure === "string") entry.exposure = def.exposure;
		if (m.changedBy && m.changedBy !== m.from) entry.changedBy = m.changedBy;
		return entry;
	});
	return { file, servers: list, warnings };
}

/** Changes to an agent's `pi.mcp` (`agent.mcp`), applied in this order. */
export interface McpEdit {
	/** Drop the agent's whole `pi.mcp` first. */
	reset?: boolean;
	/** Set (array) or clear (null) the `only` list. */
	only?: string[] | null;
	disable?: string[];
	enable?: string[];
	/** Drop the agent's own setting for these names (back to inherited). */
	inherit?: string[];
	/** Add or replace these servers in the layer's `add`. */
	add?: Record<string, unknown>;
	/** Drop these from the layer's `add`, and its on/off setting for them. */
	remove?: string[];
}

function without(list: string[] | undefined, names: readonly string[]): string[] | undefined {
	const next = (list ?? []).filter((n) => !names.includes(n));
	return next.length > 0 ? next : undefined;
}

function withAdded(list: string[] | undefined, names: readonly string[]): string[] {
	const next = [...(list ?? [])];
	for (const n of names) if (!next.includes(n)) next.push(n);
	return next;
}

/** Apply an edit to an agent's `pi.mcp`; undefined when nothing is left. Pure. */
export function editMcpConfig(current: PiMcpConfig | undefined, edit: McpEdit): PiMcpConfig | undefined {
	let next: PiMcpConfig = edit.reset ? {} : structuredClone(current ?? {});
	const set = (key: "only" | "disable" | "enable", value: string[] | undefined): void => {
		if (value === undefined) delete next[key];
		else next[key] = value;
	};
	if (edit.only === null) delete next.only;
	else if (edit.only !== undefined) next.only = [...new Set(edit.only)];
	if (edit.add && Object.keys(edit.add).length > 0) next.add = { ...next.add, ...structuredClone(edit.add) };
	if (edit.remove?.length) {
		if (next.add) {
			for (const n of edit.remove) delete next.add[n];
			if (Object.keys(next.add).length === 0) delete next.add;
		}
		set("enable", without(next.enable, edit.remove));
		set("disable", without(next.disable, edit.remove));
	}
	if (edit.disable?.length) {
		set("disable", withAdded(next.disable, edit.disable));
		set("enable", without(next.enable, edit.disable));
	}
	if (edit.enable?.length) {
		set("enable", withAdded(next.enable, edit.enable));
		set("disable", without(next.disable, edit.enable));
	}
	if (edit.inherit?.length) {
		set("enable", without(next.enable, edit.inherit));
		set("disable", without(next.disable, edit.inherit));
		// Under `only`, "inherit" for a listed name is not expressible: leave `only` to --only.
	}
	if (isEmptyMcpConfig(next)) next = {};
	return Object.keys(next).length > 0 ? next : undefined;
}

/**
 * Read a `pi.mcp` value from a file (config.json): the valid parts, and a warning for each part
 * that is not. Pure.
 */
export function readPiMcpConfig(value: unknown, where: string): { config: PiMcpConfig; warnings: string[] } {
	const warnings: string[] = [];
	const config: PiMcpConfig = {};
	if (!isRecord(value)) {
		if (value !== undefined) warnings.push(`ignoring ${where} (expected an object)`);
		return { config, warnings };
	}
	const isNames = (v: unknown): v is string[] => Array.isArray(v) && v.every((n) => typeof n === "string");
	for (const [key, v] of Object.entries(value)) {
		switch (key) {
			case "inherit":
				if (typeof v === "boolean") config.inherit = v;
				else warnings.push(`ignoring ${where}.inherit (expected true or false)`);
				break;
			case "only":
			case "disable":
			case "enable":
				if (isNames(v)) config[key] = [...v];
				else warnings.push(`ignoring ${where}.${key} (expected a list of server names)`);
				break;
			case "add":
				if (isRecord(v)) {
					const add: Record<string, unknown> = {};
					for (const [name, def] of Object.entries(v))
						if (isRecord(def)) add[name] = def;
						else warnings.push(`ignoring ${where}.add.${name} (expected an object)`);
					config.add = add;
				} else warnings.push(`ignoring ${where}.add (expected an object of servers)`);
				break;
			case "exposure":
				if (isRecord(v)) {
					const exposure: Record<string, McpExposure> = {};
					for (const [name, e] of Object.entries(v))
						if ((MCP_EXPOSURES as readonly unknown[]).includes(e)) exposure[name] = e as McpExposure;
						else warnings.push(`ignoring ${where}.exposure.${name} (expected ${MCP_EXPOSURES.join(", ")})`);
					config.exposure = exposure;
				} else warnings.push(`ignoring ${where}.exposure (expected an object)`);
				break;
			default:
				warnings.push(`unknown key ${where}.${key} (ignored)`);
		}
	}
	return { config, warnings };
}

const SOURCE_WORDS: Record<McpSource, string> = { user: "user", helm: "helm-wide", agent: "agent" };

/** Where a server came from, in words: "user", "user, off by agent", "helm-wide, set by agent". */
function fromWords(s: EffectiveMcpServer): string {
	const from = SOURCE_WORDS[s.from];
	if (!s.changedBy) return from;
	return `${from}, ${s.enabled ? "set" : "off"} by ${SOURCE_WORDS[s.changedBy]}`;
}

/** The merged list as table lines: name, state, transport, exposure, from (`helm agent show --effective`). */
export function formatEffectiveMcp(servers: readonly EffectiveMcpServer[]): string[] {
	if (servers.length === 0) return ["(no MCP servers)"];
	const header = ["SERVER", "STATE", "TRANSPORT", "EXPOSURE", "FROM"];
	const rows = servers.map((s) => [
		s.name,
		s.enabled ? "on" : "off",
		s.transport,
		s.exposure ?? "codemode",
		fromWords(s),
	]);
	const widths = header.map((h, c) => Math.max(h.length, ...rows.map((r) => (r[c] ?? "").length)));
	const line = (r: string[]): string =>
		r
			.map((v, c) => v.padEnd(widths[c] ?? 0))
			.join("  ")
			.trimEnd();
	return [line(header), ...rows.map(line)];
}
