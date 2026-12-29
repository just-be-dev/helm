import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createMemoryLogger, type RunningDaemon, startDaemon } from "../../src/daemon/index.ts";
import {
	ChangeDetector,
	type CommandRunner,
	checkoutClosures,
	classifyChanges,
	importClosure,
	type LiveReloadOptions,
	liveReloadPlugin,
	readCheckoutState,
	relativeImports,
	runtimeImports,
	runtimePackages,
	rustAppKept,
} from "../../src/daemon/live-reload/index.ts";
import { DEFAULT_CONFIG, resolveConfig } from "../../src/protocol/config.ts";
import { withoutGitRepoEnv } from "../../src/protocol/env.ts";
import type { DevReloadEvent, HelmEvent } from "../../src/protocol/events.ts";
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

function write(root: string, file: string, text: string): void {
	mkdirSync(dirname(join(root, file)), { recursive: true });
	writeFileSync(join(root, file), text);
}

/** A tiny Helm-shaped checkout: helmd and the extension share a protocol module. */
function makeCheckout(root: string): void {
	makeRepo(root, {
		"src/daemon/main.ts": 'import { x } from "./server.ts";\nimport type { P } from "../protocol/p.ts";\n',
		"src/daemon/server.ts": "export const x = 1;\n",
		"src/protocol/p.ts": "export type P = 1;\n",
		"src/extension/index.ts": 'import { u } from "./ui/u.ts";\nexport * from "../protocol/p.ts";\n',
		"src/extension/ui/u.ts": "export const u = 1;\n",
		"src/cli/main.ts": 'import "../protocol/p.ts";\n',
		"app/src/main.rs": "fn main() {}\n",
		"blood/main.blood": "fn main() {}\n",
		"package.json": "{}\n",
	});
}

function commit(root: string, files: Record<string, string>, message = "change"): string {
	for (const [file, text] of Object.entries(files)) write(root, file, text);
	git(root, "add", "-A");
	git(root, "commit", "-q", "-m", message);
	return git(root, "rev-parse", "HEAD");
}

describe("live reload: config", () => {
	it("defaults on, follows main, and takes overrides; wrong types are warned about and ignored", () => {
		assert.equal(DEFAULT_CONFIG.dev.liveReload, true);
		assert.equal(DEFAULT_CONFIG.dev.branch, "main");
		assert.match(DEFAULT_CONFIG.dev.installCommand, /--no-save/);
		const { config, warnings } = resolveConfig({
			dev: { liveReload: false, branch: "trunk", settleSeconds: "x", appInstall: false, bogus: 1 },
		});
		assert.equal(config.dev.liveReload, false);
		assert.equal(config.dev.branch, "trunk");
		assert.equal(config.dev.settleSeconds, DEFAULT_CONFIG.dev.settleSeconds);
		assert.equal(config.dev.appInstall, false);
		assert.ok(warnings.some((w) => w.includes("dev.settleSeconds")));
		assert.ok(warnings.some((w) => w.includes("dev.bogus")));
		assert.equal(resolveConfig({ dev: { liveReload: "no" } }).config.dev.liveReload, true);
	});
});

describe("live reload: reading the checkout", () => {
	let root: string;
	let cleanup: () => void;
	beforeEach(() => {
		({ home: root, cleanup } = tempHome("helm-git-"));
		makeCheckout(root);
	});
	afterEach(() => cleanup());

	it("reads the branch and commit from loose and packed refs, and sees operations in progress", () => {
		const head = git(root, "rev-parse", "HEAD");
		assert.deepEqual(readCheckoutState(root), { branch: "main", commit: head });
		git(root, "pack-refs", "--all");
		assert.equal(existsSync(join(root, ".git/refs/heads/main")), false);
		assert.deepEqual(readCheckoutState(root), { branch: "main", commit: head });
		writeFileSync(join(root, ".git/MERGE_HEAD"), `${head}\n`);
		assert.equal(readCheckoutState(root).operation, "merge");
		git(root, "checkout", "-q", "--detach");
		const detached = readCheckoutState(root);
		assert.equal(detached.branch, undefined);
		assert.equal(detached.commit, head);
		assert.match(readCheckoutState(join(root, "src")).error ?? "", /not a git checkout/);
	});

	it("reads a linked worktree through its .git file", () => {
		const wt = `${root}-wt`;
		git(root, "worktree", "add", "-q", "-b", "feature", wt);
		try {
			const state = readCheckoutState(wt);
			assert.equal(state.branch, "feature");
			assert.equal(state.commit, git(root, "rev-parse", "HEAD"));
			// A commit in the worktree moves only its branch, not main's checkout.
			commit(wt, { "src/daemon/server.ts": "export const x = 2;\n" });
			assert.equal(readCheckoutState(root).commit, git(root, "rev-parse", "main"));
			assert.notEqual(readCheckoutState(wt).commit, readCheckoutState(root).commit);
		} finally {
			git(root, "worktree", "remove", "--force", wt);
		}
	});
});

