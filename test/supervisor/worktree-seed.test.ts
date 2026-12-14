import assert from "node:assert/strict";
import {
	chmodSync,
	cpSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
	clonefileCloner,
	type DirCloner,
	detectSeedDirs,
	platformCloner,
	readSeedConfig,
	SeedConfigError,
	seedWorktree,
	twigFor,
} from "../../src/daemon/supervisor/worktree-seed.ts";
import { createWorktree } from "../../src/daemon/supervisor/worktrees.ts";
import { git, makeRepo, tempHome } from "../helpers.ts";
import { boot, type Harness } from "./harness.ts";

const LOCK_V1 = '{"lockfileVersion":3,"packages":{"node_modules/a":{"version":"1.0.0"}}}\n';
const LOCK_V2 = '{"lockfileVersion":3,"packages":{"node_modules/a":{"version":"2.0.0"}}}\n';

const PROJECT = {
	".gitignore": "node_modules/\ntarget/\n",
	"package.json": '{"name":"p"}\n',
	"package-lock.json": LOCK_V1,
	"web/package.json": '{"name":"web"}\n',
	"Cargo.toml": '[package]\nname = "p"\n',
	"src/main.rs": "fn main() {}\n",
};

/** A copy, never a clone: stands in for clonefile where the test only checks the logic. */
const copyCloner: DirCloner = {
	name: "copy",
	clone: async (src, dest) => cpSync(src, dest, { recursive: true, verbatimSymlinks: true }),
};
const failingCloner: DirCloner = {
	name: "broken",
	clone: async (_src, dest) => {
		mkdirSync(dest); // a half-made clone must not survive
		writeFileSync(join(dest, "partial"), "x");
		throw new Error("Operation not supported");
	},
};

/** Install fake dependencies and build output in the source checkout. */
function installDeps(repo: string): void {
	mkdirSync(join(repo, "node_modules", "a"), { recursive: true });
	writeFileSync(join(repo, "node_modules", "a", "index.js"), "module.exports = 1;\n");
	mkdirSync(join(repo, "web", "node_modules", "b"), { recursive: true });
	writeFileSync(join(repo, "web", "node_modules", "b", "index.js"), "module.exports = 2;\n");
	mkdirSync(join(repo, "target", "debug"), { recursive: true });
	writeFileSync(join(repo, "target", "debug", "p"), "binary");
}

