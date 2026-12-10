/**
 * Agents creating agents (`agent_create` → `agent.create` from an agent connection): the user's
 * creation path, plus the creator recorded on the new agent, a `[helm]` first message naming it,
 * refused taken or archived names, and a daily cap.
 */

import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { AGENT_CREATES_PER_DAY, ErrorCode, type HelmError } from "../../src/protocol/index.ts";
import type { HelmEvent } from "../../src/protocol/index.ts";
import { tempHome, waitFor } from "../helpers.ts";
import { boot, type Harness } from "./harness.ts";

/** Timestamps differ between the two Drives. */
const STAMP = /\d{4}-\d\d-\d\dT[\d:.]+Z/gu;

function files(dir: string): string[] {
	const out: string[] = [];
	const walk = (d: string) => {
		for (const name of readdirSync(d)) {
			const p = join(d, name);
			if (statSync(p).isDirectory()) walk(p);
			else out.push(relative(dir, p));
		}
	};
	walk(dir);
	return out.sort();
}

describe("supervisor: agents creating agents", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness | undefined;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-acr-"));
	});
	afterEach(async () => {
		await h?.close();
		h = undefined;
		cleanup();
	});

	async function withAssistant(): Promise<Harness> {
		const harness = await boot(home);
		await harness.client.request("agent.create", { name: "Assistant", purpose: "helps the user" });
		await waitFor(() => harness.supervisor.thread("assistant-agent").state === "idle");
		return harness;
	}

	it("creates the agent like the user's path, records the creator and delivers the brief", async () => {
		h = await withAssistant();
		const events: HelmEvent[] = [];
		await h.client.subscribe({}, (e) => events.push(e));
		const assistant = await h.child("agent", "assistant-agent");
		const result = await assistant.request("agent.create", {
			name: "Malleable",
			purpose: "A moonframe-like framework built on effect-rune.",
			firstMessage: "Start by reading moonframe's README and sketch the API.",
			userRequest: "I want to make a similar framework to moonframe using effect-rune",
		});
		const agent = result.agent;
		assert.equal(agent.id, "malleable");
		assert.deepEqual(agent.createdBy, { agentId: "assistant", name: "Assistant" });
		assert.ok(result.delivery);
		assert.deepEqual(h.ctx.store.getAgent("malleable")?.createdBy, { agentId: "assistant", name: "Assistant" });

		// The Drive matches one the user creates (same files, same text but for the name and purpose).
		await h.client.request("agent.create", {
			name: "Userpath",
			purpose: "A moonframe-like framework built on effect-rune.",
		});
		const mine = h.ctx.store.agentPaths("malleable").drive;
		const theirs = h.ctx.store.agentPaths("userpath").drive;
		assert.deepEqual(files(mine), files(theirs));
		for (const f of files(mine)) {
			const a = readFileSync(join(mine, f), "utf8")
				.replaceAll("Malleable", "X")
				.replaceAll("malleable", "x")
				.replace(STAMP, "");
			const b = readFileSync(join(theirs, f), "utf8")
				.replaceAll("Userpath", "X")
				.replaceAll("userpath", "x")
				.replace(STAMP, "");
			assert.equal(a, b, f);
		}

		// The first message: a [helm] note naming the creator, quoting the request, with the brief.
		await waitFor(() => h!.world.history(h!.ctx.store.sessionFileFor("malleable", "malleable-agent")).length > 0);
		const first = h.world
			.history(h.ctx.store.sessionFileFor("malleable", "malleable-agent"))
			.find((m) => m.role === "user")?.text;
		assert.ok(first);
		assert.match(first, /^\[helm\] You are the new agent "Malleable"/);
		assert.match(first, /The agent Assistant \(`assistant`\) created you/);
		assert.match(first, /> I want to make a similar framework to moonframe using effect-rune/);
		assert.match(first, /Start by reading moonframe's README/);
		await waitFor(() =>
			events.some((e) => e.type === "agent.changed" && e.change === "created" && e.agentId === "malleable"),
		);
		const created = events.find((e) => e.type === "agent.changed" && e.agentId === "malleable");
		assert.equal(created?.type === "agent.changed" && created.agent.createdBy?.agentId, "assistant");
	});

	it("refuses an existing or archived name, suggesting to restore the archived one", async () => {
		h = await withAssistant();
		await h.client.request("agent.create", { name: "Board", purpose: "p" });
		await h.client.request("agent.create", { name: "Old", purpose: "q" });
		await h.client.request("agent.archive", { agentId: "old" });
		const assistant = await h.child("agent", "assistant-agent");
		await assert.rejects(assistant.request("agent.create", { name: "board", purpose: "x" }), (e: HelmError) => {
			assert.equal(e.code, ErrorCode.Conflict);
			assert.match(e.message, /already agent board's name/);
			return true;
		});
		await assert.rejects(assistant.request("agent.create", { name: "Old", purpose: "x" }), (e: HelmError) => {
			assert.equal(e.code, ErrorCode.Conflict);
			assert.match(e.message, /archived agent old; restore it/);
			return true;
		});
	});

	it(`caps creation at ${AGENT_CREATES_PER_DAY} per agent per day`, async () => {
		h = await withAssistant();
		const assistant = await h.child("agent", "assistant-agent");
		for (let i = 0; i < AGENT_CREATES_PER_DAY; i++) {
			await assistant.request("agent.create", { name: `New ${i}`, purpose: "p" });
		}
		// Archiving one does not reset the count.
		await h.client.request("agent.archive", { agentId: "new-0" });
		await assert.rejects(assistant.request("agent.create", { name: "One more", purpose: "p" }), (e: HelmError) => {
			assert.equal(e.code, ErrorCode.Conflict);
			assert.match(e.message, /you created 3 agents in the last 24 hours/);
			return true;
		});
		// The user is not capped.
		await h.client.request("agent.create", { name: "One more", purpose: "p" });
	});

	it("refuses user-only params from an agent and userRequest from the user", async () => {
		h = await withAssistant();
		const assistant = await h.child("agent", "assistant-agent");
		await assert.rejects(
			assistant.request("agent.create", { name: "N", purpose: "p", limits: { maxThreads: 1 } }),
			(e: HelmError) => e.code === ErrorCode.InvalidParams,
		);
		await assert.rejects(
			h.client.request("agent.create", { name: "N", purpose: "p", userRequest: "x" }),
			(e: HelmError) => e.code === ErrorCode.InvalidParams,
		);
	});
});
