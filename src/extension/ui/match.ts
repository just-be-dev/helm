/**
 * Resolve what the user typed after /digest or /thread to a captain or a thread. Same rules as
 * the router's explicit address (DESIGN.md "The router"): alias, slug, start of the name, or a
 * whole word of it; case-insensitive. Pure.
 */

import type { CaptainDigest, Thread } from "../../protocol/model.ts";

function norm(text: string): string {
	return text.trim().replace(/^@/, "").toLowerCase();
}

/** Captains matching `query`, best first. An exact alias or slug wins outright. */
export function matchCaptains(captains: CaptainDigest[], query: string): CaptainDigest[] {
	const q = norm(query);
	if (!q) return [];
	const exact = captains.filter((c) => c.captainId.toLowerCase() === q || c.alias?.toLowerCase() === q);
	if (exact.length > 0) return exact;
	const fullName = captains.filter((c) => c.name.toLowerCase() === q);
	if (fullName.length > 0) return fullName;
	return captains.filter((c) => {
		const name = c.name.toLowerCase();
		return name.startsWith(q) || name.split(/[^a-z0-9]+/).includes(q) || c.captainId.startsWith(q);
	});
}

/** A thread by id; else the captain thread of a matching captain; else id prefix matches. */
export function matchThreads(threads: Thread[], captains: CaptainDigest[], query: string): Thread[] {
	const q = norm(query);
	if (!q) return [];
	const exact = threads.filter((t) => t.id.toLowerCase() === q);
	if (exact.length > 0) return exact;
	const viaCaptain = matchCaptains(captains, q)
		.map((c) => threads.find((t) => t.captainId === c.captainId && t.role === "captain"))
		.filter((t): t is Thread => t !== undefined);
	if (viaCaptain.length > 0) return viaCaptain;
	return threads.filter((t) => t.id.toLowerCase().startsWith(q) || t.name.toLowerCase().startsWith(q));
}

/** Autocomplete items for the first argument. */
export function captainCompletions(
	captains: CaptainDigest[],
	prefix: string,
): Array<{ value: string; label: string; description?: string }> {
	const p = norm(prefix);
	return captains
		.filter((c) => !p || c.captainId.startsWith(p) || c.alias?.startsWith(p) || c.name.toLowerCase().startsWith(p))
		.map((c) => ({ value: c.alias ?? c.captainId, label: c.alias ?? c.captainId, description: c.name }));
}

export function threadCompletions(
	threads: Thread[],
	prefix: string,
): Array<{ value: string; label: string; description?: string }> {
	const p = norm(prefix);
	return threads
		.filter((t) => !p || t.id.toLowerCase().startsWith(p))
		.slice(0, 50)
		.map((t) => ({ value: t.id, label: t.id, description: `${t.name} · ${t.state}` }));
}
