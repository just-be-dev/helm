/**
 * Pull requests in helmd (docs/DESIGN.md "Pull requests"): registering through `digest.pullRequest`,
 * the `gh pr create` detector, parsing `gh api graphql`, and the poll's transitions (chip-only
 * states, needs-you items for review comments and ready to merge, merged/closed lifecycle), and the
 * one message per commit whose CI fails.
 */

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { ManualClock } from "../../src/daemon/clock.ts";
import { applyPoll, threadsContext } from "../../src/daemon/pulls/apply.ts";
import { PrCreateDetector } from "../../src/daemon/pulls/detect.ts";
import { batchQuery, type GhBatch, type GhClient, type GhPull, parseBatch } from "../../src/daemon/pulls/gh.ts";
import { pullsOf, pullsPlugin } from "../../src/daemon/pulls/index.ts";
import { registerPullRequest, validatePullRequestInput } from "../../src/daemon/supervisor/digests.ts";
import { needsYouAnswerMessage } from "../../src/daemon/supervisor/messages.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import type { PiChildEvent } from "../../src/pi-child/types.ts";
import { type Digest, ErrorCode, HelmError, type PullRequest } from "../../src/protocol/index.ts";
import {
	attentionLabel,
	parsePullRequestRef,
	pullRequestAttention,
	pullRequestUrls,
} from "../../src/protocol/pull-requests.ts";
import { renderAgentDigest, renderGlobalDigest } from "../../src/store/digest.ts";
import { tempHome, waitFor } from "../helpers.ts";
import { boot, type Harness } from "../supervisor/harness.ts";

const BARK = "https://github.com/Makisuo/bark/pull/67";
const isCode = (code: number) => (e: HelmError) => e.code === code;

/** bark #67 as `gh api graphql` returns it: a draft from a fork, CI green, clean. */
function barkNode(over: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		number: 67,
		title: "Debug Okta extension",
		url: BARK,
		state: "OPEN",
		isDraft: true,
		updatedAt: "2026-12-14T21:20:29Z",
		mergeable: "MERGEABLE",
		mergeStateStatus: "CLEAN",
		reviewDecision: "",
		commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] },
		reviewThreads: { nodes: [] },
		reviews: { nodes: [] },
		...over,
	};
}

const run = (name: string, conclusion: string | null) => ({
	__typename: "CheckRun",
	name,
	status: conclusion ? "COMPLETED" : "IN_PROGRESS",
	conclusion,
});

/** The PR's newest commit with its rollup and checks, as `barkNode` overrides. */
const ci = (oid: string, state: string, checks: Record<string, unknown>[] = []) => ({
	isDraft: false,
	commits: { nodes: [{ commit: { oid, statusCheckRollup: { state, contexts: { nodes: checks } } } }] },
});

const reviewThread = (login: string, body: string, at: string, resolved = false) => ({
	isResolved: resolved,
	path: "src/okta.ts",
	line: 12,
	comments: { nodes: [{ author: { __typename: "User", login }, body, createdAt: at }] },
	latest: { nodes: [{ author: { __typename: "User", login }, createdAt: at }] },
});

const body = (node: Record<string, unknown> | null) => ({
	data: { viewer: { login: "just-be-dev" }, p0: node === null ? null : { pullRequest: node } },
});

const barkRef = { repo: "Makisuo/bark", number: 67, url: BARK };

function gh(node: Record<string, unknown>): GhPull {
	const batch = parseBatch([barkRef], body(node));
	assert.ok(batch.ok);
	const pull = batch.pulls.get("makisuo/bark#67");
	assert.ok(pull && !("error" in pull));
	return pull;
}

function emptyDigest(pulls: PullRequest[] = []): Digest {
	return {
		headline: "",
		needsYou: [],
		inProgress: [],
		done: [],
		updatedAt: "2030-01-01T00:00:00Z",
		pullRequests: pulls,
	};
}

