/**
 * Script-facing subcommands that talk to helmd: status, digest, agents, threads, send.
 * Each prints plain text, or the helmd result as JSON with `--json`.
 */

import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { formatRead, formatSearch } from "../client/history-format.ts";
import type { HelmClient } from "../client/index.ts";
import { findBuildDirs, formatBytes, pruneBuildOutput, pruneRefusal } from "../daemon/build-output.ts";
import { socketAlive } from "../daemon/lock.ts";
import { hasFormerAlias } from "../protocol/agent-names.ts";
import { type AgentSettingsInput, agentSettingsPatch, describeAgentSettings } from "../protocol/agent-settings.ts";
import { autoAgentParams } from "../protocol/auto-agent.ts";
import type { AgentReplyEvent } from "../protocol/events.ts";
import { HISTORY_KINDS, type HistoryReadParams, type HistorySearchParams, isHistoryKind } from "../protocol/history.ts";
import type {
	AgentCreateParams,
	AgentInfo,
	AgentMcpParams,
	AgentMcpResult,
	AgentSendResult,
	SettingsMcpParams,
} from "../protocol/methods.ts";
import {
	DELIVERY_MODES,
	type DeliveryMode,
	type DeploymentInput,
	THREAD_STATES,
	type Thread,
	type ThreadState,
} from "../protocol/model.ts";
import { formatEffectiveMcp } from "../protocol/pi-mcp.ts";
import { findProfile } from "../protocol/profiles.ts";
import { formatTaskDetail, formatTaskList, type TaskInfo } from "../protocol/tasks.ts";
import { formatLocalTime } from "../protocol/time.ts";
import {
	formatCostSplit,
	formatSubscriptionLimits,
	formatUsageSummary,
	isUsageRange,
	USAGE_RANGES,
	type UsageSummaryParams,
} from "../protocol/usage.ts";
import { formatWorkSummary } from "../protocol/work.ts";
import { loadConfig } from "../store/config.ts";
import { formatDeployment } from "../store/digest.ts";
import { listPiModels } from "./doctor.ts";
import { CliError, type CliIO, cliPaths, connectCli, printJson } from "./io.ts";
import { resolveProfile } from "./profiles.ts";

/** What `send --wait` prints when the agent ended its turn without any text. */
export const NO_REPLY_TEXT = "(the agent ended its turn without a reply; `helm digest` shows its state)";

/**
 * Run `fn` with a connection. Read commands pass `ensure: false`: looking at state must not start
 * helmd, because starting it resumes interrupted work (which costs money).
 */
async function withClient<T>(
	io: CliIO,
	fn: (client: HelmClient) => Promise<T>,
	options: { ensure?: boolean } = {},
): Promise<T> {
	const ensure = options.ensure ?? true;
	const paths = cliPaths(io);
	if (!ensure && !(await socketAlive(paths.socket))) {
		const state = existsSync(paths.stopped) ? "helmd is stopped (helm daemon stop)" : "helmd is not running";
		throw new CliError(`${state}. \`helm daemon start\` (or \`helm\`) starts it; it resumes interrupted work.`, 3);
	}
	const client = await connectCli(io, { ensure });
	try {
		return await fn(client);
	} finally {
		await client.close();
	}
}

