/**
 * The needs-you item of a document with open `::decision` blocks (DESIGN.md "Artifacts",
 * Decisions): one per artifact, in its captain's digest, kept by helmd, never by the agent.
 * "<title>: 2 of 9 decisions open", linked to the artifact. It is added or updated on every
 * publish and every answer, and closed (resolved, answered by the app) when no block is open:
 * each is answered and sent, settled, or optional. When the user cancels the plan it is dropped
 * instead ("Plan cancelled"), and a later version with open decisions adds a fresh one.
 */

import { type Artifact, artifactLink, type DecisionBlock, type DecisionsCancelled } from "../../protocol/artifacts.ts";
import type { DigestItem } from "../../protocol/model.ts";
import type { Digests } from "./digests.ts";

/** The digest item id of an artifact's decisions. */
export function decisionItemId(artifactId: string): string {
	return `artifact:${artifactId}`;
}

/** "Guest booking: 2 of 9 decisions open" (non-optional blocks counted). */
export function decisionItemText(title: string, open: number, total: number): string {
	return `${title}: ${open} of ${total} ${total === 1 ? "decision" : "decisions"} open`;
}

/** The questions still open, as the item's context. */
function context(open: readonly DecisionBlock[]): string {
	const shown = open.slice(0, 8).map((b) => `- ${b.question.replace(/\s+/g, " ").trim().slice(0, 160)}`);
	if (open.length > shown.length) shown.push(`- … and ${open.length - shown.length} more`);
	return `Answer them in the document, then Send:\n${shown.join("\n")}`;
}

/**
 * Bring the artifact's item in line with its latest version: added or updated while blocks are
 * open, closed when none is. `messageId`: the send that closed it, for its answer record.
 */
export function syncDecisionItem(
	digests: Digests,
	artifact: Artifact,
	open: readonly DecisionBlock[],
	opts: { by?: string; messageId?: string; now?: Date; cancelled?: DecisionsCancelled } = {},
): void {
	const captainId = artifact.captainId;
	const id = decisionItemId(artifact.id);
	const latest = artifact.versions[artifact.versions.length - 1];
	const blocks = latest?.decisions ?? [];
	const wanted = latest?.decisionsNeedYou !== false && open.length > 0;
	const digest = digests.current(captainId);
	const current = digest.needsYou.find((i) => i.id === id);
	if (!wanted) {
		if (!current) return;
		const time = (opts.now ?? new Date()).toISOString();
		if (opts.cancelled) {
			const reason = opts.cancelled.reason ? `: ${opts.cancelled.reason}` : "";
			const dropped: DigestItem = {
				...current,
				answer: {
					text: `Plan cancelled${reason}`,
					answeredAt: time,
					messageId: opts.messageId ?? "",
					...(opts.by ? { by: opts.by } : {}),
				},
			};
			digests.closeItem(captainId, id, true, dropped);
			return;
		}
		const answered: DigestItem = {
			...current,
			text: decisionItemText(artifact.title, 0, blocks.filter((b) => !b.optional).length),
			answer: {
				text: "Answered in the document",
				answeredAt: time,
				messageId: opts.messageId ?? "",
				...(opts.by ? { by: opts.by } : {}),
			},
		};
		digests.closeItem(captainId, id, false, answered);
		return;
	}
	const total = blocks.filter((b) => !b.optional).length;
	const item: DigestItem = {
		id,
		text: decisionItemText(artifact.title, open.length, total),
		link: artifactLink(captainId, artifact.id),
		context: context(open),
		askedAt: current?.askedAt ?? (opts.now ?? new Date()).toISOString(),
	};
	const threadId = latest?.threadId;
	if (threadId) {
		item.threadId = threadId;
		item.source = current?.source ?? { threadId };
	}
	if (current && JSON.stringify(current) === JSON.stringify(item)) return;
	digests.addCommandItem(captainId, item);
}
