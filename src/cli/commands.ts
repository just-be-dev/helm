/**
 * Script-facing subcommands that talk to helmd: status, digest, captains, threads, send.
 * Each prints plain text, or the helmd result as JSON with `--json`.
 */

import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { formatRead, formatSearch } from "../client/history-format.ts";
import type { HelmClient } from "../client/index.ts";
import { socketAlive } from "../daemon/lock.ts";
import { autoCaptainParams } from "../protocol/auto-captain.ts";
import { hasFormerAlias } from "../protocol/captain-names.ts";
import {
	type CaptainSettingsInput,
	captainSettingsPatch,
	describeCaptainSettings,
} from "../protocol/captain-settings.ts";
import { findProfile } from "../protocol/profiles.ts";
import type { CaptainReplyEvent } from "../protocol/events.ts";
import { HISTORY_KINDS, type HistoryReadParams, type HistorySearchParams, isHistoryKind } from "../protocol/history.ts";
import type { CaptainCreateParams, CaptainInfo, CaptainSendResult } from "../protocol/methods.ts";
import {
	DELIVERY_MODES,
	type DeliveryMode,
	type DeploymentInput,
	THREAD_STATES,
	type Thread,
	type ThreadState,
} from "../protocol/model.ts";
import { formatTaskDetail, formatTaskList, type TaskInfo } from "../protocol/tasks.ts";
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

/** What `send --wait` prints when the captain ended its turn without any text. */
export const NO_REPLY_TEXT = "(the captain ended its turn without a reply; `helm digest` shows its state)";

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
 * The captains a reference names: id, alias, or name (case-insensitive), then a former name or
 * alias (from before a rename), then the start of the name, then a whole word of it. The first tier with a match wins; empty when none matches.
 */
export function matchCaptainInfos(captains: CaptainInfo[], ref: string): CaptainInfo[] {
	const lower = ref.toLowerCase().replace(/^@/, "");
	const tiers: Array<(c: CaptainInfo) => boolean> = [
		(c) => c.captain.id === lower || c.captain.alias?.toLowerCase() === lower || c.captain.name.toLowerCase() === lower,
		(c) => hasFormerAlias(c.captain, lower),
		(c) => c.captain.name.toLowerCase().startsWith(lower),
		(c) =>
			c.captain.name
				.toLowerCase()
				.split(/[^a-z0-9]+/)
				.includes(lower),
	];
	for (const tier of tiers) {
		const matches = captains.filter(tier);
		if (matches.length > 0) return matches;
	}
	return [];
}

/** Resolve a captain reference (see `matchCaptainInfos`). None, or more than one match, is an error. */
export function resolveCaptain(captains: CaptainInfo[], ref: string): CaptainInfo {
	const matches = matchCaptainInfos(captains, ref);
	if (matches.length === 1 && matches[0]) return matches[0];
	if (matches.length > 1) {
		throw new CliError(
			`"${ref}" matches several captains: ${matches.map((c) => `${c.captain.name} (${c.captain.id})`).join(", ")}`,
		);
	}
	const known = captains.map((c) => c.captain.id).join(", ") || "none";
	throw new CliError(`no captain matches "${ref}" (captains: ${known})`);
}

