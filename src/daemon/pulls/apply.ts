/**
 * What one poll changes in an agent's digest (pure, so the transitions are tested without GitHub):
 * the tracked PRs' GitHub fields and `attention`, the needs-you item a PR raises (only `changes`
 * and `merge`, one per PR, reworded in place), the item leaving when the PR moves on, the
 * merged/closed lifecycle (a `done` line and a note for the agent), the message for a commit whose
 * CI fails, and pruning.
 */

import {
	CI_FAILED_COMMITS_MAX,
	type Digest,
	type DigestItem,
	NEEDS_YOU_CONTEXT_MAX,
	PULL_REQUEST_KEEP_DAYS,
	type PullRequest,
} from "../../protocol/model.ts";
import { attentionLabel, pullRequestAttention, pullRequestKey, raisesNeedsYou } from "../../protocol/pull-requests.ts";
import type { WorkRef } from "../supervisor/pending.ts";
import type { GhPull, GhReviewThread } from "./gh.ts";

export interface PollOutcome {
	digest: Digest;
	/** Needs-you items taken off as no longer needed (the rest of those that left count as resolved). */
	dropped: Set<string>;
	/** `[helm]` notes for the agent (merged, closed), sent without waking it. */
	notes: PullNote[];
	/** Commits whose CI turned to failing, each recorded in `ciFailedCommits`: messages that wake the agent. */
	failures: CiFailure[];
}

export interface PullNote {
	text: string;
	/** The PR's task and thread: the note is moot once they are closed. */
	closes: WorkRef;
}

export interface CiFailure {
	/** `pullRequestKey` of the PR. */
	key: string;
	commit: string;
	text: string;
}

const DAY_MS = 86_400_000;

/** The open review threads as the item's context: "- path:line @author: body", one per line. */
export function threadsContext(threads: readonly GhReviewThread[]): string {
	const lines: string[] = [];
	let size = 0;
	for (const t of threads) {
		const where = t.path ? `${t.path}${t.line ? `:${t.line}` : ""} ` : "";
		const body = t.body.replace(/\s+/g, " ").trim();
		const line = `- ${where}@${t.author}: ${body.length > 300 ? `${body.slice(0, 299)}…` : body}`;
		if (size + line.length + 1 > NEEDS_YOU_CONTEXT_MAX - 20) {
			lines.push(`- … ${threads.length - lines.length} more on GitHub`);
			break;
		}
		lines.push(line);
		size += line.length + 1;
	}
	return lines.join("\n");
}

/** What raised the item: the same signal does not raise one again once its item was resolved. */
function signal(p: PullRequest, gh: GhPull): string {
	return p.attention === "merge" ? "merge" : `changes:${gh.activityAt ?? gh.updatedAt}`;
}

function itemText(p: PullRequest): string {
	const title = p.title ? ` "${p.title}"` : "";
	return p.attention === "merge"
		? `PR #${p.number}${title} is approved and ready to merge`
		: `PR #${p.number}${title}: ${attentionLabel(p)}`;
}

function raise(p: PullRequest, gh: GhPull, agentName: string, id: string, now: string): DigestItem {
	const item: DigestItem = { id, text: itemText(p), link: p.url, askedAt: now, pullRequest: payload(p) };
	if (p.threadId) item.threadId = p.threadId;
	if (p.attention === "changes") {
		item.options = [
			{
				label: `Ask ${agentName} to address`,
				description: "Sends the open review threads to the agent, which hands the fixes to its thread.",
				recommended: true,
			},
		];
		const context = threadsContext(gh.threads);
		if (context) item.context = context;
	}
	return item;
}

/** Failing checks named in one message; the rest are counted. */
const CHECKS_NAMED_MAX = 10;

/** What the agent reads when a commit's CI fails. */
export function ciFailedMessage(p: PullRequest, gh: GhPull, commit: string): string {
	const names = gh.failedChecks.slice(0, CHECKS_NAMED_MAX).map((n) => {
		const name = n.replace(/\s+/g, " ").trim();
		return name.length > 100 ? `${name.slice(0, 99)}…` : name;
	});
	const more = gh.failedChecks.length - names.length;
	const failing = names.length
		? `Failing: ${names.join(", ")}${more > 0 ? ` and ${more} more` : ""}.`
		: "GitHub did not name the failing check.";
	const running = gh.runningChecks
		? ` ${gh.runningChecks} ${gh.runningChecks === 1 ? "check is" : "checks are"} still running.`
		: "";
	const title = p.title ? ` "${p.title}"` : "";
	const next = p.threadId
		? `It is the work of thread \`${p.threadId}\`, which does not know: message it if this needs a fix.`
		: "No thread is recorded for it.";
	return `[helm] CI failed on your pull request ${p.repo}#${p.number}${title} <${p.url}> at commit ${commit.slice(0, 7)}. ${failing}${running} ${next} Helm says this once per commit.`;
}

