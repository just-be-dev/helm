/**
 * Handoffs between agents (DESIGN.md "Handoffs"): `agent.handoff` writes the file into the
 * receiver's Drive, delivers it as a `[helm]` message and publishes `agent.handoff`;
 * `agent.handoffRequest` asks the source agent to do it.
 */

import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, it } from "node:test";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import { ErrorCode, type HelmError } from "../../src/protocol/index.ts";
import { deferred, tempHome, waitFor } from "../helpers.ts";
import { boot, type Harness } from "./harness.ts";

const userTexts = (h: Harness, agentId: string): string[] =>
	h.world
		.history(h.ctx.store.sessionFileFor(agentId, `${agentId}-agent`))
		.filter((item) => item.role === "user")
		.map((item) => item.text);

async function rejects(p: Promise<unknown>, code: number, match?: RegExp): Promise<void> {
	await assert.rejects(p, (error: HelmError) => {
		assert.equal(error.code, code);
		if (match) assert.match(error.message, match);
		return true;
	});
}

describe("supervisor: handoffs between agents", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness | undefined;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-hof-"));
	});
	afterEach(async () => {
		await h?.close();
		h = undefined;
		cleanup();
	});

	async function twoAgents(world = new FakePiWorld()): Promise<Harness> {
		const harness = await boot(home, { world });
		await harness.client.request("agent.create", { name: "Research", purpose: "compare tools" });
		await harness.client.request("agent.create", { name: "Board", purpose: "the board app" });
		await waitFor(
			() =>
				harness.supervisor.thread("research-agent").state === "idle" &&
				harness.supervisor.thread("board-agent").state === "idle",
		);
		return harness;
	}

	it("agent.handoff writes the file to the receiver's Drive, delivers it and publishes agent.handoff", async () => {
		h = await twoAgents();
		const research = await h.child("agent", "research-agent");
		try {
			const result = await research.request("agent.handoff", {
				to: "Board",
				title: "Gatehouse vs Pomerium",
				body: "Gatehouse wins: simpler config.\n\nSources: notes.md",
				refs: ["~/notes.md", "helm://artifact/research/a1"],
			});
			const hand = result.handoff;
			assert.equal(hand.fromAgentId, "research");
			assert.equal(hand.toAgentId, "board");
			assert.equal(hand.sourceThreadId, "research-agent");
			assert.deepEqual(hand.refs, ["~/notes.md", "helm://artifact/research/a1"]);
			assert.equal(result.delivery, "started");

			// The file: front matter, then the body.
			const dir = h.ctx.store.agentPaths("board").handoffs;
			assert.equal(hand.path.startsWith(dir), true);
			assert.deepEqual(readdirSync(dir), [`${hand.id}.md`]);
			const file = readFileSync(hand.path, "utf8");
			assert.match(file, /^---\n/);
			assert.match(file, /from: research/);
			assert.match(file, /Gatehouse wins: simpler config\./);
			assert.match(hand.id, /research-gatehouse-vs-pomerium$/);

			// The receiver gets a [helm] message that names the sender and the file, not as the user.
			await waitFor(() => userTexts(h!, "board").some((t) => t.startsWith("[helm] Handoff from Research")));
			const delivered = userTexts(h, "board").find((t) => t.startsWith("[helm] Handoff from Research"))!;
			assert.match(delivered, /Gatehouse wins/);
			assert.ok(delivered.includes(hand.path));
			const msg = h.eventsOf("agent.message").find((e) => e.messageId === hand.messageId);
			assert.equal(msg?.agentId, "board");
			assert.notEqual(msg?.source, "user");

			const events = h.eventsOf("agent.handoff");
			assert.equal(events.length, 1);
			assert.equal(events[0]?.agentId, "board");
			assert.equal(events[0]?.fromAgentId, "research");
			assert.deepEqual(events[0]?.handoff, hand);
		} finally {
			research.close();
		}
	});

	it("refuses a handoff to itself, to an unknown or archived agent, and bad input", async () => {
		h = await twoAgents();
		await h.client.request("agent.create", { name: "Old", purpose: "gone" });
		await waitFor(() => h?.supervisor.thread("old-agent").state === "idle");
		await h.client.request("agent.archive", { agentId: "old" });
		const research = await h.child("agent", "research-agent");
		try {
			const base = { title: "t", body: "b" };
			await rejects(research.request("agent.handoff", { ...base, to: "research" }), ErrorCode.InvalidParams, /itself/);
			await rejects(research.request("agent.handoff", { ...base, to: "nobody" }), ErrorCode.NotFound);
			await rejects(research.request("agent.handoff", { ...base, to: "old" }), ErrorCode.InvalidState, /archived/);
			await rejects(research.request("agent.handoff", { to: "board", title: " ", body: "b" }), ErrorCode.InvalidParams);
			await rejects(
				research.request("agent.handoff", { to: "board", title: "x".repeat(201), body: "b" }),
				ErrorCode.InvalidParams,
			);
			// A thread cannot hand off; only agents can.
			await rejects(h.client.request("agent.handoff", { to: "board", ...base }), ErrorCode.Forbidden);
			assert.equal(existsSync(h.ctx.store.agentPaths("board").handoffs), true);
			assert.deepEqual(readdirSync(h.ctx.store.agentPaths("board").handoffs), []);
			assert.equal(h.eventsOf("agent.handoff").length, 0);
		} finally {
			research.close();
		}
	});

	it("queues the handoff while the receiver is busy", async () => {
		const world = new FakePiWorld();
		h = await twoAgents(world);
		const hold = deferred();
		world.respond = async ({ text }) => {
			if (text === "long job") await hold.promise;
			return `ok: ${text.slice(0, 20)}`;
		};
		await h.client.request("agent.send", { agentId: "board", text: "long job", messageId: "m1" });
		await waitFor(() => h?.supervisor.thread("board-agent").state === "running");
		const research = await h.child("agent", "research-agent");
		try {
			const result = await research.request("agent.handoff", { to: "board", title: "Findings", body: "details" });
			assert.equal(result.delivery, "queued");
			assert.equal(existsSync(result.handoff.path), true);
			hold.resolve();
			await waitFor(() => userTexts(h!, "board").some((t) => t.startsWith("[helm] Handoff from Research")));
		} finally {
			research.close();
		}
	});

	it("agent.handoffRequest asks the source agent to hand off, as the user", async () => {
		h = await twoAgents();
		const sent = await h.client.request("agent.handoffRequest", {
			from: "@research",
			to: "board",
			about: "the auth tool comparison",
			title: "Auth tools",
			messageId: "u1",
		});
		assert.equal(sent.agentId, "research");
		assert.equal(sent.toAgentId, "board");
		await waitFor(() => userTexts(h!, "research").some((t) => t.includes("hand off to Board")));
		const asked = userTexts(h, "research").find((t) => t.includes("hand off to Board"))!;
		assert.match(asked, /the auth tool comparison/);
		assert.match(asked, /agent_handoff/);
		const msg = h.eventsOf("agent.message").find((e) => e.messageId === "u1");
		assert.equal(msg?.agentId, "research");
		assert.equal(msg?.source, "user");

		await rejects(
			h.client.request("agent.handoffRequest", { from: "research", to: "research", about: "x" }),
			ErrorCode.InvalidParams,
		);
		await rejects(
			h.client.request("agent.handoffRequest", { from: "nobody", to: "board", about: "x" }),
			ErrorCode.NotFound,
		);
	});
});
