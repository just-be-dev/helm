/**
 * Test helpers. Every test uses a temp HELM_HOME; never ~/.helm.
 */

import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync, symlinkSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

// helmd's atomic writes skip fsync in tests (read at each write, so import order does not matter;
// helmd processes the tests start inherit it). See writeFileAtomic in src/store/fs.ts.
process.env.HELM_TEST_NO_FSYNC = "1";

// Which provider runs Claude comes from the profile's auth.json: tests must not read this machine's
// (`main` is Pi's own directory). Live tests need the real one.
if (!process.argv.some((arg) => arg.endsWith(".live.ts")))
	process.env.PI_CODING_AGENT_DIR = join(tmpdir(), "helm-test-no-pi-dir");

export function tempHome(prefix = "helm-", base = tmpdir()): { home: string; cleanup: () => void } {
	// realpath: macOS tmpdir is a symlink; keep paths short for the socket.
	const home = realpathSync(mkdtempSync(join(base, prefix)));
	return { home, cleanup: () => rmSync(home, { recursive: true, force: true }) };
}

/**
 * Pins `router.mode` "current" (the classifier, escalating to the Orchestrator model) in `home`'s
 * config.json, for tests of the classifier path written before "hybrid" became the default.
 */
export function useClassifierRouter(home: string): void {
	writeFileSync(join(home, "config.json"), JSON.stringify({ router: { mode: "current" } }));
}

/** An env with HELM_HOME set and HELM_SOCKET cleared. */
export function testEnv(home: string): NodeJS.ProcessEnv {
	// HELM_IROH=off: no transfer sidecar (it would reach iroh's public relays); test/transfer turns it on.
	const env: NodeJS.ProcessEnv = { ...process.env, HELM_HOME: home, HELM_IROH: "off" };
	delete env.HELM_SOCKET;
	delete env.HELM_ROLE;
	return env;
}

export function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/** A promise with its resolve function, for holding a fake run until the test lets it go. */
export function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

/**
 * How much longer than its nominal timeout a `waitFor` may wait. The timeouts in tests are
 * "something is wrong" bounds, not expectations: a busy machine (a second `mise run check`, a
 * cargo build) must not turn a slow pass into a failure, and a passing wait returns as soon as
 * the check holds, so a generous bound costs nothing. `HELM_TEST_TIME_SCALE` overrides it.
 */
export const TIME_SCALE = Math.max(1, Number(process.env.HELM_TEST_TIME_SCALE) || 5);

export interface WaitOptions {
	/** Poll interval. Default 10 ms. */
	stepMs?: number;
	/** Treat a throwing check as "not yet" (e.g. a file read mid-write). */
	ignoreErrors?: boolean;
	/** Named in the timeout error. */
	what?: string;
}

/**
 * Poll until `check` returns a truthy value (it may be async) or `timeoutMs` × TIME_SCALE runs
 * out. The one polling helper for every test (live tests too): a pass returns at once.
 */
export async function waitFor<T>(
	check: () => T | undefined | false | null | Promise<T | undefined | false | null>,
	timeoutMs = 3000,
	options: number | WaitOptions = {},
): Promise<T> {
	const { stepMs = 10, ignoreErrors = false, what } = typeof options === "number" ? { stepMs: options } : options;
	const deadline = Date.now() + timeoutMs * TIME_SCALE;
	let lastError: unknown;
	for (;;) {
		try {
			const value = await check();
			if (value) return value;
		} catch (error) {
			if (!ignoreErrors) throw error;
			lastError = error;
		}
		if (Date.now() >= deadline) break;
		await sleep(stepMs);
	}
	const cause = lastError === undefined ? "" : ` (last error: ${String(lastError)})`;
	throw new Error(`waitFor timed out after ${timeoutMs * TIME_SCALE} ms${what ? `: ${what}` : ""}${cause}`);
}

/**
 * A TCP port free on 127.0.0.1 right now. Tests that need a fixed-looking port (an OAuth redirect
 * URL) take one per run, so two suites running at once (two worktrees) do not collide.
 */
