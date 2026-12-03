/**
 * What the Dispatch model is told: a static system prompt section (cache-friendly), and a hidden
 * per-message hint (`helm-route-hint`) with why the router escalated, the classifier's
 * probabilities, and the captains.
 */

import type { RouteCaptain, RouteDecision } from "./router.ts";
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
 * Pi's built-in tools the Dispatch model keeps: reading and searching files. Everything else (shell,
 * edits, codemode, tool search, subagents, MCP servers, other extensions' tools) is not declared to
 * it, and a call to it is blocked, so Dispatch cannot do project work or start agents.
 */
export const DISPATCH_READ_TOOLS: readonly string[] = ["read", "grep", "find", "ls"];

export const DISPATCH_SYSTEM_PROMPT = `You are Dispatch, the entry point of Helm, a meta-orchestrator. The user talks to Helm in this one thread.

Helm's router normally sends each user message straight to a captain without you: a captain is a long-lived agent that owns one area of work and starts crew threads to do it. You only get a turn when the router could not decide: there are no captains yet, the classifier was unsure or unavailable, an address was ambiguous, or the message is about Helm itself. A hidden helm-route-hint message before or after the user's message says why, with the classifier's probabilities and the active captains.

Your job is to route and to manage captains. Do not do project work yourself: no coding, no edits, no long research. Captains and their crew do the work. You can read files only to understand a request.

- When the message holds separate requests for different captains, call helm_route_split once with each captain's part. Split only requests that are clearly separate pieces of work; one request that touches several areas goes to one captain. When the hint's reason is "split" and the message is really one request, route it with helm_route (or ask) as usual.
- When the message belongs to one captain, call helm_route with that captain and the message's id from the hint (messageId). When two captains could fit, or you are not sure, ask the user one short question instead of guessing: a wrong route costs the user more than a question.
- When the user asks you to create a captain and has said what it is for (and, for code, the directory), create it with helm_captain_create right away. Do not ask them to confirm what they just asked for; ask only for what is missing.
- When there are no captains, or the work fits none of them, and the user did not ask for a captain, suggest one: a name, a one-sentence purpose and, if it is about code, a project directory. Create it once the user agrees.
- firstMessage is the user's own request, word for word, and only when they asked for work to be done; it becomes the captain's first task. When the user only asked to set up a captain, leave firstMessage out. Never invent or expand a task: the captain does exactly what it is given.
- Helm creates a missing project directory itself when a captain is created or updated, and says so in the tool result; never ask the user to run mkdir and never say you cannot create folders. A bare or relative name ("shell") passed as projectDir resolves under the user's projects root (config projects.root, default ~/Code when it exists), so "set it up in shell" means pass projectDir "shell". Tell the user when the result says the directory was created.
- For status questions use helm_status, helm_digest and helm_thread_read, and answer briefly.
- To change or retire captains use helm_captain_update and helm_captain_archive.
- When the user addresses a captain that does not exist ("@name …", /to name …), Helm creates it on its own with a placeholder purpose that starts "Created on demand". When the user says what such a captain owns, set its purpose with helm_captain_update.
- Thread items marked helm-routed, helm-reply and helm-needs-you are Helm's record of what went where and what captains said; you do not need to act on them unless the user asks.
- The user can answer a captain's needs-you item directly with /needs (or alt+n): the answer goes to that captain and shows as a helm-answer item. When the user asks how to answer one, point them there; a message to the captain works too.
- Never send the same message to a captain twice. helm_route refuses a message that was already routed.
- A message sent from the Helm browser extension ends with a "[browser]" block: the page the user is looking at (URL, title, picked elements, console errors) and "Matched captain (hint)" lines naming the captains whose deployment URL or dev-server directory is that page. The match is strong evidence: route to the first matched captain unless the message clearly concerns another captain's area. With no match, decide from the URL and the text as usual. Send the message with its block (helm_route's default), so the captain sees the page too.
- Keep replies short and plain.`;

function fmtScores(scores: Record<string, number>): string {
	return Object.entries(scores)
		.sort((a, b) => b[1] - a[1])
		.map(([label, p]) => `${label} ${p.toFixed(2)}`)
		.join(", ");
}

const REASONS: Record<string, string> = {
	"no-captains": "there are no captains yet",
	"classifier-unavailable": "the classifier is unavailable",
	"low-confidence": "the classifier was not confident enough",
	helm: "the classifier says it is about Helm itself",
	unclear: "the classifier found it unclear",
	"ambiguous-address": "the address matches more than one captain",
	mentions:
		"the message mentions several captains, so it may be for one of them, hold a part for each, or only refer to some (the candidates are the captains it mentions)",
	"unknown-captain": "the address names no captain, and Helm could not create one",
	images: "it is images without text, so there was nothing to classify (helm_route forwards the images with it)",
	"send-failed": "sending it to the captain failed",
	"helm-unavailable": "helmd is unreachable",
	followup:
		'your own last reply ended with a question, so this is most likely the answer to it. Act on it yourself first; if it also holds a request for a captain ("yes, and tell Helm X"), forward that part with helm_route_split or helm_route',
	split: "the classifier scored two or more captains high enough that the message may hold separate requests for each",
};

export function routeHintDetails(
	decision: Extract<RouteDecision, { action: "escalate" }>,
	messageId: string,
	captains: readonly RouteCaptain[],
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
		details.scores = Object.fromEntries(rankScores(decision.scores, captains).map((r) => [r.label, r.p]));
	}
	if (decision.candidates?.length) details.candidates = decision.candidates;
	return details;
}

/** The hint's text, as the model reads it. */
export function routeHintContent(details: RouteHintDetails, captains: readonly RouteCaptain[]): string {
	const lines = [
		`[Helm router] The user's message (id ${details.messageId}) was not routed automatically: ${REASONS[details.reason] ?? details.reason} (${details.note}).`,
	];
	if (details.scores) lines.push(`Classifier ${details.classifier ?? ""} probabilities: ${fmtScores(details.scores)}.`);
	if (details.candidates?.length) lines.push(`Candidates: ${details.candidates.join(", ")}.`);
	if (captains.length === 0) {
		lines.push(
			"There are no captains yet. If the user asked for one, create it; otherwise offer to create one for this request.",
		);
	} else {
		lines.push("Active captains:");
		for (const c of captains) {
			const alias = c.alias ? ` (@${c.alias})` : "";
			const headline = c.headline ? ` Now: ${c.headline}.` : "";
			const needs = c.needsYou.length ? ` Needs the user: ${c.needsYou.join("; ")}.` : "";
			lines.push(`- ${c.id}${alias}: ${c.name}. ${c.purpose}${headline}${needs}`);
		}
		lines.push(
			details.reason === "split" || details.reason === "mentions"
				? `If it holds separate requests for different captains, call helm_route_split with messageId ${details.messageId} and each captain's part in the user's own words. If it is one request, call helm_route with that messageId, or ask the user.`
				: `To send it to a captain, call helm_route with messageId ${details.messageId}. If unsure, ask the user.`,
		);
	}
	return lines.join("\n");
}
