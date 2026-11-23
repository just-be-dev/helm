/**
 * Script-facing subcommands that talk to helmd: status, digest, captains, threads, send.
 * Each prints plain text, or the helmd result as JSON with `--json`.
 */

import type { HelmClient } from "../client/index.ts";
import { formatModelRef } from "../protocol/config.ts";
import type { CaptainReplyEvent } from "../protocol/events.ts";
import type { CaptainInfo } from "../protocol/methods.ts";
import { DELIVERY_MODES, type DeliveryMode, THREAD_STATES, type Thread, type ThreadState } from "../protocol/model.ts";
import { CliError, type CliIO, connectCli, printJson } from "./io.ts";

/** What `send --wait` prints when the captain ended its turn without any text. */
export const NO_REPLY_TEXT = "(the captain ended its turn without a reply; `helm digest` shows its state)";

async function withClient<T>(io: CliIO, fn: (client: HelmClient) => Promise<T>): Promise<T> {
	const client = await connectCli(io);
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

function pad(text: string, width: number): string {
	return text.length >= width ? text : text + " ".repeat(width - text.length);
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
 * Resolve a captain reference: id, alias, or name (case-insensitive), then the start of the
 * name, then a whole word of it. More than one match is an error listing them.
 */
export function resolveCaptain(captains: CaptainInfo[], ref: string): CaptainInfo {
	const lower = ref.toLowerCase().replace(/^@/, "");
	const tiers: Array<(c: CaptainInfo) => boolean> = [
		(c) => c.captain.id === lower || c.captain.alias?.toLowerCase() === lower || c.captain.name.toLowerCase() === lower,
		(c) => c.captain.name.toLowerCase().startsWith(lower),
		(c) =>
			c.captain.name
				.toLowerCase()
				.split(/[^a-z0-9]+/)
				.includes(lower),
	];
	for (const tier of tiers) {
		const matches = captains.filter(tier);
		if (matches.length === 1 && matches[0]) return matches[0];
		if (matches.length > 1) {
			throw new CliError(
				`"${ref}" matches several captains: ${matches.map((c) => `${c.captain.name} (${c.captain.id})`).join(", ")}`,
			);
		}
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
	const status = await withClient(io, (c) => c.request("status", { includeArchived: opts.all }));
	if (opts.json) {
		printJson(io, status);
		return 0;
	}
	const d = status.daemon;
	const n = status.counts;
	const u = status.usage;
	const lines = [
		`helmd ${d.version} · pid ${d.pid} · up ${formatUptime(d.uptimeSeconds)} · ${d.home}`,
		`${n.captains} captain${n.captains === 1 ? "" : "s"} · ${n.threads} threads · ${n.running} running · ${n.needsInput} need input · ${n.waiting} waiting · ${n.processes} processes`,
		`usage: ${u.turns} turns · ${formatTokens(u.inputTokens)} in / ${formatTokens(u.outputTokens)} out · $${u.costUsd.toFixed(2)}`,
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

// ------------------------------------------------------------------ digest

export async function digestCommand(io: CliIO, ref: string | undefined, opts: { json: boolean }): Promise<number> {
	const result = await withClient(io, async (client) => {
		const captainId = ref ? (await findCaptain(client, ref)).captain.id : undefined;
		return client.request("digest.get", captainId ? { captainId } : {});
	});
	if (opts.json) printJson(io, result);
	else io.stdout(result.markdown.endsWith("\n") ? result.markdown : `${result.markdown}\n`);
	return 0;
}

// ------------------------------------------------------------------ captains

export async function captainsCommand(io: CliIO, opts: { json: boolean; all: boolean }): Promise<number> {
	const result = await withClient(io, (c) => c.request("captain.list", { includeArchived: opts.all }));
	if (opts.json) {
		printJson(io, result);
		return 0;
	}
	if (result.captains.length === 0) {
		io.stdout("No captains. Create one from the bridge (run `helm`).\n");
		return 0;
	}
	const lines = result.captains.map(({ captain, digest, crew }) => {
		const alias = captain.alias ? ` @${captain.alias}` : "";
		const archived = captain.state === "archived" ? " [archived]" : "";
		return [
			`${captain.name} (${captain.id}${alias})${archived}`,
			`  purpose:  ${oneLine(captain.purpose, 100)}`,
			`  headline: ${digest.headline || "(none)"}`,
			`  crew:     ${crew.total} threads, ${crew.running} running, ${crew.needsInput} need input · model ${formatModelRef(captain.model)}`,
		].join("\n");
	});
	io.stdout(`${lines.join("\n\n")}\n`);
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
	const result = await withClient(io, async (client) => {
		const captainId = ref ? (await findCaptain(client, ref)).captain.id : undefined;
		return client.request("thread.list", {
			...(captainId ? { captainId } : {}),
			...(states ? { states } : {}),
			includeArchived: opts.all,
		});
	});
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

// ------------------------------------------------------------------ send

export interface SendOptions {
	json: boolean;
	mode?: string | undefined;
	wait: boolean;
	timeoutSeconds: number;
}

export async function sendCommand(io: CliIO, ref: string, text: string, opts: SendOptions): Promise<number> {
	const mode = (opts.mode ?? "queue") as DeliveryMode;
	if (!DELIVERY_MODES.includes(mode)) throw new CliError(`--mode must be one of ${DELIVERY_MODES.join(", ")}`);
	if (!text.trim()) throw new CliError("the message is empty");
	return withClient(io, async (client) => {
		const info = await findCaptain(client, ref);
		// Subscribe before sending so the reply cannot slip past.
		let resolveReply: ((event: CaptainReplyEvent) => void) | undefined;
		const replies: CaptainReplyEvent[] = [];
		const sub = opts.wait
			? await client.subscribe({ types: ["captain.reply"], captainId: info.captain.id }, (event) => {
					if (event.type !== "captain.reply") return;
					replies.push(event);
					resolveReply?.(event);
				})
			: undefined;
		try {
			const sent = await client.request("captain.send", {
				captainId: info.captain.id,
				text,
				mode,
				fromUser: true,
			});
			if (!opts.wait) {
				if (opts.json) printJson(io, sent);
				else io.stdout(`→ ${info.captain.name} (${sent.delivery}) message ${sent.messageId}\n`);
				return 0;
			}
			const answers = (e: CaptainReplyEvent): boolean =>
				e.inReplyTo === sent.messageId || (e.inReplyToAll ?? []).includes(sent.messageId);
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
				throw new CliError(
					`no reply from ${info.captain.name} within ${opts.timeoutSeconds}s (message ${sent.messageId})`,
					2,
				);
			if (opts.json) printJson(io, { send: sent, reply });
			else io.stdout(`${reply.text.trim() ? reply.text.trimEnd() : NO_REPLY_TEXT}\n`);
			return 0;
		} finally {
			await sub?.close();
		}
	});
}
