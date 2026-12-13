/**
 * The agent's tools. Each is a thin call to helmd; the descriptions are what the agent model
 * knows about each operation, so they say when and why to use it, not only what it does.
 */

import { THREAD_MODEL_ALLOW_TOOL_NAME, threadModelAllow } from "./thread-model-allow-tool.ts";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { parseModelRef } from "../../protocol/config.ts";
import type {
	DigestDoneParams,
	ScheduleSetParams,
	ThreadReadParams,
	ThreadSendParams,
	ThreadStartParams,
} from "../../protocol/methods.ts";
import {
	THREAD_KINDS,
	DELIVERY_MODES,
	DEPLOYMENT_LABEL_MAX,
	type DeploymentInput,
	DIGEST_DONE_MAX,
	DIGEST_HEADLINE_MAX,
	type DigestInput,
	type DigestItem,
	type DigestItemInput,
	NEEDS_YOU_CONTEXT_MAX,
	NEEDS_YOU_DESCRIPTION_MAX,
	NEEDS_YOU_LABEL_MAX,
	NEEDS_YOU_OPTIONS_MAX,
	type ScheduleSpec,
	THINKING_LEVELS,
	type Weekday,
} from "../../protocol/model.ts";
import { formatTaskList, type TaskPlanItem, type TaskUpdateParams, taskEffortText } from "../../protocol/tasks.ts";
import {
	HISTORY_READ_TOOL_NAME,
	HISTORY_SEARCH_TOOL_NAME,
	historyRead,
	historySearch,
} from "../shared/history-tools.ts";
import {
	ARTIFACT_REPLY_TOOL_NAME,
	ARTIFACT_TOOL_NAME,
	artifactPublish,
	artifactReply,
	SHARE_FILE_TOOL_NAME,
	shareFile,
} from "./artifact-tool.ts";
import { AGENT_CREATE_TOOL_NAME, agentCreate } from "./agent-create-tool.ts";
import { COMMAND_TOOL_NAME, proposeCommand } from "./command-tool.ts";
import {
	describeDelivery,
	formatAgentInfo,
	formatDeployment,
	formatDeployments,
	formatDigest,
	formatDigestCounts,
	formatNewItems,
	formatSchedule,
	formatThreadDetail,
	formatThreadList,
	formatThreadRead,
	MAX_TOOL_OUTPUT,
} from "./format.ts";
import { NOTES_TOOL_NAME, notesTool } from "./notes.ts";
import { type ClientSource, callHelm, clip, defineHelmTool, stringEnum, textResult } from "./tool-kit.ts";

/** What the tools need from the extension: the shared client and the agent's id. */
export interface AgentToolContext {
	client: ClientSource;
	/** The agent this process runs (from `HELM_AGENT_ID`, or `hello`). */
	agentId: () => Promise<string>;
	/** The agent's Drive (for the `notes` tool). */
	drivePath: () => Promise<string>;
}

const threadIdParam = Type.String({ description: 'Thread id, e.g. "board-3" (see thread_list).' });

const digestItemSchema = Type.Object({
	id: Type.Optional(
		Type.String({
			description:
				"Keep the id of an existing item (shown in brackets by digest_set and agent_digest). Omit for a new item.",
		}),
	),
	text: Type.String({ description: "One line." }),
	threadId: Type.Optional(Type.String({ description: "The thread this item is about." })),
	link: Type.Optional(
		Type.String({
			description:
				"A URL, e.g. a pull request, an artifact's helm://artifact/… link, or helm://review/<threadId> on a merge item.",
		}),
	),
});

const WEEKDAYS: readonly Weekday[] = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];

// ------------------------------------------------------------------ thread_start

function threadStart(ctx: AgentToolContext) {
	return defineHelmTool({
		name: "thread_start",
		label: "Start thread",
		description: `Start a thread: a separate agent session that does one piece of project work and reports back to you.

To start a planned task (task_plan), pass its \`taskId\`: the thread gets the task's id, title and brief (plus a "Depends on" section about its blockers), so \`name\` and \`task\` can be left out. A blocked task is refused unless \`force\` is true. Without \`taskId\`, a new task is created for the thread.

The thread sees nothing of your conversation, so \`task\` must be a complete brief: the goal and why, what to work on (files, modules, documents), what is already known, what "done" means and how to verify it, and what to report. Standing rules from your Drive's THREADS.md are added for it automatically.

\`kind\` picks a default model and thinking level: \`coding\` (code changes, debugging, design, judgment), \`simple\` (docs, mechanical edits, research, summaries), \`trivial\` (lookups, renames, formatting, one command). Or choose \`model\` and \`thinking\` yourself from your thread model list (in your instructions); a model not on it, or thinking above its cap, is refused. A planned task's own model and thinking apply unless you pass others. Pick the cheapest model and lowest thinking that will do the job well; if it fails, move the thread to a stronger model with thread_send \`model\` rather than starting on the top model.

In a git project the thread gets its own worktree on a new branch (from \`baseBranch\`, default the project's current branch), so parallel threads do not collide and the user's checkout stays untouched. Do not tell it to work in the project's main checkout or on the main branch; merging its branch is a separate step you take later. A \`cwd\` inside any git repository (another repository included) likewise gets its own worktree of that repository. Without a project or \`cwd\`, it gets an empty scratch directory. The thread starts working immediately; when its turn ends Helm sends you its report as a message. Do not poll it.`,
		promptSnippet:
			"Start a thread for one piece of work (complete task brief; kind, or model + thinking from your list)",
		parameters: Type.Object({
			taskId: Type.Optional(Type.String({ description: 'A planned task to start, e.g. "helm-41" (see task_list).' })),
			force: Type.Optional(
				Type.Boolean({ description: "Start the task even though some of its blockers are not done. Default false." }),
			),
			name: Type.Optional(
				Type.String({ description: 'Short human name, e.g. "Fix login redirect". Default: the task\'s title.' }),
			),
			task: Type.Optional(
				Type.String({
					description: "The complete task brief. This is all the thread knows. Default: the planned task's brief.",
				}),
			),
			kind: Type.Optional(
				stringEnum(THREAD_KINDS, {
					description:
						"Kind of work; picks the model from your thread model policy. Default: the task's kind, else coding.",
				}),
			),
			model: Type.Optional(
				Type.String({
					description: 'Model "provider/id" from your thread model list. Overrides `kind` and the task\'s model.',
				}),
			),
			thinking: Type.Optional(
				stringEnum(THINKING_LEVELS, {
					description:
						"Thinking level, within the model's cap. Default: the task's, else by kind: coding medium, simple low, trivial off (capped).",
				}),
			),
			worktree: Type.Optional(
				Type.Boolean({
					description:
						"Work in a new git worktree on its own branch. Default true when the working directory (`cwd`, else your project) is inside a git repository. false makes the thread work directly in the user's checkout; use it only when the user asked for that.",
				}),
			),
			baseBranch: Type.Optional(
				Type.String({
					description: "Branch or commit the worktree starts from. Default: that repository's current branch.",
				}),
			),
			cwd: Type.Optional(
				Type.String({
					description:
						"Absolute working directory. Inside a git repository (your project or another): that place in the thread's own worktree of it. Outside any repository: used as is, without a worktree. Default: your project directory (in the thread's worktree), or a scratch directory when you have no project.",
				}),
			),
		}),
		async execute(_id, params) {
			if (!params.taskId && (!params.name || !params.task))
				throw new Error("pass taskId (a planned task), or name and task (a new one)");
			const request: ThreadStartParams = { agentId: await ctx.agentId() };
			if (params.taskId) request.taskId = params.taskId;
			if (params.force) request.force = true;
			if (params.name) request.name = params.name;
			if (params.task) request.task = params.task;
			if (params.kind) request.kind = params.kind;
			if (params.model) {
				const model = parseModelRef(params.model);
				if (!model) throw new Error(`model must look like "provider/id", got "${params.model}"`);
				request.model = model;
			}
			if (params.thinking) request.thinking = params.thinking;
			if (params.worktree !== undefined) request.worktree = params.worktree;
			if (params.baseBranch) request.baseBranch = params.baseBranch;
			if (params.cwd) request.cwd = params.cwd;
			const result = await callHelm(ctx.client, "thread.start", request);
			const text = `Started thread ${result.thread.id}.\n${formatThreadDetail(result.thread)}\n${describeDelivery(result.delivery)} Its report will arrive as a message when its turn ends.`;
			return textResult(text, result);
		},
	});
}

