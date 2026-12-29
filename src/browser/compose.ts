/**
 * The side panel composer's `@` mentions (DESIGN.md "Browser extension"), worked out in the native
 * host with Orchestrator's own code so the panel completes and addresses exactly as Orchestrator routes:
 * `mentionQuery`/`mentionRows` from the terminal Orchestrator's editor (`src/extension/dispatch/mentions.ts`),
 * and the address the text will have, as the Helm app shows it under its composer
 * (`blood/mention.blood` `address`), from the router's `parseAddress`/`readMentions`.
 *
 * The panel inserts `@handle ` (the agent's alias, else its id). Orchestrator's router splits the
 * `[browser]` block off before it reads addresses, so a leading `@handle` addresses the message to that
 * agent and a mention elsewhere does when it is the only agent mentioned.
 */

import { type MentionAgent, type MentionRow, mentionQuery, mentionRows } from "../extension/dispatch/mentions.ts";
import { matchAgents, parseAddress, readMentions } from "../extension/dispatch/router.ts";
import { autoAgentName } from "../protocol/auto-agent.ts";

/** Where the text goes when sent, as far as its address or mentions say (the hint under the composer). */
export type ComposeAddress =
	/** Reaches this agent. */
	| { kind: "match"; agentId: string; name: string }
	/** Fits several agents: Orchestrator asks which. */
	| { kind: "ambiguous"; agentIds: string[] }
	/** Names no agent: sending creates one by this name. */
	| { kind: "create"; name: string }
	/** Names only archived agents. */
	| { kind: "archived"; ref: string }
	/** Mentions several agents (names): Orchestrator's model decides. */
	| { kind: "several"; names: string[] };

export interface ComposeResult {
	/** The mention being typed at the cursor (`""` right after `@`); absent when there is none. */
	query?: string;
	/** The completion rows for `query`, best first. */
	rows: MentionRow[];
	address?: ComposeAddress;
}

/** A leading `@token` that is still being typed (no whitespace or `, : ; ! ?` after it yet). */
const TYPING_ADDRESS = /^@[^\s,:;!?]*$/u;

/**
 * The address of a message once its token is complete; undefined while there is none or it is being
 * typed. A leading `@name` is the address (and may create an agent); without one, the agents
 * mentioned anywhere: one agent is a match, several leave it to Orchestrator, unknown names are text.
 */
export function composeAddress(text: string, agents: readonly MentionAgent[]): ComposeAddress | undefined {
	const active = agents.filter((c) => !c.archived);
	const trimmed = text.trimStart();
	if (TYPING_ADDRESS.test(trimmed)) return undefined;
	const address = parseAddress(trimmed, active);
	switch (address.kind) {
		case "match":
			return { kind: "match", agentId: address.agent.id, name: address.agent.name };
		case "ambiguous":
			return { kind: "ambiguous", agentIds: address.candidates.map((c) => c.id) };
		case "unknown": {
			const archived = agents.filter((c) => c.archived);
			if (matchAgents(address.ref, archived).length > 0) return { kind: "archived", ref: address.ref };
			const name = autoAgentName(address.ref);
			return name ? { kind: "create", name } : undefined;
		}
		case "none":
			break;
	}
	const mentioned = readMentions(trimmed, active);
	switch (mentioned.kind) {
		case "one":
			return { kind: "match", agentId: mentioned.agent.id, name: mentioned.agent.name };
		case "ambiguous":
			return { kind: "ambiguous", agentIds: mentioned.candidates.map((c) => c.id) };
		case "several":
			return { kind: "several", names: mentioned.candidates.map((c) => c.name) };
		case "none":
			return undefined;
	}
}

/** The completion and address for the composer's text with the cursor at `cursor` (UTF-16 offset). */
export function compose(text: string, cursor: number, agents: readonly MentionAgent[]): ComposeResult {
	const lines = text.slice(0, Math.max(0, Math.min(cursor, text.length))).split("\n");
	const query = mentionQuery(lines, lines.length - 1, lines.at(-1)?.length ?? 0);
	const result: ComposeResult = { rows: query === undefined ? [] : mentionRows(query, agents) };
	if (query !== undefined) result.query = query;
	// A slash command goes as typed: no address.
	const address = text.trimStart().startsWith("/") ? undefined : composeAddress(text, agents);
	if (address) result.address = address;
	return result;
}
