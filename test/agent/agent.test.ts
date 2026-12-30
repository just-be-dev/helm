import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { HelmClient } from "../../src/client/index.ts";
import { formatDigestCounts } from "../../src/extension/agent/format.ts";
import { piHasContextFile, register } from "../../src/extension/agent/index.ts";
import { AGENT_RULES_SECTION, AGENT_SECTION, buildAgentPrompt } from "../../src/extension/agent/prompt.ts";
import { loadSelfFromFiles } from "../../src/extension/agent/self.ts";
import { explainHelmError } from "../../src/extension/agent/tool-kit.ts";
import { AGENT_TOOL_NAMES, keepItemIds, scheduleSpecFrom } from "../../src/extension/agent/tools.ts";
import { ErrorCode, HelmError, notImplemented } from "../../src/protocol/errors.ts";
import type { HelmMethod, ThreadStartParams } from "../../src/protocol/methods.ts";
import { NEEDS_YOU_CONTEXT_MAX } from "../../src/protocol/model.ts";
import { DRIVE_TEMPLATE_FILES, readDriveTemplate } from "../../src/store/templates.ts";
import { grow, sessionWithModel, templateSummary } from "../compaction/helpers.ts";
import { waitFor } from "../helpers.ts";
import { beforeAgentStart, fakeHelm, fakePi, MODEL, POLICY, runTool, startTestHelm, type TestHelm } from "./harness.ts";

