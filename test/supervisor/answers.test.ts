/**
 * An agent's answer to the user reaches Orchestrator whatever arrives while it writes it: a `[helm]`
 * note waits for the next run, and a message Pi takes up after the answer (a CI failure, another
 * user message) gets a turn of its own instead of replacing it.
 */

import assert from "node:assert/strict";
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import type { HelmClient } from "../../src/client/index.ts";
import { type GhClient, parsePull } from "../../src/daemon/pulls/gh.ts";
import { pullsOf, pullsPlugin } from "../../src/daemon/pulls/index.ts";
import { interpretEvent } from "../../src/extension/dispatch/events.ts";
import { DispatchState } from "../../src/extension/dispatch/state.ts";
import { FakePiWorld, type FakeReply, type FakeTurnInput } from "../../src/pi-child/fake.ts";
import { RpcPiChild } from "../../src/pi-child/index.ts";
import type { PiChildFactory } from "../../src/pi-child/types.ts";
import { deferred, tempHome, waitFor } from "../helpers.ts";
import { boot, type Harness, roleOf } from "./harness.ts";

const PR = "https://github.com/me/repo/pull/3";

/** GitHub with the one pull request, open until `merged`. */
class OnePull implements GhClient {
	merged = false;
	async pulls() {
		const node = { number: 3, title: "Rename", url: PR, state: this.merged ? "MERGED" : "OPEN", isDraft: false };
		return { ok: true as const, pulls: new Map([["me/repo#3", parsePull(node, "me")]]) };
	}
}