// ------------------------------------------------------------------ thread_send

function threadSend(ctx: AgentToolContext) {
	return defineHelmTool({
		name: "thread_send",
		label: "Message thread",
		description: `Send a message to one of your threads: an answer to its question, a correction, or follow-up work that builds on what it already knows.

\`mode\` decides what happens when the thread is busy:
- \`queue\` (default): delivered when its current run finishes.
- \`steer\`: delivered into the current run after the tool calls in progress. Use it for a correction it should apply right away.
- \`interrupt\`: abort the current run and start over with this message. Use it only when the thread is going the wrong way.
An idle thread starts a turn in every mode. Every message wakes the thread and produces another report to you, so send one only when you want it to act.

\`model\` and \`thinking\` move the thread to another model or thinking level from your thread model list, from its next run on, keeping its conversation: use it when a cheaper model failed or got stuck, instead of starting a fresh thread on a stronger one.`,
		promptSnippet: "Message a thread (answer, correction, or follow-up work)",
		parameters: Type.Object({
			threadId: threadIdParam,
			message: Type.String({ description: "The message. Self-contained: say what you want and why." }),
			mode: Type.Optional(stringEnum(DELIVERY_MODES, { description: "queue (default), steer, or interrupt." })),
			model: Type.Optional(
				Type.String({ description: 'Run on this model "provider/id" (from your thread model list) from now on.' }),
			),
			thinking: Type.Optional(
				stringEnum(THINKING_LEVELS, {
					description: "Run at this thinking level (within the model's cap) from now on.",
				}),
			),
		}),
		async execute(_id, params) {
			const request: ThreadSendParams = {
				threadId: params.threadId,
				text: params.message,
				mode: params.mode ?? "queue",
			};
			if (params.model) {
				const model = parseModelRef(params.model);
				if (!model) throw new Error(`model must look like "provider/id", got "${params.model}"`);
				request.model = model;
			}
			if (params.thinking) request.thinking = params.thinking;
			const result = await callHelm(ctx.client, "thread.send", request);
			const moved = params.model || params.thinking ? " It runs on the new model/thinking from its next run." : "";
			return textResult(`Sent to ${result.threadId}. ${describeDelivery(result.delivery)}${moved}`, result);
		},
	});
}

// ------------------------------------------------------------------ thread_read

function threadRead(ctx: AgentToolContext) {
	return defineHelmTool({
		name: "thread_read",
		label: "Read thread",
		description: `Read a thread: its state, where it works, and its full last reply. With \`transcript: true\`, also the recent entries of its conversation (messages and tool calls), for when the report is not enough to understand what happened.

Reports reach you as messages without asking, so use this to look closer, not to poll. Each transcript read returns a cursor; pass it as \`sinceEntryId\` to see only what is new.`,
		promptSnippet: "Read a thread's state, full last reply, and optionally its transcript",
		parameters: Type.Object({
			threadId: threadIdParam,
			transcript: Type.Optional(Type.Boolean({ description: "Include transcript entries. Default false." })),
			sinceEntryId: Type.Optional(Type.String({ description: "Only transcript entries after this cursor." })),
			limit: Type.Optional(Type.Number({ description: "Keep the last N transcript entries. Default 20." })),
		}),
		async execute(_id, params) {
			const request: ThreadReadParams = { threadId: params.threadId, fullReply: true };
			if (params.transcript || params.sinceEntryId) {
				request.transcript = true;
				request.limit = params.limit ?? 20;
				if (params.sinceEntryId) request.sinceEntryId = params.sinceEntryId;
			}
			const result = await callHelm(ctx.client, "thread.read", request);
			return textResult(formatThreadRead(result), result);
		},
	});
}

// ------------------------------------------------------------------ thread_list