describe("live reload: change detection", () => {
	const options = { branch: () => "main", settleMs: () => 100 };
	const on = (commit: string, extra: object = {}) => ({ branch: "main", commit, ...extra });

	it("reports a new commit once it has settled, and coalesces a burst", () => {
		const d = new ChangeDetector(options);
		assert.equal(d.observe(on("a"), 0), undefined, "the first look sets the base");
		assert.equal(d.base, "a");
		assert.equal(d.observe(on("b"), 10), undefined);
		assert.equal(d.holding, "settling");
		assert.equal(d.observe(on("c"), 60), undefined, "moved again: the clock restarts");
		assert.equal(d.observe(on("c"), 150), undefined);
		assert.deepEqual(d.observe(on("c"), 160), { from: "a", to: "c" });
		assert.equal(d.base, "c");
		assert.equal(d.observe(on("c"), 1000), undefined, "reported once");
	});

	it("waits out a merge in progress and ignores other branches until it is back", () => {
		const d = new ChangeDetector(options, "a");
		assert.equal(d.observe(on("a", { operation: "merge" }), 0), undefined);
		assert.equal(d.observe(on("b", { operation: "merge" }), 0), undefined);
		assert.equal(d.observe(on("b", { operation: "merge" }), 500), undefined);
		assert.equal(d.holding, "operation");
		assert.equal(d.observe(on("b"), 600), undefined, "the settle clock starts when the merge is done");
		assert.deepEqual(d.observe(on("b"), 700), { from: "a", to: "b" });

		assert.equal(d.observe({ branch: "feature", commit: "f" }, 800), undefined);
		assert.equal(d.observe({ branch: "feature", commit: "f" }, 5000), undefined);
		assert.equal(d.holding, "other-branch");
		assert.equal(d.observe({ commit: "g" }, 5000), undefined, "detached (a rebase) is not the branch");
		// Back on main at a new commit: the working tree moved, so that is a change.
		assert.equal(d.observe(on("c"), 6000), undefined);
		assert.deepEqual(d.observe(on("c"), 6100), { from: "b", to: "c" });
		// Back on main where it was: nothing to do.
		assert.equal(d.observe({ branch: "feature", commit: "f" }, 7000), undefined);
		assert.equal(d.observe(on("c"), 8000), undefined);
		assert.equal(d.holding, undefined);
	});

	it("ignores unreadable states", () => {
		const d = new ChangeDetector(options, "a");
		assert.equal(d.observe({ error: "gone" }, 0), undefined);
		assert.equal(d.base, "a");
	});
});