function oneLine(text: string | undefined, max = 80): string {
	const line = (text ?? "").trim().split("\n", 1)[0] ?? "";
	return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

function plural(n: number, one: string, many = `${one}s`): string {
	return `${n} ${n === 1 ? one : many}`;
}

function pad(text: string, width: number): string {
	return text.length >= width ? text : text + " ".repeat(width - text.length);
}

/** " + 7.5M cache read + 1.2M cache write": prompt tokens "in" leaves out; empty when there are none. */
function formatCacheTokens(read = 0, write = 0): string {
	return `${read > 0 ? ` + ${formatTokens(read)} cache read` : ""}${write > 0 ? ` + ${formatTokens(write)} cache write` : ""}`;
}

function formatTokens(n: number): string {
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
	if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
	return String(n);
}

function formatUptime(seconds: number): string {
	if (seconds < 60) return `${seconds}s`;
	if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
	if (seconds < 86_400) return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
	return `${Math.floor(seconds / 86_400)}d ${Math.floor((seconds % 86_400) / 3600)}h`;
}

/**
 * The agents a reference names: id, alias, or name (case-insensitive), then a former name or
 * alias (from before a rename), then the start of the name, then a whole word of it. The first tier with a match wins; empty when none matches.
 */
export function matchAgentInfos(agents: AgentInfo[], ref: string): AgentInfo[] {
	const lower = ref.toLowerCase().replace(/^@/, "");
	const tiers: Array<(c: AgentInfo) => boolean> = [
		(c) => c.agent.id === lower || c.agent.alias?.toLowerCase() === lower || c.agent.name.toLowerCase() === lower,
		(c) => hasFormerAlias(c.agent, lower),
		(c) => c.agent.name.toLowerCase().startsWith(lower),
		(c) =>
			c.agent.name
				.toLowerCase()
				.split(/[^a-z0-9]+/)
				.includes(lower),
	];
	for (const tier of tiers) {
		const matches = agents.filter(tier);
		if (matches.length > 0) return matches;
	}
	return [];
}

/** Resolve an agent reference (see `matchAgentInfos`). None, or more than one match, is an error. */
export function resolveAgent(agents: AgentInfo[], ref: string): AgentInfo {
	const matches = matchAgentInfos(agents, ref);
	if (matches.length === 1 && matches[0]) return matches[0];
	if (matches.length > 1) {
		throw new CliError(
			`"${ref}" matches several agents: ${matches.map((c) => `${c.agent.name} (${c.agent.id})`).join(", ")}`,
		);
	}
	const known = agents.map((c) => c.agent.id).join(", ") || "none";
	throw new CliError(`no agent matches "${ref}" (agents: ${known})`);
}

async function findAgent(client: HelmClient, ref: string): Promise<AgentInfo> {
	const { agents } = await client.request("agent.list", { includeArchived: true });
	return resolveAgent(agents, ref);
}

// ------------------------------------------------------------------ status

export async function statusCommand(io: CliIO, opts: { json: boolean; all: boolean }): Promise<number> {
	const status = await withClient(io, (c) => c.request("status", { includeArchived: opts.all }), { ensure: false });
	if (opts.json) {
		printJson(io, status);
		return 0;
	}
	const d = status.daemon;
	const n = status.counts;
	const u = status.usage;
	const lines = [
		`helmd ${d.version} · pid ${d.pid} · up ${formatUptime(d.uptimeSeconds)} · ${d.home}`,
		`${plural(n.agents, "agent")} · ${plural(n.threads, "thread")} · ${n.running} running · ${n.needsInput} need input · ${n.waiting} waiting · ${plural(n.processes, "process", "processes")}`,
		`usage (agents and threads; not Orchestrator or classifier): ${plural(u.turns, "turn")} · ${formatTokens(u.inputTokens)} in${formatCacheTokens(u.cacheReadTokens, u.cacheWriteTokens)} / ${formatTokens(u.outputTokens)} out · ${formatCostSplit(u.costUsd, u.subscriptionUsd)}`,
	];
	if (status.agents.length) lines.push("");
	const width = Math.min(24, Math.max(...status.agents.map((c) => c.name.length), 4));
	for (const c of status.agents) {
		const needs = c.digest.needsYou;
		const mark = needs.length ? "⚑" : c.running ? "●" : "○";
		const activity = [
			c.running ? `${c.running} running` : "",
			c.needsInput ? `${c.needsInput} need input` : "",
			needs.length ? `needs you: ${needs.map((i) => oneLine(i.text, 50)).join("; ")}` : "",
		].filter(Boolean);
		lines.push(
			`${mark} ${pad(c.name, width)}  ${pad(oneLine(c.digest.headline, 60) || "(no headline)", 60)}  ${activity.join(" · ") || "idle"}`,
		);
	}
	io.stdout(`${lines.join("\n")}\n`);
	return 0;
}

// ------------------------------------------------------------------ costs

export async function costsCommand(
	io: CliIO,
	ref: string | undefined,
	opts: { json: boolean; range: string | undefined; profile?: string | undefined },
): Promise<number> {
	const range = opts.range ?? "7d";
	if (opts.profile !== undefined && !opts.profile) throw new CliError("--profile needs a profile id or name");
	if (!isUsageRange(range)) throw new CliError(`--range must be one of ${USAGE_RANGES.join(", ")}`);
	const [result, limits] = await withClient(
		io,
		async (client) => {
			const params: UsageSummaryParams = { range, topThreads: 10 };
			if (ref) params.agentId = (await findAgent(client, ref)).agent.id;
			if (opts.profile) params.profileId = (await resolveProfile(client, opts.profile)).id;
			const summary = await client.request("usage.summary", params);
			// An older helmd has no usage.limits; the costs still print.
			const limits = await client.request("usage.limits", { look: true }).catch(() => undefined);
			// One profile's costs: that profile's logins only.
			const id = params.profileId;
			if (limits && id !== undefined) limits.logins = limits.logins.filter((l) => l.profileId === id);
			return [summary, limits] as const;
		},
		{ ensure: false },
	);
	if (opts.json) printJson(io, limits ? { ...result, limits: limits.logins } : result);
	else {
		io.stdout(formatUsageSummary(result));
		const text = limits ? formatSubscriptionLimits(limits) : "";
		if (text) io.stdout(`\n${text}`);
	}
	return 0;
}

// ------------------------------------------------------------------ history

export interface HistoryCliOptions {
	json: boolean;
	agent?: string | undefined;
	thread?: string | undefined;
	kind?: string | undefined;
	since?: string | undefined;
	until?: string | undefined;
	limit?: string | undefined;
	before?: string | undefined;
	after?: string | undefined;
}

function intOption(value: string | undefined, name: string): number | undefined {
	if (value === undefined) return undefined;
	const n = Number(value);
	if (!Number.isInteger(n) || n < 0) throw new CliError(`--${name} must be a whole number`);
	return n;
}

/** `helm history search|read|stats|rebuild` (docs/design/history.md). */
export async function historyCommand(io: CliIO, args: string[], opts: HistoryCliOptions): Promise<number> {
	const [sub, ...rest] = args;
	const usage =
		"helm history search <query…> [--agent c|all] [--thread id] [--kind k,k] [--since 7d] [--until t] [--limit n]\n" +
		"helm history read <thread:entry> [--before n] [--after n]\nhelm history stats | rebuild";
	switch (sub) {
		case "search": {
			const result = await withClient(
				io,
				async (client) => {
					const params: HistorySearchParams = { query: rest.join(" ") };
					if (opts.agent === "all") params.agentId = "all";
					else if (opts.agent) params.agentId = (await findAgent(client, opts.agent)).agent.id;
					if (opts.thread) params.threadId = opts.thread;
					if (opts.kind) {
						const kinds = opts.kind.split(",").map((k) => k.trim());
						const bad = kinds.find((k) => !isHistoryKind(k));
						if (bad) throw new CliError(`--kind: ${bad} is not one of ${HISTORY_KINDS.join(", ")}`);
						params.kinds = kinds.filter(isHistoryKind);
					}
					if (opts.since) params.since = opts.since;
					if (opts.until) params.until = opts.until;
					const limit = intOption(opts.limit, "limit");
					if (limit) params.limit = limit;
					return client.request("history.search", params);
				},
				{ ensure: false },
			);
			if (opts.json) printJson(io, result);
			else io.stdout(`${formatSearch(result, { showAgent: true })}\n`);
			return 0;
		}
		case "read": {
			if (rest.length !== 1) throw new CliError(`usage: ${usage}`);
			const params: HistoryReadParams = { ref: rest[0] ?? "" };
			const before = intOption(opts.before, "before");
			const after = intOption(opts.after, "after");
			if (before !== undefined) params.before = before;
			if (after !== undefined) params.after = after;
			const result = await withClient(io, (client) => client.request("history.read", params), { ensure: false });
			if (opts.json) printJson(io, result);
			else io.stdout(`${formatRead(result)}\n`);
			return 0;
		}
		case "stats": {
			const result = await withClient(io, (client) => client.request("history.stats", {}), { ensure: false });
			if (opts.json) printJson(io, result);
			else {
				const mb = (result.bytes / 1_048_576).toFixed(1);
				const lines = [
					`${result.path}: ${result.rows} rows from ${result.sources} session files, ${mb} MB`,
					result.pending > 0 ? `catching up: ${result.pending} file(s) pending` : "up to date",
				];
				if (result.lastScanAt)
					lines.push(`last pass ${formatLocalTime(result.lastScanAt)} (${result.lastScanMs ?? "?"} ms)`);
				for (const c of result.byAgent) lines.push(`  ${c.agentId}: ${c.rows}`);
				io.stdout(`${lines.join("\n")}\n`);
			}
			return 0;
		}
		case "rebuild": {
			const result = await withClient(io, (client) => client.request("history.rebuild", {}), { ensure: false });
			if (opts.json) printJson(io, result);
			else io.stdout("Rebuilding the history index in the background; `helm history stats` shows progress.\n");
			return 0;
		}
		default:
			throw new CliError(`usage: ${usage}`);
	}
}

// ------------------------------------------------------------------ digest

export async function digestCommand(io: CliIO, ref: string | undefined, opts: { json: boolean }): Promise<number> {
	const result = await withClient(
		io,
		async (client) => {
			const agentId = ref ? (await findAgent(client, ref)).agent.id : undefined;
			return client.request("digest.get", agentId ? { agentId } : {});
		},
		{ ensure: false },
	);
	if (opts.json) printJson(io, result);
	else io.stdout(result.markdown.endsWith("\n") ? result.markdown : `${result.markdown}\n`);
	return 0;
}

// ------------------------------------------------------------------ recent work

/** `helm agent recent`: the agent's rolling summary of recent work (`work.recent`). */
export async function agentRecentCommand(
	io: CliIO,
	ref: string,
	opts: { json: boolean; context: boolean; update: boolean },
): Promise<number> {
	const { result, name, started } = await withClient(
		io,
		async (client) => {
			const { agent } = await findAgent(client, ref);
			const started = opts.update ? await client.request("work.summarize", { agentId: agent.id }) : undefined;
			const result = await client.request("work.recent", { agentId: agent.id, context: opts.context });
			return { result, name: agent.name, started };
		},
		{ ensure: false },
	);
	if (opts.json) {
		printJson(io, result);
		return 0;
	}
	let note: string | undefined;
	if (started?.started) note = "A new summary is being written; run this again in a minute to see it.";
	else if (started?.reason) note = `No new summary: ${started.reason}.`;
	io.stdout(
		formatWorkSummary(result, { title: `Recent work: ${name}`, context: opts.context, ...(note ? { note } : {}) }),
	);
	return 0;
}

// ------------------------------------------------------------------ agent links

/** `helm agent links`: list, set (`add`, replacing the same label) or remove an agent's deployment links. */
export async function agentLinksCommand(
	io: CliIO,
	ref: string,
	opts: { json: boolean; set?: DeploymentInput; remove?: string },
): Promise<number> {
	const { name, deployments, note } = await withClient(io, async (client) => {
		const { agent } = await findAgent(client, ref);
		if (opts.set || opts.remove !== undefined) {
			const result = await client.request("digest.deployment", {
				agentId: agent.id,
				...(opts.set ? { set: opts.set } : { remove: opts.remove ?? "" }),
			});
			const note = opts.set
				? `Set ${result.deployment ? formatDeployment(result.deployment) : opts.set.url}`
				: result.removed
					? `Removed ${opts.remove}`
					: `No link of ${agent.name} is labeled or at ${opts.remove}`;
			return { name: agent.name, deployments: result.digest.deployments ?? [], note };
		}
		const got = await client.request("digest.get", { agentId: agent.id });
		const entry = got.agents.find((c) => c.agentId === agent.id);
		return { name: agent.name, deployments: entry?.digest.deployments ?? [], note: undefined };
	});
	if (opts.json) {
		printJson(io, { deployments });
		return 0;
	}
	const lines = note ? [`${note}.`, ""] : [];
	if (deployments.length === 0) lines.push(`${name} has no deployment links.`);
	else lines.push(`${name} is live at:`, ...deployments.map((d) => `  ${formatDeployment(d)}`));
	io.stdout(`${lines.join("\n")}\n`);
	return 0;
}

// ------------------------------------------------------------------ needs you

/** "3m", "2h", "4d" since `iso`. */
function since(iso: string | undefined, now = Date.now()): string {
	const t = iso ? Date.parse(iso) : Number.NaN;
	if (!Number.isFinite(t)) return "";
	const m = Math.max(0, Math.round((now - t) / 60_000));
	if (m < 60) return `${m}m`;
	if (m < 48 * 60) return `${Math.round(m / 60)}h`;
	return `${Math.round(m / 1440)}d`;
}

/** `helm needs`: every open needs-you item with its id, options and answer state. */
export async function needsCommand(io: CliIO, opts: { json: boolean }): Promise<number> {
	const result = await withClient(io, (client) => client.request("digest.get", {}), { ensure: false });
	const open = result.agents.flatMap((c) => c.digest.needsYou.map((item) => ({ agent: c, item })));
	if (opts.json) {
		printJson(io, { items: open.map(({ agent, item }) => ({ agentId: agent.agentId, ...item })) });
		return 0;
	}
	if (open.length === 0) {
		io.stdout("Nothing needs you.\n");
		return 0;
	}
	const lines: string[] = [];
	for (const { agent, item } of open) {
		const age = since(item.askedAt);
		const state = item.answer
			? item.elicitation
				? "waiting for decision in browser"
				: "answered, waiting for the agent"
			: "open";
		lines.push(`⚑ ${item.id}  ${agent.name}${age ? ` · ${age} ago` : ""} · ${state}`);
		lines.push(`  ${item.text}`);
		for (const o of item.options ?? [])
			lines.push(
				`    - ${o.label}${o.description ? `: ${o.description}` : ""}${o.openLink && item.link ? " (opens the link)" : ""}`,
			);
		if (item.options?.length && item.allowText === false) lines.push("    (pick one)");
		const refs = [item.threadId, item.link].filter(Boolean).join(" · ");
		if (refs) lines.push(`  ${refs}`);
		if (item.answer) lines.push(`  your answer: ${[item.answer.option, item.answer.text].filter(Boolean).join(" — ")}`);
		lines.push("");
	}
	lines.push('Answer with: helm answer <id> [--option "<label>"] [text…|-]');
	io.stdout(`${lines.join("\n")}\n`);
	return 0;
}

/** `helm answer <item> [--option label] [text…]`: answer a needs-you item (`needsYou.answer`). */
export async function answerCommand(
	io: CliIO,
	itemId: string,
	text: string,
	opts: { json: boolean; option?: string | undefined },
): Promise<number> {
	let link: string | undefined;
	const result = await withClient(io, async (client) => {
		// The item's link: shown, and opened first when the option has `openLink` ("Open approval").
		const digest = await client.request("digest.get", {});
		const item = digest.agents.flatMap((c) => c.digest.needsYou).find((i) => i.id === itemId);
		link = item?.link;
		const wanted = opts.option?.trim().toLowerCase();
		const option = wanted ? item?.options?.find((o) => o.label.toLowerCase() === wanted) : undefined;
		if (link && option?.openLink) {
			if (!opts.json) io.stdout(`Opening ${link}\n`);
			io.openUrl?.(link);
		}
		const params: { itemId: string; option?: string; text?: string } = { itemId };
		if (opts.option) params.option = opts.option;
		if (text.trim()) params.text = text;
		return client.request("needsYou.answer", params);
	});
	if (opts.json) printJson(io, result);
	else {
		const name = result.agentId;
		io.stdout(`Answered ${itemId} for ${name} (${result.send.delivery}).${link ? ` Link: ${link}` : ""}\n`);
	}
	return 0;
}

/** `helm handoff`: ask the source agent to hand off to another (`agent.handoffRequest`). */
export async function handoffCommand(
	io: CliIO,
	opts: { from: string; to: string; about: string; title?: string | undefined; json: boolean },
): Promise<number> {
	const result = await withClient(io, (client) => {
		const params: { from: string; to: string; about: string; title?: string } = {
			from: opts.from,
			to: opts.to,
			about: opts.about,
		};
		if (opts.title?.trim()) params.title = opts.title.trim();
		return client.request("agent.handoffRequest", params);
	});
	if (opts.json) printJson(io, result);
	else
		io.stdout(
			`Asked ${result.agentId} to hand off to ${result.toAgentId} (${result.delivery}). The handoff lands in ${result.toAgentId}'s Drive (handoffs/) and shows in Orchestrator.\n`,
		);
	return 0;
}

// ------------------------------------------------------------------ agents

export async function agentsCommand(io: CliIO, opts: { json: boolean; all: boolean }): Promise<number> {
	const result = await withClient(io, (c) => c.request("agent.list", { includeArchived: opts.all }), {
		ensure: false,
	});
	const defaultMaxThreads = loadConfig(cliPaths(io).config).config.limits.maxThreadsPerAgent;
	if (opts.json) {
		printJson(io, result);
		return 0;
	}
	if (result.agents.length === 0) {
		io.stdout("No agents. Create one from Orchestrator (run `helm`).\n");
		return 0;
	}
	const lines = result.agents.map(({ agent, digest, threadCounts: workThread }) => {
		const alias = agent.alias ? ` @${agent.alias}` : "";
		const archived = agent.state === "archived" ? " [archived]" : "";
		return [
			`${agent.name} (${agent.id}${alias})${archived}`,
			`  purpose:  ${oneLine(agent.purpose, 100)}`,
			`  headline: ${digest.headline || "(none)"}`,
			`  threads:  ${plural(workThread.total, "thread")}, ${workThread.running} running, ${workThread.needsInput} need input`,
			...describeAgentSettings(agent, defaultMaxThreads).map((l) => `  ${l}`),
		].join("\n");
	});
	io.stdout(`${lines.join("\n\n")}\n`);
	return 0;
}

// ------------------------------------------------------------------ agent rename

/** `helm agent rename <agent> <new name…> [--alias a | --alias ""]`. */
export async function agentRenameCommand(
	io: CliIO,
	ref: string,
	name: string,
	opts: { json: boolean; alias?: string | undefined },
): Promise<number> {
	const result = await withClient(io, async (client) => {
		const info = await findAgent(client, ref);
		return client.request("agent.rename", {
			agentId: info.agent.id,
			name,
			...(opts.alias !== undefined ? { alias: opts.alias.replace(/^@/u, "") || null } : {}),
		});
	});
	if (opts.json) {
		printJson(io, result);
		return 0;
	}
	const c = result.agent;
	if (!result.changed) {
		io.stdout(`${c.name} (${c.id}${c.alias ? ` @${c.alias}` : ""}) already has that name.\n`);
		return 0;
	}
	const former = c.formerAliases?.length ? ` ${c.formerAliases.map((a) => `"${a}"`).join(", ")} still reach it.` : "";
	io.stdout(
		`Renamed: ${c.name} (id ${c.id}${c.alias ? `, @${c.alias}` : ""}).${former} Its id, Drive, threads and branches stay as they are.\n`,
	);
	return 0;
}

// ------------------------------------------------------------------ agent set

/** `helm agent mcp <agent> [--disable x,…] [--enable x,…] [--inherit x,…] [--only a,b|--only all] [--reset]`. */
export async function agentMcpCommand(
	io: CliIO,
	ref: string,
	opts: { json: boolean; disable?: string[]; enable?: string[]; inherit?: string[]; only?: string; reset: boolean },
): Promise<number> {
	const list = (values: string[] | undefined): string[] | undefined => {
		const names = (values ?? [])
			.flatMap((v) => v.split(","))
			.map((n) => n.trim())
			.filter(Boolean);
		return names.length > 0 ? names : undefined;
	};
	const params: AgentMcpParams = {};
	if (opts.reset) params.reset = true;
	if (opts.only !== undefined) params.only = opts.only.trim() === "all" ? null : (list([opts.only]) ?? []);
	const disable = list(opts.disable);
	const enable = list(opts.enable);
	const inherit = list(opts.inherit);
	if (disable) params.disable = disable;
	if (enable) params.enable = enable;
	if (inherit) params.inherit = inherit;
	if (Object.keys(params).length === 0)
		throw new CliError(
			"usage: helm agent mcp <agent> [--disable x,…] [--enable x,…] [--inherit x,…] [--only a,b|all] [--reset]",
		);
	const result = await withClient(io, async (client) => {
		const info = await findAgent(client, ref);
		return client.request("agent.mcp", { ...params, agentId: info.agent.id });
	});
	if (opts.json) {
		printJson(io, result);
		return 0;
	}
	printEffectiveMcp(io, result);
	io.stdout("Its threads (its own included) get these servers from their next run.\n");
	return 0;
}

/** `helm mcp`: the Helm-wide MCP servers (config.json `pi.mcp`); with options, change them. */
export async function helmMcpCommand(
	io: CliIO,
	opts: { json: boolean; disable?: string[]; enable?: string[]; inherit?: string[]; reset: boolean },
): Promise<number> {
	const list = (values: string[] | undefined): string[] | undefined => {
		const names = (values ?? [])
			.flatMap((v) => v.split(","))
			.map((n) => n.trim())
			.filter(Boolean);
		return names.length > 0 ? names : undefined;
	};
	const params: SettingsMcpParams = {};
	if (opts.reset) params.reset = true;
	const disable = list(opts.disable);
	const enable = list(opts.enable);
	const inherit = list(opts.inherit);
	if (disable) params.disable = disable;
	if (enable) params.enable = enable;
	if (inherit) params.inherit = inherit;
	const changing = Object.keys(params).length > 0;
	const result = await withClient(io, (client) => client.request("settings.mcp", params));
	if (opts.json) {
		printJson(io, result);
		return 0;
	}
	io.stdout("Helm-wide MCP servers (every agent, thread and Orchestrator)\n");
	for (const l of formatEffectiveMcp(result.servers)) io.stdout(`  ${l}\n`);
	io.stdout(`  config.json pi.mcp: ${result.mcp ? JSON.stringify(result.mcp) : "none"}\n`);
	for (const s of result.servers)
		if (s.overriddenBy?.length) io.stdout(`  ${s.name}: set by agent ${s.overriddenBy.join(", ")}\n`);
	for (const w of result.warnings) io.stdout(`  warning: ${w}\n`);
	if (changing) io.stdout("Agents, threads and Orchestrator get these servers from their next run.\n");
	return 0;
}

function printEffectiveMcp(io: CliIO, result: AgentMcpResult): void {
	const own = result.agent.pi?.mcp;
	io.stdout(`${result.agent.name} (${result.agent.id}): MCP servers\n`);
	for (const l of formatEffectiveMcp(result.servers)) io.stdout(`  ${l}\n`);
	io.stdout(`  its own pi.mcp: ${own ? JSON.stringify(own) : "none (inherits)"}\n`);
	io.stdout(`  Pi agent dir: ${result.agentDir ?? result.baseDir}\n`);
	for (const w of result.warnings) io.stdout(`  warning: ${w}\n`);
}

/** `helm agent show <agent> [--effective]`: its settings; with --effective, the merged MCP servers too. */
export async function agentShowCommand(
	io: CliIO,
	ref: string,
	opts: { json: boolean; effective: boolean },
): Promise<number> {
	const result = await withClient(io, async (client) => {
		const info = await findAgent(client, ref);
		const mcp = opts.effective ? await client.request("agent.mcp", { agentId: info.agent.id }) : undefined;
		return { info, mcp };
	});
	if (opts.json) {
		printJson(io, opts.effective ? { agent: result.info.agent, mcp: result.mcp } : { agent: result.info.agent });
		return 0;
	}
	const agent = result.info.agent;
	const defaultMaxThreads = loadConfig(cliPaths(io).config).config.limits.maxThreadsPerAgent;
	io.stdout(`${agent.name} (${agent.id})\n`);
	for (const l of describeAgentSettings(agent, defaultMaxThreads)) io.stdout(`  ${l}\n`);
	if (result.mcp) printEffectiveMcp(io, result.mcp);
	else
		io.stdout(
			`  mcp:      ${agent.pi?.mcp ? JSON.stringify(agent.pi.mcp) : "inherits"} (--effective for the merged list)\n`,
		);
	return 0;
}

export async function agentSetCommand(
	io: CliIO,
	ref: string,
	opts: { json: boolean; input: AgentSettingsInput },
): Promise<number> {
	let change: ReturnType<typeof agentSettingsPatch>;
	if (opts.input.profile !== undefined) {
		// A name works too: resolve it to the id first.
		const ref = opts.input.profile;
		const { profiles } = await withClient(io, (c) => c.request("profile.list", {}));
		const found = findProfile(profiles, ref);
		if (!found) throw new CliError(`no profile "${ref}" (profiles: ${profiles.map((c) => c.id).join(", ")})`);
		opts.input.profile = found.id;
	}
	try {
		change = agentSettingsPatch(opts.input);
	} catch (error) {
		throw new CliError((error as Error).message);
	}
	const result = await withClient(io, async (client) => {
		const info = await findAgent(client, ref);
		// Check the models against Pi's catalog first (a typo would only show as a failed run later),
		// under the agent's profile (or the one being set): its logins decide the providers, e.g.
		// `openai-codex` after a ChatGPT login.
		if (change.models.length > 0) {
			const profileId = opts.input.profile ?? info.agent.profile;
			const listed = await client
				.request("models.list", profileId ? { profileId, refresh: true } : { agentId: info.agent.id, refresh: true })
				.catch(() => undefined);
			const known = listed && !listed.error ? new Set(listed.models.map((m) => m.id)) : await listPiModels(io);
			if (known) {
				const unknown = change.models.filter((m) => !known.has(m));
				if (unknown.length)
					throw new CliError(
						`${unknown.join(", ")}: not in \`pi --list-models\` for profile ${listed?.profileId ?? "main"} (unknown model or no credentials)`,
					);
			} else io.stderr("helm: could not run `pi --list-models`; the models were not checked\n");
		}
		return client.request("agent.update", { agentId: info.agent.id, patch: change.patch });
	});
	if (opts.json) {
		printJson(io, result);
		return 0;
	}
	const defaultMaxThreads = loadConfig(cliPaths(io).config).config.limits.maxThreadsPerAgent;
	io.stdout(
		`${[
			`${result.agent.name} (${result.agent.id})`,
			...(change.patch.purpose !== undefined ? [`  purpose:  ${result.agent.purpose}`] : []),
			...describeAgentSettings(result.agent, defaultMaxThreads).map((l) => `  ${l}`),
			"Its own model and thinking apply from its next run; thread models apply to threads started from now on.",
			...(change.patch.profile !== undefined
				? ["Its threads switch to the profile's credentials from their next run."]
				: []),
		].join("\n")}\n`,
	);
	return 0;
}

// ------------------------------------------------------------------ threads

export function formatThreadRow(thread: Thread): string {
	const state = thread.heldBy
		? `${thread.state} (held)`
		: thread.queuedSince
			? `${thread.state} (queued)`
			: thread.worktreePending && thread.state === "idle"
				? "starting"
				: thread.state;
	return `${pad(thread.id, 18)} ${pad(state, 14)} ${pad(oneLine(thread.name, 30), 30)} ${oneLine(thread.lastReply ?? thread.needs ?? thread.error, 70)}`;
}

export async function threadsCommand(
	io: CliIO,
	ref: string | undefined,
	opts: { json: boolean; all: boolean; states?: string | undefined },
): Promise<number> {
	let states: ThreadState[] | undefined;
	if (opts.states) {
		states = opts.states.split(",").map((s) => s.trim()) as ThreadState[];
		const bad = states.filter((s) => !THREAD_STATES.includes(s));
		if (bad.length) throw new CliError(`unknown state(s): ${bad.join(", ")} (use ${THREAD_STATES.join(", ")})`);
	}
	const result = await withClient(
		io,
		async (client) => {
			const agentId = ref ? (await findAgent(client, ref)).agent.id : undefined;
			return client.request("thread.list", {
				...(agentId ? { agentId } : {}),
				...(states ? { states } : {}),
				includeArchived: opts.all,
			});
		},
		{ ensure: false },
	);
	if (opts.json) {
		printJson(io, result);
		return 0;
	}
	if (result.threads.length === 0) {
		io.stdout("No threads.\n");
		return 0;
	}
	io.stdout(`${result.threads.map(formatThreadRow).join("\n")}\n`);
	return 0;
}

/** `helm thread pause|resume <thread> | --all`: pause running threads at their next step, or resume paused ones. */
export async function threadPauseCommand(
	io: CliIO,
	action: "pause" | "resume",
	threadId: string | undefined,
	opts: { json: boolean; all: boolean },
): Promise<number> {
	if (!threadId && !opts.all) throw new CliError(`usage: helm thread ${action} <thread> | --all`);
	const result = await withClient(
		io,
		(client) => client.request(`thread.${action}`, opts.all ? { all: true } : { ...(threadId ? { threadId } : {}) }),
		{ ensure: false },
	);
	if (opts.json) {
		printJson(io, result);
		return 0;
	}
	if (result.threads.length === 0) {
		io.stdout(action === "pause" ? "Nothing to pause.\n" : "Nothing to resume.\n");
		return 0;
	}
	io.stdout(`${result.threads.map(formatThreadRow).join("\n")}\n`);
	return 0;
}

// ------------------------------------------------------------------ tasks

/** `helm tasks [agent]`: tasks grouped by phase (`--all`: with done and cancelled). */
export async function tasksCommand(
	io: CliIO,
	ref: string | undefined,
	opts: { json: boolean; all: boolean },
): Promise<number> {
	const { result, names } = await withClient(
		io,
		async (client) => {
			const agentId = ref ? (await findAgent(client, ref)).agent.id : undefined;
			const result = await client.request("task.list", {
				...(agentId ? { agentId } : {}),
				includeDone: opts.all,
			});
			const { agents } = await client.request("agent.list", {});
			return { result, names: new Map(agents.map((c) => [c.agent.id, c.agent.name])) };
		},
		{ ensure: false },
	);
	if (opts.json) {
		printJson(io, result);
		return 0;
	}
	if (result.tasks.length === 0) {
		io.stdout(opts.all ? "No tasks.\n" : "No open tasks (--all shows done ones).\n");
		return 0;
	}
	const byAgent = new Map<string, TaskInfo[]>();
	for (const info of result.tasks) {
		const list = byAgent.get(info.task.agentId) ?? [];
		list.push(info);
		byAgent.set(info.task.agentId, list);
	}
	const blocks = [...byAgent].map(([id, infos]) => {
		const body = formatTaskList(infos);
		return ref ? body : `# ${names.get(id) ?? id}\n\n${body}`;
	});
	io.stdout(`${blocks.join("\n\n")}\n`);
	return 0;
}

/** `helm task <id>`: one task in full. */
export async function taskCommand(io: CliIO, taskId: string, opts: { json: boolean }): Promise<number> {
	const result = await withClient(io, (client) => client.request("task.get", { taskId }), { ensure: false });
	if (opts.json) {
		printJson(io, result);
		return 0;
	}
	io.stdout(`${formatTaskDetail(result.task)}\n`);
	return 0;
}

// ------------------------------------------------------------------ send

export interface SendOptions {
	json: boolean;
	mode?: string | undefined;
	wait: boolean;
	timeoutSeconds: number;
}

/**
 * `helm send`: send to the agent the reference names, or, when it names none (archived ones
 * included), create an agent by that name with the message as its first (`auto-agent.ts`).
 */
export async function sendCommand(io: CliIO, ref: string, text: string, opts: SendOptions): Promise<number> {
	const mode = (opts.mode ?? "queue") as DeliveryMode;
	if (!DELIVERY_MODES.includes(mode)) throw new CliError(`--mode must be one of ${DELIVERY_MODES.join(", ")}`);
	if (!text.trim()) throw new CliError("the message is empty");
	return withClient(io, async (client) => {
		const { agents } = await client.request("agent.list", { includeArchived: true });
		const target = matchAgentInfos(agents, ref).length > 0 ? resolveAgent(agents, ref) : undefined;
		let create: AgentCreateParams | undefined;
		if (!target) {
			try {
				create = autoAgentParams(ref, { text, messageId: randomUUID() });
			} catch (error) {
				throw new CliError((error as Error).message);
			}
		}
		// Subscribe before sending so the reply cannot slip past. A new agent's id is not known
		// yet: match its reply by the message id alone.
		let resolveReply: ((event: AgentReplyEvent) => void) | undefined;
		const replies: AgentReplyEvent[] = [];
		const sub = opts.wait
			? await client.subscribe({ types: ["agent.reply"], ...(target ? { agentId: target.agent.id } : {}) }, (event) => {
					if (event.type !== "agent.reply") return;
					replies.push(event);
					resolveReply?.(event);
				})
			: undefined;
		try {
			let sent: AgentSendResult;
			let name: string;
			if (target) {
				name = target.agent.name;
				sent = await client.request("agent.send", { agentId: target.agent.id, text, mode, fromUser: true });
			} else {
				const created = await client.request("agent.create", create!);
				name = created.agent.name;
				sent = {
					agentId: created.agent.id,
					threadId: created.thread.id,
					messageId: created.messageId ?? create!.messageId!,
					delivery: created.delivery ?? "waiting",
				};
				if (!opts.json)
					io.stderr(
						`helm: no agent matched "${ref}", so helm created ${name} (${created.agent.id}). Set its purpose from Orchestrator.${created.agent.profile ? ` It uses the ${created.agent.profile} profile (${created.agent.profileChoice?.reason ?? "default"}); change it with helm agent set ${created.agent.id} --profile <id>.` : ""}\n`,
					);
				if (!created.delivery)
					io.stderr(`helm: the first message to ${name} was not delivered yet (\`helm daemon logs\` says why)\n`);
			}
			if (!opts.wait) {
				if (opts.json) printJson(io, target ? sent : { ...sent, created: true });
				else io.stdout(`→ ${name} (${sent.delivery}) message ${sent.messageId}\n`);
				return 0;
			}
			const answers = (e: AgentReplyEvent): boolean =>
				e.agentId === sent.agentId &&
				(e.inReplyTo === sent.messageId || (e.inReplyToAll ?? []).includes(sent.messageId));
			const reply = await new Promise<AgentReplyEvent | undefined>((resolve) => {
				const early = replies.find(answers);
				if (early) return resolve(early);
				const timer = setTimeout(() => resolve(undefined), opts.timeoutSeconds * 1000);
				resolveReply = (event) => {
					if (!answers(event)) return;
					clearTimeout(timer);
					resolve(event);
				};
			});
			if (!reply)
				throw new CliError(`no reply from ${name} within ${opts.timeoutSeconds}s (message ${sent.messageId})`, 2);
			if (opts.json) printJson(io, { send: target ? sent : { ...sent, created: true }, reply });
			else io.stdout(`${reply.text.trim() ? reply.text.trimEnd() : NO_REPLY_TEXT}\n`);
			return 0;
		} finally {
			await sub?.close();
		}
	});
}

// ------------------------------------------------------------------ worktrees

function shortHome(io: CliIO, path: string): string {
	const home = io.env.HOME;
	return home && path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

/**
 * `helm worktrees [agent] [--remove] [--all]`: the git worktrees of threads, and with
 * `--remove` take away the finished ones (helmd's `worktree.remove`: never forced, a branch only
 * when merged).
 */
export async function worktreesCommand(
	io: CliIO,
	ref: string | undefined,
	opts: { json: boolean; remove: boolean; all: boolean },
): Promise<number> {
	return withClient(
		io,
		async (client) => {
			const agentId = ref ? (await findAgent(client, ref)).agent.id : undefined;
			const { worktrees } = await client.request("worktree.list", {
				...(agentId ? { agentId } : {}),
				includeRemoved: opts.all,
			});
			if (!opts.remove) {
				if (opts.json) printJson(io, { worktrees });
				else if (worktrees.length === 0) io.stdout("No thread worktrees.\n");
				else {
					const rows = worktrees.map((w) => {
						const merged = w.merged === undefined ? "" : w.merged ? "merged" : "not merged";
						const dirty = w.dirty === undefined ? "" : w.dirty ? "uncommitted changes" : "clean";
						const facts = [w.exists ? dirty : "removed", w.branchExists ? merged : "no branch"].filter(Boolean);
						return [
							`${pad(w.threadId, 14)} ${pad(w.threadState, 12)} ${facts.join(", ")}${w.removable ? "  [removable]" : ""}`,
							`  ${shortHome(io, w.path)}  (${w.branch} from ${w.baseBranch})`,
							...(w.note ? [`  ${w.note}`] : []),
						].join("\n");
					});
					const removable = worktrees.filter((w) => w.removable).length;
					const tail = removable
						? `\n${plural(removable, "worktree")} can be removed: helm worktrees${ref ? ` ${ref}` : ""} --remove`
						: "";
					io.stdout(`${rows.join("\n")}\n${tail}\n`);
				}
				return 0;
			}
			const results: unknown[] = [];
			let failed = 0;
			for (const w of worktrees.filter((x) => x.removable)) {
				try {
					const r = await client.request("worktree.remove", { threadId: w.threadId });
					results.push(r);
					if (!opts.json) {
						const did = [
							r.removed ? `removed ${shortHome(io, w.path)}` : "",
							r.branchDeleted ? `deleted ${w.branch}` : w.branchExists ? `kept ${w.branch}` : "",
							r.archived ? "archived the thread" : "",
						].filter(Boolean);
						io.stdout(`${w.threadId}: ${did.join(", ")}\n`);
					}
				} catch (error) {
					failed++;
					results.push({ threadId: w.threadId, error: (error as Error).message });
					if (!opts.json) io.stderr(`${w.threadId}: ${(error as Error).message}\n`);
				}
			}
			if (opts.json) printJson(io, { results });
			else if (results.length === 0) io.stdout("Nothing to remove. `helm worktrees` says why for each.\n");
			return failed ? 1 : 0;
		},
		{ ensure: false },
	);
}

/**
 * `helm worktrees [agent] --prune-build`: delete the Cargo `target/` dirs of archived threads'
 * worktrees (what helmd does on archive, for worktrees archived before it did), with the same
 * guards (`pruneRefusal`): only Helm worktrees, inside the worktrees root, no live thread in them.
 */
export async function pruneBuildCommand(io: CliIO, ref: string | undefined, opts: { json: boolean }): Promise<number> {
	return withClient(
		io,
		async (client) => {
			const agentId = ref ? (await findAgent(client, ref)).agent.id : undefined;
			const { threads } = await client.request("thread.list", { includeArchived: true });
			const root = cliPaths(io).worktreesDir;
			const results: Array<{ threadId: string; path: string; dirs: string[]; bytes?: number; errors: string[] }> = [];
			let total = 0;
			for (const thread of threads) {
				if (thread.state !== "archived" || !thread.worktree) continue;
				if (agentId && thread.agentId !== agentId) continue;
				if (pruneRefusal(thread, threads, root) !== undefined) continue;
				if (findBuildDirs(thread.worktree.path).length === 0) continue;
				const r = await pruneBuildOutput(thread.worktree.path, root);
				results.push({ threadId: thread.id, path: thread.worktree.path, ...r });
				total += r.bytes ?? 0;
				if (!opts.json) {
					const size = r.bytes !== undefined ? ` (${formatBytes(r.bytes)})` : "";
					io.stdout(`${thread.id}: deleted ${r.dirs.map((d) => shortHome(io, d)).join(", ")}${size}\n`);
					for (const e of r.errors) io.stderr(`${thread.id}: ${e}\n`);
				}
			}
			if (opts.json) printJson(io, { results, bytes: total });
			else if (results.length === 0) io.stdout("No build output in archived threads' worktrees.\n");
			else io.stdout(`Freed ${formatBytes(total)} in ${plural(results.length, "worktree")}.\n`);
			return results.some((r) => r.errors.length > 0) ? 1 : 0;
		},
		{ ensure: false },
	);
}

/** `helm orchestrator status|stop`: the Orchestrator that helmd hosts for the Helm app (WP10). */
export async function dispatchCommand(io: CliIO, action: string | undefined, opts: { json: boolean }): Promise<number> {
	if (action !== "status" && action !== "stop") throw new CliError("usage: helm orchestrator status|stop");
	return withClient(
		io,
		async (client) => {
			if (action === "stop") {
				const { stopped } = await client.request("dispatch.stop", {});
				if (opts.json) printJson(io, { stopped });
				else io.stdout(stopped ? "stopped the hosted Orchestrator\n" : "the hosted Orchestrator was not running\n");
				return 0;
			}
			const { state } = await client.request("dispatch.state", {});
			if (opts.json) {
				printJson(io, state);
				return 0;
			}
			const lines = [`hosted Orchestrator  ${state.status}${state.busy ? " (in a turn)" : ""}`];
			if (state.pid !== undefined) lines.push(`pid              ${state.pid}`);
			if (state.sessionFile) lines.push(`session          ${state.sessionFile}`);
			lines.push(`app clients      ${state.subscribers}`);
			if (state.dialogs.length > 0) lines.push(`dialogs          ${plural(state.dialogs.length, "open dialog")}`);
			if (state.error) lines.push(`error            ${state.error}`);
			io.stdout(`${lines.join("\n")}\n`);
			return 0;
		},
		{ ensure: false },
	);
}

/**
 * Before the terminal Orchestrator opens the Orchestrator session: two Pi processes must not write it. A
 * hosted Orchestrator nobody watches is stopped; one the Helm app has open refuses the terminal.
 */
export async function claimDispatchFromHost(client: HelmClient): Promise<void> {
	let state: Awaited<ReturnType<typeof client.request<"dispatch.state">>>["state"];
	try {
		({ state } = await client.request("dispatch.state", {}));
	} catch {
		return; // an older helmd without the Orchestrator host
	}
	if (state.status !== "ready" && state.status !== "starting") return;
	if (state.subscribers > 0 || state.busy || state.dialogs.length > 0) {
		throw new CliError(
			"the Helm app has Orchestrator open. Close the app (or run `helm orchestrator stop`) first, so two Pi processes do not write the same session.",
		);
	}
	await client.request("dispatch.stop", {});
}

/** `helm network retry [thread]`: check the network now and resume what waits for it (`network.retry`). */
export async function networkCommand(
	io: CliIO,
	action: string | undefined,
	threadId: string | undefined,
	opts: { json: boolean },
): Promise<number> {
	if (action !== "retry") throw new CliError("usage: helm network retry [thread] [--json]");
	const result = await withClient(io, (client) => client.request("network.retry", threadId ? { threadId } : {}), {
		ensure: false,
	});
	if (opts.json) {
		printJson(io, result);
		return result.network.state === "online" ? 0 : 1;
	}
	if (result.network.state !== "online") {
		io.stdout(`Still offline${result.network.error ? `: ${result.network.error}` : ""}. helmd keeps checking.\n`);
		return 1;
	}
	const resumed = result.resumed.length > 0 ? ` Resumed ${result.resumed.join(", ")}.` : " Nothing was waiting.";
	io.stdout(`Online.${resumed}\n`);
	return 0;
}