function threadList(ctx: AgentToolContext) {
	return defineHelmTool({
		name: "thread_list",
		label: "List threads",
		description:
			"List your threads with their state (idle, running, needs_input, interrupted, error, stopped), model, and the first line of their last reply. Use it to get your bearings, for example after your conversation was compacted. Archived threads are left out unless `includeArchived` is true.",
		promptSnippet: "List your threads and their states",
		parameters: Type.Object({
			includeArchived: Type.Optional(Type.Boolean({ description: "Include archived threads. Default false." })),
		}),
		async execute(_id, params) {
			const result = await callHelm(ctx.client, "thread.list", {
				agentId: await ctx.agentId(),
				role: "thread",
				includeArchived: params.includeArchived === true,
			});
			return textResult(clip(formatThreadList(result.threads), MAX_TOOL_OUTPUT), result);
		},
	});
}

// ------------------------------------------------------------------ thread_stop / thread_archive

function threadStop(ctx: AgentToolContext) {
	return defineHelmTool({
		name: "thread_stop",
		label: "Stop thread",
		description:
			"Abort a thread's current run. The thread keeps its conversation and worktree, and a later thread_send starts it again. Use it when a thread is doing the wrong thing or is no longer needed; to correct it instead, use thread_send with mode `steer` or `interrupt`.",
		promptSnippet: "Abort a thread's current run",
		parameters: Type.Object({ threadId: threadIdParam }),
		async execute(_id, params) {
			const result = await callHelm(ctx.client, "thread.stop", { threadId: params.threadId });
			return textResult(`Stopped.\n${formatThreadDetail(result.thread)}`, result);
		},
	});
}

function threadArchive(ctx: AgentToolContext) {
	return defineHelmTool({
		name: "thread_archive",
		label: "Archive thread",
		description:
			"Archive a thread whose work is finished (merged, abandoned, or reported and no longer needed). Its task becomes done, which unblocks the tasks that wait on it (to record an outcome, use task_update status done instead). It disappears from thread_list and can no longer be messaged. Its worktree and branch are kept unless `removeWorktree` is true; remove the worktree only when its branch is merged or the work is discarded.",
		promptSnippet: "Archive a finished thread",
		parameters: Type.Object({
			threadId: threadIdParam,
			removeWorktree: Type.Optional(
				Type.Boolean({ description: "Also delete the thread's git worktree. Default false." }),
			),
		}),
		async execute(_id, params) {
			const result = await callHelm(ctx.client, "thread.archive", {
				threadId: params.threadId,
				removeWorktree: params.removeWorktree === true,
			});
			return textResult(`Archived ${result.thread.id}; its task is done.`, result);
		},
	});
}

// ------------------------------------------------------------------ task_plan / task_list / task_update

const taskPlanItemSchema = Type.Object({
	key: Type.Optional(
		Type.String({
			description: 'A name for this task within the plan, so others can list it in blockedBy, e.g. "api".',
		}),
	),
	title: Type.String({ description: 'Short human title, e.g. "Add OAuth callback". Becomes the thread\'s name.' }),
	brief: Type.String({
		description:
			"The complete brief the task's thread will get, as for thread_start: goal, what to work on, what done means, how to verify, what to report.",
	}),
	kind: Type.Optional(
		stringEnum(THREAD_KINDS, { description: "Kind of work (picks the default model and thinking when it starts)." }),
	),
	model: Type.Optional(
		Type.String({ description: 'Model "provider/id" from your thread model list; thread_start taskId uses it.' }),
	),
	thinking: Type.Optional(
		stringEnum(THINKING_LEVELS, { description: "Thinking level within the model's cap; thread_start taskId uses it." }),
	),
	blockedBy: Type.Optional(
		Type.Array(Type.String(), {
			description: "Tasks this one needs done first: ids of existing tasks, or keys of tasks in this plan.",
		}),
	),
	parent: Type.Optional(Type.String({ description: "A task (id or key) this one belongs under, for grouping." })),
});

function taskPlan(ctx: AgentToolContext) {
	return defineHelmTool({
		name: "task_plan",
		label: "Plan tasks",
		description: `Add tasks to your plan, many in one call: one task per piece of work a single thread can finish, each with a complete brief, and \`blockedBy\` where one piece needs another's result. Nothing starts: start ready tasks with thread_start taskId when you choose. The user sees your tasks, including the ones not started, so the plan is how they follow a large project.

Give each task the cheapest \`model\` and lowest \`thinking\` from your thread model list that will do it well (or just a \`kind\`); thread_start taskId uses them. Choices off the list are refused.

Use \`key\` to let tasks of the same plan depend on each other before they have ids. Dependency cycles, self-dependencies and other agents' tasks are refused; nothing is created then. Returns the new ids and which tasks are ready now.`,
		promptSnippet: "Plan work as tasks with dependencies (nothing starts until thread_start taskId)",
		parameters: Type.Object({ tasks: Type.Array(taskPlanItemSchema, { minItems: 1 }) }),
		async execute(_id, params) {
			const result = await callHelm(ctx.client, "task.plan", {
				agentId: await ctx.agentId(),
				tasks: params.tasks as TaskPlanItem[],
			});
			const lines = result.tasks.map(
				(t) =>
					`${t.id} "${t.title}"${taskEffortText(t) ? ` [${taskEffortText(t)}]` : ""}${t.blockedBy.length > 0 ? ` after ${t.blockedBy.join(", ")}` : ""}${result.ready.includes(t.id) ? " (ready)" : ""}`,
			);
			const ready = result.ready.length > 0 ? `Ready now: ${result.ready.join(", ")}.` : "None is ready yet.";
			return textResult(`Planned ${result.tasks.length} task(s):\n${lines.join("\n")}\n${ready}`, result);
		},
	});
}

function taskList(ctx: AgentToolContext) {
	return defineHelmTool({
		name: "task_list",
		label: "List tasks",
		description:
			"List your tasks grouped by phase: needs attention (needs input, failed, reported: review and mark done), running, ready (start with thread_start taskId), blocked (and on what), and with includeDone the done and cancelled ones. Use it to get your bearings, for example after your conversation was compacted.",
		promptSnippet: "List your tasks by phase (ready, blocked, running, …)",
		parameters: Type.Object({
			includeDone: Type.Optional(Type.Boolean({ description: "Also done and cancelled tasks. Default false." })),
		}),
		async execute(_id, params) {
			const result = await callHelm(ctx.client, "task.list", {
				agentId: await ctx.agentId(),
				includeDone: params.includeDone === true,
			});
			return textResult(clip(formatTaskList(result.tasks), MAX_TOOL_OUTPUT), result);
		},
	});
}

