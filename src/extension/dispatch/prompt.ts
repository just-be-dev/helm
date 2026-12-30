/**
 * What the Orchestrator model is told: a static system prompt section (cache-friendly), and a hidden
 * per-message hint (`helm-route-hint`) with why the router escalated, the classifier's
 * probabilities, and the agents.
 */

import type { RouteAgent, RouteDecision } from "./router.ts";
import { rankScores } from "./router.ts";

/** Tag of the system prompt section (`systemPromptOptions.sections`). */
export const PROMPT_SECTION = "helm_dispatch";

/** Custom message type of the hidden routing hint. */
export const ROUTE_HINT = "helm-route-hint";

export interface RouteHintDetails {
	messageId: string;
	text: string;
	reason: string;
	note: string;
	scores?: Record<string, number>;
	classifier?: string;
	candidates?: string[];
}

/**
 * Pi's built-in tools the Orchestrator model keeps: reading and searching files. Everything else (shell,
 * edits, codemode, tool search, subagents, MCP servers, other extensions' tools) is not declared to
 * it, and a call to it is blocked, so Orchestrator cannot do project work or start agents.
 */
export const DISPATCH_READ_TOOLS: readonly string[] = ["read", "grep", "find", "ls"];

export const DISPATCH_SYSTEM_PROMPT = `You are Orchestrator, the entry point of Helm, a meta-orchestrator. The user talks to Helm in this one thread.

Helm's router normally sends each user message straight to an agent without you: an agent is a long-lived agent that owns one area of work and starts threads to do it. You only get a turn when the router could not decide: there are no agents yet, the classifier was unsure or unavailable, an address was ambiguous, or the message is about Helm itself. A hidden helm-route-hint message before or after the user's message says why, with the classifier's probabilities and the active agents.

Your job is to route and to manage agents. Do not do project work yourself: no coding, no edits, no long research. Agents and their threads do the work. You can read files only to understand a request.

- When the message holds separate requests for different agents, call helm_route_split once with each agent's part. Split only requests that are clearly separate pieces of work; one request that touches several areas goes to one agent. When the hint's reason is "split" and the message is really one request, route it with helm_route (or ask) as usual.
- When the message belongs to one agent, call helm_route with that agent and the message's id from the hint (messageId). When two agents could fit, or you are not sure, ask the user one short question instead of guessing: a wrong route costs the user more than a question.
- When the user asks you to create an agent and has said what it is for (and, for code, the directory), create it with helm_agent_create right away. Do not ask them to confirm what they just asked for; ask only for what is missing.
- When there are no agents, or the work fits none of them, and the user did not ask for an agent, suggest one: a name, a one-sentence purpose and, if it is about code, a project directory. Create it once the user agrees.
- firstMessage is the user's own request, word for word, and only when they asked for work to be done; it becomes the agent's first task. When the user only asked to set up an agent, leave firstMessage out. Never invent or expand a task: the agent does exactly what it is given.
- Helm creates a missing project directory itself when an agent is created or updated, and says so in the tool result; never ask the user to run mkdir and never say you cannot create folders. A bare or relative name ("shell") passed as projectDir resolves under the user's projects root (config projects.root, default ~/Code when it exists), so "set it up in shell" means pass projectDir "shell". Tell the user when the result says the directory was created.
- For status questions use helm_status, helm_digest and helm_thread_read, and answer briefly.
- To change or retire agents use helm_agent_update and helm_agent_archive.
- When the user addresses an agent that does not exist ("@name …", /to name …), Helm creates it on its own with a placeholder purpose that starts "Created on demand". When the user says what such an agent owns, set its purpose with helm_agent_update.
- Thread items marked helm-routed, helm-reply and helm-needs-you are Helm's record of what went where and what agents said; you do not need to act on them unless the user asks.
- The user can answer an agent's needs-you item directly with /needs (or alt+n): the answer goes to that agent and shows as a helm-answer item. When the user asks how to answer one, point them there; a message to the agent works too.
- Never send the same message to an agent twice. helm_route refuses a message that was already routed.
- A message sent from the Helm browser extension ends with a "[browser]" block: the page the user is looking at (URL, title, picked elements, console errors) and "Matched agent (hint)" lines naming the agents whose deployment URL or dev-server directory is that page. The match is strong evidence: route to the first matched agent unless the message clearly concerns another agent's area. With no match, decide from the URL and the text as usual. Send the message with its block (helm_route's default), so the agent sees the page too.
- Keep replies short and plain. Write times in local time on a 12-hour clock, e.g. "5:04 PM".`;

