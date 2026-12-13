/**
 * MCP elicitation in Helm's agent and thread children (plan-elicit-v2 §3, T5).
 *
 * Helm builds Pi's own MCP extension with `createMcpExtension({ createTransport })` and wraps every
 * server's transport (streamable HTTP or stdio) in an `ElicitingTransport`, so a server's
 * elicitations become needs-you items on the agent (helmd's `elicitation.*`). Because this
 * extension registers `/mcp`, Pi leaves its built-in MCP extension out: there is one MCP
 * connection per server, and `mcp.json`, `/mcp`, codemode and Pi's OAuth sign-in work as before
 * (the transport gets Pi's own `authProvider`).
 *
 * The transports come from Helm's copy of `@earendil-works/pi-mcp`, pinned to the Pi release Helm
 * is tested with (Pi does not hand its copy to extensions). Pi's built-in MCP stays when:
 * - there is no helmd connection (`HELM_TOKEN`), or the API is not Pi's (unit tests);
 * - the user turned MCP off (`--no-mcp`, or `-builtin:mcp` in the user settings' `extensions`);
 * - Pi has no `createMcpExtension`, `@earendil-works/pi-mcp` does not load, or Pi's version differs
 *   from the pinned pi-mcp in major or minor (a warning at session start says so).
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as piAgent from "@earendil-works/pi-coding-agent";
import type { HelmExtension } from "../context.ts";
import { expandHome, resolveConfigValueOrThrow, resolveHeadersOrThrow } from "./config-value.ts";
import { markElicited } from "./fallback.ts";
import { ElicitingTransport, type Elicitor, helmElicitor, type McpTransport } from "./transport.ts";

/** What Pi's transport factory gets for a server (Pi's `McpServerEntry`, the parts Helm reads). */
export interface McpServerEntryLike {
	name: string;
	config:
		| { url: string; headers?: Record<string, string> }
		| { command: string; args?: string[]; cwd?: string; env?: Record<string, string> };
}

export type McpTransportFactory = (entry: McpServerEntryLike, cwd: string, authProvider: unknown) => McpTransport;
type CreateMcpExtension = (options: {
	createTransport: McpTransportFactory;
}) => (pi: ExtensionAPI) => void | Promise<void>;

/** The parts of `@earendil-works/pi-mcp` Helm uses. */
export interface PiMcp {
	StreamableHttpTransport: new (options: {
		url: string;
		headers?: Record<string, string>;
		authProvider?: unknown;
	}) => McpTransport;
	createMcpToolName: (server: string, tool: string) => string;
	StdioTransport: new (options: {
		command: string;
		args?: string[];
		cwd?: string;
		env?: Record<string, string>;
		stderr?: "pipe" | "inherit";
	}) => McpTransport;
}

export type McpElicitStatus =
	| "wrapped"
	| "no-helmd"
	| "no-api"
	| "mcp-off"
	| "no-createMcpExtension"
	| "no-pi-mcp"
	| "version-mismatch";

/** Seams for tests; each defaults to the real thing. */
export interface McpElicitDeps {
	createMcpExtension?: CreateMcpExtension | undefined;
	loadPiMcp?: () => Promise<{ mcp: PiMcp; version: string | undefined }>;
	piVersion?: string | undefined;
	argv?: readonly string[];
	/** Pi's agent directory (for `settings.json`). */
	agentDir?: string;
	elicitor?: Elicitor;
	/** Told the Pi tool call id of each call the transport asked the user for (the fallback skips it). */
	markElicited?: (toolCallId: string) => void;
}

/** JSON with sorted object keys, so equal arguments compare equal. */
function stable(value: unknown): string {
	return JSON.stringify(value, (_key, v: unknown) =>
		v && typeof v === "object" && !Array.isArray(v)
			? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)))
			: v,
	);
}

/**
 * Pi's MCP tool calls in flight (from `tool_call` to `tool_result`), so a `tools/call` the transport
 * asked the user for can be traced back to Pi's tool call id: the same Pi tool name, then the same
 * arguments when several are in flight, oldest first.
 */
export class McpToolCalls {
	readonly #open: { toolCallId: string; toolName: string; args: string }[] = [];

	start(toolCallId: string, toolName: string, input: unknown): void {
		if (toolName.startsWith("mcp__")) this.#open.push({ toolCallId, toolName, args: stable(input ?? {}) });
	}

	end(toolCallId: string): void {
		const i = this.#open.findIndex((c) => c.toolCallId === toolCallId);
		if (i >= 0) this.#open.splice(i, 1);
	}

	/** Takes the matching call off the list and returns its id. */
	take(toolName: string, args: unknown): string | undefined {
		const named = this.#open.filter((c) => c.toolName === toolName);
		const key = stable(args ?? {});
		const hit = named.find((c) => c.args === key) ?? named[0];
		if (!hit) return undefined;
		this.end(hit.toolCallId);
		return hit.toolCallId;
	}
}

/** Same major and minor (`1.10.0` fits `1.10.3`). */
export function sameMinor(a: string | undefined, b: string | undefined): boolean {
	const mm = (v: string | undefined) =>
		v
			?.match(/^(\d+)\.(\d+)\./)
			?.slice(1, 3)
			.join(".");
	return mm(a) !== undefined && mm(a) === mm(b);
}

