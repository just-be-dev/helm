/** Two machines sharing a state remote, for the mail tests (forwarded messages, handover requests). */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliIO } from "../../src/cli/io.ts";
import { runCli } from "../../src/cli/main.ts";
import type { DaemonPlugin } from "../../src/daemon/context.ts";
import { handoverPlugin } from "../../src/daemon/handover/index.ts";
import { leasePlugin, type LeasePluginOptions } from "../../src/daemon/lease/index.ts";
import { mailPlugin } from "../../src/daemon/mail/index.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import type { Machine } from "../../src/protocol/machine.ts";
import { type StateContext, stateClone, stateSync } from "../../src/state/git.ts";
import { testEnv } from "../helpers.ts";
import { boot, type Harness } from "../supervisor/harness.ts";

export const POLL_MS = 100;

export function io(env: NodeJS.ProcessEnv): CliIO {
	return { env, stdout: () => {}, stderr: () => {}, readStdin: async () => "" };
}

export function context(home: string, id: string): StateContext {
	mkdirSync(home, { recursive: true });
	const m: Machine = { id, name: id, platform: "linux", createdAt: "2026-01-01T00:00:00.000Z" };
	writeFileSync(join(home, "machine.json"), JSON.stringify(m));
	return { home, env: { ...testEnv(home), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }, machine: m };
}

export const plugins = (env: NodeJS.ProcessEnv, lease: Omit<LeasePluginOptions, "env"> = {}): DaemonPlugin[] => [
	leasePlugin({ env, ...lease }),
	handoverPlugin({ env }),
	mailPlugin({ env, pollMs: POLL_MS }),
];

export function world(): FakePiWorld {
	return new FakePiWorld({ respond: ({ text }) => `got: ${text.slice(0, 40)}` });
}

/**
 * alpha holds agent `ops` (its lease claimed by `helm state init`); beta has cloned the state repo.
 * Nothing is running yet.
 */
export async function alphaHoldsOps(root: string): Promise<{ a: StateContext; b: StateContext; remote: string }> {
	const remote = join(root, "state.git");
	const a = context(join(root, "a"), "alpha");
	const b = context(join(root, "b"), "beta");
	execFileSync("git", ["init", "--bare", "--quiet", "--initial-branch=main", remote], { env: a.env });
	const A0 = await boot(a.home, { world: world(), plugins: plugins(a.env) });
	await A0.client.request("agent.create", { name: "Ops", purpose: "p" });
	await A0.close();
	assert.equal(await runCli(["state", "init", "--remote", remote], io(a.env)), 0);
	await stateSync(a);
	await stateClone(b, remote);
	return { a, b, remote };
}

export type { Harness };
