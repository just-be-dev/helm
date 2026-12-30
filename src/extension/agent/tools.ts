/**
 * The agent's tools. Each is a thin call to helmd; the descriptions are what the agent model
 * knows about each operation, so they say when and why to use it, not only what it does.
 */

import { THREAD_MODEL_ALLOW_TOOL_NAME, threadModelAllow } from "./thread-model-allow-tool.ts";
import { randomUUID } from "node:crypto";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { parseModelRef } from "../../protocol/config.ts";
import { ErrorCode, HelmError } from "../../protocol/errors.ts";
import type {
	DigestDoneParams,
	ScheduleSetParams,
	ThreadCancelToolParams,
	ThreadReadParams,
	ThreadSendParams,
	ThreadStartParams,
	ThreadStartResult,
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
import { BACKGROUND_TOOL_NAMES, backgroundTools } from "../shared/background-tools.ts";
import { COMMAND_TOOL_NAME, proposeCommand } from "./command-tool.ts";
import { PULL_REQUEST_TOOL_NAME, pullRequestTool } from "./pull-request-tool.ts";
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
import {
	type ClientSource,
	callHelm,
	clip,
	connectHelm,
	defineHelmTool,
	explainHelmError,
	stringEnum,
	textResult,
} from "./tool-kit.ts";

/** An older helmd makes the worktree before it answers. */
const THREAD_START_TIMEOUT_MS = 180_000;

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
		description: `Start a thread: a separate agent session that does one piece of project work and reports back to you when its turn ends (do not poll it).

Pass a planned task's \`taskId\` to start it (its title, brief, model and a "Depends on" section come along; a blocked task needs \`force\`); without one, a new task is created. \`task\` must be a complete brief, since the thread sees nothing of your conversation; THREADS.md is added automatically. \`kind\` picks a default model and thinking, or pass \`model\` and \`thinking\` from your thread model list (others are refused).

In a git project the thread gets its own worktree on a new branch (from \`baseBranch\`, default the current branch); a \`cwd\` in any git repository likewise. Do not tell it to work in the project's main checkout or on the main branch; merging is a separate step. Without a project or \`cwd\` it gets an empty scratch directory.`,
		parameters: Type.Object({
			taskId: Type.Optional(Type.String({ description: 'A planned task to start, e.g. "helm-41" (see task_list).' })),
			force: Type.Optional(
				Type.Boolean({ description: "Start the task even though some of its blockers are not done. Default false." }),
			),
			needsUserAck: Type.Optional(ackSchema),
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
					description: "Thinking level, within the model's cap. Default: the task's, else the kind's default (capped).",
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
			if (params.needsUserAck !== undefined) request.needsUserAck = params.needsUserAck;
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
			const result = await startThread(ctx.client, request);
			const how = result.thread.worktreePending
				? "Helm is making its worktree (over a minute in a large repository); its first turn starts right after. Do not start it again."
				: describeDelivery(result.delivery);
			const text = `Started thread ${result.thread.id}.\n${formatThreadDetail(result.thread)}\n${how} Its report will arrive as a message when its turn ends.`;
			return textResult(text, result);
		},
	});
}

/**
 * `thread.start`. When the reply is lost (a timeout, helmd restarting), look for the thread by its
 * `startId` instead of starting it a second time.
 */
async function startThread(client: ClientSource, params: ThreadStartParams): Promise<ThreadStartResult> {
	const startId = randomUUID();
	const connected = await connectHelm(client);
	try {
		return await connected.request("thread.start", { ...params, startId }, { timeoutMs: THREAD_START_TIMEOUT_MS });
	} catch (error) {
		if (!(error instanceof HelmError) || error.code !== ErrorCode.Unavailable)
			throw explainHelmError("thread.start", error);
		const threads = await callHelm(client, "thread.list", { agentId: params.agentId!, role: "thread" }).then(
			(r) => r.threads,
			() => [],
		);
		const thread = threads.find((t) => t.startId === startId);
		if (thread) return { thread, delivery: "waiting" };
		throw new Error(
			`Helm did not confirm the start (${error.message}). The thread may still be starting: look for it with thread_list, and start it again only if it is not there after a minute.`,
		);
	}
}

// ------------------------------------------------------------------ thread_send

