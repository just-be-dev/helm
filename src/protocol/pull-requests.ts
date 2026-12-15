/**
 * Pull requests an agent's work opened (`Digest.pullRequests`, docs/DESIGN.md "Pull requests"):
 * parsing a PR reference, the key a PR is stored by, the `attention` helmd derives from its GitHub
 * state, and the one-line forms the CLI, the agent tools and DIGEST.md print. Pure; helmd's
 * `src/daemon/pulls` does the polling and writing.
 */

import type {
	PullRequest,
	PullRequestAttention,
	PullRequestChecks,
	PullRequestMergeable,
	PullRequestReview,
} from "./model.ts";

/** A GitHub pull request URL: https://github.com/<owner>/<name>/pull/<number>. */
const URL_RE = /https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)/g;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export interface PullRequestRef {
	repo: string;
	number: number;
	url: string;
}

function ref(owner: string, name: string, number: number): PullRequestRef {
	return { repo: `${owner}/${name}`, number, url: `https://github.com/${owner}/${name}/pull/${number}` };
}

/**
 * A PR reference: a GitHub PR URL (anything after the number is ignored), `owner/name#123`, or
 * `repo` and `number` apart. Undefined when it is none of these.
 */
export function parsePullRequestRef(
	input: { url?: string; repo?: string; number?: number } | string,
): PullRequestRef | undefined {
	const given = typeof input === "string" ? { url: input } : input;
	const url = given.url?.trim();
	if (url) {
		const m = new RegExp(`^${URL_RE.source}(?:[/?#].*)?$`).exec(url);
		if (m) return ref(m[1]!, m[2]!, Number(m[3]));
		const short = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#(\d+)$/.exec(url);
		if (short) return ref(short[1]!, short[2]!, Number(short[3]));
		return undefined;
	}
	const repo = given.repo?.trim();
	if (!repo || !REPO_RE.test(repo)) return undefined;
	if (!Number.isInteger(given.number) || (given.number as number) <= 0) return undefined;
	const [owner, name] = repo.split("/") as [string, string];
	return ref(owner, name, given.number as number);
}

/** Every GitHub PR URL in `text`, once each, in order (what `gh pr create` prints). */
export function pullRequestUrls(text: string): PullRequestRef[] {
	const out: PullRequestRef[] = [];
	for (const m of text.matchAll(URL_RE)) {
		const r = ref(m[1]!, m[2]!, Number(m[3]));
		if (!out.some((o) => o.url === r.url)) out.push(r);
	}
	return out;
}

/** The key a PR is stored by: "owner/name#123", case-insensitive. */
export function pullRequestKey(p: { repo: string; number: number }): string {
	return `${p.repo.toLowerCase()}#${p.number}`;
}

/** The GitHub fields `attention` is derived from. */
export interface PullRequestSignals {
	state: PullRequest["state"];
	draft?: boolean | undefined;
	checks?: PullRequestChecks | undefined;
	review?: PullRequestReview | undefined;
	mergeable?: PullRequestMergeable | undefined;
	unresolvedThreads?: number | undefined;
}

/**
 * What a PR needs, first match wins: merged or closed; `changes` (changes requested, or open
 * review threads from someone else); `merge` (approved, not a draft, CI green or absent, clean);
 * `draft`; `failing` CI; `conflict`; else `waiting` (in review).
 */
export function pullRequestAttention(s: PullRequestSignals): PullRequestAttention {
	if (s.state === "merged") return "merged";
	if (s.state === "closed") return "closed";
	if (s.review === "changes_requested" || (s.unresolvedThreads ?? 0) > 0) return "changes";
	const green = s.checks === "passing" || s.checks === "none";
	if (!s.draft && s.review === "approved" && green && s.mergeable === "clean") return "merge";
	if (s.draft) return "draft";
	if (s.checks === "failing") return "failing";
	if (s.mergeable === "conflict") return "conflict";
	return "waiting";
}

/** Whether `attention` raises a needs-you item (decided: only review comments and ready to merge). */
export function raisesNeedsYou(attention: PullRequestAttention): boolean {
	return attention === "changes" || attention === "merge";
}

/** Whether a PR is finished (merged or closed): no more polling. */
export function isClosedPullRequest(p: Pick<PullRequest, "state">): boolean {
	return p.state !== "open";
}

/** The short word of a PR's state, as on its chip: "review comments", "ready to merge", "draft · CI ✓". */
export function attentionLabel(p: Pick<PullRequest, "attention" | "checks" | "unresolvedThreads" | "review">): string {
	const ci = p.checks === "passing" ? "CI ✓" : p.checks === "failing" ? "CI ✕" : p.checks === "pending" ? "CI …" : "";
	switch (p.attention) {
		case "changes": {
			const n = p.unresolvedThreads ?? 0;
			if (n > 0) return `${n} review comment${n === 1 ? "" : "s"}`;
			return "changes requested";
		}
		case "merge":
			return "ready to merge";
		case "draft":
			return ci ? `draft · ${ci}` : "draft";
		case "failing":
			return "CI failing";
		case "conflict":
			return "conflict";
		case "waiting":
			return ci ? `in review · ${ci}` : "in review";
		case "merged":
			return "merged";
		case "closed":
			return "closed";
		default:
			return "not checked yet";
	}
}

/** "owner/name#67 \"Title\": ready to merge <url> (thread `x`) — note". */
export function formatPullRequest(p: PullRequest): string {
	const title = p.title ? ` "${p.title}"` : "";
	const thread = p.threadId ? ` (thread \`${p.threadId}\`)` : "";
	const note = p.note ? ` — ${p.note}` : "";
	const error = p.error ? ` [${p.error}]` : "";
	return `${p.repo}#${p.number}${title}: ${attentionLabel(p)} <${p.url}>${thread}${note}${error}`;
}
