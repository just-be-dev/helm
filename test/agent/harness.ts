/**
 * Test harness for the agent and thread modules: a helmd started with recording test handlers
 * for the supervisor methods (WP2 builds the real ones), a seeded agent with one thread,
 * a fake ExtensionAPI that keeps registered tools and handlers, and a HelmExtension stand-in.
 */

import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { HelmClient } from "../../src/client/index.ts";
import { createMemoryLogger, type DaemonPlugin, type RunningDaemon, startDaemon } from "../../src/daemon/index.ts";
import { profilesPlugin } from "../../src/daemon/profiles/index.ts";
import type { HandlerContext } from "../../src/daemon/registry.ts";
import {
	registerPullRequest,
	validateDeploymentInput,
	validatePullRequestInput,
} from "../../src/daemon/supervisor/digests.ts";
import { UsageLedger } from "../../src/daemon/usage/ledger.ts";
import { summarize } from "../../src/daemon/usage/summary.ts";
import type { HelmExtension } from "../../src/extension/context.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import type { HelmEnv } from "../../src/protocol/env.ts";
import { notFound, notImplemented } from "../../src/protocol/errors.ts";
import type { HelmMethod, ParamsOf, ResultOf } from "../../src/protocol/methods.ts";
import type { Agent, Digest, ExtensionRole, Schedule, Thread } from "../../src/protocol/model.ts";
import { parsePullRequestRef, pullRequestKey } from "../../src/protocol/pull-requests.ts";
import { removeDeployment, setDeployment } from "../../src/store/digest.ts";
import { agentThreadId, emptyUsage, helmPaths } from "../../src/store/index.ts";
import { tempHome, testEnv } from "../helpers.ts";

export const MODEL = { provider: "anthropic", id: "claude-haiku-4-5" };
export const POLICY = {
	coding: { provider: "anthropic", id: "claude-opus-5-5" },
	simple: { provider: "anthropic", id: "claude-sonnet-5-5" },
	trivial: { provider: "anthropic", id: "claude-haiku-5-5" },
};

export interface Call {
	method: string;
	params: unknown;
	role: string;
	agentId: string | undefined;
	threadId: string | undefined;
}

export interface TestHelm {
	home: string;
	daemon: RunningDaemon;
	calls: Call[];
	agent: Agent;
	workThread: Thread;
	agentToken: string;
	threadToken: string;
	connect(role: "agent" | "thread"): Promise<HelmClient>;
	stop(): Promise<void>;
}

export type Handlers = {
	[M in HelmMethod]?: (params: ParamsOf<M>, ctx: HandlerContext) => ResultOf<M> | Promise<ResultOf<M>>;
};

