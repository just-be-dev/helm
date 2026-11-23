/**
 * Fixture captains, digests and threads for the ui tests and the manual TUI check.
 */

import type { StatusResult } from "../../src/protocol/methods.ts";
import type { CaptainDigest, Digest, Thread, ThreadState } from "../../src/protocol/model.ts";

const T0 = "2025-01-01T12:00:00.000Z";

export function digest(
	headline: string,
	needsYou: string[] = [],
	inProgress: string[] = [],
	done: string[] = [],
): Digest {
	const items = (list: string[], p: string) => list.map((text, i) => ({ id: `${p}${i}`, text }));
	return {
		headline,
		needsYou: items(needsYou, "n"),
		inProgress: items(inProgress, "p"),
		done: items(done, "d"),
		updatedAt: T0,
	};
}

export function captain(
	id: string,
	name: string,
	d: Digest,
	running = 0,
	needsInput = 0,
	captainThreadState: ThreadState = running > 0 ? "running" : "idle",
	alias?: string,
): CaptainDigest {
	const c: CaptainDigest = { captainId: id, name, state: "active", digest: d, running, needsInput, captainThreadState };
	if (alias) c.alias = alias;
	return c;
}

export function thread(
	id: string,
	captainId: string,
	name: string,
	state: ThreadState,
	extra: Partial<Thread> = {},
): Thread {
	return {
		id,
		captainId,
		role: id.endsWith("-captain") ? "captain" : "crew",
		name,
		cwd: "/tmp",
		model: { provider: "anthropic", id: "claude-opus-5-5" },
		thinking: "medium",
		sessionFile: `/tmp/${id}.jsonl`,
		state,
		usage: { turns: 3, inputTokens: 1000, outputTokens: 500, costUsd: 0.42 },
		createdAt: T0,
		updatedAt: T0,
		...extra,
	};
}

/** The three captains of the DESIGN.md example. */
export function designCaptains(): CaptainDigest[] {
	return [
		captain(
			"board",
			"Board",
			digest("Inspector restyle merged; fixing e2e flake", ["merge #41?"]),
			2,
			0,
			"idle",
			"board",
		),
		captain("warp", "Warp agent", digest("Codemode behind a flag; tests green"), 3),
		captain("gatekeeper", "Gatekeeper", digest("Design doc done")),
	];
}

/** Fifteen captains: a few need you, several running, the rest idle. */
export function manyCaptains(): CaptainDigest[] {
	const names = [
		"Board",
		"Warp agent",
		"Gatekeeper",
		"Billing",
		"Search relevance",
		"Mobile app",
		"Docs site",
		"Infra",
		"Onboarding",
		"Data pipeline",
		"Security review",
		"Perf budget",
		"Design system",
		"Release train",
		"Support bot",
	];
	return names.map((name, i) => {
		const id = name.toLowerCase().replace(/\s+/g, "-");
		const needs =
			i === 0
				? ["merge #41?", "approve the e2e retry policy"]
				: i === 4
					? ["pick ranking model A or B"]
					: i === 9
						? ["grant S3 write access"]
						: [];
		const running = [0, 1, 3, 5, 7, 9, 12].includes(i) ? (i % 3) + 1 : 0;
		const state: ThreadState = i === 11 ? "error" : running > 0 ? "running" : "idle";
		return captain(
			id,
			name,
			digest(`${name}: headline number ${i + 1} with some detail about the work`, needs),
			running,
			i === 5 ? 1 : 0,
			state,
		);
	});
}

export function status(captains: CaptainDigest[], headSeq = 10, waiting = 0): StatusResult {
	const running = captains.reduce((n, c) => n + c.running, 0);
	const needsInput = captains.reduce((n, c) => n + c.needsInput, 0);
	return {
		daemon: { pid: 1, version: "test", startedAt: T0, home: "/tmp/h", socket: "/tmp/h/s", uptimeSeconds: 5 },
		headSeq,
		counts: { captains: captains.length, threads: running, running, needsInput, waiting, processes: running },
		usage: { turns: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 },
		captains,
	};
}