function taskUpdate(ctx: AgentToolContext) {
	return defineHelmTool({
		name: "task_update",
		label: "Update task",
		description: `Change one of your tasks.

- \`status: "done"\`: you accept the work (verified, and merged if your rules say so). Archives its thread, keeping the worktree. Only done tasks unblock the tasks that wait on them; the result lists what became ready.
- \`status: "cancelled"\`: no longer needed; stops and archives its thread. Tasks blocked by it stay blocked: re-plan them.
- \`status: "pending"\`: reopen a done or cancelled task that never started.
- Edit \`title\`, \`brief\`, \`kind\`, \`model\`, \`thinking\` (from your thread model list; "" clears them), \`parent\`, or the dependencies with \`addBlockedBy\` / \`removeBlockedBy\` (cycles are refused).
- \`outcome\`: one line on what came of it, with done or cancelled. A done task's outcome is what the user sees as done: it shows on the task in the app and in your digest's "Recently done", so no digest_done call is needed.`,
		promptSnippet: "Mark a task done or cancelled, or edit it and its dependencies",
		parameters: Type.Object({
			taskId: Type.String({ description: 'The task, e.g. "helm-41".' }),
			status: Type.Optional(stringEnum(["done", "cancelled", "pending"] as const, { description: "New status." })),
			outcome: Type.Optional(Type.String({ description: "One line: what came of it." })),
			title: Type.Optional(Type.String()),
			brief: Type.Optional(Type.String({ description: "A new complete brief (only before it starts matters)." })),
			kind: Type.Optional(stringEnum(THREAD_KINDS)),
			model: Type.Optional(Type.String({ description: 'Model "provider/id" for its thread, or "" to clear it.' })),
			thinking: Type.Optional(
				stringEnum([...THINKING_LEVELS, ""] as const, { description: 'Thinking level, or "" to clear it.' }),
			),
			parent: Type.Optional(Type.String({ description: 'A task id, or "" to remove the parent.' })),
			addBlockedBy: Type.Optional(Type.Array(Type.String())),
			removeBlockedBy: Type.Optional(Type.Array(Type.String())),
		}),
		async execute(_id, params) {
			const request: TaskUpdateParams = { taskId: params.taskId };
			if (params.status) request.status = params.status;
			if (params.outcome) request.outcome = params.outcome;
			if (params.title) request.title = params.title;
			if (params.brief) request.brief = params.brief;
			if (params.kind) request.kind = params.kind;
			if (params.model !== undefined) {
				const model = params.model === "" ? null : parseModelRef(params.model);
				if (model === undefined) throw new Error(`model must look like "provider/id", got "${params.model}"`);
				request.model = model;
			}
			if (params.thinking !== undefined) request.thinking = params.thinking === "" ? null : params.thinking;
			if (params.parent !== undefined) request.parent = params.parent === "" ? null : params.parent;
			if (params.addBlockedBy) request.addBlockedBy = params.addBlockedBy;
			if (params.removeBlockedBy) request.removeBlockedBy = params.removeBlockedBy;
			const result = await callHelm(ctx.client, "task.update", request);
			const t = result.task;
			const ready =
				result.ready.length > 0 ? `\nNow ready: ${result.ready.join(", ")}. Start them with thread_start taskId.` : "";
			return textResult(`Task ${t.id} "${t.title}" is ${t.status}.${ready}`, result);
		},
	});
}

// ------------------------------------------------------------------ digest_set

/** Give items without an id the id of an existing item with the same text, so Orchestrator does not see them as new. */
export function keepItemIds(
	items: DigestItemInput[] | undefined,
	existing: DigestItem[],
): DigestItemInput[] | undefined {
	if (!items) return items;
	const byText = new Map(existing.map((item) => [item.text.trim(), item.id]));
	const used = new Set(items.map((item) => item.id).filter(Boolean));
	return items.map((item) => {
		if (item.id) return item;
		const id = byText.get(item.text.trim());
		if (!id || used.has(id)) return item;
		used.add(id);
		return { ...item, id };
	});
}

function digestSet(ctx: AgentToolContext) {
	return defineHelmTool({
		name: "digest_set",
		label: "Set digest",
		description: `Set your digest: what the user sees about your area in the roll-up of all agents. Update it whenever the picture changes (work started, finished, blocked, decision needed). Lists you leave out stay as they are, so \`{ headline }\` alone changes only the headline and never drops a needs-you or done item; pass an empty list to clear one.

For one outcome without a task use digest_done (it adds the item on top without resending the list); for one needs-you item use needs_you. Pass a whole list here only to rewrite or prune it.

- \`headline\`: one line, at most ${DIGEST_HEADLINE_MAX} characters, the state of your area right now.
- \`needsYou\`: only decisions and blockers that are the user's (approvals, real tradeoffs, access, questions only they can answer). Not progress. Each new item here is shown to the user in Orchestrator.
- \`done\`: recent outcomes that have no task, newest first; Helm keeps the newest 10. A finished task's outcome is its \`task_update\` outcome, not a done item. Resolved needs-you items do not go here.

"In progress" is not yours to write: Helm fills it from your active tasks.

Keep the \`id\` of items that stay; an item without an id whose text matches an existing item keeps that item's id.`,
		promptSnippet: "Set your digest headline (lists left out stay), or rewrite a whole list",
		parameters: Type.Object({
			headline: Type.String({ description: `One line, at most ${DIGEST_HEADLINE_MAX} characters.` }),
			needsYou: Type.Optional(Type.Array(digestItemSchema)),
			done: Type.Optional(Type.Array(digestItemSchema)),
		}),
		async execute(_id, params) {
			const headline = params.headline.replace(/\s+/g, " ").trim();
			if (headline.length > DIGEST_HEADLINE_MAX) {
				throw new Error(
					`headline is ${headline.length} characters; the limit is ${DIGEST_HEADLINE_MAX}. Shorten it to the essential state and call digest_set again.`,
				);
			}
			const agentId = await ctx.agentId();
			let current: { needsYou: DigestItem[]; done: DigestItem[] } | undefined;
			try {
				const got = await callHelm(ctx.client, "digest.get", { agentId });
				current = got.agents.find((c) => c.agentId === agentId)?.digest;
			} catch {
				// keeping ids and omitted lists is best effort
			}
			const digest: DigestInput = { headline };
			// Live (Sonnet agent): needs_you add, then digest_set with a new headline and no
			// needsYou, then needs_you add again: the user saw the question, "needs nothing", and the
			// question again. A list left out now keeps its items.
			const keep = (
				given: DigestItemInput[] | undefined,
				now: DigestItem[] | undefined,
			): DigestItemInput[] | undefined =>
				given === undefined ? now?.map((i) => ({ ...i })) : keepItemIds(given, now ?? []);
			const needsYou = keep(params.needsYou, current?.needsYou);
			const done = keep(params.done, current?.done);
			if (needsYou) digest.needsYou = needsYou;
			if (done) digest.done = done;
			const result = await callHelm(ctx.client, "digest.set", { agentId, digest });
			const d = result.digest;
			const added = [
				...formatNewItems(d.needsYou, current?.needsYou).map((i) => `needs you ${i}`),
				...formatNewItems(d.done, current?.done).map((i) => `done ${i}`),
			];
			const newItems = added.length > 0 ? ` New: ${added.join("; ")}.` : "";
			return textResult(
				`Digest updated: headline "${d.headline}"; ${formatDigestCounts(d)}.${newItems} agent_digest shows it whole.`,
				result,
			);
		},
	});
}

