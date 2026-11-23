/**
 * Test helpers. Every test uses a temp HELM_HOME; never ~/.helm.
 */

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

/** Poll until `check` returns a truthy value or time runs out. */
export async function waitFor<T>(check: () => T | undefined | false, timeoutMs = 3000, stepMs = 10): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const value = check();
		if (value) return value;
		await sleep(stepMs);
	}
	throw new Error("waitFor timed out");
}