async function loadPiMcp(): Promise<{ mcp: PiMcp; version: string | undefined }> {
	// SAFETY: pi-mcp's StreamableHttpTransport and StdioTransport take these options and implement McpTransport.
	const mcp = (await import("@earendil-works/pi-mcp")) as unknown as PiMcp;
	let version: string | undefined;
	try {
		const entry = fileURLToPath(import.meta.resolve("@earendil-works/pi-mcp"));
		const pkg = JSON.parse(readFileSync(join(dirname(entry), "..", "package.json"), "utf8")) as { version?: unknown };
		if (typeof pkg.version === "string") version = pkg.version;
	} catch {
		// Unknown: the version check below falls back to the built-in.
	}
	return { mcp, version };
}

function defaultAgentDir(): string {
	const getAgentDir = (piAgent as Partial<typeof piAgent>).getAgentDir;
	if (typeof getAgentDir === "function") return getAgentDir();
	return process.env.PI_CODING_AGENT_DIR
		? expandHome(process.env.PI_CODING_AGENT_DIR)
		: join(homedir(), ".pi", "agent");
}

/** The user switched Pi's MCP off: `--no-mcp`, or `-builtin:mcp`/`!builtin:mcp` in the user settings. */
export function mcpTurnedOff(argv: readonly string[], agentDir: string): boolean {
	if (argv.includes("--no-mcp")) return true;
	try {
		const settings = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8")) as { extensions?: unknown };
		const list = Array.isArray(settings.extensions) ? settings.extensions : [];
		return list.some((e) => e === "-builtin:mcp" || e === "!builtin:mcp");
	} catch {
		return false;
	}
}

/** Pi's default transport for a server, built from Helm's pi-mcp (as Pi 1.10's `createDefaultTransport`). */
export function defaultTransport(
	mcp: PiMcp,
	entry: McpServerEntryLike,
	cwd: string,
	authProvider: unknown,
): McpTransport {
	const { name, config } = entry;
	if ("url" in config) {
		const headers = resolveHeadersOrThrow(config.headers, `MCP server "${name}"`);
		return new mcp.StreamableHttpTransport({
			url: config.url,
			...(headers ? { headers } : {}),
			authProvider,
		});
	}
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(config.env ?? {}))
		env[key] = resolveConfigValueOrThrow(value, `MCP server "${name}" env "${key}"`);
	return new mcp.StdioTransport({
		command: expandHome(config.command),
		...(config.args ? { args: config.args.map(expandHome) } : {}),
		cwd: resolve(cwd, expandHome(config.cwd ?? ".")),
		env,
		stderr: "pipe",
	});
}

/**
 * Replaces Pi's built-in MCP with one whose transports elicit through Helm; returns what it did.
 * Call from the agent and thread modules' `register`.
 */
export async function registerMcpElicit(
	pi: ExtensionAPI,
	helm: HelmExtension,
	deps: McpElicitDeps = {},
): Promise<McpElicitStatus> {
	if (!helm.env.token) return "no-helmd";
	if (typeof (pi as Partial<ExtensionAPI>).registerCommand !== "function") return "no-api";
	if (mcpTurnedOff(deps.argv ?? process.argv, deps.agentDir ?? defaultAgentDir())) return "mcp-off";

	const warn = (text: string) =>
		pi.on("session_start", (_event, ctx) => {
			ctx.ui.notify(`Helm: MCP elicitations (approvals) will not reach needs-you: ${text}`, "warning");
		});
	// SAFETY: Pi's createMcpExtension takes `{ createTransport }` with this factory signature (Pi 1.8–1.10).
	const create = ("createMcpExtension" in deps
		? deps.createMcpExtension
		: (piAgent as Partial<typeof piAgent>).createMcpExtension) as unknown as CreateMcpExtension | undefined;
	if (typeof create !== "function") {
		warn("this Pi has no createMcpExtension");
		return "no-createMcpExtension";
	}
	let loaded: { mcp: PiMcp; version: string | undefined };
	try {
		loaded = await (deps.loadPiMcp ?? loadPiMcp)();
	} catch (error) {
		warn(`@earendil-works/pi-mcp did not load (${(error as Error).message})`);
		return "no-pi-mcp";
	}
	const piVersion = "piVersion" in deps ? deps.piVersion : (piAgent as Partial<typeof piAgent>).VERSION;
	if (!sameMinor(piVersion, loaded.version)) {
		warn(`Pi ${piVersion ?? "?"} does not match Helm's @earendil-works/pi-mcp ${loaded.version ?? "?"}`);
		return "version-mismatch";
	}

	const elicitor = deps.elicitor ?? helmElicitor(() => helm.client());
	const { mcp } = loaded;
	// A call the transport asked the user for gets no second ("approval_required") item from the
	// fallback mirror (fallback.ts).
	const mark = deps.markElicited ?? markElicited;
	const calls = new McpToolCalls();
	pi.on("tool_call", (event) => {
		calls.start(event.toolCallId, event.toolName, event.input);
	});
	pi.on("tool_result", (event) => {
		calls.end(event.toolCallId);
	});
	await create({
		createTransport: (entry, cwd, authProvider) =>
			new ElicitingTransport(defaultTransport(mcp, entry, cwd, authProvider), {
				server: entry.name,
				elicitor,
				onElicited: ({ tool, arguments: args }) => {
					const id = calls.take(mcp.createMcpToolName(entry.name, tool), args);
					if (id) mark(id);
				},
			}),
	})(pi);
	return "wrapped";
}
