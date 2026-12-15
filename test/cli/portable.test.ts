import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import type { CliIO } from "../../src/cli/io.ts";
import { runCli } from "../../src/cli/main.ts";
import { ErrorCode, HelmError } from "../../src/protocol/errors.ts";
import type { HandoverAcquireResult } from "../../src/protocol/handover.ts";
import type { LeaseStatusResult } from "../../src/protocol/lease.ts";
import { type Handlers, startTestHelm, type TestHelm } from "../agent/harness.ts";
import { testEnv } from "../helpers.ts";

function captureIO(env: NodeJS.ProcessEnv): CliIO & { out: string[]; err: string[] } {
	const out: string[] = [];
	const err: string[] = [];
	return { env, out, err, stdout: (t) => out.push(t), stderr: (t) => err.push(t), readStdin: async () => "" };
}

const now = "2026-12-15T00:00:00.000Z";
const machine = { id: "mac", name: "Mac", platform: "darwin", createdAt: now };
const leases: LeaseStatusResult = {
	machine: "mac",
	mode: "shared",
	leases: [
		{
			agentId: "board",
			role: "holder",
			lease: { agentId: "board", holder: "mac", epoch: 3, since: now, heartbeat: now },
		},
		{
			agentId: "ops",
			role: "free",
			lease: {
				agentId: "ops",
				holder: "retro",
				epoch: 1,
				since: now,
				heartbeat: now,
				released: now,
				handoverTo: "mac",
			},
		},
	],
};

describe("portable CLI", () => {
	let helm: TestHelm | undefined;
	afterEach(async () => {
		await helm?.stop();
		helm = undefined;
	});
	const start = async (overrides: Handlers) => {
		helm = await startTestHelm({ overrides });
		return testEnv(helm.home);
	};
	const run = async (env: NodeJS.ProcessEnv, args: string[]) => {
		const io = captureIO(env);
		const code = await runCli(args, io);
		return { code, out: io.out.join(""), err: io.err.join("") };
	};

	it("machines list, lease status", async () => {
		const env = await start({
			"machine.get": () => ({ machine }),
			"lease.status": () => leases,
		});
		assert.equal((await run(env, ["profile", "new", "Work", "--id", "work"])).code, 0);
		const p = await run(env, ["profile", "policy", "work", "--allow", "mac, retro"]);
		assert.match(p.out, /work runs on: only mac, retro/);
		assert.match((await run(env, ["profile", "policy", "work"])).out, /only mac, retro/);
		const m = await run(env, ["machines"]);
		assert.equal(m.code, 0);
		assert.match(m.out, /^mac \(Mac\) darwin \[this machine\]\n {2}holds: board\n {2}handed over, not taken yet: ops/);
		assert.match(m.out, /retro\n {2}allowed by profiles: work/);
		const l = await run(env, ["lease", "status"]);
		assert.match(l.out, /board: holder, held by this machine \(epoch 3/);
		assert.match(l.out, /ops: free, released by retro, handed over to mac/);
	});

	it("acquire prints project, blocked threads, warnings and resumed", async () => {
		const result: HandoverAcquireResult = {
			agentId: "board",
			from: "retro",
			to: "mac",
			lease: leases.leases[0]!,
			project: {
				status: "missing",
				remote: "github.com/a/b",
				cloneUrl: "git@github.com:a/b.git",
				suggestedDir: "~/Code/b",
				message: "clone it",
			},
			threads: [
				{ threadId: "board-1", status: "blocked", cwd: "/x", error: "no worktree" },
				{ threadId: "board-2", status: "resumed", cwd: "/y" },
			],
			resumed: ["board-2"],
			pendingMessages: 1,
			state: { pushed: 0, pulled: 2 },
			warnings: ["schedule skipped"],
		};
		const env = await start({ "handover.acquire": () => result });
		const r = await run(env, ["agent", "acquire", "board", "--force"]);
		assert.equal(r.code, 2);
		assert.deepEqual(helm!.calls.at(-1)?.params, { agentId: "board", force: true });
		for (const re of [
			/Acquired board on mac from retro/,
			/Project: missing \(github\.com\/a\/b\)\n {2}clone it\n {2}clone: git@github\.com:a\/b\.git\n {2}suggested directory: ~\/Code\/b/,
			/board-1: no worktree/,
			/Resumed: board-2/,
			/warning: schedule skipped/,
		])
			assert.match(r.out, re);
	});

	it("acquire shows a not-ready refusal with its problems", async () => {
		const env = await start({
			"handover.acquire": () => {
				throw new HelmError(ErrorCode.InvalidState, "not ready", {
					reason: "not-ready",
					profile: "work",
					problems: ["sign in to 1Password", "set ANTHROPIC_API_KEY"],
				});
			},
		});
		const r = await run(env, ["agent", "acquire", "board"]);
		assert.equal(r.code, 1);
		assert.match(
			r.err,
			/not ready for profile work\. Fix this here first:\n {2}- sign in to 1Password\n {2}- set ANTHROPIC_API_KEY/,
		);
	});

	it("handover, profile policy, secrets test", async () => {
		const env = await start({
			"handover.release": () => ({
				agentId: "board",
				from: "mac",
				to: "retro",
				lease: leases.leases[0]!,
				paused: [],
				branches: [],
				pendingMessages: 0,
				state: { pushed: 1, pulled: 0 },
				warnings: [],
			}),
			"secrets.resolve": (p) => ({ ref: p.ref, provider: "env", ok: true, length: 12 }),
		});
		const h = await run(env, ["agent", "handover", "board", "--to", "retro", "--timeout", "30"]);
		assert.match(h.out, /Released board on mac for retro\.[\s\S]*helm agent acquire board/);
		assert.deepEqual(helm!.calls.at(-1)?.params, { agentId: "board", to: "retro", timeoutMs: 30000 });
		assert.equal((await run(env, ["profile", "new", "Work", "--id", "work"])).code, 0);
		await run(env, ["profile", "policy", "work", "--allow", "mac"]);
		assert.match((await run(env, ["profile", "policy", "work", "--any"])).out, /work runs on: any machine/);
		await assert.rejects(runCli(["profile", "policy", "work", "--any", "--local-only"], captureIO(env)), /one of/);
		const s = await run(env, ["secrets", "test", "env://X"]);
		assert.equal(s.out, "env://X: resolves (12 characters, via env)\n");
	});

	it("lease claim: --all or agents, a refusal exits 1", async () => {
		const seen: unknown[] = [];
		const env = await start({
			"lease.claim": (params) => {
				seen.push(params);
				return {
					machine: "mac",
					mode: "shared",
					claims: [
						{ agentId: "board", outcome: "claimed", lease: leases.leases[0] },
						{ agentId: "ops", outcome: "refused", error: "ops is held by machine retro" },
					],
				};
			},
		});
		const all = await run(env, ["lease", "claim", "--all"]);
		assert.equal(all.code, 1);
		assert.match(all.out, /board: claimed \(epoch 3\)\nops: refused: ops is held by machine retro/);
		assert.deepEqual(seen[0], { all: true });
		await assert.rejects(run(env, ["lease", "claim"]), /usage: helm lease/);
		await assert.rejects(run(env, ["lease", "claim", "--all", "board"]), /usage: helm lease/);
	});
});