function payload(p: PullRequest): NonNullable<DigestItem["pullRequest"]> {
	const out: NonNullable<DigestItem["pullRequest"]> = {
		repo: p.repo,
		number: p.number,
		url: p.url,
		attention: p.attention,
	};
	if (p.title) out.title = p.title;
	if (p.threadId) out.threadId = p.threadId;
	return out;
}

/**
 * Apply a poll to `digest` (a copy the caller owns): `polled` has, per PR key, what GitHub said
 * (or why it could not tell). Undefined when nothing changed: no write, no event.
 */
export function applyPoll(
	digest: Digest,
	polled: ReadonlyMap<string, GhPull | { error: string }>,
	options: { now: number; agentName: string; newItemId: () => string },
): PollOutcome | undefined {
	const now = new Date(options.now).toISOString();
	const before = JSON.stringify({ p: digest.pullRequests, n: digest.needsYou, d: digest.done });
	const dropped = new Set<string>();
	const notes: PullNote[] = [];
	const failures: CiFailure[] = [];
	const pulls: PullRequest[] = [];
	for (const p of digest.pullRequests ?? []) {
		// Merged and closed ones stay for a while, then go.
		if (p.closedAt && options.now - Date.parse(p.closedAt) > PULL_REQUEST_KEEP_DAYS * DAY_MS) continue;
		pulls.push(p);
		const gh = polled.get(pullRequestKey(p));
		const open = p.itemId ? digest.needsYou.find((i) => i.id === p.itemId) : undefined;
		if (p.itemId && !open) delete p.itemId; // the agent resolved it
		if (!gh) continue;
		if ("error" in gh) {
			p.error = gh.error;
			continue;
		}
		delete p.error;
		const wasOpen = p.state === "open";
		const wasFailing = p.checks === "failing";
		if (gh.title) p.title = gh.title;
		p.state = gh.state;
		p.draft = gh.draft;
		p.checks = gh.checks;
		p.review = gh.review;
		p.mergeable = gh.mergeable;
		p.unresolvedThreads = gh.threads.length;
		if (gh.updatedAt) p.ghUpdatedAt = gh.updatedAt;
		p.attention = pullRequestAttention(p);
		if (p.state === "open") delete p.closedAt;
		else if (wasOpen || !p.closedAt) p.closedAt = now;

		if (p.state === "open" && p.checks === "failing" && gh.commit && !p.ciFailedCommits?.includes(gh.commit)) {
			// Already failing with no record: from before helmd kept one. Old news, so only recorded.
			const oldNews = wasFailing && !p.ciFailedCommits;
			p.ciFailedCommits = [...(p.ciFailedCommits ?? []), gh.commit].slice(-CI_FAILED_COMMITS_MAX);
			if (!oldNews)
				failures.push({ key: pullRequestKey(p), commit: gh.commit, text: ciFailedMessage(p, gh, gh.commit) });
		}

		if (raisesNeedsYou(p.attention)) {
			const sig = signal(p, gh);
			if (open) {
				const next = raise(p, gh, options.agentName, open.id, open.askedAt ?? now);
				// New review activity after the user answered: theirs to look at again.
				const answer = sig === p.notified ? open.answer : undefined;
				const index = digest.needsYou.indexOf(open);
				digest.needsYou[index] = {
					...next,
					...(answer ? { answer } : {}),
					...(open.source ? { source: open.source } : {}),
				};
				p.notified = sig;
			} else if (sig !== p.notified) {
				const item = raise(p, gh, options.agentName, options.newItemId(), now);
				digest.needsYou.push(item);
				p.itemId = item.id;
				p.notified = sig;
			}
		} else {
			if (open) {
				digest.needsYou = digest.needsYou.filter((i) => i !== open);
				if (p.state === "closed") dropped.add(open.id);
				delete p.itemId;
			}
			delete p.notified;
		}

		if (wasOpen && p.state !== "open") {
			const verb = p.state === "merged" ? "Merged" : "Closed";
			const done: DigestItem = { id: options.newItemId(), text: `${verb} PR #${p.number} (${p.repo})`, link: p.url };
			if (p.threadId) done.threadId = p.threadId;
			digest.done = [done, ...digest.done];
			const closes: WorkRef = {};
			if (p.taskId) closes.taskId = p.taskId;
			if (p.threadId) closes.threadId = p.threadId;
			const text =
				p.state === "merged"
					? `[helm] Your pull request ${p.repo}#${p.number} was merged <${p.url}>. Close its task and clean up its worktree if that is left.`
					: `[helm] Your pull request ${p.repo}#${p.number} was closed without merging <${p.url}>. Helm stopped tracking it; close or replan its task.`;
			notes.push({ text, closes });
		}
	}
	digest.pullRequests = pulls;
	const after = JSON.stringify({ p: digest.pullRequests, n: digest.needsYou, d: digest.done });
	if (after === before) return undefined;
	for (const p of pulls) if (polled.has(pullRequestKey(p))) p.polledAt = now;
	return { digest, dropped, notes, failures };
}