const registered = (): PullRequest =>
	registerPullRequest(undefined, { ...barkRef, threadId: "bark-3" }, "tool", "2030-01-01T09:00:00.000Z").pullRequest;

describe("pull requests: parsing and attention", () => {
	it("parses URLs, owner/name#n and repo+number; finds URLs in gh pr create output", () => {
		assert.deepEqual(parsePullRequestRef(`${BARK}/files`), barkRef);
		assert.deepEqual(parsePullRequestRef("Makisuo/bark#67"), barkRef);
		assert.deepEqual(parsePullRequestRef({ repo: "Makisuo/bark", number: 67 }), barkRef);
		assert.equal(parsePullRequestRef("https://github.com/Makisuo/bark/issues/67"), undefined);
		assert.equal(parsePullRequestRef({ repo: "bark", number: 67 }), undefined);
		const out = `Creating pull request for debug-okta-extension into main\n\n${BARK}\n`;
		assert.deepEqual(pullRequestUrls(`${out}${BARK}`), [barkRef]);
		assert.throws(() => validatePullRequestInput({ url: "https://example.com" }), /GitHub pull request/);
	});

	it("derives attention: changes and merge first, then draft, failing, conflict, waiting", () => {
		const a = (s: Parameters<typeof pullRequestAttention>[0]) => pullRequestAttention(s);
		assert.equal(a({ state: "merged" }), "merged");
		assert.equal(a({ state: "open", draft: true, unresolvedThreads: 2 }), "changes");
		assert.equal(a({ state: "open", review: "changes_requested" }), "changes");
		assert.equal(a({ state: "open", review: "approved", checks: "passing", mergeable: "clean" }), "merge");
		assert.equal(a({ state: "open", review: "approved", checks: "failing", mergeable: "clean" }), "failing");
		assert.equal(a({ state: "open", draft: true, checks: "passing", mergeable: "clean" }), "draft");
		assert.equal(a({ state: "open", mergeable: "conflict" }), "conflict");
		assert.equal(a({ state: "open", checks: "pending" }), "waiting");
		assert.equal(attentionLabel({ attention: "draft", checks: "passing" }), "draft · CI ✓");
		assert.equal(attentionLabel({ attention: "changes", unresolvedThreads: 3 }), "3 review comments");
	});

	it("parses the GraphQL batch: bark #67 is a green draft; own and bot comments do not count", () => {
		assert.match(
			batchQuery([barkRef]),
			/p0: repository\(owner: "Makisuo", name: "bark"\) \{ pullRequest\(number: 67\)/,
		);
		const pull = gh(
			barkNode({
				reviewThreads: {
					nodes: [
						reviewThread("just-be-dev", "note to self", "2026-12-15T01:00:00Z"),
						{ ...reviewThread("coderabbitai[bot]", "nit", "2026-12-15T02:00:00Z") },
						reviewThread("makisuo", "old", "2026-12-15T03:00:00Z", true),
					],
				},
			}),
		);
		assert.equal(pull.state, "open");
		assert.equal(pull.draft, true);
		assert.equal(pull.checks, "passing");
		assert.equal(pull.mergeable, "clean");
		assert.equal(pull.review, "none");
		assert.deepEqual(pull.threads, []);
		assert.equal(pull.activityAt, undefined);

		const missing = parseBatch([barkRef], {
			data: { viewer: { login: "x" }, p0: null },
			errors: [{ path: ["p0"], message: "Could not resolve to a Repository" }],
		});
		assert.ok(missing.ok);
		assert.deepEqual(missing.pulls.get("makisuo/bark#67"), { error: "Could not resolve to a Repository" });
		assert.deepEqual(parseBatch([barkRef], { errors: [{ message: "Bad credentials" }] }), {
			ok: false,
			error: "Bad credentials",
		});
	});
});

describe("pull requests: registering", () => {
	it("updates an entry with the same key, puts new ones on top, and drops the oldest closed one over the cap", () => {
		const first = registerPullRequest(undefined, { ...barkRef }, "detected", "t1");
		const again = registerPullRequest(
			first.pullRequests,
			{ repo: "makisuo/BARK", number: 67, url: BARK, note: "okta" },
			"tool",
			"t2",
		);
		assert.equal(again.pullRequests.length, 1);
		assert.equal(again.pullRequest.via, "tool");
		assert.equal(again.pullRequest.note, "okta");
		assert.equal(again.pullRequest.registeredAt, "t1");

		let list: PullRequest[] = [];
		for (let n = 1; n <= 20; n++) {
			list = registerPullRequest(
				list,
				{ repo: "o/r", number: n, url: `https://github.com/o/r/pull/${n}` },
				"tool",
				"t",
			).pullRequests;
		}
		list = list.map((p) => (p.number === 5 ? { ...p, state: "merged" as const } : p));
		list = registerPullRequest(
			list,
			{ repo: "o/r", number: 21, url: "https://github.com/o/r/pull/21" },
			"tool",
			"t",
		).pullRequests;
		assert.equal(list.length, 20);
		assert.equal(list[0]?.number, 21);
		assert.ok(!list.some((p) => p.number === 5), "the merged one went first");
		assert.ok(list.some((p) => p.number === 1));
	});
});

describe("pull requests: the gh pr create detector", () => {
	const ev = (event: Record<string, unknown>): PiChildEvent =>
		// SAFETY: test events carry only the fields the detector reads.
		({ type: "pi_event", event }) as unknown as PiChildEvent;

	it("registers the URL a gh pr create run prints, and nothing a run merely mentions", () => {
		const found: string[] = [];
		const d = new PrCreateDetector((threadId, pr) => found.push(`${threadId} ${pr.url}`));
		const end = (id: string, text: string, isError = false) =>
			ev({
				type: "tool_execution_end",
				toolCallId: id,
				toolName: "bash",
				isError,
				result: { content: [{ type: "text", text }] },
			});
		d.onEvent(
			"bark-3",
			ev({ type: "tool_execution_start", toolCallId: "a", toolName: "bash", args: { command: "gh pr view 66" } }),
		);
		d.onEvent("bark-3", end("a", "https://github.com/Makisuo/bark/pull/66"));
		d.onEvent(
			"bark-3",
			ev({
				type: "tool_execution_start",
				toolCallId: "b",
				toolName: "bash",
				args: { command: "git push -u fork HEAD && gh pr create --repo Makisuo/bark --draft --fill" },
			}),
		);
		d.onEvent("bark-3", end("b", `Creating pull request\n${BARK}\n`));
		d.onEvent(
			"bark-3",
			ev({ type: "tool_execution_start", toolCallId: "c", toolName: "bash", args: { command: "gh pr create" } }),
		);
		d.onEvent("bark-3", end("c", `pull request already exists: ${BARK}`, true));
		assert.deepEqual(found, [`bark-3 ${BARK}`]);
	});
});

describe("pull requests: a poll's transitions", () => {
	let ids = 0;
	const opts = (now = Date.parse("2030-01-02T09:00:00Z")) => ({ now, agentName: "Bark", newItemId: () => `n${++ids}` });
	const poll = (digest: Digest, node: Record<string, unknown>, now?: number) =>
		applyPoll(digest, new Map([["makisuo/bark#67", gh(node)]]), opts(now));

	it("a green draft is chip-only; a second identical poll changes nothing", () => {
		const out = poll(emptyDigest([registered()]), barkNode());
		assert.ok(out);
		const p = out.digest.pullRequests?.[0];
		assert.equal(p?.attention, "draft");
		assert.equal(p?.title, "Debug Okta extension");
		assert.deepEqual(out.digest.needsYou, []);
		assert.equal(poll(out.digest, barkNode()), undefined);
	});

	it("failing CI and conflicts stay chips, not needs-you items", () => {
		const failing = poll(
			emptyDigest([registered()]),
			barkNode({ isDraft: false, commits: { nodes: [{ commit: { statusCheckRollup: { state: "FAILURE" } } }] } }),
		);
		assert.equal(failing?.digest.pullRequests?.[0]?.attention, "failing");
		assert.deepEqual(failing?.digest.needsYou, []);
		const conflict = poll(emptyDigest([registered()]), barkNode({ isDraft: false, mergeable: "CONFLICTING" }));
		assert.equal(conflict?.digest.pullRequests?.[0]?.attention, "conflict");
		assert.deepEqual(conflict?.digest.needsYou, []);
	});

	it("a failing commit gives one message naming the PR, the checks and the thread", () => {
		const out = poll(
			emptyDigest([registered()]),
			barkNode(
				ci("aaaaaaaaaa", "FAILURE", [
					run("test", "FAILURE"),
					run("lint", "TIMED_OUT"),
					run("build", "SUCCESS"),
					run("e2e", null),
					{ __typename: "StatusContext", context: "deploy/preview", state: "ERROR" },
				]),
			),
		);
		assert.deepEqual(
			out?.failures.map((f) => f.text),
			[
				`[helm] CI failed on your pull request Makisuo/bark#67 "Debug Okta extension" <${BARK}> at commit aaaaaaa. Failing: test, lint (timed out), deploy/preview. 1 check is still running. It is the work of thread \`bark-3\`, which does not know: message it if this needs a fix. Helm says this once per commit.`,
			],
		);
		assert.deepEqual(out?.notes, []);
	});

	it("reruns and flapping of one commit are silent; each new failing commit gives one message", () => {
		let digest = emptyDigest([registered()]);
		const step = (oid: string, state: string) => {
			const out = poll(digest, barkNode(ci(oid, state, [run("test", state === "PENDING" ? null : state)])));
			if (out) digest = out.digest;
			return out?.failures.map((f) => f.commit) ?? [];
		};
		assert.deepEqual(step("a", "PENDING"), []);
		assert.deepEqual(step("a", "FAILURE"), ["a"]);
		assert.deepEqual(step("a", "FAILURE"), []);
		assert.deepEqual(step("a", "PENDING"), []);
		assert.deepEqual(step("a", "FAILURE"), [], "a rerun that fails again");
		assert.deepEqual(step("a", "SUCCESS"), []);
		assert.deepEqual(step("a", "FAILURE"), [], "flapping");
		assert.deepEqual(step("b", "FAILURE"), ["b"], "a new commit seen failing straight away");
		assert.deepEqual(step("a", "FAILURE"), [], "back to a commit it was told about");
		assert.deepEqual(step("c", "SUCCESS"), []);
	});

	it("merged and closed PRs give no CI message; one recorded as failing before the update is not news", () => {
		const failing = ci("a", "FAILURE", [run("test", "FAILURE")]);
		for (const state of ["MERGED", "CLOSED"]) {
			const out = poll(emptyDigest([registered()]), barkNode({ ...failing, state }));
			assert.deepEqual(out?.failures, []);
		}
		const old = poll(emptyDigest([{ ...registered(), checks: "failing" }]), barkNode(failing));
		assert.deepEqual(old?.failures, []);
		const next = poll(old!.digest, barkNode(ci("b", "FAILURE")));
		assert.match(next?.failures[0]?.text ?? "", /GitHub did not name the failing check/);
	});

	it("review comments raise one item with the threads; it rewords in place and leaves when they are resolved", () => {
		const t1 = reviewThread("makisuo", "Please keep the old fallback here.", "2026-12-15T10:00:00Z");
		const out = poll(emptyDigest([registered()]), barkNode({ reviewThreads: { nodes: [t1] } }));
		assert.ok(out);
		const item = out.digest.needsYou[0];
		assert.ok(item);
		assert.equal(item.text, 'PR #67 "Debug Okta extension": 1 review comment');
		assert.equal(item.link, BARK);
		assert.equal(item.threadId, "bark-3");
		assert.deepEqual(item.pullRequest, {
			repo: "Makisuo/bark",
			number: 67,
			url: BARK,
			attention: "changes",
			title: "Debug Okta extension",
			threadId: "bark-3",
		});
		assert.equal(item.options?.[0]?.label, "Ask Bark to address");
		assert.equal(item.context, "- src/okta.ts:12 @makisuo: Please keep the old fallback here.");
		assert.equal(out.digest.pullRequests?.[0]?.itemId, item.id);

		const t2 = reviewThread("makisuo", "And a test.", "2026-12-15T11:00:00Z");
		const more = poll(out.digest, barkNode({ reviewThreads: { nodes: [t1, t2] } }));
		assert.equal(more?.digest.needsYou.length, 1);
		assert.equal(more?.digest.needsYou[0]?.id, item.id);
		assert.equal(more?.digest.needsYou[0]?.text, 'PR #67 "Debug Okta extension": 2 review comments');

		const resolved = poll(
			more!.digest,
			barkNode({
				reviewThreads: {
					nodes: [
						{ ...t1, isResolved: true },
						{ ...t2, isResolved: true },
					],
				},
			}),
		);
		assert.deepEqual(resolved?.digest.needsYou, []);
		assert.equal(resolved?.dropped.size, 0, "resolved on GitHub counts as resolved, not dropped");
		assert.equal(resolved?.digest.pullRequests?.[0]?.itemId, undefined);
	});

	it("an item the agent resolved does not come back for the same comments, but does for new ones", () => {
		const t1 = reviewThread("makisuo", "Fix this.", "2026-12-15T10:00:00Z");
		const out = poll(emptyDigest([registered()]), barkNode({ reviewThreads: { nodes: [t1] } }));
		assert.ok(out);
		out.digest.needsYou = []; // the agent resolved it
		const same = poll(out.digest, barkNode({ reviewThreads: { nodes: [t1] } }));
		assert.deepEqual(same?.digest.needsYou ?? out.digest.needsYou, []);
		const reply = { ...t1, latest: { nodes: [{ author: { login: "makisuo" }, createdAt: "2026-12-16T10:00:00Z" }] } };
		const again = poll(same?.digest ?? out.digest, barkNode({ reviewThreads: { nodes: [reply] } }));
		assert.equal(again?.digest.needsYou.length, 1);
	});

	it("approved, green and clean raises ready to merge; merging resolves it, adds a done line and a note", () => {
		const ready = barkNode({ isDraft: false, reviewDecision: "APPROVED" });
		const out = poll(emptyDigest([registered()]), ready);
		assert.ok(out);
		const item = out.digest.needsYou[0];
		assert.equal(item?.text, 'PR #67 "Debug Okta extension" is approved and ready to merge');
		assert.equal(item?.pullRequest?.attention, "merge");
		assert.equal(item?.options, undefined);

		const merged = poll(out.digest, { ...ready, state: "MERGED" });
		assert.ok(merged);
		assert.deepEqual(merged.digest.needsYou, []);
		assert.equal(merged.dropped.size, 0);
		const p = merged.digest.pullRequests?.[0];
		assert.equal(p?.attention, "merged");
		assert.equal(p?.closedAt, "2030-01-02T09:00:00.000Z");
		assert.equal(merged.digest.done[0]?.text, "Merged PR #67 (Makisuo/bark)");
		assert.match(merged.notes[0]?.text ?? "", /was merged/);
		assert.equal(poll(merged.digest, { ...ready, state: "MERGED" }), undefined, "no second done line");
	});

	it("closing without merge drops the item; old merged and closed ones are pruned", () => {
		const out = poll(emptyDigest([registered()]), barkNode({ isDraft: false, reviewDecision: "APPROVED" }));
		const closed = poll(out!.digest, barkNode({ state: "CLOSED" }));
		assert.ok(closed);
		assert.equal(closed.dropped.size, 1);
		assert.match(closed.notes[0]?.text ?? "", /closed without merging/);
		const later = applyPoll(closed.digest, new Map(), opts(Date.parse("2030-03-01T00:00:00Z")));
		assert.deepEqual(later?.digest.pullRequests, []);
	});

	it("a PR GitHub cannot read keeps its state and says why", () => {
		const out = applyPoll(
			emptyDigest([registered()]),
			new Map([["makisuo/bark#67", { error: "gh is not logged in" }]]),
			opts(),
		);
		assert.equal(out?.digest.pullRequests?.[0]?.error, "gh is not logged in");
		assert.equal(out?.digest.pullRequests?.[0]?.attention, "unknown");
	});

	it("caps the threads context", () => {
		const many = Array.from({ length: 40 }, (_, i) => ({ path: "a.ts", line: i, author: "r", body: "x".repeat(200) }));
		const text = threadsContext(many);
		assert.ok(text.length <= 2000);
		assert.match(text, /more on GitHub$/);
	});

	it("the answer to Ask to address carries the PR and its threads to the agent", () => {
		const text = needsYouAnswerMessage(
			{
				id: "n1",
				text: "PR #67: 1 review comment",
				context: "- a.ts:1 @r: fix",
				pullRequest: { repo: "Makisuo/bark", number: 67, url: BARK, attention: "changes", threadId: "bark-3" },
			},
			{ option: "Ask Bark to address" },
		);
		assert.match(text, /Makisuo\/bark#67 <https:\/\/github.com\/Makisuo\/bark\/pull\/67> \(thread `bark-3`\)/);
		assert.match(text, /- a\.ts:1 @r: fix/);
	});

	it("DIGEST.md lists the pull requests", () => {
		const p = { ...registered(), attention: "draft" as const, checks: "passing" as const, title: "Okta" };
		const text = renderAgentDigest("Bark", emptyDigest([p]));
		assert.match(text, /Makisuo\/bark#67 "Okta": draft · CI ✓/);
		const merged = { ...p, number: 66, state: "merged" as const, attention: "merged" as const };
		const global = renderGlobalDigest([
			{
				agentId: "bark",
				name: "Bark",
				state: "active",
				running: 0,
				needsInput: 0,
				agentThreadState: "idle",
				digest: emptyDigest([p, merged]),
			},
		]);
		assert.match(global, /Pull requests:\n- Makisuo\/bark#67 "Okta": draft · CI ✓/);
		assert.doesNotMatch(global, /#66/, "the global digest lists open PRs only");
	});
});

/** A `gh` that answers from `node` (null: GitHub does not know the PR), or fails. */
class FakeGh implements GhClient {
	node: Record<string, unknown> | null = barkNode();
	fail: string | undefined;
	calls = 0;
	async pulls(refs: Parameters<GhClient["pulls"]>[0]): Promise<GhBatch> {
		this.calls++;
		if (this.fail) return { ok: false, error: this.fail };
		return parseBatch(refs, body(this.node));
	}
}

describe("pull requests: helmd", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness | undefined;

	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-pulls-"));
	});
	afterEach(async () => {
		await h?.close();
		h = undefined;
		cleanup();
	});

	async function setup() {
		const world = new FakePiWorld();
		const fake = new FakeGh();
		const clock = new ManualClock();
		h = await boot(home, { world, clock, plugins: [pullsPlugin({ gh: fake })] });
		await h.client.request("agent.create", { name: "Bark", purpose: "p", firstMessage: "hi" });
		await waitFor(() => h?.supervisor.thread("bark-agent").state === "idle");
		const { thread } = await h.client.request("thread.start", { agentId: "bark", name: "Okta", task: "t" });
		const threadClient = await h.child("thread", thread.id);
		const agent = await h.child("agent", "bark-agent");
		return { h, world, fake, clock, threadClient, agent, threadId: thread.id };
	}

	it("a thread registers its PR on its own agent; the poller raises and resolves the item", async () => {
		const { h, fake, threadClient, agent, threadId } = await setup();
		const result = await threadClient.request("digest.pullRequest", { set: { url: BARK } });
		assert.equal(result.pullRequest?.threadId, threadId);
		assert.equal(result.pullRequest?.attention, "unknown");
		await assert.rejects(
			threadClient.request("digest.pullRequest", { agentId: "other", set: { url: BARK } }),
			isCode(ErrorCode.Forbidden),
		);
		// A digest_set by the agent keeps the helmd-owned list.
		await agent.request("digest.set", { digest: { headline: "x", needsYou: [], inProgress: [], done: [] } });
		assert.equal(h.digests.current("bark").pullRequests?.length, 1);

		const pulls = pullsOf(h.ctx);
		assert.ok(pulls);
		await pulls.poll(true);
		assert.equal(h.digests.current("bark").pullRequests?.[0]?.attention, "draft");
		assert.equal(h.digests.current("bark").needsYou.length, 0);

		const changes = h.eventsOf("digest.changed").length;
		await pulls.poll(true);
		assert.equal(h.eventsOf("digest.changed").length, changes, "an unchanged poll writes nothing");

		fake.node = barkNode({ isDraft: false, reviewDecision: "APPROVED" });
		await pulls.poll(true);
		const item = h.digests.current("bark").needsYou[0];
		assert.equal(item?.pullRequest?.attention, "merge");

		// "Not now": the item goes without a message to the agent, and the same state does not raise it again.
		const dismissed = await h.client.request("digest.pullRequest", { agentId: "bark", dismiss: BARK });
		assert.equal(dismissed.dismissed, true);
		assert.deepEqual(h.digests.current("bark").needsYou, []);
		await pulls.poll(true);
		assert.deepEqual(h.digests.current("bark").needsYou, []);
		fake.node = barkNode({ isDraft: false, reviewDecision: "APPROVED", mergeStateStatus: "BLOCKED" });
		await pulls.poll(true);
		fake.node = barkNode({ isDraft: false, reviewDecision: "APPROVED" });
		await pulls.poll(true);
		const back = h.digests.current("bark").needsYou[0];
		assert.equal(back?.pullRequest?.attention, "merge", "a new transition into merge raises it again");

		fake.node = barkNode({ isDraft: false, reviewDecision: "APPROVED", state: "MERGED" });
		await pulls.poll(true);
		const digest = h.digests.current("bark");
		assert.deepEqual(digest.needsYou, []);
		assert.equal(digest.done[0]?.text, "Merged PR #67 (Makisuo/bark)");
		const event = await h.event("digest.changed", (e) => (e.resolved ?? []).some((r) => r.itemId === back?.id));
		assert.equal(event.resolved?.[0]?.outcome, "resolved");

		const removed = await agent.request("digest.pullRequest", { remove: "Makisuo/bark#67" });
		assert.equal(removed.removed, true);
		assert.equal(h.digests.current("bark").pullRequests, undefined);
	});

	it("the detector registers a gh pr create run on the thread's agent", async () => {
		const { h, threadId } = await setup();
		const pulls = pullsOf(h.ctx);
		assert.ok(pulls);
		const ev = (event: Record<string, unknown>): PiChildEvent =>
			// SAFETY: test events carry only the fields the detector reads.
			({ type: "pi_event", event }) as unknown as PiChildEvent;
		pulls.detector.onEvent(
			threadId,
			ev({ type: "tool_execution_start", toolCallId: "x", toolName: "bash", args: { command: "gh pr create --fill" } }),
		);
		pulls.detector.onEvent(
			threadId,
			ev({
				type: "tool_execution_end",
				toolCallId: "x",
				toolName: "bash",
				result: { content: [{ type: "text", text: BARK }] },
			}),
		);
		const p = h.digests.current("bark").pullRequests?.[0];
		assert.equal(p?.via, "detected");
		assert.equal(p?.threadId, threadId);
	});

	it("failing CI wakes the agent once per commit, also across a restart; passing and removed PRs do not", async () => {
		const first = await setup();
		const { world, fake, clock, threadId } = first;
		const told = () =>
			world.children
				.filter((c) => c.options.env?.HELM_ROLE === "agent")
				.flatMap((c) => c.received)
				.filter((m) => m.text.includes("CI failed on your pull request")).length;
		const settle = async () => {
			await new Promise((r) => setTimeout(r, 50));
			await waitFor(() => h?.supervisor.thread("bark-agent").state === "idle");
		};
		const see = async (over: Record<string, unknown>) => {
			fake.node = barkNode(over);
			await pullsOf(h!.ctx)!.poll(true);
			await settle();
		};
		const failing = (oid: string) => ci(oid, "FAILURE", [run("test", "FAILURE")]);
		await first.threadClient.request("digest.pullRequest", { set: { url: BARK } });

		await see(ci("a", "SUCCESS", [run("test", "SUCCESS")]));
		assert.equal(told(), 0, "passing wakes nobody");
		await see(failing("b"));
		assert.equal(told(), 1);
		await see(ci("b", "PENDING", [run("test", null)]));
		await see(failing("b"));
		assert.equal(told(), 1, "a rerun of the same commit");

		await h?.close();
		h = await boot(home, { world, clock, plugins: [pullsPlugin({ gh: fake })] });
		await see(failing("b"));
		assert.equal(told(), 1, "a restart does not repeat it");
		await see(failing("c"));
		assert.equal(told(), 2, "a new failing commit");
		assert.equal(h.digests.current("bark").pullRequests?.[0]?.threadId, threadId);

		// Removed while GitHub is being asked: nothing is sent.
		const agent = await h.child("agent", "bark-agent");
		const answer = fake.pulls.bind(fake);
		fake.pulls = async (refs) => {
			await agent.request("digest.pullRequest", { remove: "Makisuo/bark#67" });
			return answer(refs);
		};
		await see(failing("d"));
		assert.equal(told(), 2, "a removed PR");
	});

	it("a message helmd could not take while stopping goes out after the next start", async () => {
		const { h, fake, threadClient } = await setup();
		await threadClient.request("digest.pullRequest", { set: { url: BARK } });
		fake.node = barkNode(ci("a", "FAILURE", [run("test", "FAILURE")]));
		const sent: string[] = [];
		const deliver = h.supervisor.deliver;
		h.supervisor.deliver = async () => {
			throw new HelmError(ErrorCode.Unavailable, "helmd is shutting down");
		};
		const pulls = pullsOf(h.ctx);
		assert.ok(pulls);
		await pulls.poll(true);
		await waitFor(() => h.digests.current("bark").pullRequests?.[0]?.ciFailedCommits?.length === 0);
		h.supervisor.deliver = async (threadId, input) => {
			sent.push(`${threadId} ${input.source} ${input.hold}`);
			return "started";
		};
		await pulls.poll(true);
		h.supervisor.deliver = deliver;
		assert.deepEqual(sent, ["bark-agent system true"]);
	});

	it("a logged-out gh marks the PRs and backs off", async () => {
		const { h, fake, threadClient } = await setup();
		await threadClient.request("digest.pullRequest", { set: { url: BARK } });
		fake.fail = "gh is not logged in";
		const pulls = pullsOf(h.ctx);
		assert.ok(pulls);
		await pulls.poll(true);
		assert.equal(h.digests.current("bark").pullRequests?.[0]?.error, "gh is not logged in");
		const calls = fake.calls;
		await pulls.poll(true);
		assert.equal(fake.calls, calls, "backing off");
	});
});
