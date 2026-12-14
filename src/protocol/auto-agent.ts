/**
 * Creating an agent on demand: when the user sends a message to an agent that does not exist
 * (`@name …`, `agent=Name …`, `/to name …`, `/reroute name`, `helm send name …`), Helm creates
 * it instead of failing. Orchestrator and the CLI build the `agent.create` params here, so both
 * name it, describe it, and hand it the message the same way; helmd validates and creates it as it
 * does any other agent (Drive from the templates, its own thread, the setup note).
 *
 * Only sending creates. Reading (show, digest, threads), changing (set, update) and removing
 * (archive, unarchive, delete) an agent that does not exist still fail with "not found", and so
 * does a reference that matches more than one agent, or only an archived one.
 */

import type { ImageAttachment } from "./attachments.ts";
import type { AgentCreateParams } from "./methods.ts";

/** Longest first-message excerpt kept in the placeholder purpose. */
const PURPOSE_EXCERPT_CHARS = 200;

/**
 * The agent name a reference stands for: without a leading `@`, surrounding quotes, or trailing
 * punctuation, and trimmed. `undefined` when nothing is left (helmd needs a non-empty name).
 */
export function autoAgentName(ref: string): string | undefined {
	const name = ref
		.trim()
		.replace(/^@/u, "")
		.replace(/^(["'])(.*)\1$/u, "$2")
		.replace(/[,:;.!?]+$/u, "")
		.trim();
	return name.length > 0 ? name : undefined;
}

/**
 * The placeholder purpose of an agent created on demand. It says so, so the agent asks the user
 * what it owns, and quotes the first message: the router's best signal until the user sets a real
 * purpose (`helm_agent_update` from Orchestrator).
 */
export function autoAgentPurpose(name: string, firstMessage?: string): string {
	const text = firstMessage?.replace(/\s+/gu, " ").trim() ?? "";
	const excerpt = text.length > PURPOSE_EXCERPT_CHARS ? `${text.slice(0, PURPOSE_EXCERPT_CHARS - 1)}…` : text;
	return [
		`Created on demand when the user wrote to "${name}", which did not exist yet.`,
		excerpt ? `Their first message: "${excerpt}".` : "",
		"The purpose is not set yet: ask the user what this agent is for, then set it yourself with agent_set_purpose.",
	]
		.filter(Boolean)
		.join(" ");
}

/**
 * `agent.create` params for an agent created on demand, with the user's message as its first
 * message (delivered as the user's, so the reply shows where they wrote it) and its images.
 * Throws when the reference holds no name.
 */
export function autoAgentParams(
	ref: string,
	message?: { text: string; messageId?: string; images?: ImageAttachment[] },
): AgentCreateParams & { name: string } {
	const name = autoAgentName(ref);
	if (!name) throw new Error(`"${ref}" is not an agent name`);
	const text = message?.text.trim() ?? "";
	const images = message?.images ?? [];
	const params: AgentCreateParams = { name, purpose: autoAgentPurpose(name, text) };
	// Images alone are a first message too (`@newname` with a screenshot).
	if (text || images.length > 0) {
		params.firstMessage = text || (images.length === 1 ? "(an image)" : `(${images.length} images)`);
		if (message?.messageId) params.messageId = message.messageId;
		if (images.length > 0) params.images = images;
	}
	return params;
}
