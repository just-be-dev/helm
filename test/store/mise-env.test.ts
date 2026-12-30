import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { leaveMiseTask, withoutMiseTask } from "../../src/store/mise-env.ts";

interface Case {
	name: string;
	env: Record<string, string>;
	want: Record<string, string>;
}

/** Shared with the app (`blood/mise_env_tests.blood`). */
const cases: Case[] = JSON.parse(readFileSync(new URL("../fixtures/mise-env.json", import.meta.url), "utf8"));

for (const { name, env, want } of cases)
	test(`without a mise task's environment: ${name}`, () => {
		assert.deepEqual(withoutMiseTask(env), want);
		const own = { ...env };
		leaveMiseTask(own);
		assert.deepEqual(own, want);
	});

test("app:install's wrapper starts its command without the task's variables, and keeps its exit code", () => {
	const script = fileURLToPath(new URL("../../scripts/without-mise-task.ts", import.meta.url));
	const run = (command: string): string =>
		execFileSync(process.execPath, [script, "/bin/sh", "-c", command], {
			env: { ...cases[0]!.env, NODE_NO_WARNINGS: "1" },
			encoding: "utf8",
		});
	const out = run("env");
	assert.doesNotMatch(
		out,
		/^(MISE_PROJECT_ROOT|MISE_TASK_NAME|MISE_CONFIG_ROOT|MISE_ORIGINAL_CWD|__MISE_\w+|usage_\w+)=/m,
	);
	assert.match(out, /^MISE_JOBS=3$/m);
	assert.throws(
		() => run("exit 7"),
		(e: { status?: number }) => e.status === 7,
	);
});