// ------------------------------------------------------------------ digest_done

// ------------------------------------------------------------------ answer_user

function answerUser(ctx: AgentToolContext) {
	return defineHelmTool({
		name: "answer_user",
		label: "Answer the user",
		description: `Deliver the answer to a question the user asked earlier and you deferred: when your reply to a user message started or messaged threads (thread_start, thread_send), Helm keeps that message open, and the user sees it as waiting for your answer. A later turn that takes a report from that thread and ends with text (without starting or messaging threads again) delivers its final message as the answer on its own, so you rarely need this tool. Use it to answer before your turn ends, to answer from a turn that also messages threads, or to pick the question when several are open (\`messageId\`, listed in the error when it is ambiguous). Write the answer itself, as in a reply: a few sentences, the answer first. After it, end your turn with a one-line note; your final message is not shown again.`,
		promptSnippet: "Deliver the answer to an open question the user asked earlier",
		parameters: Type.Object({
			text: Type.String({ description: "The answer, as the user reads it in Orchestrator." }),
			messageId: Type.Optional(
				Type.String({ description: "The user message it answers. Default: the only open question." }),
			),
		}),
		async execute(_id, params) {
			const text = params.text.trim();
			if (!text) throw new Error("answer_user needs `text`");
			const result = await callHelm(ctx.client, "agent.answer", {
				agentId: await ctx.agentId(),
				text,
				...(params.messageId ? { messageId: params.messageId } : {}),
			});
			return textResult(`Answered "${clip(result.question, 120)}"; the user sees it under their question.`, result);
		},
	});
}

function digestDone(ctx: AgentToolContext) {
	return defineHelmTool({
		name: "digest_done",
		label: "Digest: done",
		description: `Add one outcome that has no task on top of your digest's done list, without resending the list. Helm keeps the newest ${DIGEST_DONE_MAX}; an item with the same text moves to the top instead of showing twice. Pass \`headline\` to update the headline in the same call.

Use it for something that landed outside a task (a deploy, a merge or decision you made yourself). A task's outcome goes in task_update \`outcome\` instead: it shows with the task and in "Recently done" already. Do not record answered needs-you items here.`,
		promptSnippet: "Add one outcome without a task on top of your digest (optionally a new headline)",
		parameters: Type.Object({
			text: Type.String({ description: 'One line, e.g. "Login redirect fixed (merged)".' }),
			threadId: Type.Optional(Type.String({ description: "The thread it is about." })),
			link: Type.Optional(
				Type.String({
					description:
						"A URL, e.g. a pull request, an artifact's helm://artifact/… link, or helm://review/<threadId> on a merge item.",
				}),
			),
			headline: Type.Optional(
				Type.String({ description: `A new headline, at most ${DIGEST_HEADLINE_MAX} characters. Default: unchanged.` }),
			),
		}),
		async execute(_id, params) {
			const text = params.text.replace(/\s+/g, " ").trim();
			if (!text) throw new Error("digest_done needs `text`");
			const add: DigestItemInput = { text };
			if (params.threadId) add.threadId = params.threadId;
			if (params.link) add.link = params.link;
			const request: DigestDoneParams = { agentId: await ctx.agentId(), add };
			if (params.headline !== undefined) {
				const headline = params.headline.replace(/\s+/g, " ").trim();
				if (headline.length > DIGEST_HEADLINE_MAX)
					throw new Error(
						`headline is ${headline.length} characters; the limit is ${DIGEST_HEADLINE_MAX}. Shorten it and call digest_done again.`,
					);
				request.headline = headline;
			}
			const result = await callHelm(ctx.client, "digest.done", request);
			const headline = request.headline !== undefined ? `, headline "${result.digest.headline}"` : "";
			return textResult(
				`Added done item ${result.itemId}${headline}. Digest: ${formatDigestCounts(result.digest)}.`,
				result,
			);
		},
	});
}

// ------------------------------------------------------------------ needs_you