describe("supervisor: the answer to the user survives what arrives mid-run", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness | undefined;
	/** What the agent's Pi got, one entry per model turn. */
	let turns: string[];
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-answers-"));
		turns = [];
	});
	afterEach(async () => {
		await h?.close();
		h = undefined;
		cleanup();
	});

	const start = async (agentTurn: (text: string, agent: HelmClient) => FakeReply | Promise<FakeReply>) => {
		let agent: HelmClient | undefined;
		const gh = new OnePull();
		const world = new FakePiWorld({
			respond: async ({ text, child }: FakeTurnInput) => {
				if (roleOf(child) === "thread") return "thread result";
				if (!agent) return "ready";
				turns.push(text);
				return agentTurn(text, agent);
			},
		});
		h = await boot(home, { world, plugins: [pullsPlugin({ gh })] });
		await h.client.request("agent.create", { name: "Board", purpose: "p" });
		await waitFor(() => idle());
		agent = await h.child("agent", "board-agent");
		return { h, gh, agent };
	};
	const idle = () => h?.supervisor.thread("board-agent").state === "idle";
	const send = (text: string, messageId: string) =>
		h!.client.request("agent.send", { agentId: "board", text, messageId });
	const replies = () => h!.eventsOf("agent.reply").filter((e) => e.text !== "ready");
	/** Every turn's reply has reached this client: helmd is idle a moment before its events arrive here. */
	const answered = () => replies().length === turns.length && idle();
	/** The replies Orchestrator shows the user. */
	const shown = () => {
		const state = new DispatchState();
		return replies().flatMap((e) =>
			interpretEvent(e, state, false).flatMap((d) => (d.type === "reply" ? [d.details.text] : [])),
		);
	};
	/** A thread whose report the agent has read, with a tracked pull request. */
	const threadWithPull = async (agent: HelmClient, worktree?: string) => {
		await agent.request("thread.start", { name: "Rename", task: "rename it", worktree: false });
		await waitFor(() => turns.some((t) => t.includes("Thread report")) && answered());
		if (worktree) {
			mkdirSync(worktree, { recursive: true });
			h!.supervisor.updateThread("board-1", {
				worktree: { path: worktree, branch: "b", repo: home, baseBranch: "main" },
			});
		}
		await agent.request("digest.pullRequest", { set: { url: PR, threadId: "board-1" } });
		await pullsOf(h!.ctx)?.poll(true);
		turns.length = 0;
	};

	it("the user picks merge, the poll sees the merge mid-run: the real answer is published, with no extra turn", async () => {
		const { h, gh, agent } = await start(async (text, agent) => {
			if (!text.includes("Approve: PR and merge")) return "noted";
			gh.merged = true;
			await pullsOf(h.ctx)?.poll(true);
			// The note is made while the task is open; the agent closes it afterwards, in the same run.
			await waitFor(() => h.supervisor.pendingFor("board-agent").deferred.length === 1);
			await agent.request("thread.archive", { threadId: "board-1" });
			return "The rename is merged into `main`.";
		});
		await threadWithPull(agent);
		const merge = "Approve: PR and merge";
		await agent.request("digest.needsYou", {
			add: { id: "ship", text: "Merge the rename?", options: [{ label: merge }] },
		});
		const before = replies().length;
		await h.client.request("needsYou.answer", { itemId: "ship", option: merge });
		await waitFor(() => replies().length > before && idle());

		const [reply] = replies().slice(before);
		assert.equal(reply?.text, "The rename is merged into `main`.");
		assert.equal(reply?.inReplyToUser, true);
		assert.equal(turns.length, 1, JSON.stringify(turns));

		// The note was made while the task was open and is moot by the next run.
		await send("next", "n1");
		await h.event("agent.reply", (e) => e.inReplyTo === "n1");
		assert.deepEqual(turns.slice(1), ["next"]);
		assert.equal(replies().length, before + 2);
		assert.equal(h.digests.current("board").done[0]?.text, "Merged PR #3 (me/repo)");
	});

	it("a merge note goes out with the next run while something is left to close", async () => {
		const worktree = join(home, "wt");
		const { h, gh, agent } = await start(() => "noted");
		await threadWithPull(agent, worktree);
		// Archived, but its worktree is still there.
		await agent.request("thread.archive", { threadId: "board-1" });
		gh.merged = true;
		await pullsOf(h.ctx)?.poll(true);
		await waitFor(() => h.supervisor.pendingFor("board-agent").deferred.length === 1);
		assert.deepEqual(turns, [], "it wakes nobody");
		await send("next", "n1");
		await h.event("agent.reply", (e) => e.inReplyTo === "n1");
		assert.match(turns[0] ?? "", /me\/repo#3 was merged[\s\S]*next/);
	});

	it("no merge note for work that is closed already", async () => {
		const { h, gh, agent } = await start(() => "noted");
		await threadWithPull(agent);
		await agent.request("thread.archive", { threadId: "board-1" });
		gh.merged = true;
		await pullsOf(h.ctx)?.poll(true);
		assert.equal(h.digests.current("board").done[0]?.text, "Merged PR #3 (me/repo)");
		await send("next", "n1");
		await h.event("agent.reply", (e) => e.inReplyTo === "n1");
		assert.deepEqual(turns, ["next"]);
	});

	it("a message queued behind the answer gets its own reply, which is not the user's answer", async () => {
		const hold = deferred();
		const { h } = await start(async (text) => {
			if (text !== "question") return "Nothing to do.";
			await hold.promise;
			return "The answer.";
		});
		await send("question", "q1");
		await h.supervisor.deliver("board-agent", { text: "[helm] CI failed", source: "system" });
		hold.resolve();
		await waitFor(() => turns.length === 2 && answered());
		assert.deepEqual(
			replies().map((e) => [e.text, e.inReplyToUser, e.inReplyTo]),
			[
				["The answer.", true, "q1"],
				["Nothing to do.", false, undefined],
			],
		);
		assert.deepEqual(shown(), ["The answer."]);
	});

	it("needs-you changes count for the turn that made them", async () => {
		const hold = deferred();
		const { h } = await start(async (text, agent) => {
			if (text === "question") {
				await hold.promise;
				await agent.request("digest.needsYou", { add: { text: "Sign in once?" } });
				return "The answer.";
			}
			return "Nothing to do.";
		});
		await send("question", "q1");
		await h.supervisor.deliver("board-agent", { text: "[helm] CI failed", source: "system" });
		hold.resolve();
		await waitFor(() => turns.length === 2 && answered());
		assert.deepEqual(
			replies().map((e) => e.needsYouChanged),
			[true, false],
		);
		assert.deepEqual(shown(), ["The answer."]);
	});

	it("a thread report that arrives mid-run waits for the next run, and answers the open question there", async () => {
		const reported = deferred();
		const { h } = await start(async (text, agent) => {
			if (text === "question") {
				await agent.request("thread.start", { name: "Lookup", task: "look", worktree: false });
				await reported.promise;
				return "Checking with a thread.";
			}
			return "It is 42.";
		});
		await send("question", "q1");
		await waitFor(() => h.supervisor.pendingFor("board-agent").reports.length === 1);
		reported.resolve();
		await waitFor(() => turns.length === 2 && answered());
		assert.deepEqual(
			replies().map((e) => [e.text, e.question?.status]),
			[
				["Checking with a thread.", "open"],
				["It is 42.", "answered"],
			],
		);
		assert.deepEqual(shown(), ["Checking with a thread.", "It is 42."]);
		assert.deepEqual(h.supervisor.questions.list("board"), []);
	});

	it("an answered message is not answered again after a stop or a restart in the turn behind it", async () => {
		const hold = deferred();
		const { h: first } = await start(async (text) => {
			if (text === "question") {
				await hold.promise;
				return "The answer.";
			}
			return { text: "Nothing to do.", delayMs: 60_000 };
		});
		for (const id of ["q1", "q2"]) {
			await send("question", id);
			await first.supervisor.deliver("board-agent", { text: "[helm] CI failed", source: "system" });
			hold.resolve();
			await first.event("agent.reply", (e) => e.inReplyTo === id);
			assert.equal(first.supervisor.pendingFor("board-agent").runUserIds, undefined);
			if (id === "q1") await first.client.request("thread.stop", { threadId: "board-agent" });
		}
		assert.deepEqual(shown(), ["The answer.", "The answer."]);
		await first.close();
		h = await boot(home, { world: new FakePiWorld({ respond: () => "Back." }) });
		await waitFor(() => h?.eventsOf("agent.reply").some((e) => e.text === "Back.") === true);
		assert.equal(h.eventsOf("agent.reply").find((e) => e.text === "Back.")?.inReplyToUser, false);
	});

	it("over Pi's protocol: messages steered into the turn share its answer, the one queued behind gets its own", async () => {
		const pi = fileURLToPath(new URL("../fixtures/fake-pi.ts", import.meta.url));
		chmodSync(pi, 0o755);
		const factory: PiChildFactory = (options) => new RpcPiChild({ ...options, command: pi });
		h = await boot(home, { world: Object.assign(new FakePiWorld(), { factory }) });
		await h.client.request("agent.create", { name: "Board", purpose: "p" });
		await h.event("agent.reply");
		await waitFor(() => idle());
		const before = h.eventsOf("agent.reply").length;
		const request = (text: string, messageId: string, mode: "queue" | "steer") =>
			h!.client.request("agent.send", { agentId: "board", text, messageId, mode });
		await request("tool", "u1", "queue");
		assert.equal((await request("also this", "u2", "steer")).delivery, "steered");
		assert.equal((await request("and then", "u3", "queue")).delivery, "queued");
		await h.event("agent.reply", (e) => e.inReplyTo === "u3");
		assert.deepEqual(
			h
				.eventsOf("agent.reply")
				.slice(before)
				.map((e) => [e.text, e.inReplyToAll ?? e.inReplyTo]),
			[
				["tool done", ["u1", "u2"]],
				["echo: and then", "u3"],
			],
		);
	});
});