describe("agent module", () => {
	let helm: TestHelm;
	let client: HelmClient;
	let api: ReturnType<typeof fakePi>;
	let drive: string;

	beforeEach(async () => {
		helm = await startTestHelm({ projectDir: "/work/board" });
		client = await helm.connect("agent");
		api = fakePi();
		register(
			api.pi,
			fakeHelm("agent", helm.home, async () => client, { agentId: "board", threadId: "board-agent" }),
		);
		drive = join(helm.home, "agents", "board", "drive");
	});
	afterEach(async () => {
		await helm.stop();
	});

	it("registers every agent tool with a description and no prompt snippet", () => {
		assert.deepEqual([...api.tools.keys()], [...AGENT_TOOL_NAMES]);
		for (const tool of api.tools.values()) {
			assert.ok(tool.description.length > 80, `${tool.name} has a real description`);
			// The schemas carry the descriptions; a `<tools>` line would repeat them in the prompt.
			assert.equal(tool.promptSnippet, undefined, `${tool.name} has no prompt snippet`);
		}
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

	it("adds the agent prompt and the Drive's AGENTS.md, re-read on every run", async () => {
		const event = beforeAgentStart();
		await api.fire("before_agent_start", event);
		const prompt = event.systemPromptOptions.sections[AGENT_SECTION] ?? "";
		assert.match(prompt, /You are Board, an agent in Helm/);
		assert.match(prompt, /Ship the inspector restyle/);
		assert.match(prompt, new RegExp(drive.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
		assert.match(prompt, /`coding` \(anthropic\/claude-opus-5-5, thinking medium\)/);
		assert.match(prompt, /`trivial` \(anthropic\/claude-haiku-5-5, thinking off\)/);
		// The allowlist, with each model's default kinds, and the guidance to start cheap.
		assert.match(prompt, /- `anthropic\/claude-opus-5-5` \(default for coding; any thinking level/);
		assert.match(prompt, /Pick the cheapest model and the lowest thinking level that will do the job well/);
		assert.match(prompt, /move the same thread to a stronger model with thread_send `model`/);
		assert.doesNotMatch(prompt, /Pass an explicit `model` only when/);
		assert.match(prompt, /Project directory: \/work\/board/);
		assert.match(prompt, /NOTES\.md/);
		// Who speaks: [helm] marks Helm's own messages; everything else is the user.
		assert.match(prompt, /Every message from Helm itself starts with `\[helm\]`/);
		assert.match(prompt, /Anything that does not start with `\[helm\]` is from the user/);
		assert.match(prompt, /Whenever you need something from the user[^.]*add it as a needs-you item/);
		assert.match(prompt, /write the steps into THREADS.md once/);
		// Deployment links: recorded with the tool after a verified deploy; thread report them.
		assert.match(prompt, /record where with the `deployment` tool: after a deploy is verified/);
		assert.match(prompt, /a new prod URL replaces the old one/);
		assert.match(prompt, /start of its final message, cut after 2000 characters/);
		assert.doesNotMatch(prompt, /the end of its last message/);
		// Worktrees: briefs name files and goals, not the main checkout; merging is the agent's step.
		assert.match(prompt, /automatically gets its own worktree and a new branch made from the project's current branch/);
		assert.match(prompt, /do not tell a thread to work in the project's main checkout, on the main branch/);
		assert.match(prompt, /Merging a finished branch is a separate step/);
		// Replies are short chat answers, not reports.
		assert.match(prompt, /a few sentences at most, plain prose, no headings, no checkmark or status lists/);
		const rules = event.systemPromptOptions.sections[AGENT_RULES_SECTION] ?? "";
		assert.match(rules, /Board: agent rules/);

		writeFileSync(join(drive, "AGENTS.md"), "# Board rules\n\n- Always use worktrees.\n");
		const second = beforeAgentStart();
		await api.fire("before_agent_start", second);
		assert.match(second.systemPromptOptions.sections[AGENT_RULES_SECTION] ?? "", /Always use worktrees/);
	});

	it("tells an agent without a project that threads get scratch directories", () => {
		const { projectDir: _p, ...noProject } = helm.agent;
		const prompt = buildAgentPrompt({ agent: noProject, drivePath: drive });
		assert.match(prompt, /each thread starts in an empty scratch directory of its own/);
		assert.doesNotMatch(prompt, /start in your Drive/);
	});

	it("thread_start describes the thinking default by kind and what cwd and worktree do", () => {
		const parameters = JSON.stringify(api.tools.get("thread_start")?.parameters);
		assert.match(parameters, /else the kind.s default/);
		assert.match(
			parameters,
			/Inside a git repository \(your project or another\): that place in the thread's own worktree/,
		);
		assert.match(
			api.tools.get("thread_start")?.description ?? "",
			/Do not tell it to work in the project's main checkout/,
		);
	});

	it("does not inject AGENTS.md twice when Pi already loaded it as a context file", async () => {
		const text = readFileSync(join(drive, "AGENTS.md"), "utf8");
		const event = beforeAgentStart([{ path: join(drive, "AGENTS.md"), content: text }]);
		event.systemPromptOptions.sections[AGENT_RULES_SECTION] = "stale";
		await api.fire("before_agent_start", event);
		assert.equal(event.systemPromptOptions.sections[AGENT_RULES_SECTION], undefined);
		assert.ok(event.systemPromptOptions.sections[AGENT_SECTION]);
	});

	it("matches Pi's context file by real path, and injects AGENTS.md again when Pi's copy is stale", async () => {
		// Pi names context files by the physical cwd; HELM_HOME may be a symlink to it (or the reverse).
		const link = join(helm.home, "drive-link");
		symlinkSync(drive, link);
		const viaLink = join(link, "AGENTS.md");
		const text = readFileSync(join(drive, "AGENTS.md"), "utf8");
		const same = beforeAgentStart([{ path: viaLink, content: text }]);
		await api.fire("before_agent_start", same);
		assert.equal(same.systemPromptOptions.sections[AGENT_RULES_SECTION], undefined);

		// The agent rewrote its rules after Pi read them at process start.
		writeFileSync(join(drive, "AGENTS.md"), "# Board rules\n\n- Ask before merging.\n");
		const stale = beforeAgentStart([{ path: viaLink, content: text }]);
		await api.fire("before_agent_start", stale);
		assert.match(stale.systemPromptOptions.sections[AGENT_RULES_SECTION] ?? "", /Ask before merging/);

		assert.equal(piHasContextFile([{ path: viaLink, content: "x" }], join(drive, "AGENTS.md"), "\uFEFFx"), true);
		assert.equal(piHasContextFile([{ path: join(helm.home, "AGENTS.md"), content: "x" }], viaLink, "x"), false);
	});

	it("hands NOTES.md to the first run after a compaction, once", async () => {
		writeFileSync(join(drive, "NOTES.md"), "# Plan\n\n- board-1 fixes the flake\n");
		const [before] = await api.fire("before_agent_start", beforeAgentStart());
		assert.equal(before, undefined);
		// Pi compacted on its own (its summary has no Helm state block): NOTES.md and the state block.
		await api.fire("session_compact", { fromExtension: false });
		const [after] = (await api.fire("before_agent_start", beforeAgentStart())) as Array<{
			message?: { content: string };
		}>;
		assert.match(after?.message?.content ?? "", /board-1 fixes the flake/);
		assert.match(after?.message?.content ?? "", /### Threads \(not archived\)\n- board-1 "Fix flaky e2e": idle/);
		const [again] = await api.fire("before_agent_start", beforeAgentStart());
		assert.equal(again, undefined);
	});

	/** The background summary has finished (its status is cleared), however long helmd took to answer. */
	const summaryDone = (s: { statuses: Array<[string, string | undefined]> }): boolean =>
		s.statuses.length > 0 && s.statuses.at(-1)?.[1] === undefined;

	it("compacts in the background: summary at 120k, swap at 160k with the Helm state block, then NOTES.md", async () => {
		writeFileSync(join(drive, "NOTES.md"), "# Plan\n\n- keep going\n");
		await client.request("digest.needsYou", {
			agentId: "board",
			add: { text: "Merge helm/board/board-1?", threadId: "board-1" },
		});
		const s = sessionWithModel(() => templateSummary("agent history"));
		await api.fire("session_start", {}, s);
		grow(s, 125_000);
		const [first] = await api.fire("turn_end", { entries: [] }, s);
		assert.equal(first, undefined, "the summary runs in the background");
		await waitFor(() => s.summaryCalls === 1 && summaryDone(s));
		s.turn(10_000);
		s.turn(10_000);
		s.tokens = 165_000;
		type Settle = Array<{ entries: Array<{ type: string; summary?: string; firstKeptEntryId?: string }> } | undefined>;
		// More than keepRecentTokens arrived since the summary's cut: a catch-up runs first.
		const [waiting] = (await api.fire("agent_before_settle", { entries: [], outcome: "completed" }, s)) as Settle;
		assert.ok(!waiting?.entries.some((e) => e.type === "compaction"), "the swap waits for the catch-up");
		await waitFor(() => s.summaryCalls === 2 && summaryDone(s));
		const [result] = (await api.fire("agent_before_settle", { entries: [], outcome: "completed" }, s)) as Settle;
		const compaction = result?.entries.find((e) => e.type === "compaction");
		assert.ok(compaction, "the held summary is swapped in at the boundary");
		assert.match(compaction.summary ?? "", /## Goal\n- agent history/);
		assert.match(compaction.summary ?? "", /<helm-state>[\s\S]*- board-1 "Fix flaky e2e": idle[\s\S]*<\/helm-state>/);
		assert.match(compaction.summary ?? "", /\[n1\] Merge helm\/board\/board-1\? \(thread board-1\)/);
		assert.ok(s.entries.some((e) => e.sourceEntry.id === compaction.firstKeptEntryId));
		assert.equal(s.summaryCalls, 2, "no model call at the swap beyond the catch-up");
		// The next run starts with NOTES.md; the state block is in the summary already.
		const [after] = (await api.fire("before_agent_start", beforeAgentStart())) as Array<{
			message?: { content: string };
		}>;
		assert.match(after?.message?.content ?? "", /keep going/);
		assert.doesNotMatch(after?.message?.content ?? "", /Threads/);
	});

	it("thread_start passes the brief, kind, and options to thread.start", async () => {
		const { text } = await runTool(api.tools, "thread_start", {
			name: "Restyle header",
			task: "Restyle the inspector header per the spec in docs/inspector.md.",
			kind: "simple",
			thinking: "low",
			worktree: true,
			baseBranch: "main",
		});
		const call = helm.calls.find((c) => c.method === "thread.start");
		assert.ok(call);
		const { startId, ...sent } = call.params as ThreadStartParams;
		assert.ok(startId);
		assert.deepEqual(sent, {
			agentId: "board",
			name: "Restyle header",
			task: "Restyle the inspector header per the spec in docs/inspector.md.",
			kind: "simple",
			thinking: "low",
			worktree: true,
			baseBranch: "main",
		});
		assert.equal(call.role, "agent");
		assert.match(text, /Started thread board-2/);
		assert.match(text, /anthropic\/claude-sonnet-5-5 \(simple\)/);
		assert.match(text, /report will arrive as a message/);
	});

	it("thread_start whose reply is lost finds the thread it started, and never says to try again", async () => {
		const client = await helm.connect("agent");
		let reaches = true;
		const lossy = {
			request: async (method: HelmMethod, params: never) => {
				if (method !== "thread.start") return client.request(method, params);
				const { startId } = params as ThreadStartParams;
				if (reaches) helm.daemon.ctx.store.updateThread("board-1", { startId: startId! });
				throw new HelmError(ErrorCode.Unavailable, "thread.start timed out", { reason: "timeout" });
			},
		};
		const { pi, tools } = fakePi();
		// SAFETY: the tools only call `request`.
		const source = async () => lossy as unknown as HelmClient;
		register(pi, fakeHelm("agent", helm.home, source, { agentId: "board", threadId: "board-agent" }));
		const { text } = await runTool(tools, "thread_start", { name: "x", task: "y" });
		assert.match(text, /Started thread board-1/);
		reaches = false;
		await assert.rejects(runTool(tools, "thread_start", { name: "x", task: "y" }), (e: Error) => {
			assert.match(e.message, /may still be starting: look for it with thread_list/);
			assert.doesNotMatch(e.message, /try again/i);
			return true;
		});
		const other = explainHelmError("thread.send", new HelmError(ErrorCode.Unavailable, "x", { reason: "timeout" }));
		assert.match(other.message, /may still be doing it/);
		assert.doesNotMatch(other.message, /try again/i);
	});

	it("thread_start accepts an explicit model and rejects a malformed one", async () => {
		await runTool(api.tools, "thread_start", {
			name: "x",
			task: "y",
			kind: "coding",
			model: "anthropic/claude-haiku-4-5",
		});
		const call = helm.calls.find((c) => c.method === "thread.start");
		assert.ok(call);
		assert.deepEqual((call.params as { model: unknown }).model, { provider: "anthropic", id: "claude-haiku-4-5" });
		await assert.rejects(
			runTool(api.tools, "thread_start", { name: "x", task: "y", kind: "coding", model: "haiku" }),
			/provider\/id/,
		);
	});

	it("thread_send, thread_read, thread_list, thread_stop, thread_archive reach helmd", async () => {
		const sent = await runTool(api.tools, "thread_send", {
			threadId: "board-1",
			message: "Use the fixture lock.",
			mode: "steer",
		});
		assert.deepEqual(helm.calls.at(-1)?.params, { threadId: "board-1", text: "Use the fixture lock.", mode: "steer" });
		assert.match(sent.text, /delivered when its current run finishes/);

		const read = await runTool(api.tools, "thread_read", { threadId: "board-1", transcript: true });
		assert.deepEqual(helm.calls.at(-1)?.params, { threadId: "board-1", fullReply: true, transcript: true, limit: 20 });
		assert.match(read.text, /Found the race in the login fixture/);
		assert.match(read.text, /\[e2\] assistant/);
		assert.match(read.text, /sinceEntryId "e2"/);

		const list = await runTool(api.tools, "thread_list", {});
		assert.deepEqual(helm.calls.at(-1)?.params, { agentId: "board", role: "thread", includeArchived: false });
		assert.match(list.text, /board-1 "Fix flaky e2e": idle/);

		const stopped = await runTool(api.tools, "thread_stop", { threadId: "board-1" });
		assert.match(stopped.text, /state: stopped/);
		const archived = await runTool(api.tools, "thread_archive", { threadId: "board-1" });
		assert.deepEqual(helm.calls.at(-1)?.params, { threadId: "board-1", removeWorktree: false });
		assert.match(archived.text, /Archived board-1/);
	});

	it("digest_set keeps ids of unchanged items and rejects a long headline", async () => {
		await runTool(api.tools, "digest_set", {
			headline: "Restyle in progress",
			needsYou: [{ text: "Merge #41?" }],
			inProgress: [{ text: "Header restyle", threadId: "board-2" }],
		});
		const first = (helm.calls.findLast((c) => c.method === "digest.set")?.params ?? {}) as { agentId: string };
		assert.equal(first.agentId, "board");
		const digestPath = join(drive, "digest.json");
		const firstDigest = JSON.parse(readFileSync(digestPath, "utf8"));
		const id = firstDigest.needsYou[0].id;

		const { text } = await runTool(api.tools, "digest_set", {
			headline: "Restyle in progress; header done",
			needsYou: [{ text: "Merge #41?" }, { text: "Ship on Friday?" }],
			done: [{ text: "Header restyle" }],
		});
		const second = JSON.parse(readFileSync(digestPath, "utf8"));
		assert.equal(second.needsYou[0].id, id, "same text keeps its id");
		assert.notEqual(second.needsYou[1].id, id);
		assert.match(
			text,
			/^Digest updated: headline "Restyle in progress; header done"; needs you 2, in progress 0, done 1\./,
		);
		assert.match(text, /New: needs you \[.+\] Ship on Friday\?; done \[.+\] Header restyle\./);
		assert.doesNotMatch(text, /Merge #41/, "items that stay are not echoed");
		assert.ok(!text.includes("\n"), "one line");

		await assert.rejects(runTool(api.tools, "digest_set", { headline: "x".repeat(101) }), /limit is 100/);

		// Live (Sonnet): a new headline without needsYou used to clear the open question.
		await runTool(api.tools, "digest_set", { headline: "Header done", done: [{ text: "Header" }] });
		const third = JSON.parse(readFileSync(digestPath, "utf8"));
		assert.deepEqual(
			third.needsYou.map((i: { text: string }) => i.text),
			["Merge #41?", "Ship on Friday?"],
			"a list left out keeps its items",
		);
		assert.equal(third.needsYou[0].id, id);
		await runTool(api.tools, "digest_set", { headline: "Header done", needsYou: [] });
		assert.deepEqual(JSON.parse(readFileSync(digestPath, "utf8")).needsYou, [], "an empty list clears it");
	});

	it("digest_done adds one done item without resending lists; digest_set { headline } keeps them", async () => {
		await runTool(api.tools, "digest_set", {
			headline: "Start",
			needsYou: [{ text: "Merge #41?" }],
			done: [{ text: "Old" }],
		});
		const { text } = await runTool(api.tools, "digest_done", {
			text: "Header merged",
			threadId: "board-2",
			link: "https://github.com/x/pull/41",
			headline: "Header shipped",
		});
		assert.deepEqual(helm.calls.at(-1)?.params, {
			agentId: "board",
			add: { text: "Header merged", threadId: "board-2", link: "https://github.com/x/pull/41" },
			headline: "Header shipped",
		});
		assert.match(
			text,
			/^Added done item \S+, headline "Header shipped"\. Digest: needs you 1, in progress 0, done 2\.$/,
		);
		const digest = JSON.parse(readFileSync(join(drive, "digest.json"), "utf8"));
		assert.deepEqual(
			digest.done.map((i: { text: string }) => i.text),
			["Header merged", "Old"],
		);
		assert.equal(digest.needsYou.length, 1);
		await assert.rejects(runTool(api.tools, "digest_done", { text: "x", headline: "y".repeat(101) }), /limit/);

		await runTool(api.tools, "digest_set", { headline: "Only the headline" });
		const after = JSON.parse(readFileSync(join(drive, "digest.json"), "utf8"));
		assert.equal(after.headline, "Only the headline");
		assert.deepEqual(after.done, digest.done, "a headline-only digest_set keeps done");
		assert.deepEqual(after.needsYou, digest.needsYou);
	});

	it("task_update done with an outcome does not touch the digest (the outcome is the done line)", async () => {
		const task = {
			id: "board-1",
			agentId: "board",
			title: "Fix flaky e2e",
			brief: "b",
			status: "done" as const,
			blockedBy: [],
			outcome: "Flake fixed (merged)",
			createdBy: "agent" as const,
			createdAt: "t",
			updatedAt: "t",
			startedAt: "t",
		};
		await helm.stop();
		helm = await startTestHelm({ overrides: { "task.update": () => ({ task, ready: [] }) } });
		client = await helm.connect("agent");
		api = fakePi();
		register(
			api.pi,
			fakeHelm("agent", helm.home, async () => client, { agentId: "board", threadId: "board-agent" }),
		);
		const { text } = await runTool(api.tools, "task_update", {
			taskId: "board-1",
			status: "done",
			outcome: "Flake fixed (merged)",
		});
		assert.equal(helm.calls.at(-1)?.method, "task.update");
		assert.ok(!helm.calls.some((c) => c.method === "digest.done"));
		assert.equal(text, 'Task board-1 "Fix flaky e2e" is done.');
	});

	it("notes appends to and reads the Drive's NOTES.md, by section or tail", async () => {
		const notes = join(drive, "NOTES.md");
		writeFileSync(notes, "# Notes\n\n## Threads\n\n- board-1: flake\n\n## Decisions\n\n- tabs\n");
		await runTool(api.tools, "notes", { action: "append", text: "- board-2: header", section: "threads" });
		await runTool(api.tools, "notes", { action: "append", text: "- spaces? no" });
		await runTool(api.tools, "notes", { action: "append", text: "- ask about Friday", section: "Open questions" });
		assert.equal(
			readFileSync(notes, "utf8"),
			"# Notes\n\n## Threads\n\n- board-1: flake\n- board-2: header\n\n## Decisions\n\n- tabs\n- spaces? no\n\n## Open questions\n\n- ask about Friday\n",
		);
		const section = await runTool(api.tools, "notes", { action: "read", section: "Threads" });
		assert.equal(section.text, "## Threads\n\n- board-1: flake\n- board-2: header");
		const tail = await runTool(api.tools, "notes", { action: "read", tail: 1 });
		assert.equal(tail.text, "- ask about Friday");
		await assert.rejects(runTool(api.tools, "notes", { action: "read", section: "Nope" }), /no section/);
		await assert.rejects(runTool(api.tools, "notes", { action: "append" }), /needs `text`/);

		// A NOTES.md that points outside the Drive is refused, not followed.
		const outside = join(helm.home, "elsewhere.md");
		writeFileSync(outside, "secret\n");
		rmSync(notes);
		symlinkSync(outside, notes);
		await assert.rejects(runTool(api.tools, "notes", { action: "append", text: "x" }), /outside your Drive/);
		await assert.rejects(runTool(api.tools, "notes", { action: "read" }), /outside your Drive/);
		assert.equal(readFileSync(outside, "utf8"), "secret\n");
	});

	it("deployment sets, replaces by label and removes links", async () => {
		const url = "https://podcast-studio-app-prod.devtools-fm.workers.dev";
		const set = await runTool(api.tools, "deployment", {
			action: "set",
			url,
			label: "prod",
			env: "Cloudflare Workers",
		});
		assert.deepEqual(helm.calls.at(-1)?.params, {
			agentId: "board",
			set: { url, label: "prod", env: "Cloudflare Workers" },
		});
		assert.match(set.text, /Recorded prod: https:\/\/podcast-studio/);
		const replaced = await runTool(api.tools, "deployment", {
			action: "set",
			url: "https://new.workers.dev",
			label: "prod",
		});
		assert.match(replaced.text, /live at:\n {2}- prod: https:\/\/new\.workers\.dev\n?$/);
		const digest = JSON.parse(readFileSync(join(drive, "digest.json"), "utf8"));
		assert.equal(digest.deployments.length, 1);
		assert.match(readFileSync(join(drive, "DIGEST.md"), "utf8"), /## Live at/);
		await assert.rejects(runTool(api.tools, "deployment", { action: "set", url: "ftp://x" }), /http\(s\)/);
		await assert.rejects(runTool(api.tools, "deployment", { action: "set" }), /needs `url`/);
		const removed = await runTool(api.tools, "deployment", { action: "remove", label: "prod" });
		assert.match(removed.text, /Removed prod\.\nlive at: \(none\)/);
	});

	it("pull_request registers and stops tracking a PR", async () => {
		const url = "https://github.com/Makisuo/bark/pull/67";
		const set = await runTool(api.tools, "pull_request", { action: "set", url, threadId: "board-1", note: "okta" });
		assert.deepEqual(helm.calls.at(-1)?.params, { agentId: "board", set: { url, threadId: "board-1", note: "okta" } });
		assert.match(
			set.text,
			/^Registered Makisuo\/bark#67;.*\npull requests:\n {2}- Makisuo\/bark#67: not checked yet <https/,
		);
		assert.match(readFileSync(join(drive, "DIGEST.md"), "utf8"), /## Pull requests/);
		await assert.rejects(
			runTool(api.tools, "pull_request", { action: "set", url: "https://gitlab.com/x" }),
			/GitHub pull request/,
		);
		const removed = await runTool(api.tools, "pull_request", { action: "remove", url: "Makisuo/bark#67" });
		assert.match(removed.text, /^Stopped tracking Makisuo\/bark#67\.\npull requests: \(none\)$/);
	});

	it("needs_you adds and resolves an item", async () => {
		const added = await runTool(api.tools, "needs_you", {
			action: "add",
			text: "Approve the deploy?",
			threadId: "board-1",
		});
		assert.deepEqual(helm.calls.at(-1)?.params, {
			agentId: "board",
			add: { text: "Approve the deploy?", threadId: "board-1" },
		});
		assert.match(added.text, /^Added needs-you item n1\. Digest: needs you 1, in progress 0, done \d+\.$/);
		const resolved = await runTool(api.tools, "needs_you", { action: "resolve", itemId: "n1" });
		assert.match(resolved.text, /^Resolved n1 \(moved to done\)\. Digest: needs you \d+,/);
		assert.deepEqual(helm.calls.at(-1)?.params, { agentId: "board", resolve: "n1", drop: false });
		await assert.rejects(runTool(api.tools, "needs_you", { action: "add" }), /needs `text`/);
	});

	it("needs_you passes options and allowText through, and refuses allowText false without options", async () => {
		const options = [{ label: "Blue/green", description: "no downtime" }, { label: "In place" }];
		await runTool(api.tools, "needs_you", { action: "add", text: "Which migration?", options, allowText: false });
		assert.deepEqual(helm.calls.at(-1)?.params, {
			agentId: "board",
			add: { text: "Which migration?", options, allowText: false },
		});
		await assert.rejects(
			runTool(api.tools, "needs_you", { action: "add", text: "x", allowText: false }),
			/allowText: false needs `options`/,
		);
	});

	it("needs_you passes context and a recommended option, trimmed, and refuses a context over the limit", async () => {
		const options = [
			{ label: "Outcomes only", description: "Keep it, retitle it 'Recent outcomes'", recommended: true },
			{ label: "Collapse it" },
		];
		const context = "The Done section repeats Tasks.\n\nI recommend **Outcomes only**.";
		await runTool(api.tools, "needs_you", {
			action: "add",
			text: "Agent view's Done section: keep or collapse?",
			context: `  ${context}\n`,
			options,
		});
		assert.deepEqual(helm.calls.at(-1)?.params, {
			agentId: "board",
			add: { text: "Agent view's Done section: keep or collapse?", context, options },
		});
		await assert.rejects(
			runTool(api.tools, "needs_you", { action: "add", text: "x", context: "y".repeat(NEEDS_YOU_CONTEXT_MAX + 1) }),
			/context is \d+ characters; the limit is/,
		);
	});

	it("needs_you passes a merge offer through as its own parameter, and task_update queues a task", async () => {
		const options = [{ label: "Merge" }, { label: "Not yet" }];
		const merge = { option: "Merge", branch: "helm/board/x", commit: "4be19c0", message: "Merge x" };
		await runTool(api.tools, "needs_you", { action: "add", text: "Merge x?", options, merge });
		assert.deepEqual(helm.calls.at(-1)?.params, { agentId: "board", add: { text: "Merge x?", options }, merge });
		await runTool(api.tools, "task_update", { taskId: "board-1", autoStart: true }).catch(() => undefined);
		const update = helm.calls.findLast((c) => c.method === "task.update");
		assert.equal((update?.params as { autoStart?: boolean } | undefined)?.autoStart, true);
	});

	it("propose_command sends the command verbatim with an absolute cwd, and says it waits for the user", async () => {
		const { text } = await runTool(api.tools, "propose_command", {
			command: "mise run cloudflare:profile",
			why: "Rotate the leaked tokens",
			cwd: "sub/dir",
			shareOutput: false,
		});
		assert.deepEqual(helm.calls.at(-1)?.params, {
			command: "mise run cloudflare:profile",
			why: "Rotate the leaked tokens",
			cwd: join(process.cwd(), "sub/dir"),
			shareOutput: false,
		});
		assert.match(text, /Proposed as needs-you item c1/);
		await runTool(api.tools, "propose_command", { command: "ls", why: "w", cwd: "~/x" });
		const lastCwd = () => (helm.calls.at(-1)?.params as { cwd?: string } | undefined)?.cwd;
		assert.equal(lastCwd(), "~/x", "~ is helmd's to expand");
		await runTool(api.tools, "propose_command", { command: "ls", why: "w" });
		assert.equal(lastCwd(), process.cwd(), "default: the tool's cwd");
	});

	it("schedule sets, lists, and cancels", async () => {
		const set = await runTool(api.tools, "schedule", {
			action: "set",
			task: "Check the nightly e2e run.",
			dailyAt: "09:00",
			days: ["Mon", "tue"],
		});
		assert.deepEqual(helm.calls.at(-1)?.params, {
			agentId: "board",
			task: "Check the nightly e2e run.",
			spec: { kind: "daily", time: "09:00", days: ["mon", "tue"] },
		});
		assert.match(set.text, /daily at 9:00 AM local on mon, tue/);
		const list = await runTool(api.tools, "schedule", { action: "list" });
		assert.match(list.text, /1 schedule/);
		const cancel = await runTool(api.tools, "schedule", { action: "cancel", scheduleId: "s1" });
		assert.match(cancel.text, /Cancelled s1/);
	});

	it("agent_list and agent_digest read other agents", async () => {
		const list = await runTool(api.tools, "agent_list", {});
		assert.match(list.text, /Board \(you\) \(board, alias "bd"\)/);
		assert.match(list.text, /purpose: Ship the inspector restyle/);
		await runTool(api.tools, "digest_set", { headline: "All good" });
		const one = await runTool(api.tools, "agent_digest", { agentId: "board" });
		assert.match(one.text, /headline: All good/);
		const all = await runTool(api.tools, "agent_digest", {});
		assert.match(all.text, /All good/);
	});

	it("agent_set_purpose changes the agent's own purpose", async () => {
		const set = await runTool(api.tools, "agent_set_purpose", { purpose: "  Own the board.  " });
		assert.match(set.text, /Your purpose is now: Own the board\./);
		const list = await runTool(api.tools, "agent_list", {});
		assert.match(list.text, /purpose: Own the board\./);
		await assert.rejects(runTool(api.tools, "agent_set_purpose", { purpose: "  " }), /must not be empty/);
	});

	it("turns helmd errors into messages the model can act on", async () => {
		await assert.rejects(runTool(api.tools, "thread_read", { threadId: "nope" }), /Not found: thread nope not found/);
	});
});

describe("agent_create", () => {
	it("passes the brief and the user's request to agent.create", async () => {
		let created: unknown;
		const helm = await startTestHelm({
			overrides: {
				"agent.create": (p) => {
					created = p;
					const now = new Date().toISOString();
					const agent = {
						id: "malleable",
						name: p.name,
						purpose: p.purpose,
						model: MODEL,
						threadModels: POLICY,
						threadId: "malleable-agent",
						state: "active" as const,
						createdAt: now,
						updatedAt: now,
						createdBy: { agentId: "board", name: "Board" },
					};
					const thread = { ...helm.workThread, id: "malleable-agent", agentId: "malleable", role: "agent" as const };
					return { agent, thread, delivery: "started" as const };
				},
			},
		});
		try {
			const client = await helm.connect("agent");
			const api = fakePi();
			register(
				api.pi,
				fakeHelm("agent", helm.home, async () => client, { agentId: "board" }),
			);
			const { text } = await runTool(api.tools, "agent_create", {
				name: "Malleable",
				purpose: "A moonframe-like framework on effect-rune.",
				firstMessage: "Read moonframe first.",
				userRequest: "I want to make a similar framework to moonframe using effect-rune",
				thinking: "low",
			});
			assert.match(text, /Created agent Malleable \(id malleable\)/);
			assert.deepEqual(created, {
				name: "Malleable",
				purpose: "A moonframe-like framework on effect-rune.",
				firstMessage: "Read moonframe first.",
				userRequest: "I want to make a similar framework to moonframe using effect-rune",
				thinking: "low",
				// Only the main profile (the real profile.list): nothing to choose, helmd applies its default.
			});
		} finally {
			await helm.stop();
		}
	});
});

describe("agent module without the supervisor", () => {
	it("reports methods helmd does not implement yet", async () => {
		const helm = await startTestHelm({
			overrides: {
				"thread.start": () => {
					throw notImplemented("thread.start");
				},
			},
		});
		try {
			const client = await helm.connect("agent");
			const api = fakePi();
			register(
				api.pi,
				fakeHelm("agent", helm.home, async () => client, { agentId: "board" }),
			);
			await assert.rejects(
				runTool(api.tools, "thread_start", { name: "a", task: "b", kind: "trivial" }),
				/Helm cannot do this yet \(thread.start is not implemented/,
			);
		} finally {
			await helm.stop();
		}
	});

	it("falls back to the files when helmd is unreachable", async () => {
		const helm = await startTestHelm();
		try {
			const ext = fakeHelm(
				"agent",
				helm.home,
				async () => {
					throw new Error("connect ECONNREFUSED");
				},
				{ agentId: "board", threadId: "board-agent" },
			);
			const self = loadSelfFromFiles(ext.paths, ext.env);
			assert.equal(self?.agent.name, "Board");
			const api = fakePi();
			register(api.pi, ext);
			const event = beforeAgentStart();
			await api.fire("before_agent_start", event);
			assert.match(event.systemPromptOptions.sections[AGENT_SECTION] ?? "", /You are Board/);
			await assert.rejects(runTool(api.tools, "thread_list", {}), /helmd\) is not reachable/);
		} finally {
			await helm.stop();
		}
	});
});

describe("agent helpers", () => {
	it("formatDigestCounts counts the lists and names answered needs-you items", () => {
		const digest = {
			headline: "h",
			needsYou: [
				{ id: "n1", text: "Merge?", answer: { option: "Yes", at: "t" } },
				{ id: "n2", text: "Ship?" },
			],
			inProgress: [{ id: "p1", text: "x" }],
			done: [],
			updatedAt: "t",
		};
		// SAFETY: only the list fields formatDigestCounts reads are filled in.
		assert.equal(
			formatDigestCounts(digest as unknown as Parameters<typeof formatDigestCounts>[0]),
			"needs you 2 (answered, waiting for you: n1), in progress 1, done 0",
		);
	});

	it("keepItemIds reuses ids by text, once each", () => {
		const existing = [
			{ id: "a", text: "Merge #41?" },
			{ id: "b", text: "Ship?" },
		];
		assert.deepEqual(
			keepItemIds(
				[{ text: "Merge #41? " }, { text: "Merge #41?" }, { text: "New" }, { id: "z", text: "Ship?" }],
				existing,
			),
			[{ text: "Merge #41? ", id: "a" }, { text: "Merge #41?" }, { text: "New" }, { id: "z", text: "Ship?" }],
		);
		assert.equal(keepItemIds(undefined, existing), undefined);
	});

	it("scheduleSpecFrom validates", () => {
		assert.deepEqual(scheduleSpecFrom({ everyMinutes: 30 }), { kind: "interval", everyMinutes: 30 });
		assert.deepEqual(scheduleSpecFrom({ at: "2030-01-01T09:00:00Z" }), { kind: "once", at: "2030-01-01T09:00:00Z" });
		assert.throws(() => scheduleSpecFrom({}), /exactly one/);
		assert.throws(() => scheduleSpecFrom({ everyMinutes: 5, at: "2030-01-01" }), /exactly one/);
		assert.throws(() => scheduleSpecFrom({ dailyAt: "9:00" }), /HH:MM/);
		assert.throws(() => scheduleSpecFrom({ dailyAt: "09:00", days: ["funday"] }), /unknown day/);
		assert.throws(() => scheduleSpecFrom({ at: "soon" }), /ISO 8601/);
	});

	it("the Drive templates exist and use only known placeholders", () => {
		const known = new Set([
			"name",
			"id",
			"purpose",
			"projectDir",
			"agentModel",
			"codingModel",
			"simpleModel",
			"trivialModel",
		]);
		for (const file of DRIVE_TEMPLATE_FILES) {
			const text = readDriveTemplate(file);
			assert.ok(existsSync(new URL(`../../src/extension/agent/templates/${file}`, import.meta.url)), file);
			assert.doesNotMatch(text, /Placeholder written by WP1/, file);
			for (const [, key] of text.matchAll(/\{\{(\w+)\}\}/g)) assert.ok(known.has(key ?? ""), `${file}: {{${key}}}`);
		}
		// Models are settings (agent.json, shown in the agent's prompt and changed with
		// /agent set); a copy in AGENTS.md would look editable and go stale.
		assert.doesNotMatch(readDriveTemplate("AGENTS.md"), /\{\{\w+Model\}\}|claude-/u);
		assert.match(readDriveTemplate("AGENTS.md"), /\/agent set/u);
	});
});

describe("thread_read's last reply", () => {
	it("is read in full from the session file, not the 4000-character copy", async () => {
		const { lastAssistantText } = await import("../../src/pi-child/transcript.ts");
		const { formatThreadRead } = await import("../../src/extension/agent/format.ts");
		const { tempHome } = await import("../helpers.ts");
		const { home, cleanup } = tempHome();
		try {
			const file = join(home, "s.jsonl");
			const long = `start ${"x".repeat(9000)} end`;
			const line = (id: string, role: string, content: unknown) =>
				JSON.stringify({ type: "message", id, message: { role, content } });
			writeFileSync(
				file,
				[
					line("1", "user", "task"),
					line("2", "assistant", [{ type: "text", text: long }]),
					line("3", "assistant", [{ type: "toolCall", name: "bash" }]),
					'{"torn',
				].join("\n"),
			);
			assert.equal(lastAssistantText(file), long);
			assert.equal(lastAssistantText(join(home, "missing.jsonl")), undefined);
			// SAFETY: formatThreadRead reads only the fields set here.
			const thread = {
				id: "b-1",
				name: "t",
				role: "thread",
				state: "idle",
				cwd: home,
				model: { provider: "anthropic", id: "x" },
				thinking: "low",
				usage: { turns: 1, costUsd: 0 },
				lastReply: long.slice(0, 4000),
				sessionFile: file,
			} as never;
			const text = formatThreadRead({ thread, lastReplyFull: long });
			assert.match(text, /x end/u);
		} finally {
			cleanup();
		}
	});
});