function threadSend(ctx: AgentToolContext) {
	return defineHelmTool({
		name: "thread_send",
		label: "Message thread",
		description: `Send a message to one of your threads: an answer, a correction, or follow-up work. \`mode\` when it is busy: \`queue\` (default) after its run, \`steer\` into the current run (a correction to apply now), \`interrupt\` aborts and restarts with this message (only when it is going the wrong way). Every message wakes the thread and brings another report. \`model\`/\`thinking\` move it to another entry of your thread model list from its next run, keeping its conversation.`,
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
		description: `Read a thread: its state, where it works, and its full last reply; with \`transcript: true\` also its recent entries (pass the returned cursor as \`sinceEntryId\` for only what is new). To look closer, not to poll.`,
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
			"Abort a thread's current run. The thread keeps its conversation and worktree, and a later thread_send starts it again. Use it when a thread is doing the wrong thing or is no longer needed; to correct it instead, use thread_send with mode `steer` or `interrupt`. With `commandOnly`, only its running shell command ends (e.g. a hung test) and the run goes on.",
		parameters: Type.Object({
			threadId: threadIdParam,
			commandOnly: Type.Optional(
				Type.Boolean({ description: "End only the running shell command, not the run. Default false." }),
			),
			toolCallId: Type.Optional(
				Type.String({ description: "With commandOnly, when several commands run: which one (the error lists them)." }),
			),
		}),
		async execute(_id, params) {
			if (params.commandOnly === true) {
				const request: ThreadCancelToolParams = { threadId: params.threadId };
				if (params.toolCallId) request.toolCallId = params.toolCallId;
				const cancelled = await callHelm(ctx.client, "thread.cancelTool", request);
				return textResult<unknown>(
					`Cancelled \`${cancelled.command}\` in ${cancelled.threadId}; its run continues.`,
					cancelled,
				);
			}
			if (params.toolCallId) throw new Error("toolCallId needs commandOnly: true");
			const result = await callHelm(ctx.client, "thread.stop", { threadId: params.threadId });
			return textResult<unknown>(`Stopped.\n${formatThreadDetail(result.thread)}`, result);
		},
	});
}