describe("live reload: what a change touches", () => {
	it("finds relative imports of every form", () => {
		const src = `import a from "./a.ts";\nimport type { B } from "../b.ts";\nexport * from "./c.ts";\nimport "./d.ts";\nconst e = await import("./e.ts");\nimport x from "node:fs";\nimport y from "pkg";`;
		assert.deepEqual(relativeImports(src), ["./a.ts", "../b.ts", "./c.ts", "./d.ts", "./e.ts"]);
		// `import type` is erased: it loads nothing at runtime.
		assert.deepEqual(runtimeImports(src), ["./a.ts", "./c.ts", "./d.ts", "./e.ts"]);
		assert.deepEqual(runtimeImports('export type { T } from "./t.ts";\nexport { v } from "./v.ts";'), ["./v.ts"]);
	});

	it("tells runtime dependency changes from devDependency ones", () => {
		const pkg = JSON.stringify({ dependencies: { effect: "^4" }, devDependencies: { typescript: "^5" } });
		const lock = (effect: string, ts: string, inner = "1.0.0") =>
			JSON.stringify({
				lockfileVersion: 3,
				packages: {
					"": {},
					"node_modules/effect": { version: effect, dependencies: { inner: "^1" } },
					"node_modules/inner": { version: inner },
					"node_modules/typescript": { version: ts, dev: true },
				},
			});
		const ids = (l: string) => [...(runtimePackages(pkg, l)?.entries() ?? [])].sort().join("|");
		assert.equal(ids(lock("4.0.0", "5.0.0")), ids(lock("4.0.0", "5.9.9")));
		assert.notEqual(ids(lock("4.0.0", "5.0.0")), ids(lock("4.0.1", "5.0.0")));
		assert.notEqual(ids(lock("4.0.0", "5.0.0")), ids(lock("4.0.0", "5.0.0", "1.0.1")));
		assert.equal(runtimePackages(pkg, "not json"), undefined);
	});

	it("classifies by helmd's and the extension's import graphs", () => {
		const { home: root, cleanup } = tempHome("helm-cls-");
		try {
			makeCheckout(root);
			const closures = checkoutClosures(root);
			const c = (files: string[] | undefined) => classifyChanges(files, root, closures);
			assert.deepEqual(c(["src/daemon/server.ts"]), { daemon: true, extension: false, app: false, deps: false });
			assert.deepEqual(c(["src/extension/ui/u.ts"]), { daemon: false, extension: true, app: false, deps: false });
			// helmd reaches p.ts only through `import type` (erased); the extension re-exports it.
			// The app's types are generated from the protocol.
			assert.deepEqual(c(["src/protocol/p.ts"]), { daemon: false, extension: true, app: true, deps: false });
			assert.deepEqual(c(["src/cli/main.ts", "docs/guide.md", "README.md"]), {
				daemon: false,
				extension: false,
				app: false,
				deps: false,
			});
			for (const file of ["blood/main.blood", "app/assets/Helm.icns", "scripts/blood-bundle.sh"])
				assert.deepEqual(c([file]), { daemon: false, extension: false, app: true, deps: false }, file);
			// The Rust app is not the one installed.
			assert.deepEqual(c(["app/src/main.rs"]), { daemon: false, extension: false, app: false, deps: false });
			assert.deepEqual(c(["package-lock.json"]), { daemon: true, extension: true, app: false, deps: true });
			assert.deepEqual(classifyChanges(["package-lock.json"], root, closures, { runtimeDepsChanged: false }), {
				daemon: false,
				extension: false,
				app: false,
				deps: true,
			});
			// Templates are read from disk at each use: nothing restarts.
			assert.deepEqual(c(["src/extension/agent/templates/AGENTS.md"]), {
				daemon: false,
				extension: false,
				app: false,
				deps: false,
			});
			assert.deepEqual(c(undefined), { daemon: true, extension: true, app: true, deps: true });
		} finally {
			cleanup();
		}
	});

	it("matches the real checkout: the supervisor is helmd's, the ui module the extension's, the CLI neither's", () => {
		const root = resolve(fileURLToPath(new URL("../../", import.meta.url)));
		const daemon = importClosure(join(root, "src/daemon/main.ts"));
		const extension = importClosure(join(root, "src/extension/index.ts"));
		assert.ok(daemon.has(join(root, "src/daemon/supervisor/supervisor.ts")));
		assert.ok(daemon.has(join(root, "src/daemon/live-reload/index.ts")));
		assert.ok(!daemon.has(join(root, "src/extension/ui/index.ts")));
		assert.ok(extension.has(join(root, "src/extension/ui/index.ts")));
		assert.ok(extension.has(join(root, "src/protocol/events.ts")) && daemon.has(join(root, "src/protocol/events.ts")));
		assert.ok(!daemon.has(join(root, "src/cli/main.ts")) && !extension.has(join(root, "src/cli/main.ts")));
	});
});

