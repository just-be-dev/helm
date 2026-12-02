/**
 * `helm routing report`: how helmd's one-call router (`routing.suggest`) compares with what
 * routing actually did, from `routing.jsonl` (docs/proposals/dispatch-routing.md, phase 1). A
 * read command: it reads the file and never starts helmd.
 *
 * For each message the router was asked about, "actual" is where the message ended up: the
 * last decision with a captain (an escalation's `helm_route`, a `/reroute` correction), or
 * `helm` when the Dispatch model answered it itself. A correction always wins: it is the user
 * saying where the message belonged.
 */

import { readText } from "../store/fs.ts";
import { CliError, type CliIO, cliPaths, printJson } from "./io.ts";

interface Suggestion {
	time: string;
	messageId: string;
	text: string;
	mode: string;
	target: string;
	modelTarget?: string;
	guessed?: boolean;
	latencyMs: number;
	costUsd?: number;
	error?: string;
}

export interface RoutingReport {
	since: string;
	/** Router calls in the range. */
	suggestions: number;
	/** Of them, messages routing also decided (one with a known outcome). */
	compared: number;
	/** The router's final target (after the sticky fallback) matched. */
	agree: number;
	/** The model itself named the right captain. */
	modelAgree: number;
	/** The model said `unclear`. */
	unclear: number;
	/** Unclear, and the sticky fallback chose the right captain. */
	guessedRight: number;
	/** Named a captain, and it was the wrong one. */
	wrong: number;
	/** Unclear with nobody to fall back on: the user would have been asked. */
	asked: number;
	errors: number;
	latencyMs: { p50: number; p90: number; max: number };
	costUsd: number;
	/** The newest disagreements, newest first. */
	misses: { time: string; text: string; router: string; actual: string; guessed?: boolean }[];
}

const RANGES: Record<string, number> = { today: 0, "7d": 7, "30d": 30, all: -1 };

function sinceOf(range: string, now: number): number {
	const days = RANGES[range];
	if (days === undefined) throw new CliError(`--range must be one of ${Object.keys(RANGES).join(", ")}`);
	if (days < 0) return 0;
	if (days === 0) {
		const d = new Date(now);
		d.setHours(0, 0, 0, 0);
		return d.getTime();
	}
	return now - days * 86_400_000;
}

function percentile(sorted: number[], p: number): number {
	if (sorted.length === 0) return 0;
	return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]!;
}

/** A suggestion line's fields, checked one by one (an old or hand-edited line may lack some). */
function toSuggestion(r: Record<string, unknown>, messageId: string): Suggestion {
	const str = (v: unknown): string => (typeof v === "string" ? v : "");
	const s: Suggestion = {
		time: str(r.time),
		messageId,
		text: str(r.text),
		mode: str(r.mode),
		target: str(r.target) || "unclear",
		latencyMs: typeof r.latencyMs === "number" ? r.latencyMs : 0,
	};
	if (typeof r.modelTarget === "string") s.modelTarget = r.modelTarget;
	if (r.guessed === true) s.guessed = true;
	if (typeof r.costUsd === "number") s.costUsd = r.costUsd;
	if (typeof r.error === "string") s.error = r.error;
	return s;
}

