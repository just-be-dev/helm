/**
 * GitHub through the `gh` CLI for the pull request poller: one `gh api graphql` call for a batch
 * of PRs (aliased `p0`, `p1`, …), parsed into the fields helmd tracks. `gh` brings the user's login;
 * helmd stores no token.
 */

import { execFile } from "node:child_process";
import type {
	PullRequestChecks,
	PullRequestMergeable,
	PullRequestReview,
	PullRequestState,
} from "../../protocol/model.ts";
import { type PullRequestRef, pullRequestKey } from "../../protocol/pull-requests.ts";

/** One review thread someone else opened and nobody resolved. */
export interface GhReviewThread {
	path: string;
	line?: number;
	author: string;
	body: string;
}

/** A PR as the poller sees it. */
export interface GhPull {
	title: string;
	state: PullRequestState;
	draft: boolean;
	checks: PullRequestChecks;
	/** The commit `checks` is about (the PR's newest). */
	commit?: string;
	/** The failing checks among the commit's first 100: "test", "lint (timed out)". */
	failedChecks: string[];
	/** How many of those checks have not finished. */
	runningChecks: number;
	review: PullRequestReview;
	mergeable: PullRequestMergeable;
	updatedAt: string;
	/** Unresolved review threads opened by someone other than the user or a bot. */
	threads: GhReviewThread[];
	/** The newest review activity by someone else: a comment on those threads or a changes-requested review. */
	activityAt?: string;
}

/** A batch's outcome: per PR key, the PR or why it could not be read; or why the whole call failed. */
export type GhBatch = { ok: true; pulls: Map<string, GhPull | { error: string }> } | { ok: false; error: string };

export interface GhClient {
	pulls(refs: readonly PullRequestRef[]): Promise<GhBatch>;
}

const FIELDS = `number title url state isDraft updatedAt mergeable mergeStateStatus reviewDecision
commits(last: 1) { nodes { commit { oid statusCheckRollup { state
  contexts(first: 100) { nodes { __typename
    ... on CheckRun { name status conclusion }
    ... on StatusContext { context state } } } } } } }
reviewThreads(last: 50) { nodes { isResolved path line
  comments(first: 1) { nodes { author { __typename login } body createdAt } }
  latest: comments(last: 1) { nodes { author { __typename login } createdAt } } } }
reviews(last: 20, states: [CHANGES_REQUESTED]) { nodes { submittedAt author { __typename login } } }`;

/** The GraphQL query for a batch: `viewer` (whose own comments do not count) and one alias per PR. */
export function batchQuery(refs: readonly PullRequestRef[]): string {
	const parts = refs.map((r, i) => {
		const [owner, name] = r.repo.split("/") as [string, string];
		return `p${i}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { pullRequest(number: ${r.number}) { ...P } }`;
	});
	return `query { viewer { login }\n${parts.join("\n")}\n}\nfragment P on PullRequest { ${FIELDS} }`;
}

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === "object" ? (v as Json) : {});
const nodes = (v: unknown): Json[] => (Array.isArray(obj(v).nodes) ? (obj(v).nodes as unknown[]).map(obj) : []);
const str = (v: unknown): string => (typeof v === "string" ? v : "");

function isBot(author: Json): boolean {
	return author.__typename === "Bot" || str(author.login).endsWith("[bot]");
}

function checksOf(rollup: string): PullRequestChecks {
	if (rollup === "SUCCESS") return "passing";
	if (rollup === "FAILURE" || rollup === "ERROR") return "failing";
	if (rollup === "PENDING" || rollup === "EXPECTED") return "pending";
	return "none";
}

/** Conclusions that fail a commit's rollup. */
const FAILED_CONCLUSIONS = new Set(["FAILURE", "TIMED_OUT", "CANCELLED", "STARTUP_FAILURE", "ACTION_REQUIRED"]);

/** The failing and unfinished checks of a rollup: check runs (Actions, apps) and commit statuses. */
function checkDetails(rollup: Json): Pick<GhPull, "failedChecks" | "runningChecks"> {
	const failed = new Set<string>();
	let running = 0;
	for (const c of nodes(rollup.contexts)) {
		if (c.__typename === "StatusContext") {
			const state = checksOf(str(c.state));
			if (state === "failing") failed.add(str(c.context));
			else if (state === "pending") running++;
		} else if (c.status !== "COMPLETED") running++;
		else if (FAILED_CONCLUSIONS.has(str(c.conclusion))) {
			const how = str(c.conclusion).toLowerCase().replaceAll("_", " ");
			failed.add(how === "failure" ? str(c.name) : `${str(c.name)} (${how})`);
		}
	}
	return { failedChecks: [...failed], runningChecks: running };
}

