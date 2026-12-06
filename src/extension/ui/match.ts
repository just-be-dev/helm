/**
 * Resolve what the user typed after /digest or /thread to an agent or a thread. Same rules as
 * the router's explicit address (DESIGN.md "The router"): alias, slug, start of the name, or a
 * whole word of it; case-insensitive. Pure.
 */

import type { AgentDigest, Thread } from "../../protocol/model.ts";

function norm(text: string): string {
	return text.trim().replace(/^@/, "").toLowerCase();
}

/** Agents matching `query`, best first. An exact alias or slug wins outright. */
export function matchAgents(agents: AgentDigest[], query: string): AgentDigest[] {
	const q = norm(query);
	if (!q) return [];
	const exact = agents.filter((c) => c.agentId.toLowerCase() === q || c.alias?.toLowerCase() === q);
	if (exact.length > 0) return exact;
	const fullName = agents.filter((c) => c.name.toLowerCase() === q);
	if (fullName.length > 0) return fullName;
	return agents.filter((c) => {
		const name = c.name.toLowerCase();
		return name.startsWith(q) || name.split(/[^a-z0-9]+/).includes(q) || c.agentId.startsWith(q);
	});
}

/** A thread by id; else the agent thread of a matching agent; else id prefix matches. */
export function matchThreads(threads: Thread[], agents: AgentDigest[], query: string): Thread[] {
	const q = norm(query);
	if (!q) return [];
	const exact = threads.filter((t) => t.id.toLowerCase() === q);
	if (exact.length > 0) return exact;
	const viaAgent = matchAgents(agents, q)
		.map((c) => threads.find((t) => t.agentId === c.agentId && t.role === "agent"))
		.filter((t): t is Thread => t !== undefined);
	if (viaAgent.length > 0) return viaAgent;
	return threads.filter((t) => t.id.toLowerCase().startsWith(q) || t.name.toLowerCase().startsWith(q));
}

/** Autocomplete items for the first argument. */
export function agentCompletions(
	agents: AgentDigest[],
	prefix: string,
): Array<{ value: string; label: string; description?: string }> {
	const p = norm(prefix);
	return agents
		.filter((c) => !p || c.agentId.startsWith(p) || c.alias?.startsWith(p) || c.name.toLowerCase().startsWith(p))
		.map((c) => ({ value: c.alias ?? c.agentId, label: c.alias ?? c.agentId, description: c.name }));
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
