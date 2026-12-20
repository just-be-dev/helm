/**
 * helmd's git never starts git's auto-gc or auto-maintenance (`helmGitEnv`), and the daily
 * maintenance (src/daemon/git-maintenance) runs one repository at a time, only when idle and due.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { ManualClock } from "../../src/daemon/clock.ts";
import type { DaemonContext } from "../../src/daemon/context.ts";
import {
	GitMaintenance,
	MAINTENANCE_INTERVAL_MS,
	type MaintenanceRunner,
	nextDue,
} from "../../src/daemon/git-maintenance/index.ts";
import { createMemoryLogger } from "../../src/daemon/index.ts";
import { HELM_GIT_CONFIG, helmGitEnv } from "../../src/protocol/env.ts";
import type { Thread } from "../../src/protocol/model.ts";
import { tempHome } from "../helpers.ts";

describe("helmGitEnv", () => {
	let tmp: ReturnType<typeof tempHome>;
	beforeEach(() => {
		tmp = tempHome("helm-gitenv-");
	});
	afterEach(() => tmp.cleanup());

	it("sets gc.auto=0 and maintenance.auto=false through GIT_CONFIG_*", () => {
		const env = helmGitEnv({ PATH: "/bin", GIT_DIR: "/elsewhere", GIT_CONFIG_KEY_5: "stale", GIT_CONFIG_COUNT: "9" });
		assert.equal(env.GIT_DIR, undefined);
		assert.equal(env.GIT_CONFIG_KEY_5, undefined);
		assert.equal(env.GIT_CONFIG_COUNT, String(HELM_GIT_CONFIG.length));
		assert.deepEqual(
			HELM_GIT_CONFIG.map((_, i) => [env[`GIT_CONFIG_KEY_${i}`], env[`GIT_CONFIG_VALUE_${i}`]]),
			[
				["gc.auto", "0"],
				["maintenance.auto", "false"],
			],
		);
		assert.equal(env.GIT_TERMINAL_PROMPT, "0");
	});

	it("is what git reads, over the repository's own config", () => {
		const repo = join(tmp.home, "repo");
		const env = { ...helmGitEnv(process.env), HOME: tmp.home, GIT_CONFIG_NOSYSTEM: "1" };
		execFileSync("git", ["init", "-q", repo], { env });
		execFileSync("git", ["-C", repo, "config", "gc.auto", "6700"], { env });
		const get = (key: string) =>
			execFileSync("git", ["-C", repo, "config", "--get", key], { env, encoding: "utf8" }).trim();
		assert.equal(get("gc.auto"), "0");
		assert.equal(get("maintenance.auto"), "false");
	});
});

describe("git maintenance", () => {
	const day = MAINTENANCE_INTERVAL_MS;

	it("picks the most overdue repository, none when all ran within a day", () => {
		const now = 10 * day;
		assert.equal(nextDue(["/a", "/b"], { "/a": now - day / 2, "/b": now - day / 3 }, now), undefined);
		assert.equal(nextDue(["/a", "/b"], { "/a": now - 2 * day, "/b": now - 3 * day }, now), "/b");
		assert.equal(nextDue(["/a", "/b"], { "/a": now - 2 * day }, now), "/b");
		assert.equal(nextDue([], {}, now), undefined);
	});

	let tmp: ReturnType<typeof tempHome>;
	beforeEach(() => {
		tmp = tempHome("helm-gitmaint-");
	});
	afterEach(() => tmp.cleanup());

	function fakeCtx(repos: string[], busy: { now: string[] }, clock: ManualClock): DaemonContext {
		const threads = repos.map((repo, i) => ({ id: `t${i}`, worktree: { repo } }));
		const ctx = {
			clock,
			log: createMemoryLogger(),
			paths: { runDir: tmp.home, home: tmp.home },
			lifecycle: { busy: () => busy.now },
			store: { listThreads: () => threads as unknown as Thread[] },
		};
		// SAFETY: GitMaintenance only uses the fields above.
		return ctx as unknown as DaemonContext;
	}

	it("runs one repository per tick, only when idle, at most once a day each", async () => {
		const clock = new ManualClock(100 * day);
		const busy = { now: ["t0"] };
		const ran: string[] = [];
		let release: () => void = () => {};
		const runner: MaintenanceRunner = (repo) => {
			ran.push(repo);
			return new Promise((resolve) => {
				release = () => resolve({ ok: true, detail: "" });
			});
		};
		const m = new GitMaintenance(fakeCtx(["/a", "/b", "/a"], busy, clock), {
			runner,
			statePath: join(tmp.home, "gm.json"),
		});

		await m.tick();
		assert.deepEqual(ran, [], "busy: nothing runs");

		busy.now = [];
		const first = m.tick();
		const second = m.tick();
		assert.deepEqual(ran, ["/a"], "one at a time");
		release();
		await Promise.all([first, second]);

		const b = m.tick();
		assert.deepEqual(ran, ["/a", "/b"]);
		release();
		await b;
		await m.tick();
		assert.deepEqual(ran, ["/a", "/b"], "both ran today");

		await clock.advance(day);
		const next = m.tick();
		assert.deepEqual(ran, ["/a", "/b", "/a"], "due again a day later");
		release();
		await next;
	});
});
