import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import type { CliIO } from "../../src/cli/io.ts";
import { runCli } from "../../src/cli/main.ts";
import type { Machine } from "../../src/protocol/machine.ts";
import { isStateRepo, type StateContext, stateClone, stateInit, stateStatus, stateSync } from "../../src/state/git.ts";
import { isNeverTracked } from "../../src/state/ignore.ts";
import { policyExclusions, sparsePatterns } from "../../src/state/sparse.ts";
import { tempHome, testEnv } from "../helpers.ts";

/** Git sees no global or system config (no user identity, no signing): what a fresh machine has. */
function gitEnv(home: string): NodeJS.ProcessEnv {
	return { ...testEnv(home), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
}

function put(home: string, rel: string, body: string): void {
	const path = join(home, rel);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, body);
}

function git(cwd: string, env: NodeJS.ProcessEnv, ...args: string[]): string {
	return execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
}

function machine(id: string): Machine {
	return { id, name: id, platform: "darwin", createdAt: "2026-01-01T00:00:00.000Z" };
}

function context(home: string, id: string): StateContext {
	const m = machine(id);
	put(home, "machine.json", JSON.stringify(m));
	return { home, env: gitEnv(home), machine: m };
}

function captureIO(env: NodeJS.ProcessEnv): CliIO & { out: string[] } {
	const out: string[] = [];
	return { env, out, stdout: (t) => out.push(t), stderr: () => {}, readStdin: async () => "" };
}

describe("isNeverTracked / policy", () => {
	it("matches logins and machine-local files anywhere, not travelling files", () => {
		for (const p of [
			"auth.json",
			"profiles/warp/auth.json",
			"profiles/warp/models.json",
			"agents/a/drive/auth.json.bak",
			"agents/a/mcp-auth.json",
			"config.local.json",
			"machine.json",
			"history.db-wal",
			"agents/a/pending/x.json",
		]) {
			assert.equal(isNeverTracked(p), true, p);
		}
		for (const p of ["agents/a/agent.json", "profiles/warp.json", "machines/retro.json", "config.json"]) {
			assert.equal(isNeverTracked(p), false, p);
		}
	});

	it("excludes agents and private profiles the policy keeps off this machine; fails closed", () => {
		const files = {
			agents: new Map<string, string | undefined>([
				["plain", JSON.stringify({ id: "plain" })],
				["work", JSON.stringify({ id: "work", profile: "warp" })],
				["ghost", JSON.stringify({ id: "ghost", profile: "nowhere" })],
				["broken", undefined],
			]),
			profiles: new Map([
				["warp.json", JSON.stringify({ id: "warp", machinePolicy: { mode: "allow", machines: ["w"] } })],
			]),
		};
		const here = policyExclusions(files, "w");
		assert.deepEqual(
			here.agents.map((a) => a.id),
			["broken", "ghost"],
		);
		const elsewhere = policyExclusions(files, "retro");
		assert.deepEqual(
			elsewhere.agents.map((a) => a.id),
			["broken", "ghost", "work"],
		);
		assert.deepEqual(
			elsewhere.profiles.map((p) => p.id),
			["warp"],
		);
		assert.deepEqual(sparsePatterns(elsewhere).slice(-2), ["!/agents/work/", "!/profiles/warp.private.json"]);
	});
});

