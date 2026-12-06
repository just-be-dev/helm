/**
 * Test helpers. Every test uses a temp HELM_HOME; never ~/.helm.
 */

import { createServer } from "node:net";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function tempHome(prefix = "helm-"): { home: string; cleanup: () => void } {
	// realpath: macOS tmpdir is a symlink; keep paths short for the socket.
	const home = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
	return { home, cleanup: () => rmSync(home, { recursive: true, force: true }) };
}

/** An env with HELM_HOME set and HELM_SOCKET cleared. */
export function testEnv(home: string): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env, HELM_HOME: home };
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
