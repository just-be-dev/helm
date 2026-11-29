import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { HelmClient } from "../../src/client/index.ts";
import { register } from "../../src/extension/crew/index.ts";
import {
	buildCrewPrompt,
	CREW_RULES_SECTION,
	CREW_SECTION,
	CREW_TASK_SECTION,
} from "../../src/extension/crew/prompt.ts";
import { CREW_TOOL_NAMES } from "../../src/extension/crew/tools.ts";
import { ErrorCode, type HelmError } from "../../src/protocol/errors.ts";
import { beforeAgentStart, fakeHelm, fakePi, runTool, startTestHelm, type TestHelm } from "../captain/harness.ts";

describe("crew module", () => {
	let helm: TestHelm;
	let client: HelmClient;
	let api: ReturnType<typeof fakePi>;
	let drive: string;

	beforeEach(async () => {
		helm = await startTestHelm();
		client = await helm.connect("crew");
		api = fakePi();
		register(
			api.pi,
			fakeHelm("crew", helm.home, async () => client, { captainId: "board", threadId: "board-1" }),
		);
		drive = join(helm.home, "captains", "board", "drive");
	});
	afterEach(async () => {
		await helm.stop();
	});

	it("registers report and ask_captain", () => {
		assert.deepEqual([...api.tools.keys()], [...CREW_TOOL_NAMES]);
		assert.deepEqual(api.events().sort(), [
			"agent_before_settle",
			"agent_settled",
			"before_agent_start",
			"context",
			"session_before_compact",
			"session_compact",
			"session_start",
			"turn_end",
		]);
	});

	it("still has its task and CREW.md after a compaction", async () => {
		await api.fire("session_compact", { fromExtension: true, compactionEntry: { details: { helm: {} } } });
		const event = beforeAgentStart();
		await api.fire("before_agent_start", event);
		const sections = event.systemPromptOptions.sections;
		assert.match(sections[CREW_TASK_SECTION] ?? "", /Find why the e2e login test flakes/);
		assert.match(sections[CREW_RULES_SECTION] ?? "", /Crew rules for Board/);
	});

	it("says who the thread works for, repeats the task, and injects CREW.md re-read on every run", async () => {
		const event = beforeAgentStart();
		await api.fire("before_agent_start", event);
		const sections = event.systemPromptOptions.sections;
		assert.match(sections[CREW_SECTION] ?? "", /thread "Fix flaky e2e" \(board-1\), working for the captain Board/);
		assert.match(sections[CREW_SECTION] ?? "", /final message of each turn is your report/);
		assert.match(sections[CREW_TASK_SECTION] ?? "", /Find why the e2e login test flakes/);
		assert.match(sections[CREW_RULES_SECTION] ?? "", /Crew rules for Board/);

		writeFileSync(join(drive, "CREW.md"), "# Crew rules\n\n- Run `npm test` before reporting.\n");
		const next = beforeAgentStart();
		await api.fire("before_agent_start", next);
		assert.match(next.systemPromptOptions.sections[CREW_RULES_SECTION] ?? "", /Run `npm test` before reporting/);
	});

	it("keeps a thread with a worktree out of the user's checkout and explains [helm] messages", () => {
		const prompt = buildCrewPrompt({
			thread: {
				...helm.crewThread,
				cwd: "/h/worktrees/board/fix/app",
				worktree: { path: "/h/worktrees/board/fix", branch: "helm/board/fix", baseBranch: "main", repo: "/tmp/proj" },
			},
			captain: helm.captain,
			drivePath: drive,
		});
		assert.match(prompt, /Work only inside \/h\/worktrees\/board\/fix\./);
		assert.match(prompt, /original checkout at \/tmp\/proj belongs to the user/);
		assert.match(prompt, /do not edit files, commit, or switch branches there, even when your task names that path/);
		assert.match(prompt, /a path under \/tmp\/proj is the same path under \/h\/worktrees\/board\/fix/);
		assert.match(prompt, /Commit your work on your own branch, `helm\/board\/fix`/);
		assert.match(prompt, /your working directory is \/h\/worktrees\/board\/fix\/app/);
		assert.match(prompt, /Messages that start with `\[helm\]` come from Helm itself/);
		assert.match(prompt, /A fresh worktree holds only the files git tracks/);
		assert.match(prompt, /You may read files from \/tmp\/proj \(for example to copy a `.env`\) but never change them/);
	});

	it("report writes a file in the Drive's reports/ through helmd", async () => {
		// helmd does not wake the captain for a report file; it lists the path in the next report.
		const description = api.tools.get("report")?.description ?? "";
		assert.match(description, /lists the file's path under the report your captain gets when your turn ends/);
		assert.doesNotMatch(description, /is notified/);
		const { text } = await runTool(api.tools, "report", { title: "Flake root cause", body: "The fixture races." });
		const call = helm.calls.at(-1);
		assert.equal(call?.method, "crew.report");
		assert.equal(call?.role, "crew");
		assert.equal(call?.threadId, "board-1");
		const path = text.match(/saved to (\S+)\./)?.[1] ?? "";
		assert.ok(path.startsWith(join(drive, "reports")), path);
		assert.match(readFileSync(path, "utf8"), /The fixture races/);
	});

	it("ask_captain sets the thread to needs_input", async () => {
		const { text } = await runTool(api.tools, "ask_captain", { question: "Delete the old fixture?" });
		assert.deepEqual(helm.calls.at(-1)?.params, { question: "Delete the old fixture?", threadId: "board-1" });
		assert.match(text, /End your turn now/);
		const { thread } = await client.request("thread.get", {});
		assert.equal(thread.state, "needs_input");
		assert.equal(thread.needs, "Delete the old fixture?");
	});

	it("a crew connection cannot start threads (helmd enforces the role table)", async () => {
		await assert.rejects(
			client.request("thread.start", { name: "x", task: "y" }),
			(e: HelmError) => e.code === ErrorCode.Forbidden,
		);
	});
});