async function findCaptain(client: HelmClient, ref: string): Promise<CaptainInfo> {
	const { captains } = await client.request("captain.list", { includeArchived: true });
	return resolveCaptain(captains, ref);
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
		`${plural(n.captains, "captain")} · ${plural(n.threads, "thread")} · ${n.running} running · ${n.needsInput} need input · ${n.waiting} waiting · ${plural(n.processes, "process", "processes")}`,
		`usage (captains and crew; not Dispatch or classifier): ${plural(u.turns, "turn")} · ${formatTokens(u.inputTokens)} in${formatCacheTokens(u.cacheReadTokens, u.cacheWriteTokens)} / ${formatTokens(u.outputTokens)} out · ${formatCostSplit(u.costUsd, u.subscriptionUsd)}`,
	];
	if (status.captains.length) lines.push("");
	const width = Math.min(24, Math.max(...status.captains.map((c) => c.name.length), 4));
	for (const c of status.captains) {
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
	opts: { json: boolean; range: string | undefined },
): Promise<number> {
	const range = opts.range ?? "7d";
	if (!isUsageRange(range)) throw new CliError(`--range must be one of ${USAGE_RANGES.join(", ")}`);
	const [result, limits] = await withClient(
		io,
		async (client) => {
			const params: UsageSummaryParams = { range, topThreads: 10 };
			if (ref) params.captainId = (await findCaptain(client, ref)).captain.id;
			const summary = await client.request("usage.summary", params);
			// An older helmd has no usage.limits; the costs still print.
			const limits = await client.request("usage.limits", {}).catch(() => undefined);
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
	captain?: string | undefined;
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
		"helm history search <query…> [--captain c|all] [--thread id] [--kind k,k] [--since 7d] [--until t] [--limit n]\n" +
		"helm history read <thread:entry> [--before n] [--after n]\nhelm history stats | rebuild";
	switch (sub) {
		case "search": {
			const result = await withClient(
				io,
				async (client) => {
					const params: HistorySearchParams = { query: rest.join(" ") };
					if (opts.captain === "all") params.captainId = "all";
					else if (opts.captain) params.captainId = (await findCaptain(client, opts.captain)).captain.id;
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
			else io.stdout(`${formatSearch(result, { showCaptain: true })}\n`);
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
				if (result.lastScanAt) lines.push(`last pass ${result.lastScanAt} (${result.lastScanMs ?? "?"} ms)`);
				for (const c of result.byCaptain) lines.push(`  ${c.captainId}: ${c.rows}`);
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
			const captainId = ref ? (await findCaptain(client, ref)).captain.id : undefined;
			return client.request("digest.get", captainId ? { captainId } : {});
		},
		{ ensure: false },
	);
	if (opts.json) printJson(io, result);
	else io.stdout(result.markdown.endsWith("\n") ? result.markdown : `${result.markdown}\n`);
	return 0;
}

// ------------------------------------------------------------------ recent work

/** `helm captain recent`: the captain's rolling summary of recent work (`work.recent`). */
export async function captainRecentCommand(
	io: CliIO,
	ref: string,
	opts: { json: boolean; context: boolean; update: boolean },
): Promise<number> {
	const { result, name, started } = await withClient(
		io,
		async (client) => {
			const { captain } = await findCaptain(client, ref);
			const started = opts.update ? await client.request("work.summarize", { captainId: captain.id }) : undefined;
			const result = await client.request("work.recent", { captainId: captain.id, context: opts.context });
			return { result, name: captain.name, started };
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

// ------------------------------------------------------------------ captain links

/** `helm captain links`: list, set (`add`, replacing the same label) or remove a captain's deployment links. */
export async function captainLinksCommand(
	io: CliIO,
	ref: string,
	opts: { json: boolean; set?: DeploymentInput; remove?: string },
): Promise<number> {
	const { name, deployments, note } = await withClient(io, async (client) => {
		const { captain } = await findCaptain(client, ref);
		if (opts.set || opts.remove !== undefined) {
			const result = await client.request("digest.deployment", {
				captainId: captain.id,
				...(opts.set ? { set: opts.set } : { remove: opts.remove ?? "" }),
			});
			const note = opts.set
				? `Set ${result.deployment ? formatDeployment(result.deployment) : opts.set.url}`
				: result.removed
					? `Removed ${opts.remove}`
					: `No link of ${captain.name} is labeled or at ${opts.remove}`;
			return { name: captain.name, deployments: result.digest.deployments ?? [], note };
		}
		const got = await client.request("digest.get", { captainId: captain.id });
		const entry = got.captains.find((c) => c.captainId === captain.id);
		return { name: captain.name, deployments: entry?.digest.deployments ?? [], note: undefined };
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
	const open = result.captains.flatMap((c) => c.digest.needsYou.map((item) => ({ captain: c, item })));
	if (opts.json) {
		printJson(io, { items: open.map(({ captain, item }) => ({ captainId: captain.captainId, ...item })) });
		return 0;
	}
	if (open.length === 0) {
		io.stdout("Nothing needs you.\n");
		return 0;
	}
	const lines: string[] = [];
	for (const { captain, item } of open) {
		const age = since(item.askedAt);
		const state = item.answer ? "answered, waiting for the captain" : "open";
		lines.push(`⚑ ${item.id}  ${captain.name}${age ? ` · ${age} ago` : ""} · ${state}`);
		lines.push(`  ${item.text}`);
		for (const o of item.options ?? []) lines.push(`    - ${o.label}${o.description ? `: ${o.description}` : ""}`);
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
	const result = await withClient(io, (client) => {
		const params: { itemId: string; option?: string; text?: string } = { itemId };
		if (opts.option) params.option = opts.option;
		if (text.trim()) params.text = text;
		return client.request("needsYou.answer", params);
	});
	if (opts.json) printJson(io, result);
	else {
		const name = result.captainId;
		io.stdout(`Answered ${itemId} for ${name} (${result.send.delivery}).\n`);
	}
	return 0;
}

// ------------------------------------------------------------------ captains

export async function captainsCommand(io: CliIO, opts: { json: boolean; all: boolean }): Promise<number> {
	const result = await withClient(io, (c) => c.request("captain.list", { includeArchived: opts.all }), {
		ensure: false,
	});
	const defaultMaxCrew = loadConfig(cliPaths(io).config).config.limits.maxCrewPerCaptain;
	if (opts.json) {
		printJson(io, result);
		return 0;
	}
	if (result.captains.length === 0) {
		io.stdout("No captains. Create one from Dispatch (run `helm`).\n");
		return 0;
	}
	const lines = result.captains.map(({ captain, digest, crew }) => {
		const alias = captain.alias ? ` @${captain.alias}` : "";
		const archived = captain.state === "archived" ? " [archived]" : "";
		return [
			`${captain.name} (${captain.id}${alias})${archived}`,
			`  purpose:  ${oneLine(captain.purpose, 100)}`,
			`  headline: ${digest.headline || "(none)"}`,
			`  threads:  ${plural(crew.total, "crew thread")}, ${crew.running} running, ${crew.needsInput} need input`,
			...describeCaptainSettings(captain, defaultMaxCrew).map((l) => `  ${l}`),
		].join("\n");
	});
	io.stdout(`${lines.join("\n\n")}\n`);
	return 0;
}

// ------------------------------------------------------------------ captain rename

/** `helm captain rename <captain> <new name…> [--alias a | --alias ""]`. */
export async function captainRenameCommand(
	io: CliIO,
	ref: string,
	name: string,
	opts: { json: boolean; alias?: string | undefined },
): Promise<number> {
	const result = await withClient(io, async (client) => {
		const info = await findCaptain(client, ref);
		return client.request("captain.rename", {
			captainId: info.captain.id,
			name,
			...(opts.alias !== undefined ? { alias: opts.alias.replace(/^@/u, "") || null } : {}),
		});
	});
	if (opts.json) {
		printJson(io, result);
		return 0;
	}
	const c = result.captain;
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

// ------------------------------------------------------------------ captain set

export async function captainSetCommand(
	io: CliIO,
	ref: string,
	opts: { json: boolean; input: CaptainSettingsInput },
): Promise<number> {
	let change: ReturnType<typeof captainSettingsPatch>;
	if (opts.input.profile !== undefined) {
		// A name works too: resolve it to the id first.
		const ref = opts.input.profile;
		const { profiles } = await withClient(io, (c) => c.request("profile.list", {}));
		const found = findProfile(profiles, ref);
		if (!found) throw new CliError(`no profile "${ref}" (profiles: ${profiles.map((c) => c.id).join(", ")})`);
		opts.input.profile = found.id;
	}
	try {
		change = captainSettingsPatch(opts.input);
	} catch (error) {
		throw new CliError((error as Error).message);
	}
	// Check the models against Pi's catalog first: a typo would only show as a failed run later.
	const known = change.models.length > 0 ? await listPiModels(io) : undefined;
	if (known) {
		const unknown = change.models.filter((m) => !known.has(m));
		if (unknown.length)
			throw new CliError(`${unknown.join(", ")}: not in \`pi --list-models\` (unknown model or no credentials)`);
	} else if (change.models.length > 0)
		io.stderr("helm: could not run `pi --list-models`; the models were not checked\n");
	const result = await withClient(io, async (client) => {
		const info = await findCaptain(client, ref);
		return client.request("captain.update", { captainId: info.captain.id, patch: change.patch });
	});
	if (opts.json) {
		printJson(io, result);
		return 0;
	}
	const defaultMaxCrew = loadConfig(cliPaths(io).config).config.limits.maxCrewPerCaptain;
	io.stdout(
		`${[
			`${result.captain.name} (${result.captain.id})`,
			...describeCaptainSettings(result.captain, defaultMaxCrew).map((l) => `  ${l}`),
			"Its own model and thinking apply from its next run; crew models apply to crew threads started from now on.",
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
			const captainId = ref ? (await findCaptain(client, ref)).captain.id : undefined;
			return client.request("thread.list", {
				...(captainId ? { captainId } : {}),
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

// ------------------------------------------------------------------ tasks

/** `helm tasks [captain]`: tasks grouped by phase (`--all`: with done and cancelled). */
export async function tasksCommand(
	io: CliIO,
	ref: string | undefined,
	opts: { json: boolean; all: boolean },
): Promise<number> {
	const { result, names } = await withClient(
		io,
		async (client) => {
			const captainId = ref ? (await findCaptain(client, ref)).captain.id : undefined;
			const result = await client.request("task.list", {
				...(captainId ? { captainId } : {}),
				includeDone: opts.all,
			});
			const { captains } = await client.request("captain.list", {});
			return { result, names: new Map(captains.map((c) => [c.captain.id, c.captain.name])) };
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
	const byCaptain = new Map<string, TaskInfo[]>();
	for (const info of result.tasks) {
		const list = byCaptain.get(info.task.captainId) ?? [];
		list.push(info);
		byCaptain.set(info.task.captainId, list);
	}
	const blocks = [...byCaptain].map(([id, infos]) => {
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
 * `helm send`: send to the captain the reference names, or, when it names none (archived ones
 * included), create a captain by that name with the message as its first (`auto-captain.ts`).
 */
export async function sendCommand(io: CliIO, ref: string, text: string, opts: SendOptions): Promise<number> {
	const mode = (opts.mode ?? "queue") as DeliveryMode;
	if (!DELIVERY_MODES.includes(mode)) throw new CliError(`--mode must be one of ${DELIVERY_MODES.join(", ")}`);
	if (!text.trim()) throw new CliError("the message is empty");
	return withClient(io, async (client) => {
		const { captains } = await client.request("captain.list", { includeArchived: true });
		const target = matchCaptainInfos(captains, ref).length > 0 ? resolveCaptain(captains, ref) : undefined;
		let create: CaptainCreateParams | undefined;
		if (!target) {
			try {
				create = autoCaptainParams(ref, { text, messageId: randomUUID() });
			} catch (error) {
				throw new CliError((error as Error).message);
			}
		}
		// Subscribe before sending so the reply cannot slip past. A new captain's id is not known
		// yet: match its reply by the message id alone.
		let resolveReply: ((event: CaptainReplyEvent) => void) | undefined;
		const replies: CaptainReplyEvent[] = [];
		const sub = opts.wait
			? await client.subscribe(
					{ types: ["captain.reply"], ...(target ? { captainId: target.captain.id } : {}) },
					(event) => {
						if (event.type !== "captain.reply") return;
						replies.push(event);
						resolveReply?.(event);
					},
				)
			: undefined;
		try {
			let sent: CaptainSendResult;
			let name: string;
			if (target) {
				name = target.captain.name;
				sent = await client.request("captain.send", { captainId: target.captain.id, text, mode, fromUser: true });
			} else {
				const created = await client.request("captain.create", create!);
				name = created.captain.name;
				sent = {
					captainId: created.captain.id,
					threadId: created.thread.id,
					messageId: created.messageId ?? create!.messageId!,
					delivery: created.delivery ?? "waiting",
				};
				if (!opts.json)
					io.stderr(
						`helm: no captain matched "${ref}", so helm created ${name} (${created.captain.id}). Set its purpose from Dispatch.${created.captain.profile ? ` It uses the ${created.captain.profile} profile (${created.captain.profileChoice?.reason ?? "default"}); change it with helm captain set ${created.captain.id} --profile <id>.` : ""}\n`,
					);
				if (!created.delivery)
					io.stderr(`helm: the first message to ${name} was not delivered yet (\`helm daemon logs\` says why)\n`);
			}
			if (!opts.wait) {
				if (opts.json) printJson(io, target ? sent : { ...sent, created: true });
				else io.stdout(`→ ${name} (${sent.delivery}) message ${sent.messageId}\n`);
				return 0;
			}
			const answers = (e: CaptainReplyEvent): boolean =>
				e.captainId === sent.captainId &&
				(e.inReplyTo === sent.messageId || (e.inReplyToAll ?? []).includes(sent.messageId));
			const reply = await new Promise<CaptainReplyEvent | undefined>((resolve) => {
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
 * `helm worktrees [captain] [--remove] [--all]`: the git worktrees of crew threads, and with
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
			const captainId = ref ? (await findCaptain(client, ref)).captain.id : undefined;
			const { worktrees } = await client.request("worktree.list", {
				...(captainId ? { captainId } : {}),
				includeRemoved: opts.all,
			});
			if (!opts.remove) {
				if (opts.json) printJson(io, { worktrees });
				else if (worktrees.length === 0) io.stdout("No crew worktrees.\n");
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

/** `helm dispatch status|stop`: the Dispatch that helmd hosts for the Helm app (WP10). */
export async function dispatchCommand(io: CliIO, action: string | undefined, opts: { json: boolean }): Promise<number> {
	if (action !== "status" && action !== "stop") throw new CliError("usage: helm dispatch status|stop");
	return withClient(
		io,
		async (client) => {
			if (action === "stop") {
				const { stopped } = await client.request("dispatch.stop", {});
				if (opts.json) printJson(io, { stopped });
				else io.stdout(stopped ? "stopped the hosted Dispatch\n" : "the hosted Dispatch was not running\n");
				return 0;
			}
			const { state } = await client.request("dispatch.state", {});
			if (opts.json) {
				printJson(io, state);
				return 0;
			}
			const lines = [`hosted Dispatch  ${state.status}${state.busy ? " (in a turn)" : ""}`];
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
 * Before the terminal Dispatch opens the Dispatch session: two Pi processes must not write it. A
 * hosted Dispatch nobody watches is stopped; one the Helm app has open refuses the terminal.
 */
export async function claimDispatchFromHost(client: HelmClient): Promise<void> {
	let state: Awaited<ReturnType<typeof client.request<"dispatch.state">>>["state"];
	try {
		({ state } = await client.request("dispatch.state", {}));
	} catch {
		return; // an older helmd without the Dispatch host
	}
	if (state.status !== "ready" && state.status !== "starting") return;
	if (state.subscribers > 0 || state.busy || state.dialogs.length > 0) {
		throw new CliError(
			"the Helm app has Dispatch open. Close the app (or run `helm dispatch stop`) first, so two Pi processes do not write the same session.",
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
