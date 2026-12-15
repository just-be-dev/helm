/**
 * Auto-update (src/daemon/auto-update): a temp bare origin, a clone that pushes to it, and the
 * checkout helmd follows (a second clone).
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { HelmClient } from "../../src/client/index.ts";
import {
	type AutoUpdateOptions,
	autoUpdatePlugin,
	execGit,
	type GitRunner,
} from "../../src/daemon/auto-update/index.ts";
import { ManualClock } from "../../src/daemon/clock.ts";
import { createMemoryLogger, type RunningDaemon, startDaemon } from "../../src/daemon/index.ts";
import { DEFAULT_CONFIG, resolveConfig } from "../../src/protocol/config.ts";
import { withoutGitRepoEnv } from "../../src/protocol/env.ts";
import type { DevUpdateEvent, HelmEvent } from "../../src/protocol/events.ts";
import type { UpdateStatus } from "../../src/protocol/update.ts";
import { formatUpdateStatus } from "../../src/cli/update.ts";
import { makeRepo, tempHome, testEnv, waitFor } from "../helpers.ts";

const gitEnv = {
	...withoutGitRepoEnv(process.env),
	GIT_AUTHOR_NAME: "t",
	GIT_AUTHOR_EMAIL: "t@t",
	GIT_COMMITTER_NAME: "t",
	GIT_COMMITTER_EMAIL: "t@t",
};

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", ["-c", "commit.gpgsign=false", ...args], { cwd, env: gitEnv, encoding: "utf8" }).trim();
}

function commit(root: string, file: string, text: string): string {
	writeFileSync(join(root, file), text);
	git(root, "add", "-A");
	git(root, "commit", "-q", "-m", `change ${file}`);
	return git(root, "rev-parse", "HEAD");
}

describe("auto-update: config", () => {
	it("is on by default every 15 minutes, and takes overrides", () => {
		assert.deepEqual(DEFAULT_CONFIG.autoUpdate, { enabled: true, intervalMinutes: 15 });
		const { config, warnings } = resolveConfig({ autoUpdate: { enabled: false, intervalMinutes: 5 } });
		assert.deepEqual(config.autoUpdate, { enabled: false, intervalMinutes: 5 });
		assert.deepEqual(warnings, []);
		const bad = resolveConfig({ autoUpdate: { enabled: "yes", intervalMinutes: 0 } });
		assert.deepEqual(bad.config.autoUpdate, DEFAULT_CONFIG.autoUpdate);
		assert.equal(bad.warnings.length, 2);
	});
});

describe("auto-update: helmd", () => {
	let home: string;
	let dir: string;
	let cleanups: (() => void)[];
	let daemon: RunningDaemon | undefined;
	let clients: HelmClient[];
	let events: HelmEvent[];
	/** The bare origin, the clone that pushes to it, and the checkout helmd follows. */
	let origin: string;
	let upstream: string;
	let checkout: string;
	let gitCalls: string[][];

	const countingGit: GitRunner = (args, options) => {
		gitCalls.push(args);
		return execGit(args, options);
	};

	beforeEach(() => {
		const h = tempHome("helm-au-");
		const r = tempHome("helm-aur-");
		home = h.home;
		dir = r.home;
		cleanups = [h.cleanup, r.cleanup];
		clients = [];
		events = [];
		gitCalls = [];
		upstream = makeRepo(join(dir, "upstream"));
		origin = join(dir, "origin.git");
		git(dir, "clone", "-q", "--bare", upstream, origin);
		git(upstream, "remote", "add", "origin", origin);
		git(upstream, "fetch", "-q", "origin");
		checkout = join(dir, "checkout");
		git(dir, "clone", "-q", origin, checkout);
	});

	afterEach(async () => {
		for (const c of clients) await c.close();
		await daemon?.shutdown("test done");
		daemon = undefined;
		for (const c of cleanups) c();
	});

	async function boot(options: AutoUpdateOptions = {}, config: Record<string, unknown> = {}, clock?: ManualClock) {
		writeFileSync(join(home, "config.json"), JSON.stringify(config));
		daemon = await startDaemon({
			home,
			env: testEnv(home),
			logger: createMemoryLogger(),
			...(clock ? { clock } : {}),
			plugins: [autoUpdatePlugin({ root: checkout, git: countingGit, startDelayMs: 60_000, ...options })],
		});
		daemon.ctx.onEvent((e) => events.push(e));
		const client = await HelmClient.connect({
			socketPath: daemon.paths.socket,
			hello: { role: "cli", client: { name: "test" } },
			backoff: { initialMs: 20, maxMs: 100 },
		});
		clients.push(client);
		return client;
	}

	const updates = (): DevUpdateEvent[] => events.filter((e): e is DevUpdateEvent => e.type === "dev.update");
	let pushed = 0;
	const push = (n: number): string => {
		let head = "";
		for (let i = 0; i < n; i++, pushed++) head = commit(upstream, `f${pushed}.txt`, `${pushed}\n`);
		git(upstream, "push", "-q", "origin", "main");
		return head;
	};

	it("fast-forwards when strictly behind, with one feed note; nothing when up to date", async () => {
		const client = await boot();
		const head = push(3);
		const status = await client.request("update.run", {});
		assert.equal(status.outcome, "updated");
		assert.equal(git(checkout, "rev-parse", "HEAD"), head);
		assert.equal(status.text, `Helm updated to ${head.slice(0, 7)} (3 commits)`);
		assert.equal(updates().length, 1);
		assert.equal(updates()[0]?.phase, "updated");
		assert.equal(updates()[0]?.commits, 3);

		const again = await client.request("update.run", {});
		assert.equal(again.outcome, "up_to_date");
		assert.equal(again.text, "Up to date");
		assert.ok(again.checkedAt);
		assert.equal(updates().length, 1, "no note without a change");
		assert.match(formatUpdateStatus(again), /^Up to date · checked just now\n/);
	});

	it("--check reports behind without pulling", async () => {
		const client = await boot();
		const before = git(checkout, "rev-parse", "HEAD");
		push(2);
		const status = await client.request("update.run", { pull: false });
		assert.equal(status.outcome, "behind");
		assert.equal(status.behind, 2);
		assert.equal(git(checkout, "rev-parse", "HEAD"), before);
		assert.equal(updates().length, 0);
	});

	async function skipped(client: HelmClient, pattern: RegExp, before: string): Promise<UpdateStatus> {
		const status = await client.request("update.run", {});
		assert.equal(status.outcome, "skipped", status.text);
		assert.match(status.text, pattern);
		assert.equal(git(checkout, "rev-parse", "main"), before, "main did not move");
		assert.equal(updates().length, 0, "skips are silent");
		return status;
	}

	it("skips a dirty work tree or index (untracked files are fine)", async () => {
		const client = await boot();
		push(1);
		const before = git(checkout, "rev-parse", "HEAD");
		writeFileSync(join(checkout, "README.md"), "edited\n");
		await skipped(client, /uncommitted changes/, before);
		git(checkout, "add", "README.md");
		await skipped(client, /uncommitted changes/, before);
		git(checkout, "reset", "-q", "--hard");
		writeFileSync(join(checkout, "scratch.txt"), "untracked\n");
		assert.equal((await client.request("update.run", {})).outcome, "updated");
	});

	it("skips quietly when local main is ahead, or has diverged", async () => {
		const client = await boot();
		const local = commit(checkout, "local.txt", "mine\n");
		const ahead = await skipped(client, /^Skipped: local main is 1 ahead of origin$/, local);
		assert.equal(ahead.ahead, 1);
		push(2);
		await skipped(client, /diverged \(1 ahead, 2 behind\)/, local);
	});

	it("skips when not on main", async () => {
		const client = await boot();
		push(1);
		const before = git(checkout, "rev-parse", "main");
		git(checkout, "switch", "-q", "-c", "feature");
		await skipped(client, /on feature, not main/, before);
	});

	it("skips mid-rebase", async () => {
		const client = await boot();
		push(1);
		const before = git(checkout, "rev-parse", "main");
		// What git leaves while a rebase stops for a conflict.
		mkdirSync(join(checkout, ".git", "rebase-merge"));
		await skipped(client, /rebase is in progress/, before);
	});

	it("tells the user about a fetch error once per distinct error", async () => {
		const client = await boot();
		git(checkout, "remote", "set-url", "origin", join(dir, "missing.git"));
		const first = await client.request("update.run", {});
		assert.equal(first.outcome, "error");
		assert.match(first.text, /^Fetch failed: /);
		await client.request("update.run", {});
		await client.request("update.run", {});
		assert.equal(updates().length, 1, "one notice for the same error");
		assert.equal(updates()[0]?.phase, "failed");
		git(checkout, "remote", "set-url", "origin", join(dir, "other-missing.git"));
		await client.request("update.run", {});
		assert.equal(updates().length, 2, "a new error is a new notice");
	});

	it("checks after the start delay, then every interval while enabled; update.set turns it off", async () => {
		const clock = new ManualClock();
		const client = await boot({}, { autoUpdate: { intervalMinutes: 15 } }, clock);
		const fetches = (): number => gitCalls.filter((a) => a[0] === "fetch").length;
		await clock.advance(59_000);
		assert.equal(fetches(), 0);
		await clock.advance(1_000);
		await waitFor(() => fetches() === 1);
		await waitFor(async () => (await client.request("update.status", {})).checkedAt);
		const head = push(1);
		await clock.advance(14 * 60_000);
		assert.equal(fetches(), 1);
		await clock.advance(60_000);
		await waitFor(() => git(checkout, "rev-parse", "HEAD") === head);
		await waitFor(async () => !(await client.request("update.status", {})).running);

		const off = await client.request("update.set", { enabled: false });
		assert.equal(off.enabled, false);
		push(1);
		await clock.advance(30 * 60_000);
		assert.equal(fetches(), 2, "no timed check while off");
		assert.notEqual(git(checkout, "rev-parse", "HEAD"), git(upstream, "rev-parse", "HEAD"));
		assert.equal((await client.request("update.status", {})).enabled, false);
	});

	it("does nothing in release mode", async () => {
		const client = await boot({ root: null });
		const status = await client.request("update.run", {});
		assert.equal(status.mode, "release");
		assert.equal(status.text, "auto-update: release mode not built yet");
		assert.equal(gitCalls.length, 0);
	});
});
