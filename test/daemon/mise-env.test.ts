import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { HelmClient } from "../../src/client/index.ts";
import { ensureDaemon } from "../../src/client/ensure-daemon.ts";
import { tempHome, testEnv, waitFor } from "../helpers.ts";

/** What `mise run` in another checkout leaves in a helmd that it started. */
const TASK = {
	MISE_PROJECT_ROOT: "/other/checkout",
	MISE_CONFIG_ROOT: "/other/checkout",
	MISE_ORIGINAL_CWD: "/other/checkout",
	MISE_TASK_NAME: "app:install",
	MISE_TASK_DIR: "/other/checkout",
	__MISE_SESSION: "s",
	__MISE_DIFF: "d",
};

test("a helmd started from a mise task passes none of the task on to Pi, a background command or git", async () => {
	const { home, cleanup } = tempHome("helm-mise-");
	const seen = join(home, "seen");
	const bin = join(home, "shims");
	mkdirSync(seen);
	mkdirSync(bin);
	const fakePi = fileURLToPath(new URL("../fixtures/fake-pi.ts", import.meta.url));
	const shim = (name: string, then: string): string => {
		const path = join(bin, name);
		writeFileSync(path, `#!/bin/sh\nenv > '${seen}/${name}'\n${then}\n`, { mode: 0o755 });
		return path;
	};
	const pi = shim("pi", `exec '${process.execPath}' --disable-warning=ExperimentalWarning '${fakePi}' "$@"`);
	shim("git", 'PATH="${PATH#*:}" exec git "$@"');
	const read = (name: string): string => (existsSync(join(seen, name)) ? readFileSync(join(seen, name), "utf8") : "");
	const env = {
		...testEnv(home),
		...TASK,
		MISE_JOBS: "3",
		HELM_PI_BIN: pi,
		PATH: `${bin}${delimiter}${process.env.PATH}`,
	};
	const clients: HelmClient[] = [];
	const { socket } = await ensureDaemon({ home, env });
	try {
		const cli = await HelmClient.connect({ socketPath: socket, hello: { role: "cli" } });
		clients.push(cli);
		// In a git repository, so that the thread's worktree needs git.
		const repo = join(home, "repo");
		execFileSync("git", ["init", "-q", repo]);
		const commit = ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "commit"];
		execFileSync("git", [...commit, "-q", "--allow-empty", "-m", "x"], { cwd: repo });
		await cli.request("agent.create", { name: "Board", purpose: "p", projectDir: repo });
		const { thread } = await cli.request("thread.start", { agentId: "board", name: "Fix", task: "slow" });
		await waitFor(() => read("pi").includes(`HELM_THREAD_ID=${thread.id}`), 10_000);
		const token = /^HELM_TOKEN=(.*)$/m.exec(read("pi"))?.[1];
		assert.ok(token);
		const mine = await HelmClient.connect({
			socketPath: socket,
			hello: { role: "thread", threadId: thread.id, token },
		});
		clients.push(mine);
		await mine.request("background.start", {
			command: `env > '${seen}/part' && mv '${seen}/part' '${seen}/background'`,
			waitingOn: "it",
		});
		await waitFor(() => read("background") !== "" && read("git") !== "", 10_000);
		for (const kind of ["pi", "background", "git"]) {
			const got = read(kind);
			assert.match(got, /^MISE_JOBS=3$/m, `${kind} keeps the user's own setting`);
			for (const name of Object.keys(TASK)) assert.doesNotMatch(got, new RegExp(`^${name}=`, "m"), kind);
		}
	} finally {
		await clients[0]?.request("shutdown", {}).catch(() => undefined);
		for (const c of clients) await c.close();
		await waitFor(() => !existsSync(socket), 5000).catch(() => undefined);
		cleanup();
	}
});