/** helmd with test handlers standing in for the supervisor, an agent "board" and thread "board-1". */
export async function startTestHelm(options: { projectDir?: string; overrides?: Handlers } = {}): Promise<TestHelm> {
	const { home, cleanup } = tempHome("helm-wp5-");
	const calls: Call[] = [];
	const now = new Date().toISOString();
	const agent: Agent = {
		id: "board",
		name: "Board",
		alias: "bd",
		purpose: "Ship the inspector restyle for the board app.",
		model: MODEL,
		threadModels: POLICY,
		threadId: agentThreadId("board"),
		state: "active",
		createdAt: now,
		updatedAt: now,
	};
	if (options.projectDir) agent.projectDir = options.projectDir;
	let workThread!: Thread;
	const schedules: Schedule[] = [];

	const plugin: DaemonPlugin = (ctx) => {
		ctx.store.createAgent(agent);
		const thread = (id: string, role: "agent" | "thread", extra: Partial<Thread> = {}): Thread =>
			ctx.store.saveThread({
				id,
				agentId: "board",
				role,
				name: role === "agent" ? "Board" : "Fix flaky e2e",
				cwd: ctx.store.agentPaths("board").drive,
				model: MODEL,
				thinking: "off",
				sessionFile: ctx.store.sessionFileFor("board", id),
				state: "idle",
				usage: emptyUsage(),
				createdAt: now,
				updatedAt: now,
				...extra,
			});
		thread(agent.threadId, "agent");
		workThread = thread("board-1", "thread", {
			task: "Find why the e2e login test flakes and fix it.",
			kind: "coding",
			lastReply: "Found the race in the login fixture.\nDetails follow.",
		});

		const record =
			<M extends HelmMethod>(method: M, handler: (params: ParamsOf<M>, hctx: HandlerContext) => ResultOf<M>) =>
			(params: ParamsOf<M>, hctx: HandlerContext): ResultOf<M> | Promise<ResultOf<M>> => {
				calls.push({
					method,
					params,
					role: hctx.conn.role,
					agentId: hctx.conn.agentId,
					threadId: hctx.conn.threadId,
				});
				const override = options.overrides?.[method];
				return override ? override(params, hctx) : handler(params, hctx);
			};
		const getThread = (id: string): Thread => {
			const t = ctx.store.getThread(id);
			if (!t) throw notFound(`thread ${id}`);
			return t;
		};
		const info = (c: Agent) => ({
			agent: c,
			thread: getThread(c.threadId),
			digest: ctx.store.getDigest(c.id),
			threadCounts: { total: 1, running: 0, needsInput: 0 },
		});

		const h = ctx.handlers;
		h.register(
			"agent.get",
			record("agent.get", (p, hctx) => {
				const c = ctx.store.getAgent(p.agentId ?? hctx.conn.agentId ?? "");
				if (!c) throw notFound("agent");
				return {
					...info(c),
					workThreads: ctx.store.listThreads({ agentId: c.id, role: "thread" }),
					drivePath: ctx.store.agentPaths(c.id).drive,
				};
			}),
		);
		h.register(
			"agent.list",
			record("agent.list", () => ({ agents: ctx.store.listAgents().map(info) })),
		);
		const worktree = (threadId: string, removable: boolean) => ({
			threadId,
			agentId: "board",
			threadName: threadId,
			threadState: "archived" as const,
			path: `/wt/board/${threadId}`,
			branch: `helm/board/${threadId}`,
			baseBranch: "main",
			repo: "/repo",
			exists: true,
			branchExists: true,
			dirty: !removable,
			merged: removable,
			removable,
			note: removable ? "merged" : "has uncommitted or untracked files; commit or discard them first",
		});
		h.register(
			"worktree.list",
			record("worktree.list", () => ({ worktrees: [worktree("board-7", true), worktree("board-8", false)] })),
		);
		h.register(
			"worktree.remove",
			record("worktree.remove", (p) => ({
				worktree: { ...worktree(p.threadId, true), exists: false, branchExists: false },
				removed: true,
				branchDeleted: true,
				archived: false,
			})),
		);
		h.register(
			"agent.update",
			record("agent.update", (p) => {
				const c = ctx.store.getAgent(p.agentId);
				if (!c) throw notFound("agent");
				const next: Agent = { ...c };
				if (p.patch.purpose !== undefined) next.purpose = p.patch.purpose;
				if (p.patch.model) next.model = p.patch.model;
				if (p.patch.thinking) next.thinking = p.patch.thinking;
				if (p.patch.threadModels) next.threadModels = { ...c.threadModels, ...p.patch.threadModels };
				if (p.patch.limits === null) delete next.limits;
				else if (p.patch.limits) next.limits = p.patch.limits;
				return { agent: ctx.store.saveAgent(next) };
			}),
		);
		h.register(
			"thread.get",
			record("thread.get", (p, hctx) => ({ thread: getThread(p.threadId ?? hctx.conn.threadId ?? "") })),
		);
		h.register(
			"thread.start",
			record("thread.start", (p) => {
				const id = ctx.store.allocateThreadId("board");
				const t = thread(id, "thread", {
					name: p.name,
					task: p.task,
					model: p.model ?? POLICY[p.kind ?? "coding"],
					...(p.model ? {} : { kind: p.kind ?? "coding" }),
					state: "running",
				});
				return { thread: t, delivery: "started" };
			}),
		);
		const ledger = new UsageLedger(ctx.paths, { threadRole: (_c, t) => ctx.store.getThread(t)?.role });
		h.register(
			"usage.summary",
			record("usage.summary", (p) => {
				ledger.scan();
				return summarize(ledger.rows(), ctx.store, p);
			}),
		);
		h.register(
			"thread.list",
			record("thread.list", (p) => ({
				threads: ctx.store.listThreads({
					agentId: p.agentId ?? "board",
					...(p.role ? { role: p.role } : {}),
					includeArchived: p.includeArchived === true,
				}),
			})),
		);
		h.register(
			"thread.read",
			record("thread.read", (p) => ({
				thread: getThread(p.threadId),
				...(p.transcript
					? {
							transcript: {
								items: [
									{ entryId: "e1", timestamp: now, role: "user" as const, text: "Find the flake." },
									{ entryId: "e2", timestamp: now, role: "assistant" as const, text: "Found it." },
								],
								lastEntryId: "e2",
							},
						}
					: {}),
			})),
		);
		h.register(
			"thread.send",
			record("thread.send", (p) => ({ threadId: p.threadId, delivery: "queued" })),
		);
		h.register(
			"thread.release",
			record("thread.release", (p) => {
				const t = ctx.store.updateThread(p.threadId, { state: "stopped", heldBy: p.heldBy });
				return p.withToken
					? { thread: t, sessionFile: t.sessionFile, token: "tok-open" }
					: { thread: t, sessionFile: t.sessionFile };
			}),
		);
		h.register(
			"thread.reclaim",
			record("thread.reclaim", (p) => {
				const { heldBy: _held, ...rest } = getThread(p.threadId);
				return { thread: ctx.store.saveThread({ ...rest, state: "idle" }), delivered: 2 };
			}),
		);
		h.register(
			"agent.send",
			record("agent.send", (p) => {
				const messageId = p.messageId ?? `m${calls.length}`;
				// A reply from another turn first, then the answer, as a supervisor would publish them.
				setTimeout(() => {
					for (const [text, inReplyTo] of [
						["unrelated turn", undefined],
						[`Board heard: ${p.text}`, messageId],
					] as const) {
						ctx.publish({
							type: "agent.reply",
							agentId: p.agentId,
							threadId: agent.threadId,
							text,
							inReplyToUser: inReplyTo !== undefined,
							...(inReplyTo ? { inReplyTo } : {}),
							needsYouChanged: false,
						});
					}
				}, 20);
				return { agentId: p.agentId, threadId: agent.threadId, messageId, delivery: "started" };
			}),
		);
		h.register(
			"agent.handoffRequest",
			record("agent.handoffRequest", (p) => ({
				agentId: p.from,
				threadId: `${p.from}-agent`,
				messageId: p.messageId ?? "handoff-1",
				delivery: "started" as const,
				toAgentId: p.to,
			})),
		);
		h.register(
			"thread.stop",
			record("thread.stop", (p) => ({ thread: ctx.store.updateThread(p.threadId, { state: "stopped" }) })),
		);
		h.register(
			"thread.archive",
			record("thread.archive", (p) => ({ thread: ctx.store.updateThread(p.threadId, { state: "archived" }) })),
		);
		h.register(
			"digest.set",
			record("digest.set", (p) => ({ digest: ctx.store.setDigest(p.agentId ?? "board", p.digest) })),
		);
		h.register(
			"digest.get",
			record("digest.get", (p) => {
				if (p.agentId) {
					const c = ctx.store.getAgent(p.agentId);
					if (!c) throw notFound("agent");
					return { agents: [ctx.store.agentDigest(c)], markdown: ctx.store.readAgentDigestMarkdown(c.id) };
				}
				return { agents: ctx.store.agentDigests(), markdown: ctx.store.writeGlobalDigest() };
			}),
		);
		h.register(
			"digest.needsYou",
			record("digest.needsYou", (p) => {
				const id = p.agentId ?? "board";
				const d = ctx.store.getDigest(id);
				let itemId: string | undefined;
				let needsYou = d.needsYou;
				if (p.add) {
					itemId = "n1";
					needsYou = [...needsYou, { ...p.add, id: itemId }];
				}
				if (p.resolve) needsYou = needsYou.filter((i) => i.id !== p.resolve);
				const digest = ctx.store.setDigest(id, { ...d, needsYou });
				return itemId ? { digest, itemId } : { digest };
			}),
		);
		// Guided review: only through `overrides` (the real methods are src/daemon/review).
		for (const m of [
			"review.skeleton",
			"review.submitGuide",
			"review.reply",
			"agent.create",
			// Portable agents (test/cli/portable.test.ts).
			"machine.get",
			"lease.status",
			"lease.claim",
			"handover.release",
			"handover.acquire",
			"secrets.status",
			"secrets.list",
			"secrets.resolve",
		] as const)
			h.register(
				m,
				record(m, () => {
					throw notImplemented(m);
				}),
			);
		// Only through `overrides` (tasks live in the supervisor, not in this fake).
		h.register(
			"task.update",
			record("task.update", () => {
				throw notImplemented("task.update");
			}),
		);
		h.register(
			"digest.done",
			record("digest.done", (p) => {
				const id = p.agentId ?? "board";
				const d = ctx.store.getDigest(id);
				const item = { ...p.add, id: `d${d.done.length + 1}` };
				const next = { ...d, done: [item, ...d.done].slice(0, 10) };
				if (p.headline !== undefined) next.headline = p.headline;
				return { digest: ctx.store.setDigest(id, next), itemId: item.id };
			}),
		);
		h.register(
			"digest.deployment",
			record("digest.deployment", (p) => {
				const id = p.agentId ?? "board";
				const d = ctx.store.getDigest(id);
				if (p.set) {
					const { deployments, deployment } = setDeployment(d.deployments, validateDeploymentInput(p.set));
					return { digest: ctx.store.setDigest(id, { ...d, deployments }), deployment };
				}
				const { deployments, removed } = removeDeployment(d.deployments, p.remove ?? "");
				return { digest: ctx.store.setDigest(id, { ...d, deployments }), removed };
			}),
		);
		h.register(
			"digest.pullRequest",
			record("digest.pullRequest", (p) => {
				const id = p.agentId ?? "board";
				const d = ctx.store.getDigest(id);
				if (p.set) {
					const now = new Date().toISOString();
					const { pullRequests, pullRequest } = registerPullRequest(
						d.pullRequests,
						validatePullRequestInput(p.set),
						"tool",
						now,
					);
					return { digest: ctx.store.setDigest(id, { ...d, pullRequests }), pullRequest };
				}
				const ref = parsePullRequestRef(p.remove ?? "");
				const key = ref ? pullRequestKey(ref) : "";
				const pullRequests = (d.pullRequests ?? []).filter((x) => pullRequestKey(x) !== key);
				const removed = pullRequests.length !== (d.pullRequests ?? []).length;
				const next: Digest = { ...d, pullRequests };
				if (pullRequests.length === 0) delete next.pullRequests;
				return { digest: ctx.store.setDigest(id, next), removed };
			}),
		);
		h.register(
			"command.propose",
			record("command.propose", (p) => {
				const item = {
					id: "c1",
					text: p.title ?? `Run \`${p.command}\``,
					command: {
						command: p.command,
						why: p.why,
						shell: p.shell ?? "zsh",
						cwd: p.cwd ?? "/",
						shareOutput: p.shareOutput !== false,
						proposedBy: "board-agent",
						proposedAt: now,
					},
				};
				const d = ctx.store.getDigest("board");
				return { agentId: "board", item, digest: d };
			}),
		);
		h.register(
			"schedule.set",
			record("schedule.set", (p) => {
				const s: Schedule = {
					id: p.scheduleId ?? `s${schedules.length + 1}`,
					agentId: "board",
					task: p.task,
					spec: p.spec,
					enabled: p.enabled ?? true,
					createdAt: now,
					updatedAt: now,
				};
				schedules.push(s);
				return { schedule: s };
			}),
		);
		h.register(
			"schedule.list",
			record("schedule.list", () => ({ schedules })),
		);
		h.register(
			"schedule.cancel",
			record("schedule.cancel", (p) => ({ cancelled: schedules.some((s) => s.id === p.scheduleId) })),
		);
		h.register(
			"thread.report",
			record("thread.report", (p, hctx) => ({
				path: ctx.store.writeReport("board", p.threadId ?? hctx.conn.threadId ?? "", p.title, p.body),
			})),
		);
		h.register(
			"thread.ask",
			record("thread.ask", (p, hctx) => ({
				thread: ctx.store.updateThread(p.threadId ?? hctx.conn.threadId ?? "", {
					state: "needs_input",
					needs: p.question,
				}),
			})),
		);
		h.register(
			"network.retry",
			record("network.retry", () => ({ network: { state: "online", since: now }, resumed: [] })),
		);
		return undefined;
	};

	const daemon = await startDaemon({
		home,
		env: testEnv(home),
		// The real profiles (main alone) so `profile.list` answers, e.g. `helm costs --profile`.
		plugins: [plugin, profilesPlugin({ env: testEnv(home) })],
		logger: createMemoryLogger(),
		piChildFactory: new FakePiWorld().factory,
	});
	const agentToken = daemon.ctx.tokens.issue(agent.threadId);
	const threadToken = daemon.ctx.tokens.issue("board-1");
	const clients: HelmClient[] = [];
	return {
		home,
		daemon,
		calls,
		agent,
		workThread,
		agentToken,
		threadToken,
		async connect(role) {
			const client = await HelmClient.connect({
				socketPath: daemon.paths.socket,
				hello:
					role === "agent"
						? { role, threadId: agent.threadId, token: agentToken }
						: { role, threadId: "board-1", token: threadToken },
				reconnect: false,
			});
			clients.push(client);
			return client;
		},
		async stop() {
			for (const client of clients) await client.close();
			await daemon.shutdown("test end");
			cleanup();
		},
	};
}