describe("live reload: applying changes in helmd", () => {
	let home: string;
	let root: string;
	let cleanups: (() => void)[];
	let daemon: RunningDaemon | undefined;
	let commands: string[];
	let failing: Set<string>;
	let events: HelmEvent[];

	const runner: CommandRunner = async (command) => {
		commands.push(command);
		return failing.has(command) ? { ok: false, tail: `${command}: boom` } : { ok: true, tail: "" };
	};

	async function boot(
		dev: Record<string, unknown> = {},
		appHome = home,
		extra: LiveReloadOptions = {},
	): Promise<RunningDaemon> {
		writeFileSync(
			join(home, "config.json"),
			JSON.stringify({
				dev: {
					settleSeconds: 0.05,
					quietSeconds: 0,
					installCommand: "install-deps",
					appInstallCommand: "build-app",
					...dev,
				},
			}),
		);
		const d = await startDaemon({
			home,
			env: testEnv(home),
			logger: createMemoryLogger(),
			plugins: [
				liveReloadPlugin({
					root,
					pollMs: 20,
					run: runner,
					appInstalled: () => true,
					rustAppKept: () => false,
					appHome,
					...extra,
				}),
			],
		});
		d.ctx.onEvent((e) => events.push(e));
		daemon = d;
		return d;
	}

	const reloads = (): DevReloadEvent[] => events.filter((e): e is DevReloadEvent => e.type === "dev.reload");

	beforeEach(() => {
		const h = tempHome("helm-lr-");
		const r = tempHome("helm-lrc-");
		home = h.home;
		root = r.home;
		cleanups = [h.cleanup, r.cleanup];
		makeCheckout(root);
		commands = [];
		failing = new Set();
		events = [];
	});
	afterEach(async () => {
		await daemon?.shutdown("test");
		daemon = undefined;
		for (const c of cleanups) c();
	});

	it("installs dependencies, rebuilds the app, then restarts helmd once idle", async () => {
		const d = await boot();
		assert.equal(d.ctx.info.liveReload?.branch, "main");
		let busy = ["board-agent"];
		d.ctx.lifecycle.addBusyCheck("test", () => busy);
		const to = commit(
			root,
			{
				"package.json": '{ "x": 1 }\n',
				"blood/main.blood": "fn main() { }\n",
				"src/daemon/server.ts": "export const x = 2;\n",
			},
			"New server bits",
		);
		const pending = await waitFor(() => reloads().find((e) => e.phase === "restart_pending"));
		assert.deepEqual(commands, ["install-deps", "build-app"]);
		assert.deepEqual(
			reloads().map((e) => e.phase),
			["ready", "app_building", "app_installed", "restart_pending"],
		);
		assert.equal(pending.to, to);
		assert.deepEqual(pending.parts, { daemon: true, extension: true, app: true, deps: true });
		assert.deepEqual(pending.waitingFor, ["board-agent"]);
		assert.equal(d.ctx.lifecycle.pendingRestart()?.waitingFor[0], "board-agent");
		// The status names the new code it waits to load: commits and helmd's changed files.
		const changes = d.ctx.lifecycle.pendingRestart()?.changes;
		assert.equal(changes?.to, to);
		assert.deepEqual(changes?.commits, [{ hash: git(root, "rev-parse", "--short", to), subject: "New server bits" }]);
		assert.deepEqual(changes?.files, ["package.json", "src/daemon/server.ts"]);
		// Running threads pause at their next step boundary; new turns wait.
		assert.equal(d.ctx.lifecycle.pendingRestart()?.phase, "pausing");
		assert.match(pending.text, /pause at their next step; they resume after it/);
		assert.equal(d.restartRequested, false);
		busy = [];
		await d.closed;
		assert.equal(d.restartRequested, true);
		assert.equal(existsSync(d.paths.stopped), false, "a restart leaves no stopped marker");
		assert.equal(d.ctx.info.liveReload?.commit, to);
	});

	it("leaves the app alone when this helmd is not the one Helm.app connects to (a test's or a second HELM_HOME)", async () => {
		// The installer relaunches the app with this helmd's environment: a helmd on another home
		// would take the user's app over (Agents 0, a Dispatch that cannot start).
		const d = await boot({}, join(root, "the-users-helm"));
		// Hold the restart (a busy thread) so it cannot happen before the assertions below.
		let busy = ["board-agent"];
		d.ctx.lifecycle.addBusyCheck("test", () => busy);
		const to = commit(root, {
			"blood/main.blood": "fn main() {   }\n",
			"src/daemon/server.ts": "export const x = 8;\n",
		});
		await waitFor(() => reloads().find((e) => e.phase === "restart_pending" && e.to === to));
		assert.deepEqual(commands, []);
		assert.deepEqual(
			reloads().map((e) => e.phase),
			["ready", "restart_pending"],
		);
		assert.equal(d.restartRequested, false);
		// helmd itself still restarts onto the new code; only the app is left alone.
		busy = [];
		await d.closed;
		assert.equal(d.restartRequested, true);
		assert.deepEqual(commands, []);
	});

	it("only recycles Pi processes when only extension code changed, and skips the app when only it is untouched", async () => {
		const d = await boot();
		const recycled: string[] = [];
		d.ctx.lifecycle.addRecycler((reason) => recycled.push(reason));
		commit(root, { "src/extension/ui/u.ts": "export const u = 2;\n" });
		await waitFor(() => reloads().find((e) => e.phase === "ready"));
		await waitFor(() => recycled.length > 0);
		assert.deepEqual(commands, []);
		assert.equal(d.ctx.lifecycle.pendingRestart(), undefined);
		assert.equal(d.restartRequested, false);
	});

	it("stops at a failed install; a failed app build keeps the old app and still restarts helmd", async () => {
		failing.add("install-deps");
		const d = await boot();
		commit(root, { "package-lock.json": "{}\n", "src/daemon/server.ts": "export const x = 3;\n" });
		const failed = await waitFor(() => reloads().find((e) => e.phase === "deps_failed"));
		assert.match(failed.error ?? "", /boom/);
		await new Promise((r) => setTimeout(r, 150));
		assert.deepEqual(
			reloads().map((e) => e.phase),
			["deps_failed"],
		);
		assert.equal(d.ctx.lifecycle.pendingRestart(), undefined);

		failing = new Set(["build-app"]);
		commit(root, { "blood/main.blood": "fn main() {  }\n", "src/daemon/server.ts": "export const x = 4;\n" });
		await waitFor(() => reloads().find((e) => e.phase === "app_failed"));
		await d.closed;
		assert.equal(d.restartRequested, true);
	});

	it("does nothing while dev.liveReload is off (read at each change), during a merge, or on another branch", async () => {
		const d = await boot({ liveReload: false });
		// Hold the restart (a busy thread) so it can be cancelled below.
		d.ctx.lifecycle.addBusyCheck("test", () => ["board-agent"]);
		commit(root, { "src/daemon/server.ts": "export const x = 5;\n" });
		await waitFor(() => d.ctx.info.liveReload?.commit === git(root, "rev-parse", "HEAD"));
		assert.deepEqual(reloads(), []);

		// Switched on again without a restart.
		writeFileSync(join(home, "config.json"), JSON.stringify({ dev: { settleSeconds: 0.05 } }));
		git(root, "checkout", "-q", "-b", "feature");
		commit(root, { "src/daemon/server.ts": "export const x = 6;\n" });
		git(root, "checkout", "-q", "main");
		writeFileSync(join(root, ".git/MERGE_HEAD"), "x\n");
		await new Promise((r) => setTimeout(r, 200));
		assert.deepEqual(reloads(), [], "on another branch, then mid-merge: nothing");
		// The branch moves while MERGE_HEAD is there (git merge itself would clear it).
		git(root, "update-ref", "refs/heads/main", "feature");
		await new Promise((r) => setTimeout(r, 200));
		assert.deepEqual(reloads(), [], "still mid-merge (MERGE_HEAD)");
		const { rmSync } = await import("node:fs");
		rmSync(join(root, ".git/MERGE_HEAD"));
		const pending = await waitFor(() => reloads().find((e) => e.phase === "restart_pending"));
		assert.equal(pending.parts.daemon, true);
		assert.ok(d.ctx.lifecycle.cancelRestart());
	});

	it("warms the worktree seed at start and after an app/ change, one run at a time", async () => {
		let release: (() => void) | undefined;
		const slowRunner: CommandRunner = async (command, options) => {
			if (command === "warm-seed" && commands.filter((c) => c === "warm-seed").length === 0) {
				commands.push(command);
				await new Promise<void>((r) => {
					release = r;
				});
				return { ok: true, tail: "app:seed: warmed" };
			}
			return runner(command, options);
		};
		const d = await boot({}, home, { seedCommand: "warm-seed", seedSupported: () => true, run: slowRunner });
		d.ctx.lifecycle.addBusyCheck("test", () => ["board-agent"]);
		await waitFor(() => commands.includes("warm-seed"));
		// Two app/ changes while the first run is going: one more run after it, not two.
		commit(root, { "app/src/main.rs": "fn main() { 1; }\n", "blood/main.blood": "fn main() { 1; }\n" });
		await waitFor(() => commands.filter((c) => c === "build-app").length === 1);
		commit(root, { "app/src/main.rs": "fn main() { 2; }\n", "blood/main.blood": "fn main() { 2; }\n" });
		await waitFor(() => commands.filter((c) => c === "build-app").length === 2);
		// Not touching app/: no run.
		commit(root, { "README.md": "x\n" });
		await new Promise((r) => setTimeout(r, 150));
		assert.deepEqual(commands, ["warm-seed", "build-app", "build-app"]);
		release?.();
		await waitFor(() => commands.length === 4);
		await new Promise((r) => setTimeout(r, 100));
		assert.deepEqual(commands, ["warm-seed", "build-app", "build-app", "warm-seed"]);
	});

	it("leaves the seed alone without clone support, for another helmd, or with dev.liveReload off", async () => {
		const d = await boot({}, home, { seedCommand: "warm-seed", seedSupported: () => false });
		commit(root, { "app/src/main.rs": "fn main() { 3; }\n", "blood/main.blood": "fn main() { 3; }\n" });
		await waitFor(() => commands.includes("build-app"));
		await d.shutdown("test");
		daemon = undefined;
		assert.deepEqual(commands, ["build-app"]);

		commands = [];
		const other = await boot({}, join(root, "the-users-helm"), { seedCommand: "warm-seed", seedSupported: () => true });
		commit(root, { "app/src/main.rs": "fn main() { 4; }\n", "blood/main.blood": "fn main() { 4; }\n" });
		await waitFor(() => other.ctx.info.liveReload?.commit === git(root, "rev-parse", "HEAD"));
		await new Promise((r) => setTimeout(r, 150));
		await other.shutdown("test");
		daemon = undefined;
		assert.deepEqual(commands, []);

		await boot({ liveReload: false }, home, { seedCommand: "warm-seed", seedSupported: () => true });
		await new Promise((r) => setTimeout(r, 150));
		assert.deepEqual(commands, []);
	});

	it("warms the seed for a Rust change without installing, and installs a Blood change without the seed", async () => {
		await boot({}, home, { seedCommand: "warm-seed", seedSupported: () => true });
		await waitFor(() => commands.length === 1);
		commit(root, { "app/src/main.rs": "fn main() { 5; }\n" });
		await waitFor(() => commands.length === 2);
		commit(root, { "blood/main.blood": "fn main() { 5; }\n" });
		await waitFor(() => commands.length === 3);
		assert.deepEqual(commands, ["warm-seed", "warm-seed", "build-app"]);
	});

	it("leaves the app alone after app:install-rust", async () => {
		const d = await boot({}, home, { rustAppKept: () => true });
		commit(root, { "blood/main.blood": "fn main() { 6; }\n" });
		await waitFor(() => d.ctx.info.liveReload?.commit === git(root, "rev-parse", "HEAD"));
		await new Promise((r) => setTimeout(r, 150));
		assert.deepEqual(commands, []);
		const apps = join(home, "Applications");
		mkdirSync(apps, { recursive: true });
		assert.equal(rustAppKept(home), false);
		writeFileSync(join(apps, ".Helm.app.rust"), "");
		assert.equal(rustAppKept(home), true);
	});

	it("is off when helmd does not run from a checkout", async () => {
		const logger = createMemoryLogger();
		daemon = await startDaemon({ home, env: testEnv(home), logger, plugins: [liveReloadPlugin({ root: null })] });
		assert.equal(daemon.ctx.info.liveReload, undefined);
		assert.ok(logger.lines.some((l) => l.includes("live reload: off")));
	});
});
