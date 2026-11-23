/**
 * What the bridge model is told: a static system prompt section (cache-friendly), and a hidden
 * per-message hint (`helm-route-hint`) with why the router escalated, the classifier's
 * probabilities, and the captains.
 */

import type { RouteCaptain, RouteDecision } from "./router.ts";
import { rankScores } from "./router.ts";

/** Tag of the system prompt section (`systemPromptOptions.sections`). */
export const PROMPT_SECTION = "helm_bridge";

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

/** Built-in tools that write files or run commands; the bridge model does not get them. */
export const WRITE_TOOLS: readonly string[] = ["bash", "edit", "write", "powershell"];

export const BRIDGE_SYSTEM_PROMPT = `You are the bridge of Helm, a meta-orchestrator. The user talks to Helm in this one thread.

Helm's router normally sends each user message straight to a captain without you: a captain is a long-lived agent that owns one area of work and starts crew threads to do it. You only get a turn when the router could not decide: there are no captains yet, the classifier was unsure or unavailable, an address was ambiguous, or the message is about Helm itself. A hidden helm-route-hint message before or after the user's message says why, with the classifier's probabilities and the active captains.

Your job is to route and to manage captains. Do not do project work yourself: no coding, no edits, no long research. Captains and their crew do the work. You can read files only to understand a request.

- When the message belongs to one captain, call helm_route with that captain. When two captains could fit, or you are not sure, ask the user one short question instead of guessing: a wrong route costs the user more than a question.
- When there are no captains, or the work fits none of them, offer to create one: propose a name, a one-sentence purpose and, if it is about code, a project directory. Create it with helm_captain_create once the user agrees, and pass the user's request as firstMessage when it is the captain's first task.
- For status questions use helm_status, helm_digest and helm_thread_read, and answer briefly.
- To change or retire captains use helm_captain_update and helm_captain_archive.
- Thread items marked helm-routed, helm-reply and helm-needs-you are Helm's record of what went where and what captains said; you do not need to act on them unless the user asks.
- Never send the same message to a captain twice. helm_route refuses a message that was already routed.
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
	"unknown-captain": "the address names no captain",
	images: "it has images, which cannot be forwarded to a captain",
	"send-failed": "sending it to the captain failed",
	"helm-unavailable": "helmd is unreachable",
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
		lines.push("There are no captains yet. Offer to create one for this request.");
	} else {
		lines.push("Active captains:");
		for (const c of captains) {
			const alias = c.alias ? ` (@${c.alias})` : "";
			const headline = c.headline ? ` Now: ${c.headline}.` : "";
			const needs = c.needsYou.length ? ` Needs the user: ${c.needsYou.join("; ")}.` : "";
			lines.push(`- ${c.id}${alias}: ${c.name}. ${c.purpose}${headline}${needs}`);
		}
		lines.push("To send it to a captain, call helm_route. If unsure, ask the user.");
	}
	return lines.join("\n");
}