describe("helm state over a bare remote, two homes", () => {
	let a: { home: string; cleanup: () => void };
	let b: { home: string; cleanup: () => void };
	let remoteDir: { home: string; cleanup: () => void };
	let remote: string;
	let ctxA: StateContext;
	let ctxB: StateContext;

	before(() => {
		a = tempHome("helm-state-a-");
		b = tempHome("helm-state-b-");
		remoteDir = tempHome("helm-state-remote-");
		remote = join(remoteDir.home, "helm-state.git");
		execFileSync("git", ["init", "--bare", "--quiet", "--initial-branch=main", remote], { env: gitEnv(a.home) });
		ctxA = context(a.home, "work-mbp");
		ctxB = context(b.home, "retro");

		// Travels.
		put(a.home, "config.json", "{}\n");
		put(a.home, "agents/alpha/agent.json", JSON.stringify({ id: "alpha", name: "Alpha" }));
		put(a.home, "agents/alpha/sessions/alpha-1.jsonl", '{"id":"1"}\n');
		put(a.home, "agents/alpha/drive/NOTES.md", "notes\n");
		put(a.home, "agents/secret/agent.json", JSON.stringify({ id: "secret", name: "Secret", profile: "warp" }));
		put(a.home, "agents/secret/sessions/secret-1.jsonl", '{"id":"s"}\n');
		put(
			a.home,
			"profiles/warp.json",
			JSON.stringify({ id: "warp", name: "Warp", machinePolicy: { mode: "allow", machines: ["work-mbp"] } }),
		);
		put(a.home, "profiles/warp.private.json", JSON.stringify({ secrets: { K: "op://Work/K/credential" } }));
		// Never travels.
		put(a.home, "profiles/warp/auth.json", '{"anthropic":{"type":"api_key","key":"sk-secret"}}');
		put(a.home, "profiles/machine.local.json", "{}");
		put(a.home, "agents/alpha/drive/auth.json", "{}");
		put(a.home, "agents/alpha/pending/m.json", "{}");
		put(a.home, "config.local.json", "{}");
		put(a.home, "history.db", "x");
		put(a.home, "events.jsonl", "{}\n");
		put(a.home, "run/helmd.log", "log\n");
		put(a.home, "pi-dirs/x/settings.json", "{}");
		put(a.home, "worktrees/alpha/x/file", "x");
	});

	after(() => {
		a.cleanup();
		b.cleanup();
		remoteDir.cleanup();
	});

	it("init commits only what travels and sync pushes it", async () => {
		const init = await stateInit(ctxA, { remote });
		assert.equal(init.created, true);
		assert.equal(init.remote, remote);
		const sync = await stateSync(ctxA);
		assert.equal(sync.remote, true);
		assert.ok(sync.pushed >= 1);
		const files = git(remote, gitEnv(a.home), "ls-tree", "-r", "--name-only", "main").split("\n").sort();
		assert.deepEqual(files, [
			".gitattributes",
			".gitignore",
			"agents/alpha/agent.json",
			"agents/alpha/drive/NOTES.md",
			"agents/alpha/sessions/alpha-1.jsonl",
			"agents/secret/agent.json",
			"agents/secret/sessions/secret-1.jsonl",
			"config.json",
			"machines/work-mbp.json",
			"profiles/warp.json",
			"profiles/warp.private.json",
		]);
		assert.equal(git(a.home, ctxA.env, "status", "--porcelain"), "");
	});

	it("clone on a machine the policy excludes leaves out that agent and the private profile", async () => {
		put(b.home, "config.local.json", '{"local":true}');
		const clone = await stateClone(ctxB, remote);
		assert.equal(clone.empty, false);
		assert.ok(existsSync(join(b.home, "agents/alpha/sessions/alpha-1.jsonl")));
		assert.ok(existsSync(join(b.home, "profiles/warp.json")));
		assert.equal(existsSync(join(b.home, "agents/secret")), false);
		assert.equal(existsSync(join(b.home, "profiles/warp.private.json")), false);
		assert.equal(readFileSync(join(b.home, "config.local.json"), "utf8"), '{"local":true}');
		assert.deepEqual(
			clone.exclusions.agents.map((x) => x.id),
			["secret"],
		);
		await assert.rejects(stateClone(ctxB, remote), /already a state repo/);
	});

	it("both machines append to one session; sync unions the lines and never adds auth.json", async () => {
		appendFileSync(join(a.home, "agents/alpha/sessions/alpha-1.jsonl"), '{"id":"a2"}\n');
		appendFileSync(join(b.home, "agents/alpha/sessions/alpha-1.jsonl"), '{"id":"b2"}\n');
		put(b.home, "agents/alpha/drive/from-retro.md", "hi\n");
		put(b.home, "profiles/retro-only/auth.json", "{}");
		// A local file under an agent this machine may not hold stays out of the repo.
		put(b.home, "agents/secret/local.md", "x\n");
		const fromB = await stateSync(ctxB);
		assert.equal(fromB.pushed > 0, true);
		// A tracked login (force-added by hand) is taken out of the index and never pushed.
		git(a.home, ctxA.env, "add", "-f", "profiles/warp/auth.json");
		const fromA = await stateSync(ctxA);
		assert.deepEqual(fromA.commit.untracked, ["profiles/warp/auth.json"]);
		assert.ok(existsSync(join(a.home, "profiles/warp/auth.json")), "the login file stays on disk");
		assert.ok(fromA.pulled >= 1);
		await stateSync(ctxB);

		const session = (home: string) =>
			readFileSync(join(home, "agents/alpha/sessions/alpha-1.jsonl"), "utf8").trim().split("\n").sort();
		assert.deepEqual(session(a.home), ['{"id":"1"}', '{"id":"a2"}', '{"id":"b2"}']);
		assert.deepEqual(session(b.home), session(a.home));
		assert.ok(existsSync(join(a.home, "agents/alpha/drive/from-retro.md")));
		assert.equal(existsSync(join(b.home, "agents/secret/sessions")), false, "still excluded after a merge");

		assert.equal(git(remote, gitEnv(a.home), "ls-tree", "-r", "--name-only", "main", "agents/secret/local.md"), "");
		const everything = git(remote, gitEnv(a.home), "log", "--all", "--name-only", "--format=").split("\n");
		assert.equal(
			everything.some((p) => p.length > 0 && isNeverTracked(p)),
			false,
			`never-tracked path in history: ${everything.filter((p) => isNeverTracked(p)).join(", ")}`,
		);
	});

	it("registers the merge drivers .gitattributes names", () => {
		for (const home of [a.home, b.home]) {
			const env = gitEnv(home);
			assert.match(
				git(home, env, "config", "--get", "merge.helm-json.driver"),
				/merge-driver-main\.ts' json %O %A %B %P$/,
			);
			assert.match(git(home, env, "config", "--get", "merge.helm-jsonl.driver"), / jsonl %O %A %B %P$/);
			assert.equal(
				git(home, env, "check-attr", "merge", "agents/alpha/drive/digest.json"),
				"agents/alpha/drive/digest.json: merge: helm-json",
			);
		}
	});

	it("a fork of one session merges by entry: both tails, each entry once", async () => {
		const rel = "agents/alpha/sessions/alpha-2.jsonl";
		put(a.home, rel, '{"type":"session","id":"h"}\n{"id":"e1"}\n');
		await stateSync(ctxA);
		await stateSync(ctxB);
		// Both machines append the same entry (e.g. a handover copied it), then their own tails.
		appendFileSync(join(a.home, rel), '{"id":"a1"}\n{"id":"same","x":1}\n{"id":"a2"}\n');
		appendFileSync(join(b.home, rel), '{"id":"same","x":1}\n{"id":"b1"}\n');
		await stateSync(ctxA);
		await stateSync(ctxB);
		await stateSync(ctxA);
		const ids = (home: string) =>
			readFileSync(join(home, rel), "utf8")
				.trim()
				.split("\n")
				.map((l) => JSON.parse(l).id);
		assert.deepEqual(ids(b.home), ["h", "e1", "same", "b1", "a1", "a2"]);
		assert.deepEqual(ids(a.home), ids(b.home));
	});

	it("concurrent digest and task edits on two homes merge per id", async () => {
		const digest = "agents/alpha/drive/digest.json";
		const task = "agents/alpha/tasks/t-1.json";
		const questions = "agents/alpha/questions.json";
		const write = (home: string, rel: string, value: unknown) => put(home, rel, `${JSON.stringify(value, null, 2)}\n`);
		const read = (home: string, rel: string) => JSON.parse(readFileSync(join(home, rel), "utf8"));
		write(a.home, digest, { headline: "h0", inProgress: [{ id: "t1", text: "one" }], done: [] });
		write(a.home, task, { id: "t-1", state: "open", title: "Task", notes: [] });
		write(a.home, questions, { open: [{ messageId: "q1", text: "?" }] });
		await stateSync(ctxA);
		await stateSync(ctxB);

		// A finishes t1 and adds t2; B adds t3, edits t1's text, and renames the task.
		write(a.home, digest, {
			headline: "h0",
			inProgress: [{ id: "t2", text: "two" }],
			done: [{ id: "t1", text: "one" }],
		});
		write(a.home, task, { id: "t-1", state: "done", title: "Task", notes: ["from a"] });
		write(a.home, questions, { open: [] });
		write(b.home, digest, {
			headline: "h0",
			inProgress: [
				{ id: "t1", text: "one" },
				{ id: "t3", text: "three" },
			],
			done: [],
		});
		write(b.home, task, { id: "t-1", state: "open", title: "Renamed", notes: ["from b"] });
		write(b.home, questions, {
			open: [
				{ messageId: "q1", text: "?" },
				{ messageId: "q2", text: "new" },
			],
		});
		await stateSync(ctxA);
		await stateSync(ctxB);
		await stateSync(ctxA);

		for (const home of [a.home, b.home]) {
			assert.deepEqual(read(home, digest), {
				headline: "h0",
				inProgress: [
					{ id: "t3", text: "three" },
					{ id: "t2", text: "two" },
				],
				done: [{ id: "t1", text: "one" }],
			});
			assert.deepEqual(read(home, task), { id: "t-1", state: "done", title: "Renamed", notes: ["from b", "from a"] });
			assert.deepEqual(read(home, questions), { open: [{ messageId: "q2", text: "new" }] });
		}
		assert.equal(git(a.home, ctxA.env, "status", "--porcelain"), "");
	});

	it("a disallowed agent's files stay absent after sync", async () => {
		put(a.home, "agents/secret/drive/NOTES.md", "private\n");
		appendFileSync(join(a.home, "agents/secret/sessions/secret-1.jsonl"), '{"id":"s2"}\n');
		await stateSync(ctxA);
		const sync = await stateSync(ctxB);
		assert.ok(sync.pulled >= 1);
		assert.equal(existsSync(join(b.home, "agents/secret/drive")), false);
		assert.equal(existsSync(join(b.home, "agents/secret/sessions")), false);
		assert.equal(existsSync(join(b.home, "agents/secret/agent.json")), false);
		assert.equal(existsSync(join(b.home, "profiles/warp.private.json")), false);
		assert.deepEqual(
			sync.exclusions.agents.map((x) => x.id),
			["secret"],
		);
	});

	it("status and the CLI report where the repo stands", async () => {
		const status = await stateStatus(ctxA);
		assert.equal(status.initialized, true);
		assert.equal(status.branch, "main");
		assert.equal(status.behind, 0);
		const io = captureIO(ctxB.env);
		assert.equal(await runCli(["state", "status", "--json"], io), 0);
		const parsed = JSON.parse(io.out.join(""));
		assert.equal(parsed.machine, "retro");
		assert.deepEqual(
			parsed.exclusions.agents.map((x: { id: string }) => x.id),
			["secret"],
		);
		const text = captureIO(ctxB.env);
		assert.equal(await runCli(["state", "sync"], text), 0);
		assert.match(text.out.join(""), /Synced: committed 0 files, pulled \d+ commits, pushed 0/);
		assert.match(text.out.join(""), /agent secret: profile warp runs/);
	});

	it("sync without init says what to do", async () => {
		const c = tempHome("helm-state-c-");
		try {
			const ctx = context(c.home, "other");
			assert.equal(isStateRepo(c.home), false);
			await assert.rejects(stateSync(ctx), /helm state init/);
		} finally {
			c.cleanup();
		}
	});
});