function needsYou(ctx: AgentToolContext) {
	return defineHelmTool({
		name: "needs_you",
		label: "Needs you",
		description: `Add or resolve one item on your digest's needs-you list without rewriting the whole digest.

\`add\`: something only the user can decide or unblock (an approval, a choice with real tradeoffs, access, a question only they can answer). The user sees it in Orchestrator, between other agents' items, and answers it there without opening your conversation, so write it to stand alone:
  - \`text\`: one line that names the subject and what you need, e.g. "Agent view's Done section: keep, fold into Tasks, or collapse?", not "What should happen to it?".
  - \`context\` (strongly recommended): a few sentences of Markdown (at most ${NEEDS_YOU_CONTEXT_MAX} characters): why you ask now, what each choice changes, and which you recommend and why. The user reads it when they open the item.
  - \`options\` (optional): when the answer is a choice, up to ${NEEDS_YOU_OPTIONS_MAX} choices, each a short \`label\` (at most ${NEEDS_YOU_LABEL_MAX} characters) and a \`description\` of what picking it means (at most ${NEEDS_YOU_DESCRIPTION_MAX} characters). Mark the one you recommend with \`recommended: true\` (at most one). The user picks one, like a question dialog.
  - \`allowText\` (optional, default true): set false (with options) when the user must pick one of the options.
Helm records the turn that added the item, and the user can open your conversation at that point.
\`resolve\`: remove an item once the user answered and you acted on it, or once it no longer applies. It disappears from the list (it does not go to \`done\`); pass \`drop: true\` when it simply became moot rather than handled.

When the user answers an item directly you get a message "[helm] The user answered your needs-you item \`<id>\`: …" quoting their pick and words. Act on it, then resolve the item: until then the user sees it as answered and waiting for you. Decisions written as decision blocks in a published document already get an item; don't add another for them.`,
		promptSnippet: "Add or resolve one needs-you item on your digest",
		parameters: Type.Object({
			action: stringEnum(["add", "resolve"] as const),
			text: Type.Optional(
				Type.String({ description: "For add: the item, one line that names its subject and what you need." }),
			),
			context: Type.Optional(
				Type.String({
					description: `For add: a few sentences of Markdown, at most ${NEEDS_YOU_CONTEXT_MAX} characters: why you ask, what each choice changes, and what you recommend.`,
				}),
			),
			threadId: Type.Optional(Type.String({ description: "For add: the thread it is about." })),
			link: Type.Optional(
				Type.String({
					description:
						"For add: a URL, e.g. a pull request, an artifact's helm://artifact/… link, or helm://review/<threadId> on a merge item.",
				}),
			),
			options: Type.Optional(
				Type.Array(
					Type.Object({
						label: Type.String({ description: `Short choice, at most ${NEEDS_YOU_LABEL_MAX} characters.` }),
						description: Type.Optional(
							Type.String({
								description: `What picking it means and changes, at most ${NEEDS_YOU_DESCRIPTION_MAX} characters.`,
							}),
						),
						recommended: Type.Optional(
							Type.Boolean({ description: "True on the option you recommend (at most one)." }),
						),
					}),
					{ description: `For add: up to ${NEEDS_YOU_OPTIONS_MAX} choices the user can pick from.` },
				),
			),
			allowText: Type.Optional(
				Type.Boolean({ description: "For add: false when the user must pick an option. Default true." }),
			),
			itemId: Type.Optional(Type.String({ description: "For resolve: the item id (see agent_digest)." })),
			drop: Type.Optional(
				Type.Boolean({ description: "For resolve: it became moot (recorded as dropped, not resolved)." }),
			),
		}),
		async execute(_id, params) {
			const agentId = await ctx.agentId();
			if (params.action === "add") {
				if (!params.text?.trim()) throw new Error("add needs `text`");
				const add: DigestItemInput = { text: params.text.trim() };
				if (params.threadId) add.threadId = params.threadId;
				if (params.link) add.link = params.link;
				if (params.options?.length) add.options = params.options;
				const context = params.context?.trim();
				if (context) {
					if (context.length > NEEDS_YOU_CONTEXT_MAX)
						throw new Error(
							`context is ${context.length} characters; the limit is ${NEEDS_YOU_CONTEXT_MAX}. Shorten it and call needs_you again.`,
						);
					add.context = context;
				}
				if (params.allowText === false) {
					if (!params.options?.length) throw new Error("allowText: false needs `options` to pick from");
					add.allowText = false;
				}
				const result = await callHelm(ctx.client, "digest.needsYou", { agentId, add });
				return textResult(
					`Added needs-you item ${result.itemId ?? ""}. Digest: ${formatDigestCounts(result.digest)}.`,
					result,
				);
			}
			if (!params.itemId) throw new Error("resolve needs `itemId`");
			const result = await callHelm(ctx.client, "digest.needsYou", {
				agentId,
				resolve: params.itemId,
				drop: params.drop === true,
			});
			const where = params.drop === true ? "dropped" : "moved to done";
			return textResult(`Resolved ${params.itemId} (${where}). Digest: ${formatDigestCounts(result.digest)}.`, result);
		},
	});
}

// ------------------------------------------------------------------ deployment

function deployment(ctx: AgentToolContext) {
	return defineHelmTool({
		name: "deployment",
		label: "Deployment",
		description: `Record or remove a link where your project is live. The user sees these links on your agent view, in the sidebar and in the digest roll-up, so they can open what you shipped.

\`set\`: after a deploy is verified (the URL answers), record its \`url\` (an absolute http(s) URL) with a short \`label\` ("prod", "staging", "docs", "preview"). Setting a label again replaces that entry, so a new prod URL replaces the old one; do not add one entry per deploy. Optional: \`env\` (where it runs, e.g. "Cloudflare Workers (devtools-fm)") and \`note\` (one line, e.g. the commit deployed).
\`remove\`: drop an entry by its label or URL once that deployment is gone.

Threads report deploy URLs in their reports; you record them here. The list is separate from digest_set, which keeps it.`,
		promptSnippet: "Record (set) or remove a link where your project is deployed",
		parameters: Type.Object({
			action: stringEnum(["set", "remove"] as const),
			url: Type.Optional(Type.String({ description: "For set: the live http(s) URL." })),
			label: Type.Optional(
				Type.String({
					description: `For set: short name, at most ${DEPLOYMENT_LABEL_MAX} characters ("prod", "staging", "docs"); the entry it replaces. For remove: the label (or pass url).`,
				}),
			),
			env: Type.Optional(Type.String({ description: "For set: where it runs, e.g. 'Cloudflare Workers'." })),
			note: Type.Optional(Type.String({ description: "For set: one line, e.g. the commit or version deployed." })),
		}),
		async execute(_id, params) {
			const agentId = await ctx.agentId();
			if (params.action === "set") {
				if (!params.url?.trim()) throw new Error("set needs `url`");
				const set: DeploymentInput = { url: params.url.trim() };
				if (params.label?.trim()) set.label = params.label.trim();
				if (params.env?.trim()) set.env = params.env.trim();
				if (params.note?.trim()) set.note = params.note.trim();
				const result = await callHelm(ctx.client, "digest.deployment", { agentId, set });
				return textResult(
					`Recorded ${result.deployment ? formatDeployment(result.deployment) : set.url}.\n${formatDeployments(result.digest.deployments)}`,
					result,
				);
			}
			const ref = params.label?.trim() || params.url?.trim();
			if (!ref) throw new Error("remove needs `label` or `url`");
			const result = await callHelm(ctx.client, "digest.deployment", { agentId, remove: ref });
			const head = result.removed ? `Removed ${ref}.` : `No deployment is labeled or at ${ref}.`;
			return textResult(`${head}\n${formatDeployments(result.digest.deployments)}`, result);
		},
	});
}