function threadArchive(ctx: AgentToolContext) {
	return defineHelmTool({
		name: "thread_archive",
		label: "Archive thread",
		description:
			"Archive a finished thread (merged, abandoned, or no longer needed): its task becomes done (use task_update to record an outcome) and it can no longer be messaged. Its worktree and branch stay unless `removeWorktree` is true; remove it only when the branch is merged or discarded.",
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

const ackSchema = Type.Boolean({
	description:
		"The result is something for the user to look at (a list, a document): done then waits for their acceptance. Automatic when the thread published an artifact; false opts out (an artifact that is only an internal note).",
});

const autoStartSchema = Type.Boolean({
	description:
		"Queue it: after a merge the user picked on a `merge` item, helmd starts your first ready queued task. Default false: only you start it.",
});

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
	needsUserAck: Type.Optional(ackSchema),
	autoStart: Type.Optional(autoStartSchema),
});

function taskPlan(ctx: AgentToolContext) {
	return defineHelmTool({
		name: "task_plan",
		label: "Plan tasks",
		description: `Add tasks to your plan, many in one call: one per piece a single thread can finish, each with a complete brief, the cheapest \`model\`/\`thinking\` from your list that will do (or a \`kind\`), and \`blockedBy\` where it needs another's result (\`key\` lets tasks of one plan refer to each other). Nothing starts until thread_start taskId. Cycles and other agents' tasks are refused. Returns the new ids and which tasks are ready. Order work as phases, the smallest useful slice first; give each phase's first task a goal in the end user's terms (what they can do or see after) and a one-line \`why now\`.`,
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
			"List your tasks grouped by phase: needs attention (needs input, failed, reported: review and mark done; delivered: waiting for the user to accept), running, ready (start with thread_start taskId), blocked (and on what), and with includeDone the done and cancelled ones. Use it to get your bearings, for example after your conversation was compacted.",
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
		description: `Change one of your tasks. \`status\`: "done" (you accept the work; archives its thread, keeps the worktree, unblocks waiting tasks), "cancelled" (stops and archives its thread; re-plan what it blocked), "pending" (reopen one that never started). \`outcome\`: one line with done or cancelled; a deliverable (its thread published an artifact, or \`needsUserAck: true\`) becomes "delivered" and waits for the user to accept; a done outcome is what the user sees as done (no digest_done needed). Also edits \`title\`, \`brief\`, \`kind\`, \`model\`, \`thinking\` ("" clears), \`parent\`, \`addBlockedBy\`/\`removeBlockedBy\`.`,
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
			needsUserAck: Type.Optional(ackSchema),
			autoStart: Type.Optional(autoStartSchema),
		}),
		async execute(_id, params) {
			const request: TaskUpdateParams = { taskId: params.taskId };
			if (params.needsUserAck !== undefined) request.needsUserAck = params.needsUserAck;
			if (params.autoStart !== undefined) request.autoStart = params.autoStart;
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
			if (t.status === "delivered")
				return textResult(
					`Task ${t.id} "${t.title}": Delivered: waiting for the user to accept. It becomes done when they do.${ready}`,
					result,
				);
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
		description: `Set your digest, the user's view of your area in the roll-up. Lists you leave out stay (\`{ headline }\` alone changes only the headline); an empty list clears one. Pass whole lists only to rewrite or prune; use digest_done and needs_you for single items.

- \`headline\`: one line, at most ${DIGEST_HEADLINE_MAX} characters, the state of your area now, in behaviour the user sees, not files or commits.
- \`needsYou\`: only the user's decisions and blockers, never progress; new items show in Orchestrator.
- \`done\`: outcomes without a task, newest first (Helm keeps 10); each says what now behaves differently ("Reviews show before/after screenshots"), not which files or commits changed.

Keep the \`id\` of items that stay; an item without an id whose text matches keeps that item's id.`,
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
		description: `Deliver the answer to a user question you deferred (your reply started or messaged threads, so it stays open). A later turn that ends with text and starts or messages no threads answers it on its own; use this to answer earlier, from a turn that messages threads, or to pick among several open questions (\`messageId\`). Write the answer itself, answer first; then end your turn with a one-line note.`,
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
		description: `Add one outcome that has no task (a deploy, a merge, a decision you made) on top of your digest's done list; Helm keeps the newest ${DIGEST_DONE_MAX} and moves a repeated text to the top. \`headline\` updates the headline too. Task outcomes go in task_update; answered needs-you items go nowhere.`,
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
		description: `Add or resolve one item on your digest's needs-you list.

\`add\`: something only the user can decide or unblock. They answer it in Orchestrator among other agents' items, so it must stand alone:
  - \`text\`: one line naming the subject and what you need ("Agent view's Done section: keep, fold into Tasks, or collapse?", not "What should happen to it?").
  - \`context\`: a few sentences of Markdown (at most ${NEEDS_YOU_CONTEXT_MAX} characters): why now, what each choice changes, what you recommend.
  - \`options\`: for a choice, up to ${NEEDS_YOU_OPTIONS_MAX}, each a \`label\` (at most ${NEEDS_YOU_LABEL_MAX} characters) and \`description\` (at most ${NEEDS_YOU_DESCRIPTION_MAX}); at most one \`recommended: true\`. \`allowText: false\` forces a pick.
  - \`merge\`: for an approved-looking branch of yours in a repository you merge locally (not through pull requests): the \`option\` that merges, \`branch\`, the exact \`commit\` that was reviewed (its head) and the merge \`message\`. When the user picks that option, helmd merges that commit with a merge commit and pushes, resolves the item, marks the thread's task done and starts your next \`autoStart\` task; you hear of it at your next turn. If they add a note, or anything is in the way (conflict, new commits, dirty checkout, refused push), nothing merges and you are told. Say in \`context\` that picking it merges. Without \`merge\` you do the merge after the answer.
\`resolve\`: remove an item once you acted on the answer or it no longer applies (\`drop: true\` when moot).

An answer on the item arrives as "[helm] The user answered your needs-you item \`<id>\`: …": act, then resolve it. Decision blocks in a published document get an item already.`,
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
			merge: Type.Optional(
				Type.Object(
					{
						option: Type.String({ description: "Label of the option that merges." }),
						branch: Type.String({ description: "The local branch to merge." }),
						commit: Type.String({ description: "The reviewed commit: the branch's head now." }),
						message: Type.String({ description: "The merge commit's message." }),
						into: Type.Optional(Type.String({ description: "The branch that gets it. Default main." })),
						push: Type.Optional(Type.Boolean({ description: "Push it to origin. Default true." })),
						project: Type.Optional(
							Type.String({ description: "A checkout of the repository. Default: your project directory." }),
						),
					},
					{ description: "For add: helmd does this merge when the user picks `option`." },
				),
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
				const result = await callHelm(ctx.client, "digest.needsYou", {
					agentId,
					add,
					...(params.merge ? { merge: params.merge } : {}),
				});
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
		description: `Record or remove a link where your project is live (shown on your agent view, the sidebar and the roll-up). \`set\` after a deploy is verified: an absolute \`url\` with a short \`label\` ("prod", "staging", "docs"); the same label replaces its entry; optional \`env\` and one-line \`note\`. \`remove\` by label or URL once it is gone.`,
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
		description: `Wake yourself later with a task: once (\`at\`), every \`everyMinutes\` (at least 10), or daily (\`dailyAt\` "HH:MM" local, optionally on \`days\`); Helm then sends you \`task\` as a message, so write it to be understood without context. For time-based follow-ups, not to wait for threads. At most 20 enabled; \`list\`, \`cancel\`, or \`set\` with \`scheduleId\` to change one.`,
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
			"Hand information (findings, a comparison, a user decision, context) to another agent: saved in its Drive (handoffs/) and delivered as a [helm] message; the user sees a line in Orchestrator. Write `body` self-contained (what, why it matters to them, evidence; sources in `refs` too): they have seen none of your conversation. Information, not orders. Not for yourself or archived agents.",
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
		...backgroundTools(ctx),
		pullRequestTool(ctx),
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
	...BACKGROUND_TOOL_NAMES,
	PULL_REQUEST_TOOL_NAME,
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