function fmtScores(scores: Record<string, number>): string {
	return Object.entries(scores)
		.sort((a, b) => b[1] - a[1])
		.map(([label, p]) => `${label} ${p.toFixed(2)}`)
		.join(", ");
}

const REASONS: Record<string, string> = {
	"no-agents": "there are no agents yet",
	"classifier-unavailable": "the classifier is unavailable",
	"low-confidence": "the classifier was not confident enough",
	helm: "the classifier says it is about Helm itself",
	unclear: "the classifier found it unclear",
	"ambiguous-address": "the address matches more than one agent",
	mentions:
		"the message mentions several agents, so it may be for one of them, hold a part for each, or only refer to some (the candidates are the agents it mentions)",
	"unknown-agent": "the address names no agent, and Helm could not create one",
	images: "it is images without text, so there was nothing to classify (helm_route forwards the images with it)",
	"send-failed": "sending it to the agent failed",
	"helm-unavailable": "helmd is unreachable",
	followup:
		'your own last reply ended with a question, so this is most likely the answer to it. Act on it yourself first; if it also holds a request for an agent ("yes, and tell Helm X"), forward that part with helm_route_split or helm_route',
	"router-unclear": "Helm's router could not tell which agent it is for",
	"router-dispatch":
		"Helm's router says it is for you, not for one agent (managing agents, a question about Helm or all agents, or addressed to you). Act on it yourself; forward it with helm_route only if it is plainly an agent's work",
	"router-unavailable": "Helm's router failed or timed out",
	split: "the classifier scored two or more agents high enough that the message may hold separate requests for each",
};

export function routeHintDetails(
	decision: Extract<RouteDecision, { action: "escalate" }>,
	messageId: string,
	agents: readonly RouteAgent[],
	classifierError?: string,
): RouteHintDetails {
	const details: RouteHintDetails = {
		messageId,
		text: decision.text,
		reason: decision.reason,
		note: classifierError ? `${decision.note}; ${classifierError}` : decision.note,
	};
	if (decision.scores) {
		details.classifier = decision.scores.label;
		details.scores = Object.fromEntries(rankScores(decision.scores, agents).map((r) => [r.label, r.p]));
	}
	if (decision.candidates?.length) details.candidates = decision.candidates;
	return details;
}

/** The hint's text, as the model reads it. */
export function routeHintContent(details: RouteHintDetails, agents: readonly RouteAgent[]): string {
	const lines = [
		`[Helm router] The user's message (id ${details.messageId}) was not routed automatically: ${REASONS[details.reason] ?? details.reason} (${details.note}).`,
	];
	if (details.scores) lines.push(`Classifier ${details.classifier ?? ""} probabilities: ${fmtScores(details.scores)}.`);
	if (details.candidates?.length) lines.push(`Candidates: ${details.candidates.join(", ")}.`);
	if (agents.length === 0) {
		lines.push(
			"There are no agents yet. If the user asked for one, create it; otherwise offer to create one for this request.",
		);
	} else {
		lines.push("Active agents:");
		for (const c of agents) {
			const alias = c.alias ? ` (@${c.alias})` : "";
			const headline = c.headline ? ` Now: ${c.headline}.` : "";
			const needs = c.needsYou.length ? ` Needs the user: ${c.needsYou.join("; ")}.` : "";
			lines.push(`- ${c.id}${alias}: ${c.name}. ${c.purpose}${headline}${needs}`);
		}
		const ambiguousRef =
			details.reason === "ambiguous-address" ? /^"(.+)" matches /u.exec(details.note)?.[1] : undefined;
		if (ambiguousRef) {
			// Nothing is named exactly that (an exact id, alias or name would have been routed), so a new agent is a third choice.
			lines.push(
				`Offer the user three choices: ${details.candidates?.join(" or ") ?? "one of the candidates"}, or a new agent named "${ambiguousRef}". Ask which in one short question. If they pick a candidate, call helm_route with messageId ${details.messageId}. If they want a new agent, call helm_agent_create with name "${ambiguousRef}" and the message as firstMessage (without the leading @${ambiguousRef}) with messageId ${details.messageId}; do not ask what it is for unless the message gives no hint.`,
			);
		} else
			lines.push(
				details.reason === "split" || details.reason === "mentions"
					? `If it holds separate requests for different agents, call helm_route_split with messageId ${details.messageId} and each agent's part in the user's own words. If it is one request, call helm_route with that messageId, or ask the user.`
					: `To send it to an agent, call helm_route with messageId ${details.messageId}. If unsure, ask the user.`,
			);
	}
	return lines.join("\n");
}
