/**
 * mcp.json values the way Pi resolves them (Pi 1.10 `core/resolve-config-value.ts`, which Pi does not
 * export): Helm builds the MCP transports itself (index.ts), so header and env values must mean
 * the same as under Pi's built-in MCP.
 *
 * - `!command`: the command's trimmed stdout (run once per process, cached).
 * - Otherwise a template: `$VAR` and `${VAR}` are environment variables, `$$` is `$`, `$!` is `!`.
 */
import { execSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ENV_PREFIX = /^[A-Za-z_][A-Za-z0-9_]*/;

type Part = { type: "literal"; value: string } | { type: "env"; name: string };

function parseTemplate(config: string): Part[] {
	const parts: Part[] = [];
	const literal = (value: string) => {
		if (!value) return;
		const last = parts.at(-1);
		if (last?.type === "literal") last.value += value;
		else parts.push({ type: "literal", value });
	};
	let i = 0;
	while (i < config.length) {
		const at = config.indexOf("$", i);
		if (at < 0) {
			literal(config.slice(i));
			break;
		}
		literal(config.slice(i, at));
		const next = config[at + 1];
		if (next === "$" || next === "!") {
			literal(next);
			i = at + 2;
			continue;
		}
		if (next === "{") {
			const end = config.indexOf("}", at + 2);
			if (end < 0) {
				literal("$");
				i = at + 1;
				continue;
			}
			const name = config.slice(at + 2, end);
			if (ENV_NAME.test(name)) parts.push({ type: "env", name });
			else literal(config.slice(at, end + 1));
			i = end + 1;
			continue;
		}
		const match = config.slice(at + 1).match(ENV_PREFIX);
		if (match) {
			parts.push({ type: "env", name: match[0] });
			i = at + 1 + match[0].length;
			continue;
		}
		literal("$");
		i = at + 1;
	}
	return parts;
}

const commandCache = new Map<string, string | undefined>();

function runCommand(command: string): string | undefined {
	if (commandCache.has(command)) return commandCache.get(command);
	let out: string | undefined;
	try {
		out =
			execSync(command, { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] }).trim() || undefined;
	} catch {
		out = undefined;
	}
	commandCache.set(command, out);
	return out;
}

/** The value, or undefined when a command fails or an environment variable is unset. */
export function resolveConfigValue(config: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
	if (config.startsWith("!")) return runCommand(config.slice(1));
	let out = "";
	for (const part of parseTemplate(config)) {
		if (part.type === "literal") out += part.value;
		else {
			const value = env[part.name] || undefined;
			if (value === undefined) return undefined;
			out += value;
		}
	}
	return out;
}

export function resolveConfigValueOrThrow(config: string, description: string): string {
	const value = resolveConfigValue(config);
	if (value !== undefined) return value;
	if (config.startsWith("!"))
		throw new Error(`Failed to resolve ${description} from shell command: ${config.slice(1)}`);
	const missing = parseTemplate(config)
		.filter((p): p is { type: "env"; name: string } => p.type === "env" && !process.env[p.name])
		.map((p) => p.name);
	throw new Error(
		`Failed to resolve ${description} from environment variable${missing.length === 1 ? "" : "s"}: ${missing.join(", ")}`,
	);
}

export function resolveHeadersOrThrow(
	headers: Record<string, string> | undefined,
	description: string,
): Record<string, string> | undefined {
	if (!headers) return undefined;
	const out: Record<string, string> = {};
	for (const [key, value] of Object.entries(headers))
		out[key] = resolveConfigValueOrThrow(value, `${description} header "${key}"`);
	return Object.keys(out).length > 0 ? out : undefined;
}

/** `~` and `~/…` name the home directory, like in a shell. */
export function expandHome(value: string): string {
	if (value === "~") return homedir();
	if (value.startsWith("~/") || (process.platform === "win32" && value.startsWith("~\\")))
		return join(homedir(), value.slice(2));
	return value;
}