// ------------------------------------------------------------------ schedule

export function scheduleSpecFrom(params: {
	everyMinutes?: number | undefined;
	dailyAt?: string | undefined;
	days?: string[] | undefined;
	at?: string | undefined;
}): ScheduleSpec {
	const given = [params.everyMinutes !== undefined, params.dailyAt !== undefined, params.at !== undefined].filter(
		Boolean,
	).length;
	if (given !== 1) throw new Error("give exactly one of `everyMinutes`, `dailyAt`, or `at`");
	if (params.everyMinutes !== undefined) {
		// helmd enforces the same floor (MIN_INTERVAL_MINUTES in src/daemon/supervisor/schedule-time.ts).
		if (!Number.isFinite(params.everyMinutes) || params.everyMinutes < 10)
			throw new Error("everyMinutes must be at least 10; for something sooner, use a one-off `at` schedule");
		return { kind: "interval", everyMinutes: Math.round(params.everyMinutes) };
	}
	if (params.dailyAt !== undefined) {
		if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(params.dailyAt)) throw new Error('dailyAt must be "HH:MM" (24-hour)');
		const spec: ScheduleSpec = { kind: "daily", time: params.dailyAt };
		if (params.days?.length) {
			const days = params.days.map((d) => d.toLowerCase().slice(0, 3));
			const bad = days.filter((d) => !WEEKDAYS.includes(d as Weekday));
			if (bad.length) throw new Error(`unknown day(s): ${bad.join(", ")}; use mon, tue, wed, thu, fri, sat, sun`);
			spec.days = days as Weekday[];
		}
		return spec;
	}
	const at = params.at as string;
	if (Number.isNaN(Date.parse(at))) throw new Error("at must be an ISO 8601 time, e.g. 2025-06-01T09:00:00");
	return { kind: "once", at };
}

function schedule(ctx: AgentToolContext) {
	return defineHelmTool({
		name: "schedule",
		label: "Schedule",
		description: `Wake yourself later with a task: once (\`at\`), at an interval (\`everyMinutes\`), or daily (\`dailyAt\` "HH:MM" in the local time of the machine, optionally on certain \`days\`). When it fires, Helm sends you \`task\` as a message.

Use it for follow-ups that depend on time (check a deploy, a nightly triage, a reminder to the user), not to wait for threads: their reports arrive on their own. Every run costs a turn: \`everyMinutes\` must be at least 10, and you may have at most 20 enabled schedules. Write \`task\` so that you will know what to do when you read it without context. \`list\` shows your schedules; \`cancel\` removes one; \`set\` with a \`scheduleId\` changes one.`,
		promptSnippet: "Wake yourself later or on a schedule with a task",
		parameters: Type.Object({
			action: stringEnum(["set", "list", "cancel"] as const),
			task: Type.Optional(Type.String({ description: "For set: the message you will receive." })),
			everyMinutes: Type.Optional(
				Type.Number({ minimum: 10, description: "For set: interval in minutes, at least 10." }),
			),
			dailyAt: Type.Optional(Type.String({ description: 'For set: daily time "HH:MM".' })),
			days: Type.Optional(
				Type.Array(Type.String(), { description: "With dailyAt: mon, tue, wed, thu, fri, sat, sun." }),
			),
			at: Type.Optional(Type.String({ description: "For set: one time, ISO 8601." })),
			scheduleId: Type.Optional(
				Type.String({ description: "For set: update this schedule. For cancel: the one to remove." }),
			),
			enabled: Type.Optional(Type.Boolean({ description: "For set: false pauses the schedule." })),
		}),
		async execute(_id, params) {
			const agentId = await ctx.agentId();
			if (params.action === "list") {
				const result = await callHelm(ctx.client, "schedule.list", { agentId });
				const text = result.schedules.length
					? `${result.schedules.length} schedule(s):\n${result.schedules.map(formatSchedule).join("\n")}`
					: "No schedules.";
				return textResult<unknown>(text, result);
			}
			if (params.action === "cancel") {
				if (!params.scheduleId) throw new Error("cancel needs `scheduleId`");
				const result = await callHelm(ctx.client, "schedule.cancel", { scheduleId: params.scheduleId });
				return textResult<unknown>(
					result.cancelled ? `Cancelled ${params.scheduleId}.` : `No schedule ${params.scheduleId}.`,
					result,
				);
			}
			if (!params.task?.trim()) throw new Error("set needs `task`");
			const spec = scheduleSpecFrom(params);
			const request: ScheduleSetParams = { agentId, task: params.task.trim(), spec };
			if (params.scheduleId) request.scheduleId = params.scheduleId;
			if (params.enabled !== undefined) request.enabled = params.enabled;
			const result = await callHelm(ctx.client, "schedule.set", request);
			return textResult<unknown>(`Scheduled.\n${formatSchedule(result.schedule)}`, result);
		},
	});
}

// ------------------------------------------------------------------ agent_list / agent_digest

function agentList(ctx: AgentToolContext) {
	return defineHelmTool({
		name: "agent_list",
		label: "List agents",
		description:
			"List all agents in Helm (you included): name, id, alias, purpose, headline, and thread counts. Read-only. Use it to check whether another agent already owns some work, or to tell the user who does. You cannot direct other agents' threads; to pass another agent information, use agent_handoff.",
		promptSnippet: "List all agents with their purposes and headlines (read-only)",
		parameters: Type.Object({}),
		async execute() {
			const selfId = await ctx.agentId().catch(() => undefined);
			const result = await callHelm(ctx.client, "agent.list", {});
			const text = result.agents.length
				? result.agents.map((info) => formatAgentInfo(info, selfId)).join("\n")
				: "No agents.";
			return textResult(clip(text, MAX_TOOL_OUTPUT), result);
		},
	});
}

