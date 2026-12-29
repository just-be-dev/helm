/**
 * Auth health: a model call that fails on the login records a problem on the profile (visible in
 * `profile.list`), once per provider however many threads fail; a good run or a new login in
 * auth.json clears it; `profile.retry` restarts the failed threads.
 */

import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { classifyAuthError } from "../../src/daemon/profiles/auth-health.ts";
import { profilesPlugin } from "../../src/daemon/profiles/index.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import type { ProfileListResult } from "../../src/protocol/profiles.ts";
import { tempHome, waitFor, fakeClaudePlugin } from "../helpers.ts";
import { boot, type Harness } from "./harness.ts";

const EXPIRED =
	'OAuth refresh failed for anthropic: Anthropic token refresh request failed. status=400; body={"error":"invalid_grant","error_description":"Refresh token expired"}';

describe("auth health", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness | undefined;
	let agentDir: string;
	let failing: boolean;
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;

	const writeAuth = (refresh: string, expires = Date.now() + 3_600_000): void =>
		writeFileSync(
			join(agentDir, "auth.json"),
			JSON.stringify({ "pi-sub-anthropic": { type: "oauth", access: "a", refresh, expires } }),
		);

	beforeEach(async () => {
		({ home, cleanup } = tempHome("helm-authh-"));
		agentDir = join(home, "pi-agent");
		mkdirSync(agentDir, { recursive: true });
		process.env.PI_CODING_AGENT_DIR = agentDir;
		fakeClaudePlugin(agentDir);
		writeAuth("old");
		failing = false;
		const world = new FakePiWorld({
			respond: ({ text }) => (failing ? { text: "", error: EXPIRED } : `done: ${text.slice(0, 20)}`),
		});
		h = await boot(home, {
			world,
			clientRole: "cli",
			plugin: { commandTimeoutMs: 200, stopTimeoutMs: 100, killWaitMs: 200 },
			plugins: [profilesPlugin({ env: { PI_CODING_AGENT_DIR: agentDir }, watchMs: 30 })],
		});
		await h.client.request("agent.create", { name: "Board", purpose: "p", firstMessage: "hi" });
		await waitFor(() => h?.supervisor.thread("board-agent").state === "idle");
		failing = true;
	});
	afterEach(async () => {
		await h?.close();
		h = undefined;
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		cleanup();
	});

	const main = async (): Promise<ProfileListResult["profiles"][number] | undefined> => {
		const list = (await h?.client.request("profile.list", {})) as ProfileListResult;
		return list.profiles.find((p) => p.id === "main");
	};
	const fail = async (name: string): Promise<void> => {
		await h?.client.request("thread.start", { agentId: "board", name, task: "the task" });
	};

	it("classifies errors", () => {
		assert.equal(classifyAuthError(EXPIRED), "expired");
		assert.equal(classifyAuthError("foo has no login for anthropic: helm profile login x"), "missing");
		assert.equal(classifyAuthError("401 Unauthorized"), "rejected");
		assert.equal(classifyAuthError("connection reset"), undefined);
	});

	it("a failed login is recorded once per provider, and a later success clears it", async () => {
		await fail("A");
		await fail("B");
		// Both threads are listed; the agent may be too: its turn on their reports fails on the same login.
		await waitFor(async () => {
			const threads = (await main())?.authProblems?.[0]?.threads ?? [];
			return threads.includes("board-1") && threads.includes("board-2");
		}, 3000);
		const problems = (await main())?.authProblems ?? [];
		assert.equal(problems.length, 1);
		assert.equal(problems[0]?.provider, "pi-sub-anthropic");
		assert.equal(problems[0]?.kind, "expired");
		assert.match(problems[0]?.message ?? "", /OAuth refresh failed for anthropic/);
		assert.doesNotMatch(JSON.stringify(await main()), /"old"/);

		failing = false;
		await h?.client.request("thread.start", { agentId: "board", name: "C", task: "works now" });
		await waitFor(async () => (await main())?.authProblems === undefined, 3000);
	});

	it("a new login in auth.json clears it; an unchanged or expired one does not", async () => {
		await fail("A");
		await waitFor(async () => ((await main())?.authProblems?.length ?? 0) === 1, 3000);
		writeAuth("new", Date.now() - 1000); // new but already expired
		await new Promise((r) => setTimeout(r, 150));
		assert.equal((await main())?.authProblems?.length, 1);
		writeAuth("new2");
		await waitFor(async () => (await main())?.authProblems === undefined, 3000);
	});

	it("profile.retry restarts the failed threads", async () => {
		await fail("A");
		await h?.event("thread.state", (e) => e.threadId === "board-1" && e.state === "error", 3000);
		failing = false;
		const result = (await h?.client.request("profile.retry", { profileId: "main" })) as { resumed: string[] };
		assert.ok(result.resumed.includes("board-1"));
		await waitFor(() => h?.supervisor.thread("board-1").state === "idle", 3000);
		await waitFor(async () => (await main())?.authProblems === undefined, 3000);
	});
});