/** The report over `routing.jsonl` records (any order of lines; torn lines skipped). */
export function routingReport(text: string, since: number): RoutingReport {
	const suggestions: Suggestion[] = [];
	const actual = new Map<string, string>();
	const corrected = new Set<string>();
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		let r: Record<string, unknown>;
		try {
			r = JSON.parse(line) as Record<string, unknown>;
		} catch {
			continue;
		}
		const id = typeof r.messageId === "string" ? r.messageId : undefined;
		if (!id) continue;
		if (r.kind === "suggestion") {
			const t = Date.parse(String(r.time));
			if (Number.isFinite(t) && t >= since) suggestions.push(toSuggestion(r, id));
		} else if (r.kind === "decision" && !corrected.has(id)) {
			// A split message's parts go to several captains: the router does not split, skip them.
			if (typeof r.part === "number") actual.set(id, "split");
			else if (typeof r.target === "string") actual.set(id, r.target);
			else if (r.step === "escalation" && !actual.has(id)) actual.set(id, "helm");
		} else if (r.kind === "correction" && typeof r.toCaptainId === "string") {
			actual.set(id, r.toCaptainId);
			corrected.add(id);
		}
	}
	const report: RoutingReport = {
		since: new Date(since).toISOString(),
		suggestions: suggestions.length,
		compared: 0,
		agree: 0,
		modelAgree: 0,
		unclear: 0,
		guessedRight: 0,
		wrong: 0,
		asked: 0,
		errors: 0,
		latencyMs: { p50: 0, p90: 0, max: 0 },
		costUsd: 0,
		misses: [],
	};
	const latencies: number[] = [];
	// One suggestion per message (the newest): shadow and direct can both have asked.
	const byMessage = new Map<string, Suggestion>();
	for (const s of suggestions) {
		byMessage.set(s.messageId, s);
		if (typeof s.latencyMs === "number" && s.latencyMs > 0) latencies.push(s.latencyMs);
		if (typeof s.costUsd === "number") report.costUsd += s.costUsd;
		if (s.error) report.errors++;
	}
	for (const s of byMessage.values()) {
		const truth = actual.get(s.messageId);
		if (!truth || truth === "split") continue;
		report.compared++;
		const model = s.modelTarget ?? "unclear";
		if (s.target === truth) report.agree++;
		if (model === truth) report.modelAgree++;
		if (model === "unclear") {
			report.unclear++;
			if (s.guessed && s.target === truth) report.guessedRight++;
			if (s.target === "unclear") report.asked++;
		} else if (model !== truth) report.wrong++;
		if (s.target !== truth && s.target !== "unclear") {
			const miss: RoutingReport["misses"][number] = { time: s.time, text: s.text, router: s.target, actual: truth };
			if (s.guessed) miss.guessed = true;
			report.misses.push(miss);
		}
	}
	report.misses.sort((a, b) => b.time.localeCompare(a.time));
	report.misses = report.misses.slice(0, 10);
	latencies.sort((a, b) => a - b);
	report.latencyMs = {
		p50: percentile(latencies, 50),
		p90: percentile(latencies, 90),
		max: latencies.at(-1) ?? 0,
	};
	return report;
}

const pct = (n: number, of: number): string => (of === 0 ? "—" : `${Math.round((100 * n) / of)}%`);
const oneLine = (s: string, max: number): string => {
	const flat = s.split(/\s+/).filter(Boolean).join(" ");
	return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
};

export function formatRoutingReport(r: RoutingReport): string {
	const lines = [`Router since ${r.since.slice(0, 16).replace("T", " ")}: ${r.suggestions} calls`];
	if (r.suggestions === 0) {
		lines.push('No router calls yet. Set "router": { "mode": "shadow" } in Helm\'s config.json to start comparing.');
		return `${lines.join("\n")}\n`;
	}
	lines.push(
		`  compared with routing  ${r.compared}`,
		`  agrees                 ${r.agree} (${pct(r.agree, r.compared)})`,
		`  model alone right      ${r.modelAgree} (${pct(r.modelAgree, r.compared)})`,
		`  unclear                ${r.unclear}: sticky fallback right ${r.guessedRight}, would ask ${r.asked}`,
		`  wrong captain          ${r.wrong}`,
		`  errors                 ${r.errors}`,
		`  latency                p50 ${(r.latencyMs.p50 / 1000).toFixed(1)} s, p90 ${(r.latencyMs.p90 / 1000).toFixed(1)} s, max ${(r.latencyMs.max / 1000).toFixed(1)} s`,
		`  cost                   $${r.costUsd.toFixed(3)}${r.compared ? ` ($${(r.costUsd / Math.max(1, r.suggestions)).toFixed(4)} per call)` : ""}`,
	);
	if (r.misses.length > 0) {
		lines.push("", "Disagreements (newest first):");
		for (const m of r.misses)
			lines.push(
				`  ${m.time.slice(5, 16).replace("T", " ")}  router ${m.router}${m.guessed ? " (guessed)" : ""}, actual ${m.actual}: ${oneLine(m.text, 70)}`,
			);
	}
	return `${lines.join("\n")}\n`;
}

export async function routingCommand(
	io: CliIO,
	action: string | undefined,
	opts: { json: boolean; range: string | undefined },
): Promise<number> {
	if (action !== undefined && action !== "report")
		throw new CliError("usage: helm routing report [--range today|7d|30d|all]");
	const since = sinceOf(opts.range ?? "7d", Date.now());
	const report = routingReport(readText(cliPaths(io).routing) ?? "", since);
	if (opts.json) printJson(io, report);
	else io.stdout(formatRoutingReport(report));
	return 0;
}