function agentDigest(ctx: AgentToolContext) {
	return defineHelmTool({
		name: "agent_digest",
		label: "Agent digest",
		description:
			"Read an agent's digest (headline, needs-you, in progress, done, live links), yours included, with item ids. Without `agentId`, the global roll-up of all agents. Read-only.",
		promptSnippet: "Read an agent's digest or the global roll-up (read-only)",
		parameters: Type.Object({
			agentId: Type.Optional(
				Type.String({ description: "Agent id (see agent_list). Omit for the roll-up of all agents." }),
			),
		}),
		async execute(_id, params) {
			const result = await callHelm(ctx.client, "digest.get", params.agentId ? { agentId: params.agentId } : {});
			let text: string;
			if (params.agentId) {
				const entry = result.agents.find((c) => c.agentId === params.agentId);
				text = entry ? `${entry.name} (${entry.agentId})\n${formatDigest(entry.digest)}` : result.markdown;
			} else text = result.markdown || "No agents.";
			return textResult(clip(text, MAX_TOOL_OUTPUT), result);
		},
	});
}

function agentSetPurpose(ctx: AgentToolContext) {
	return defineHelmTool({
		name: "agent_set_purpose",
		label: "Set own purpose",
		description:
			'Set your own purpose: one or two sentences on what you own and what you do not, shown under your name in the app and used by the router to send you messages. Use it once the user has confirmed what you are for (most of all when your purpose still starts "Created on demand"). Do not invent a purpose: ask the user first, then set it. It replaces the old text, and only your own purpose can be changed.',
		promptSnippet: "Set your own purpose once the user has confirmed it",
		parameters: Type.Object({
			purpose: Type.String({ description: "The new purpose, plain text, one or two sentences." }),
		}),
		async execute(_id, params) {
			const purpose = params.purpose.trim();
			if (!purpose) throw new Error("purpose must not be empty");
			const result = await callHelm(ctx.client, "agent.update", { agentId: await ctx.agentId(), patch: { purpose } });
			return textResult(`Your purpose is now: ${result.agent.purpose}`, result);
		},
	});
}

function agentHandoff(ctx: AgentToolContext) {
	return defineHelmTool({
		name: "agent_handoff",
		label: "Hand off to agent",
		description:
			"Hand information to another agent: findings, a comparison, a decision the user made, context its work needs. Helm saves it in the other agent's Drive (handoffs/) and delivers it to that agent as a [helm] message (queued while it is busy); the user sees a line for it in Orchestrator. The receiver has seen none of your conversation, so write `body` as a self-contained write-up: what you found, why it matters to that agent, the evidence and sources (files, links, artifacts; list them in `refs` too), so it needs nothing else. It is information, not orders: the receiver acts on it within its own purpose. Not for yourself, and not for archived agents.",
		promptSnippet: "Hand findings or context to another agent (saved in its Drive and delivered)",
		parameters: Type.Object({
			to: Type.String({ description: "The receiving agent: id, alias, or name (see agent_list)." }),
			title: Type.String({ description: "One line naming what it is about (at most 200 characters)." }),
			body: Type.String({
				description:
					"The write-up, in Markdown, self-contained: the receiver knows nothing of your conversation. Findings first, then the reasons and sources.",
			}),
			refs: Type.Optional(
				Type.Array(Type.String(), {
					description: "Sources the receiver can open: file paths, artifact links (helm://artifact/…), URLs.",
				}),
			),
		}),
		async execute(_id, params) {
			const request: { to: string; title: string; body: string; refs?: string[] } = {
				to: params.to,
				title: params.title,
				body: params.body,
			};
			if (params.refs?.length) request.refs = params.refs;
			const result = await callHelm(ctx.client, "agent.handoff", request);
			const h = result.handoff;
			const how =
				result.delivery === "waiting"
					? "Helm keeps it for its next run"
					: result.delivery === "queued"
						? "it reads it after its current turn"
						: "delivered";
			return textResult(`Handed off to ${h.toName} (${how}). Saved as ${h.path}.`, result);
		},
	});
}

/** All agent tools, in the order the model sees them. */
export function agentTools(ctx: AgentToolContext): ToolDefinition[] {
	const tools = [
		threadStart(ctx),
		threadSend(ctx),
		threadRead(ctx),
		threadList(ctx),
		threadStop(ctx),
		threadArchive(ctx),
		taskPlan(ctx),
		taskList(ctx),
		taskUpdate(ctx),
		digestSet(ctx),
		digestDone(ctx),
		answerUser(ctx),
		needsYou(ctx),
		notesTool(ctx),
		deployment(ctx),
		proposeCommand(ctx),
		schedule(ctx),
		agentList(ctx),
		agentDigest(ctx),
		agentHandoff(ctx),
		agentSetPurpose(ctx),
		agentCreate(ctx),
		threadModelAllow(ctx),
		artifactPublish(ctx),
		artifactReply(ctx),
		shareFile(ctx),
		historySearch(ctx, "agent"),
		historyRead(ctx),
	];
	// SAFETY: each definition is fully typed by defineHelmTool; the array only erases the per-tool parameter types.
	return tools as unknown as ToolDefinition[];
}

export const AGENT_TOOL_NAMES = [
	"thread_start",
	"thread_send",
	"thread_read",
	"thread_list",
	"thread_stop",
	"thread_archive",
	"task_plan",
	"task_list",
	"task_update",
	"digest_set",
	"digest_done",
	"answer_user",
	"needs_you",
	NOTES_TOOL_NAME,
	"deployment",
	COMMAND_TOOL_NAME,
	"schedule",
	"agent_list",
	"agent_digest",
	"agent_handoff",
	"agent_set_purpose",
	AGENT_CREATE_TOOL_NAME,
	THREAD_MODEL_ALLOW_TOOL_NAME,
	ARTIFACT_TOOL_NAME,
	ARTIFACT_REPLY_TOOL_NAME,
	SHARE_FILE_TOOL_NAME,
	HISTORY_SEARCH_TOOL_NAME,
	HISTORY_READ_TOOL_NAME,
] as const;