describe("worktree seeding", () => {
	let home: string;
	let cleanup: () => void;
	let repo: string;
	let wt: string;
	let n = 0;
	beforeEach(async () => {
		({ home, cleanup } = tempHome("helm-seed-"));
		repo = makeRepo(join(home, "proj"), PROJECT);
		installDeps(repo);
		wt = join(home, "wt", String(++n));
		mkdirSync(join(home, "wt"), { recursive: true });
	});
	afterEach(() => cleanup());

	it("detects node_modules next to package.json with a lockfile (workspaces too) and target next to Cargo.toml", () => {
		const dirs = detectSeedDirs([
			"package.json",
			"package-lock.json",
			"web/package.json",
			"infra/other/package.json",
			"app/Cargo.toml",
			"README.md",
		]);
		assert.deepEqual(dirs, [
			{ path: "app/target", match: [] },
			{ path: "infra/other/node_modules", match: ["package-lock.json"] },
			{ path: "node_modules", match: ["package-lock.json"] },
			{ path: "web/node_modules", match: ["package-lock.json"] },
		]);
		assert.deepEqual(detectSeedDirs(["package.json", "README.md"]), [], "no lockfile, no node_modules");
	});

	it("reads .helm/worktree.json: false, paths, objects; rejects paths outside the repository", () => {
		const dir = join(home, "cfg");
		mkdirSync(join(dir, ".helm"), { recursive: true });
		const write = (v: unknown) => writeFileSync(join(dir, ".helm", "worktree.json"), JSON.stringify(v));
		assert.equal(readSeedConfig(join(home, "none"), []), undefined);
		write({ seed: false });
		assert.deepEqual(readSeedConfig(dir, []), []);
		write({ seed: ["node_modules", { path: "dist/", match: ["package.json"] }] });
		assert.deepEqual(readSeedConfig(dir, ["bun.lock"]), [
			{ path: "node_modules", match: ["bun.lock"] },
			{ path: "dist", match: ["package.json"] },
		]);
		write({ seed: ["../elsewhere"] });
		assert.throws(() => readSeedConfig(dir, []), SeedConfigError);
	});

	it("clones node_modules (also a workspace's) and target into a new worktree", async () => {
		await createWorktree({ repo, path: wt, branch: "t", base: "main" });
		const out = await seedWorktree({ source: repo, dest: wt, cloner: copyCloner });
		assert.deepEqual(
			out.map((o) => [o.path, o.outcome]),
			[
				["node_modules", "cloned"],
				["target", "cloned"],
				["web/node_modules", "cloned"],
			],
		);
		assert.equal(readFileSync(join(wt, "node_modules", "a", "index.js"), "utf8"), "module.exports = 1;\n");
		assert.ok(existsSync(join(wt, "web", "node_modules", "b", "index.js")));
		assert.deepEqual(git(wt, "status", "--porcelain"), "", "the clones are ignored");
	});

	it("skips node_modules when the lockfile differs from the base commit's, and still clones target", async () => {
		writeFileSync(join(repo, "package-lock.json"), LOCK_V2); // installed from an uncommitted lockfile
		await createWorktree({ repo, path: wt, branch: "t", base: "main" });
		const out = await seedWorktree({ source: repo, dest: wt, cloner: copyCloner });
		const byPath = Object.fromEntries(out.map((o) => [o.path, o]));
		assert.equal(byPath.node_modules?.outcome, "skipped");
		assert.match(byPath.node_modules?.reason ?? "", /package-lock\.json differs/);
		assert.equal(byPath["web/node_modules"]?.outcome, "skipped");
		assert.equal(byPath.target?.outcome, "cloned");
		assert.ok(!existsSync(join(wt, "node_modules")));
	});

	it("falls back to nothing when the clone fails, leaving no partial directory", async () => {
		await createWorktree({ repo, path: wt, branch: "t", base: "main" });
		const out = await seedWorktree({ source: repo, dest: wt, cloner: failingCloner });
		assert.ok(out.length === 3 && out.every((o) => o.outcome === "failed"));
		assert.match(out[0]?.reason ?? "", /broken: Operation not supported/);
		assert.ok(!existsSync(join(wt, "node_modules")) && !existsSync(join(wt, "target")));
		assert.deepEqual(
			readdirSync(wt).filter((f) => f.includes("helm-seed")),
			[],
		);
	});

	it("skips everything where there is no clone support", async () => {
		await createWorktree({ repo, path: wt, branch: "t", base: "main" });
		const out = await seedWorktree({ source: repo, dest: wt, cloner: undefined });
		assert.ok(out.length === 3 && out.every((o) => o.outcome === "skipped" && /no clone support/.test(o.reason ?? "")));
		assert.ok(!existsSync(join(wt, "node_modules")));
	});

	it("never clones a directory git does not ignore, nor over an existing one", async () => {
		writeFileSync(join(repo, ".gitignore"), "target/\n"); // node_modules no longer ignored in the source
		mkdirSync(join(repo, ".helm"));
		await createWorktree({ repo, path: wt, branch: "t", base: "main" });
		mkdirSync(join(wt, "target"));
		const out = await seedWorktree({ source: repo, dest: wt, cloner: copyCloner });
		const byPath = Object.fromEntries(out.map((o) => [o.path, o.reason]));
		assert.match(byPath.node_modules ?? "", /not ignored/);
		assert.match(byPath.target ?? "", /already in the worktree/);
	});

	it("honours seed: false in the worktree's .helm/worktree.json", async () => {
		const configured = makeRepo(join(home, "cfgrepo"), { ...PROJECT, ".helm/worktree.json": '{"seed": false}\n' });
		installDeps(configured);
		await createWorktree({ repo: configured, path: wt, branch: "t", base: "main" });
		assert.deepEqual(await seedWorktree({ source: configured, dest: wt, cloner: copyCloner }), []);
	});

	it("with the real cloner: a clone shares nothing visible, an edit in it leaves the source alone", async (t) => {
		const cloner = platformCloner();
		await createWorktree({ repo, path: wt, branch: "t", base: "main" });
		const out = await seedWorktree({ source: repo, dest: wt, cloner });
		if (!cloner || out.some((o) => o.outcome !== "cloned")) {
			t.skip(`no copy-on-write clone on this filesystem: ${JSON.stringify(out)}`);
			return;
		}
		const src = join(repo, "node_modules", "a", "index.js");
		const dst = join(wt, "node_modules", "a", "index.js");
		assert.notEqual(statSync(src).ino, statSync(dst).ino, "a clone, not a hardlink");
		writeFileSync(dst, "edited\n");
		writeFileSync(join(wt, "node_modules", "new.js"), "x");
		assert.equal(readFileSync(src, "utf8"), "module.exports = 1;\n");
		assert.ok(!existsSync(join(repo, "node_modules", "new.js")));
		// What `cargo gc` does to stale units in the worktree's target: the source keeps its copy.
		rmSync(join(wt, "target", "debug", "p"));
		assert.equal(readFileSync(join(repo, "target", "debug", "p"), "utf8"), "binary");
	});

	it("clonefile in pieces: a tree larger than one piece comes out the same, links and modes included", async (t) => {
		if (process.platform !== "darwin" || !platformCloner()) {
			t.skip("clonefileat is macOS only");
			return;
		}
		const src = join(home, "tree");
		for (const d of ["a/b/c", "a/d", ".pnpm/x@1/node_modules/x", "ro"]) mkdirSync(join(src, d), { recursive: true });
		for (const f of [
			"a/b/c/1.js",
			"a/b/c/2.js",
			"a/b/3.js",
			"a/d/4.js",
			".pnpm/x@1/node_modules/x/i.js",
			"ro/r",
			"ro/s",
			"ro/t",
			"ro/u",
		])
			writeFileSync(join(src, f), f);
		symlinkSync(".pnpm/x@1/node_modules/x", join(src, "x"));
		symlinkSync("/nonexistent", join(src, "dangling"));
		chmodSync(join(src, "a", "d", "4.js"), 0o755);
		chmodSync(join(src, "ro"), 0o555);
		const describe = (root: string): string[] => {
			const out: string[] = [];
			const walk = (rel: string): void => {
				const st = lstatSync(join(root, rel));
				const kind = st.isSymbolicLink() ? `-> ${readlinkSync(join(root, rel))}` : st.isDirectory() ? "dir" : "file";
				out.push(`${rel} ${kind} ${(st.mode & 0o7777).toString(8)}`);
				if (st.isDirectory()) for (const e of readdirSync(join(root, rel)).sort()) walk(join(rel, e));
			};
			walk(".");
			return out;
		};
		for (const piece of [3, 1_000]) {
			const dest = join(home, `clone-${piece}`);
			await clonefileCloner(piece).clone(src, dest);
			assert.deepEqual(describe(dest), describe(src), `pieces of ${piece}`);
			assert.equal(readFileSync(join(dest, "x", "i.js"), "utf8"), ".pnpm/x@1/node_modules/x/i.js");
			writeFileSync(join(dest, "a", "b", "3.js"), "edited");
			assert.equal(readFileSync(join(src, "a", "b", "3.js"), "utf8"), "a/b/3.js");
			chmodSync(join(dest, "ro"), 0o755); // so the temp home can be removed
		}
		chmodSync(join(src, "ro"), 0o755);
	});

	it("git-twig, when opted in: used when it works, stock git when it fails before creating anything", async () => {
		const bin = join(home, "bin");
		mkdirSync(bin);
		const twig = join(bin, "git-twig");
		assert.equal(twigFor(repo, bin), undefined, "not opted in");
		mkdirSync(join(repo, ".helm"));
		writeFileSync(join(repo, ".helm", "worktree.json"), '{"twig": true}\n');
		assert.equal(twigFor(repo, bin), undefined, "not on PATH");
		// A stand-in that records its arguments and makes the worktree with stock git.
		writeFileSync(
			twig,
			`#!/bin/sh\necho "$@" > "${join(home, "twig-args")}"\nshift 3\nexec git worktree add -q -b t "$@"\n`,
		);
		chmodSync(twig, 0o755);
		assert.equal(twigFor(repo, bin), twig);
		assert.deepEqual(await createWorktree({ repo, path: wt, branch: "t", base: "main", twig }), { via: "git-twig" });
		assert.equal(readFileSync(join(home, "twig-args"), "utf8"), `new -b t ${wt} main\n`);
		assert.equal(git(wt, "branch", "--show-current"), "t");

		writeFileSync(twig, "#!/bin/sh\necho 'clone not supported' >&2\nexit 1\n");
		const wt2 = `${wt}-b`;
		const made = await createWorktree({ repo, path: wt2, branch: "t2", base: "main", twig });
		assert.equal(made.via, "git");
		assert.match(made.twigError ?? "", /clone not supported/);
		assert.equal(git(wt2, "branch", "--show-current"), "t2");
	});
});

describe("thread.start seeds its worktree", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness | undefined;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-seed-"));
	});
	afterEach(async () => {
		await h?.close();
		h = undefined;
		cleanup();
	});

	it("clones the checkout's dependencies with the platform cloner, or logs and goes on", async () => {
		const repo = makeRepo(join(home, "proj"), PROJECT);
		installDeps(repo);
		h = await boot(home);
		await h.client.request("agent.create", { name: "Board", purpose: "p", projectDir: repo });
		const { thread } = await h.client.request("thread.start", { agentId: "board", name: "Fix", task: "t" });
		const path = thread.worktree?.path ?? "";
		assert.ok(existsSync(join(path, "package.json")));
		const line = h.logs.find((l) => l.includes(`worktree ${path}:`)) ?? "";
		// macOS temp dirs are APFS: the clone must work there.
		if (process.platform === "darwin" || (platformCloner() && /cloned node_modules/.test(line))) {
			assert.match(line, /cloned node_modules/);
			assert.equal(readFileSync(join(path, "node_modules", "a", "index.js"), "utf8"), "module.exports = 1;\n");
		} else {
			assert.match(line, /node_modules/, "the outcome is logged");
		}
	});
});