function reviewOf(decision: string): PullRequestReview {
	if (decision === "APPROVED") return "approved";
	if (decision === "CHANGES_REQUESTED") return "changes_requested";
	if (decision === "REVIEW_REQUIRED") return "requested";
	return "none";
}

function mergeableOf(mergeable: string, status: string): PullRequestMergeable {
	if (mergeable === "CONFLICTING" || status === "DIRTY") return "conflict";
	if (status === "CLEAN" || status === "HAS_HOOKS" || status === "UNSTABLE") return "clean";
	if (status === "BLOCKED" || status === "BEHIND") return "blocked";
	return "unknown";
}

/** One `pullRequest` object of the response, `viewer` being the user's login. */
export function parsePull(pr: Json, viewer: string): GhPull {
	const others = (a: Json) => !isBot(a) && str(a.login) !== viewer;
	let activityAt = "";
	const later = (at: string) => {
		if (at > activityAt) activityAt = at;
	};
	const threads: GhReviewThread[] = [];
	for (const t of nodes(pr.reviewThreads)) {
		if (t.isResolved === true) continue;
		const first = nodes(t.comments)[0];
		if (!first || !others(obj(first.author))) continue;
		const thread: GhReviewThread = { path: str(t.path), author: str(obj(first.author).login), body: str(first.body) };
		if (typeof t.line === "number") thread.line = t.line;
		threads.push(thread);
		later(str(first.createdAt));
		const last = nodes(t.latest)[0];
		if (last && others(obj(last.author))) later(str(last.createdAt));
	}
	for (const r of nodes(pr.reviews)) if (others(obj(r.author))) later(str(r.submittedAt));
	const state: PullRequestState = pr.state === "MERGED" ? "merged" : pr.state === "CLOSED" ? "closed" : "open";
	const commit = obj(obj(nodes(pr.commits)[0]).commit);
	const rollup = obj(commit.statusCheckRollup);
	const out: GhPull = {
		title: str(pr.title),
		state,
		draft: pr.isDraft === true,
		checks: checksOf(str(rollup.state)),
		...checkDetails(rollup),
		review: reviewOf(str(pr.reviewDecision)),
		mergeable: mergeableOf(str(pr.mergeable), str(pr.mergeStateStatus)),
		updatedAt: str(pr.updatedAt),
		threads,
	};
	if (str(commit.oid)) out.commit = str(commit.oid);
	if (activityAt) out.activityAt = activityAt;
	return out;
}

/** A batch from the GraphQL response body (`{ data, errors? }`). */
export function parseBatch(refs: readonly PullRequestRef[], body: unknown): GhBatch {
	const data = obj(obj(body).data);
	const errors = Array.isArray(obj(body).errors) ? (obj(body).errors as unknown[]).map(obj) : [];
	if (Object.keys(data).length === 0) {
		return { ok: false, error: str(errors[0]?.message) || "GitHub returned no data" };
	}
	const viewer = str(obj(data.viewer).login);
	const pulls = new Map<string, GhPull | { error: string }>();
	refs.forEach((r, i) => {
		const pr = obj(data[`p${i}`]).pullRequest;
		if (pr && typeof pr === "object") pulls.set(pullRequestKey(r), parsePull(obj(pr), viewer));
		else {
			const why = errors.find((e) => Array.isArray(e.path) && e.path[0] === `p${i}`);
			pulls.set(pullRequestKey(r), { error: str(why?.message) || "not found on GitHub" });
		}
	});
	return { ok: true, pulls };
}

/** A short reason for a failed `gh` call. */
export function ghFailure(error: { code?: unknown; message?: string } | null, stderr: string): string {
	if (error?.code === "ENOENT") return "gh is not installed";
	if (/auth login|not logged in|authentication|HTTP 401/i.test(stderr)) return "gh is not logged in";
	const line = stderr
		.split("\n")
		.find((l) => l.trim())
		?.trim();
	return line ? line.slice(0, 200) : (error?.message ?? "gh failed").slice(0, 200);
}

/** The real client: `gh api graphql -f query=…`. */
export function ghCli(bin = "gh", env: NodeJS.ProcessEnv = process.env): GhClient {
	return {
		pulls(refs) {
			return new Promise((resolve) => {
				execFile(
					bin,
					["api", "graphql", "-f", `query=${batchQuery(refs)}`],
					{ env, timeout: 60_000, maxBuffer: 16 * 1024 * 1024 },
					(error, stdout, stderr) => {
						// gh exits 1 when the response has errors (a deleted repo) but still prints it.
						let body: unknown;
						try {
							body = stdout ? JSON.parse(stdout) : undefined;
						} catch {
							body = undefined;
						}
						if (body && obj(obj(body).data) && Object.keys(obj(obj(body).data)).length > 0) {
							resolve(parseBatch(refs, body));
							return;
						}
						resolve({ ok: false, error: ghFailure(error, String(stderr ?? "")) });
					},
				);
			});
		},
	};
}
