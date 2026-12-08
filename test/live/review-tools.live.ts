/**
 * Live check of the thread's guided review tools against the real `pi` (one short run of the
 * live model, test/live/model.ts; `mise run test:live`): a thread child calls review_skeleton,
 * submits a guide with review_guide, gets the validator's errors back, and retries once.
 * helmd's review methods are test handlers here; the real ones are covered in test/daemon.
 */

import { LIVE_MODEL_REF, LIVE_PROVIDER_ARGS } from "./model.ts";
import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import { findPi } from "../../src/cli/pi.ts";
import { extensionEntryPath } from "../../src/client/index.ts";
import { RpcPiChild } from "../../src/pi-child/index.ts";
import type { SettledRun } from "../../src/pi-child/types.ts";
import type { ReviewSkeleton } from "../../src/protocol/review.ts";
import { startTestHelm } from "../agent/harness.ts";

const HEAD = "a".repeat(40);
const HUNK = "src/login.ts#1a2b3c4d";
const SKELETON: ReviewSkeleton = {
	version: 1,
	baseRef: "main",
	branch: "helm/board/fix",
	base: "b".repeat(40),
	head: HEAD,
	commits: 1,
	files: [
		{
			path: "src/login.ts",
			status: "modified",
			added: 1,
			removed: 1,
			hunks: [
				{
					id: HUNK,
					path: "src/login.ts",
					header: "@@ -10,1 +10,1 @@",
					oldStart: 10,
					oldLines: 1,
					newStart: 10,
					newLines: 1,
					added: 1,
					removed: 1,
					excerpt: ["-await page.click(login)", "+await page.waitForSelector(login); await page.click(login)"],
				},
			],
		},
	],
	totals: { files: 1, hunks: 1, added: 1, removed: 1, mechanical: 0 },
};

describe("guided review tools against the real pi", () => {
	it("thread: skeleton, a refused guide, and one retry", async () => {
		const submissions: unknown[] = [];
		const helm = await startTestHelm({
			overrides: {
				"review.skeleton": () => ({ threadId: "board-1", skeleton: SKELETON }),
				"review.submitGuide": (params) => {
					submissions.push(params.guide);
					const link = "helm://review/board-1";
					if (submissions.length === 1)
						return {
							accepted: false,
							threadId: "board-1",
							head: HEAD,
							errors: ['group "g1": the title must start with "Login:" (test rule)'],
							warnings: [],
							link,
						};
					return { accepted: true, threadId: "board-1", head: HEAD, errors: [], warnings: [], link };
				},
			},
		});
		const thread = helm.workThread.id;
		const c = new RpcPiChild({
			command: findPi(process.env).path,
			sessionFile: join(helm.home, "agents", "board", "sessions", `${thread}.jsonl`),
			cwd: join(helm.home, "agents", "board", "drive"),
			model: LIVE_MODEL_REF,
			thinking: "off",
			extensions: [extensionEntryPath()],
			extraArgs: [
				"--no-extensions",
				...LIVE_PROVIDER_ARGS,
				"--no-skills",
				"--no-context-files",
				"--no-mcp",
				"--no-prompt-templates",
			],
			env: {
				HELM_ROLE: "thread",
				HELM_HOME: helm.home,
				HELM_SOCKET: "",
				HELM_THREAD_ID: thread,
				HELM_AGENT_ID: "board",
				HELM_TOKEN: helm.threadToken,
			},
		});
		try {
			await c.start();
			const settled = new Promise<SettledRun>((resolve) => c.on((e) => e.type === "settled" && resolve(e.run)));
			assert.equal(
				await c.prompt(
					"Your fix is committed (it waits for the login button before clicking; you ran `npm test`, which passed). Use no tools except review_skeleton and review_guide. Write the review guide for your branch now, with one group. Then end your turn with one short sentence.",
				),
				"started",
			);
			const run = await settled;
			console.log("thread reply:", run.text);
			assert.equal(run.errorMessage, undefined);
			assert.ok(
				helm.calls.some((x) => x.method === "review.skeleton"),
				"review_skeleton was called",
			);
			assert.equal(submissions.length, 2, "one refused guide, one retry");
			const last = JSON.stringify(submissions[1]);
			console.log("guide:", last);
			assert.ok(last.includes(HUNK), "the guide references the skeleton's hunk id");
			assert.match(last, /"title":"Login:/);
		} finally {
			await c.stop();
			await helm.stop();
		}
	});
});
