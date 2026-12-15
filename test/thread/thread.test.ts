import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { HelmClient } from "../../src/client/index.ts";
import { register } from "../../src/extension/thread/index.ts";
import {
	buildThreadPrompt,
	THREAD_RULES_SECTION,
	THREAD_SECTION,
	THREAD_TASK_SECTION,
} from "../../src/extension/thread/prompt.ts";
import { THREAD_TOOL_NAMES } from "../../src/extension/thread/tools.ts";
import { resolveConfig } from "../../src/protocol/config.ts";
import { ErrorCode, type HelmError } from "../../src/protocol/errors.ts";
import { beforeAgentStart, fakeHelm, fakePi, runTool, startTestHelm, type TestHelm } from "../agent/harness.ts";

describe("thread module", () => {
	let helm: TestHelm;
	let client: HelmClient;
	let api: ReturnType<typeof fakePi>;
	let drive: string;

	beforeEach(async () => {
		helm = await startTestHelm();
		client = await helm.connect("thread");
		api = fakePi();
		register(
			api.pi,
			fakeHelm("thread", helm.home, async () => client, { agentId: "board", threadId: "board-1" }),
		);
		drive = join(helm.home, "agents", "board", "drive");
	});
	afterEach(async () => {
		await helm.stop();
	});

	it("registers report and ask_agent", () => {
		assert.deepEqual([...api.tools.keys()], [...THREAD_TOOL_NAMES]);
		assert.deepEqual(api.events().sort(), [
			"agent_before_settle",
			"agent_settled",
			"before_agent_start",
			"context",
			"context_with_system",
			"resources_discover",
			"session_before_compact",
			"session_compact",
			"session_start",
			"tool_call",
			"tool_execution_end",
			"tool_result",
			"turn_end",
		]);
	});

	it("still has its task and CREW.md after a compaction", async () => {
		await api.fire("session_compact", { fromExtension: true, compactionEntry: { details: { helm: {} } } });
		const event = beforeAgentStart();
		await api.fire("before_agent_start", event);
		const sections = event.systemPromptOptions.sections;
		assert.match(sections[THREAD_TASK_SECTION] ?? "", /Find why the e2e login test flakes/);
		assert.match(sections[THREAD_RULES_SECTION] ?? "", /Thread rules for Board/);
	});

	it("says who the thread works for, repeats the task, and injects THREADS.md re-read on every run", async () => {
		const event = beforeAgentStart();
		await api.fire("before_agent_start", event);
		const sections = event.systemPromptOptions.sections;
		assert.match(sections[THREAD_SECTION] ?? "", /thread "Fix flaky e2e" \(board-1\), working for the agent Board/);
		assert.match(sections[THREAD_SECTION] ?? "", /final message of each turn is your report/);
		assert.match(sections[THREAD_TASK_SECTION] ?? "", /Find why the e2e login test flakes/);
		assert.match(sections[THREAD_RULES_SECTION] ?? "", /Thread rules for Board/);

		writeFileSync(join(drive, "THREADS.md"), "# Thread rules\n\n- Run `npm test` before reporting.\n");
		const next = beforeAgentStart();
		await api.fire("before_agent_start", next);
		assert.match(next.systemPromptOptions.sections[THREAD_RULES_SECTION] ?? "", /Run `npm test` before reporting/);
	});

	it("reads CREW.md when a Drive from before the agents rename has no THREADS.md", async () => {
		rmSync(join(drive, "THREADS.md"));
		writeFileSync(join(drive, "CREW.md"), "# Old rules\n\n- Keep commits small.\n");
		const event = beforeAgentStart();
		await api.fire("before_agent_start", event);
		const rules = event.systemPromptOptions.sections[THREAD_RULES_SECTION] ?? "";
		assert.match(rules, /Keep commits small/);
		assert.match(rules, /drive\/CREW\.md/);
	});

	it("leaves <thread_task> out while the task is still a message, so it is not sent twice", async () => {
		const task = "Find why the e2e login test flakes and fix it.";
		// The first run: the task is the prompt.
		const first = { ...beforeAgentStart(), prompt: task };
		await api.fire("before_agent_start", first);
		assert.equal(first.systemPromptOptions.sections[THREAD_TASK_SECTION], undefined);
		assert.match(first.systemPromptOptions.sections[THREAD_SECTION] ?? "", /your first message/);
		// A later run: the task is a user message in the context.
		const entries = [{ type: "message", message: { role: "user", content: [{ type: "text", text: task }] } }];
		const later = beforeAgentStart();
		await api.fire("before_agent_start", later, { sessionManager: { buildContextEntries: () => entries } });
		assert.equal(later.systemPromptOptions.sections[THREAD_TASK_SECTION], undefined);
		// After a compaction summarised it away: the section brings it back.
		const compacted = beforeAgentStart();
		await api.fire("before_agent_start", compacted, {
			sessionManager: { buildContextEntries: () => [{ type: "compaction", summary: "…" }] },
		});
		assert.match(
			compacted.systemPromptOptions.sections[THREAD_TASK_SECTION] ?? "",
			/Find why the e2e login test flakes/,
		);
	});

	it("drops the skills pi.threadExcludeSkills names from the prompt", async () => {
		const { config } = resolveConfig({ pi: { threadExcludeSkills: ["effect*", "web-perf"] } });
		// SAFETY: the thread module only calls `request`; config.get answers from the config above.
		const stub = {
			request: async (method: string, params: unknown) =>
				method === "config.get" ? { config } : client.request(method as never, params as never),
		} as unknown as HelmClient;
		const own = fakePi();
		register(
			own.pi,
			fakeHelm("thread", helm.home, async () => stub, { agentId: "board", threadId: "board-1" }),
		);
		const skill = (name: string) => ({ name, description: name, filePath: `/s/${name}/SKILL.md` });
		const event = {
			...beforeAgentStart(),
			systemPromptOptions: {
				...beforeAgentStart().systemPromptOptions,
				skills: [skill("effect"), skill("effect-setup"), skill("web-perf"), skill("diagnosing-bugs")],
			},
		};
		await own.fire("before_agent_start", event);
		assert.deepEqual(
			event.systemPromptOptions.skills.map((s) => s.name),
			["diagnosing-bugs"],
		);
	});

	it("keeps a thread with a worktree out of the user's checkout and explains [helm] messages", () => {
		const prompt = buildThreadPrompt({
			thread: {
				...helm.workThread,
				cwd: "/h/worktrees/board/fix/app",
				worktree: { path: "/h/worktrees/board/fix", branch: "helm/board/fix", baseBranch: "main", repo: "/tmp/proj" },
			},
			agent: helm.agent,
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
		// helmd does not wake the agent for a report file; it lists the path in the next report.
		const description = api.tools.get("report")?.description ?? "";
		assert.match(description, /lists the file's path under the report your agent gets when your turn ends/);
		assert.doesNotMatch(description, /is notified/);
		const { text } = await runTool(api.tools, "report", { title: "Flake root cause", body: "The fixture races." });
		const call = helm.calls.at(-1);
		assert.equal(call?.method, "thread.report");
		assert.equal(call?.role, "thread");
		assert.equal(call?.threadId, "board-1");
		const path = text.match(/saved to (\S+)\./)?.[1] ?? "";
		assert.ok(path.startsWith(join(drive, "reports")), path);
		assert.match(readFileSync(path, "utf8"), /The fixture races/);
	});

	it("ask_agent sets the thread to needs_input", async () => {
		const { text } = await runTool(api.tools, "ask_agent", { question: "Delete the old fixture?" });
		assert.deepEqual(helm.calls.at(-1)?.params, { question: "Delete the old fixture?", threadId: "board-1" });
		assert.match(text, /End your turn now/);
		const { thread } = await client.request("thread.get", {});
		assert.equal(thread.state, "needs_input");
		assert.equal(thread.needs, "Delete the old fixture?");
	});

	it("a thread connection cannot start threads (helmd enforces the role table)", async () => {
		await assert.rejects(
			client.request("thread.start", { name: "x", task: "y" }),
			(e: HelmError) => e.code === ErrorCode.Forbidden,
		);
	});
});