/** A HelmExtension stand-in whose client is the given connection. */
export function fakeHelm(
	role: ExtensionRole,
	home: string,
	client: () => Promise<HelmClient>,
	env: Partial<HelmEnv> = {},
): HelmExtension {
	return {
		role,
		env: { role, home, ...env },
		paths: helmPaths(home, testEnv(home)),
		client,
		onShutdown() {},
	};
}

type AnyHandler = (event: unknown, ctx: unknown) => unknown;

/** A minimal ExtensionAPI: keeps tools, event handlers and appended entries. */
export function fakePi(): {
	pi: ExtensionAPI;
	tools: Map<string, ToolDefinition>;
	/** Run the handlers of an event with `ctx` (default `{}`); returns their results. */
	fire(event: string, payload?: unknown, ctx?: unknown): Promise<unknown[]>;
	events(): string[];
	appended: Array<{ customType: string; data: unknown }>;
} {
	const tools = new Map<string, ToolDefinition>();
	const handlers = new Map<string, AnyHandler[]>();
	const appended: Array<{ customType: string; data: unknown }> = [];
	const api = {
		registerTool(tool: ToolDefinition) {
			tools.set(tool.name, tool);
		},
		appendEntry(customType: string, data: unknown) {
			appended.push({ customType, data });
		},
		on(event: string, handler: AnyHandler) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return () => undefined;
		},
	};
	return {
		// SAFETY: the agent and thread modules only call registerTool, on and appendEntry.
		pi: api as unknown as ExtensionAPI,
		tools,
		async fire(event, payload = {}, ctx = {}) {
			const results: unknown[] = [];
			for (const handler of handlers.get(event) ?? []) results.push(await handler(payload, ctx));
			return results;
		},
		events: () => [...handlers.keys()],
		appended,
	};
}

/** A before_agent_start event with empty prompt sections. */
export function beforeAgentStart(contextFiles: Array<{ path: string; content: string }> = []) {
	return {
		type: "before_agent_start",
		messageType: "user",
		prompt: "hi",
		systemPrompt: "",
		systemPromptOptions: { sections: {} as Record<string, string>, contextFiles, cwd: "/" },
	};
}

/** Run a registered tool and return its text. */
export async function runTool(
	tools: Map<string, ToolDefinition>,
	name: string,
	params: unknown,
): Promise<{ text: string; details: unknown }> {
	const tool = tools.get(name);
	if (!tool) throw new Error(`no tool ${name}`);
	// SAFETY: the modules' execute functions only use toolCallId and params.
	const result = await tool.execute("call-1", params as never, undefined, undefined, {} as never);
	const first = result.content[0];
	return { text: first && first.type === "text" ? first.text : "", details: result.details };
}
