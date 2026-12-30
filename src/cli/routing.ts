/**
 * `helm routing report`: how helmd's one-call router (`routing.suggest`) compares with what
 * routing actually did, from `routing.jsonl` (docs/proposals/dispatch-routing.md, phase 1). A
 * read command: it reads the file and never starts helmd.
 *
 * For each message the router was asked about, "actual" is where the message ended up: the
 * last decision with an agent (an escalation's `helm_route`, a `/reroute` correction), or
 * `helm` when the Orchestrator model answered it itself. A correction always wins: it is the user
 * saying where the message belonged.
 *
 * The "hybrid" section replays `router.mode` "hybrid" on the same calls: a message goes straight to
 * the agent the model named (no sticky guess), anything else (`unclear`, `helm`, an error) to the
 * Orchestrator agent; it is set against how the message was routed then (classifier or address, or
 * the Orchestrator model).
 */

import { formatLocalTime } from "../protocol/time.ts";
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
	forDispatch?: boolean;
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
	/** The model itself named the right agent. */
	modelAgree: number;
	/** The model said `unclear`. */
	unclear: number;
	/** Unclear, and the sticky fallback chose the right agent. */
	guessedRight: number;
	/** Named an agent, and it was the wrong one. */
	wrong: number;
	/** Unclear with nobody to fall back on: the user would have been asked. */
	asked: number;
	errors: number;
	latencyMs: { p50: number; p90: number; max: number };
	costUsd: number;
	/** The newest disagreements, newest first. */
	misses: { time: string; text: string; router: string; actual: string; guessed?: boolean }[];
	/** What `router.mode` "hybrid" does (or would have done) with the compared messages. */
	hybrid: {
		/** Sent straight to the agent the model named. */
		direct: number;
		/** Of them, to the agent the message belonged to / to another one. */
		directRight: number;
		directWrong: number;
		/** Sent to the Orchestrator agent (`unclear`, `helm`, a failed call). */
		escalated: number;
		/** Of them, messages that ended at an agent (Orchestrator forwarded them). */
		escalatedToAgent: number;
		/** How the same messages were routed when they came: by the Orchestrator model / by a rule or the classifier or the router. */
		wasEscalated: number;
		wasDirect: number;
		/** The wrong direct routes, newest first. */
		wrong: { time: string; text: string; router: string; actual: string }[];
	};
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
	if (r.forDispatch === true) s.forDispatch = true;
	if (typeof r.costUsd === "number") s.costUsd = r.costUsd;
	if (typeof r.error === "string") s.error = r.error;
	return s;
}

/** The report over `routing.jsonl` records (any order of lines; torn lines skipped). */
export function routingReport(text: string, since: number): RoutingReport {
	const suggestions: Suggestion[] = [];
	const actual = new Map<string, string>();
	const corrected = new Set<string>();
	/** The step of the first decision for a message: how it was routed when it came. */
	const firstStep = new Map<string, string>();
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
			if (!firstStep.has(id) && typeof r.step === "string") firstStep.set(id, r.step);
			// A split message's parts go to several agents: the router does not split, skip them.
			if (typeof r.part === "number") actual.set(id, "split");
			else if (typeof r.target === "string") actual.set(id, r.target);
			else if (r.step === "escalation" && !actual.has(id)) actual.set(id, "helm");
		} else if (r.kind === "correction" && typeof r.toAgentId === "string") {
			actual.set(id, r.toAgentId);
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
		hybrid: {
			direct: 0,
			directRight: 0,
			directWrong: 0,
			escalated: 0,
			escalatedToAgent: 0,
			wasEscalated: 0,
			wasDirect: 0,
			wrong: [],
		},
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
		const hybrid = report.hybrid;
		if (firstStep.get(s.messageId) === "escalation") hybrid.wasEscalated++;
		else hybrid.wasDirect++;
		// `helm` is the Orchestrator agent only with `forDispatch`; otherwise it is an agent of that id
		// (records written before the flag existed: the router then had no `dispatch` answer).
		if (!s.error && model !== "unclear" && s.forDispatch !== true) {
			hybrid.direct++;
			if (model === truth) hybrid.directRight++;
			else {
				hybrid.directWrong++;
				hybrid.wrong.push({ time: s.time, text: s.text, router: model, actual: truth });
			}
		} else {
			hybrid.escalated++;
			if (truth !== "helm") hybrid.escalatedToAgent++;
		}
		if (s.target !== truth && s.target !== "unclear") {
			const miss: RoutingReport["misses"][number] = { time: s.time, text: s.text, router: s.target, actual: truth };
			if (s.guessed) miss.guessed = true;
			report.misses.push(miss);
		}
	}
	report.misses.sort((a, b) => b.time.localeCompare(a.time));
	report.misses = report.misses.slice(0, 10);
	report.hybrid.wrong.sort((a, b) => b.time.localeCompare(a.time));
	report.hybrid.wrong = report.hybrid.wrong.slice(0, 10);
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
	const lines = [`Router since ${formatLocalTime(r.since)}: ${r.suggestions} calls`];
	if (r.suggestions === 0) {
		lines.push(
			'No router calls yet. "router": { "mode": "hybrid" } (the default) or "shadow" in Helm\'s config.json asks it.',
		);
		return `${lines.join("\n")}\n`;
	}
	lines.push(
		`  compared with routing  ${r.compared}`,
		`  agrees                 ${r.agree} (${pct(r.agree, r.compared)})`,
		`  model alone right      ${r.modelAgree} (${pct(r.modelAgree, r.compared)})`,
		`  unclear                ${r.unclear}: sticky fallback right ${r.guessedRight}, would ask ${r.asked}`,
		`  wrong agent          ${r.wrong}`,
		`  errors                 ${r.errors}`,
		`  latency                p50 ${(r.latencyMs.p50 / 1000).toFixed(1)} s, p90 ${(r.latencyMs.p90 / 1000).toFixed(1)} s, max ${(r.latencyMs.max / 1000).toFixed(1)} s`,
		`  cost                   $${r.costUsd.toFixed(3)}${r.compared ? ` ($${(r.costUsd / Math.max(1, r.suggestions)).toFixed(4)} per call)` : ""}`,
	);
	const h = r.hybrid;
	if (r.compared > 0)
		lines.push(
			"",
			"Hybrid (router first, the rest to the Orchestrator agent), on the same messages:",
			`  direct to an agent     ${h.direct} (${pct(h.direct, r.compared)}): right ${h.directRight}, wrong ${h.directWrong}`,
			`  to the Orchestrator agent  ${h.escalated} (${pct(h.escalated, r.compared)}), ${h.escalatedToAgent} of them then went to an agent`,
			`  as routed then         Orchestrator model ${h.wasEscalated} (${pct(h.wasEscalated, r.compared)}), rules, classifier or router ${h.wasDirect}`,
		);
	if (h.wrong.length > 0) {
		lines.push("", "Hybrid's wrong direct routes (newest first):");
		for (const m of h.wrong)
			lines.push(`  ${formatLocalTime(m.time)}  router ${m.router}, actual ${m.actual}: ${oneLine(m.text, 70)}`);
	}
	if (r.misses.length > 0) {
		lines.push("", "Disagreements (newest first):");
		for (const m of r.misses)
			lines.push(
				`  ${formatLocalTime(m.time)}  router ${m.router}${m.guessed ? " (guessed)" : ""}, actual ${m.actual}: ${oneLine(m.text, 70)}`,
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