export function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const server = createServer();
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			const port = typeof address === "object" && address ? address.port : 0;
			server.close(() => resolve(port));
		});
	});
}

/** The environment for git in tests: no prompts, no signing, a fixed author. */
export const GIT_TEST_ENV: NodeJS.ProcessEnv = {
	...process.env,
	GIT_TERMINAL_PROMPT: "0",
	GIT_CONFIG_COUNT: "1",
	GIT_CONFIG_KEY_0: "commit.gpgsign",
	GIT_CONFIG_VALUE_0: "false",
	GIT_AUTHOR_NAME: "t",
	GIT_AUTHOR_EMAIL: "t@example.com",
	GIT_COMMITTER_NAME: "t",
	GIT_COMMITTER_EMAIL: "t@example.com",
};

/** Run git in `cwd` and return its trimmed output. */
export function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		env: GIT_TEST_ENV,
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();
}

const repoTemplates = new Map<string, string>();
let templateRoot: string | undefined;

/**
 * A git repository at `dir` on branch `main` with `files` in one commit "init" (user t), made by
 * copying a template built once per file set in this process: `git init` plus a commit costs
 * five git processes, a copy none. Returns the real path of `dir`.
 */
export function makeRepo(dir: string, files: Record<string, string> = { "README.md": "hi\n" }): string {
	const key = JSON.stringify(Object.entries(files).sort(([a], [b]) => a.localeCompare(b)));
	let template = repoTemplates.get(key);
	if (!template) {
		if (!templateRoot) {
			const root = realpathSync(mkdtempSync(join(tmpdir(), "helm-git-templates-")));
			process.once("exit", () => rmSync(root, { recursive: true, force: true }));
			templateRoot = root;
		}
		template = join(templateRoot, String(repoTemplates.size));
		mkdirSync(template, { recursive: true });
		git(template, "init", "-q", "-b", "main");
		git(template, "config", "user.email", "t@example.com");
		git(template, "config", "user.name", "t");
		for (const [name, body] of Object.entries(files)) {
			mkdirSync(dirname(join(template, name)), { recursive: true });
			writeFileSync(join(template, name), body);
		}
		git(template, "add", "-A");
		git(template, "commit", "-q", "-m", "init");
		repoTemplates.set(key, template);
	}
	mkdirSync(dirname(dir), { recursive: true });
	cpSync(template, dir, { recursive: true });
	return realpathSync(dir);
}

/**
 * Advance a `ManualClock` in `stepMs` steps until `check` holds, letting real I/O (sockets, child
 * processes) run between steps. Fails after `maxSteps` steps of manual time.
 */
export async function advanceUntil(
	clock: { advance(ms: number): Promise<void>; now(): number },
	check: () => unknown,
	stepMs = 100,
	maxSteps = 1000,
): Promise<void> {
	for (let i = 0; i < maxSteps; i++) {
		if (await check()) return;
		await clock.advance(stepMs);
		await sleep(1);
	}
	if (await check()) return;
	throw new Error(`advanceUntil: no luck after ${maxSteps * stepMs} ms of manual time`);
}

/**
 * Pi's directory for a test with the fake `pi-sub-anthropic` extension in place (`fixtures/fake-claude-plugin`)
 * and, with `signedIn`, a made-up Claude account login. Returns the directory.
 */
export function fakeClaudePlugin(piDir: string, signedIn = true): string {
	mkdirSync(join(piDir, "extensions"), { recursive: true });
	symlinkSync(
		join(import.meta.dirname, "fixtures", "fake-claude-plugin"),
		join(piDir, "extensions", "pi-sub-anthropic"),
	);
	if (signedIn)
		writeFileSync(
			join(piDir, "auth.json"),
			JSON.stringify({ "pi-sub-anthropic": { type: "oauth", access: "a", refresh: "r", expires: 4102444800000 } }),
		);
	return piDir;
}
