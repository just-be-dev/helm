/**
 * The protocol handlers the supervisor implements: agent.*, thread.*, thread.*, digest.*,
 * schedule.*, and routing.correct. Ownership is checked here: an agent connection may read
 * every agent (agent.list/get, digest.get) but change only its own agent and threads; a thread
 * connection only its own thread.
 */

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { lastAssistantText, readTranscript } from "../../pi-child/transcript.ts";
import type { ImageRef } from "../../protocol/attachments.ts";
import {
	ALIAS_PATTERN,
	ALIAS_RULE,
	AGENT_NAME_MAX,
	currentHandles,
	formerAliasesAfterRename,
} from "../../protocol/agent-names.ts";
import { DEFAULT_AGENT_THINKING } from "../../protocol/agent-settings.ts";
import { threadModelPolicy, formatModelRef, mustParseModelRef } from "../../protocol/config.ts";
import {
	checkThreadChoice,
	threadChoicesFor,
	findThreadModel,
	kindThinking,
	minThinking,
} from "../../protocol/thread-models.ts";
import { ErrorCode, forbidden, HelmError, invalidParams, invalidState, notFound } from "../../protocol/errors.ts";
import { leaseService } from "../lease/gate.ts";
import { mailService, setMailDeliverer } from "../mail/gate.ts";
import {
	HANDOFF_ABOUT_MAX_CHARS,
	HANDOFF_BODY_MAX_CHARS,
	HANDOFF_TITLE_MAX_CHARS,
	type Handoff,
} from "../../protocol/handoffs.ts";
import {
	AGENT_CREATES_PER_DAY,
	type AgentCreateParams,
	type AgentCreateResult,
	type AgentDeleteResult,
	type AgentInfo,
	type AgentSendResult,
	type AgentUpdateParams,
	type ThreadWorktree,
	type NeedsYouAnswerResult,
	type RoutingCorrectResult,
	type ThreadPauseParams,
	type ThreadReadResult,
} from "../../protocol/methods.ts";
import {
	type Agent,
	type AgentLimits,
	THREAD_KINDS,
	type ThreadKind,
	type ThreadModelPolicy,
	type DeliveryOutcome,
	type DigestItem,
	type ModelRef,
	type NeedsYouAnswer,
	ROUTE_HELM,
	ROUTE_UNCLEAR,
	type RoutingCorrectionRecord,
	type RoutingDecisionRecord,
	THINKING_LEVELS,
	type ThinkingLevel,
	type Thread,
	type ThreadProgress,
	type ThreadState,
} from "../../protocol/model.ts";

/** Longest progress line helmd keeps (characters). */
const PROGRESS_MAX_CHARS = 200;
import { MAIN_PROFILE_ID, type ProfileChoice, type ProfileChoiceBy } from "../../protocol/profiles.ts";
import { frameSplitPart } from "../../protocol/split.ts";
import { imagePath, loadRef, storeImages } from "../../store/attachments.ts";
import { answerSummary } from "../../store/digest.ts";
import { worktreePath } from "../../store/paths.ts";
import { dispatchPiInput, gcPiDirs, leasePiDir, piChildEnv, planChildPiDir } from "../../store/pi-dirs.ts";
import { agentSetting, editMcpConfig, isEmptyMcpConfig, type McpEdit } from "../../protocol/pi-mcp.ts";
import { readJson, writeFileAtomic, writeJsonAtomic } from "../../store/fs.ts";
import { readProfiles } from "../../store/profiles.ts";
import { agentThreadId, emptyUsage, idNumber, slugify } from "../../store/store.ts";
import type { DaemonContext } from "../context.ts";
import { ensureProjectDir, expandHome } from "../projects.ts";
import {
	checkModel,
	checkThinking,
	mergeThreadAllowed,
	mergeThreadModels,
	mergeThreadThinking,
} from "../thread-settings.ts";
import type { HandlerContext } from "../registry.ts";
import { indexReport } from "./artifact-handlers.ts";
import type { Digests } from "./digests.ts";
import { askedFrom, validateDigestInput } from "./digests.ts";
import {
	createdAgentMessage,
	firstAgentMessage,
	joinAnswers,
	movedMessageNote,
	movedPartNote,
	needsYouAnswerMessage,
} from "./messages.ts";
import { handoffFileId, handoffMarkdown, handoffMessage, handoffRequestMessage } from "./handoffs.ts";
import { Mutex } from "./mutex.ts";
import type { BackgroundCommands } from "./background.ts";
import type { Scheduler } from "./scheduler.ts";
import { SeenMessages } from "./seen-messages.ts";
import type { Actor, Supervisor } from "./supervisor.ts";
import { registerTaskHandlers, Tasks } from "./tasks.ts";
import { answerUiQuestion, isUiQuestion } from "./ui-questions.ts";
import { errorMessage } from "./util.ts";
import { formatBytes, pruneBuildOutput, pruneRefusal } from "../build-output.ts";
import {
	branchExists,
	branchMerged,
	createWorktree,
	deleteBranch,
	GitError,
	insideGitDir,
	isCommit,
	removeWorktree,
	repoInfo,
	worktreeChanges,
} from "./worktrees.ts";

export interface SupervisorParts {
	supervisor: Supervisor;
	digests: Digests;
	scheduler: Scheduler;
	background: BackgroundCommands;
}

/** Upper bound on `thread.read` `maxItemChars`: one reply stays a bounded socket line. */
const MAX_ITEM_CHARS_CEILING = 200_000;

// ------------------------------------------------------------ validation helpers

function requireString(value: unknown, name: string): string {
	if (typeof value !== "string" || value.trim().length === 0) throw invalidParams(`${name} is required`);
	return value.trim();
}

/** A message text that may be empty when images carry the message. */
function messageText(value: unknown, name: string, hasImages: boolean): string {
	if (!hasImages) return requireString(value, name);
	if (value === undefined || value === null) return "";
	if (typeof value !== "string") throw invalidParams(`${name} must be a string`);
	return value.trim();
}

export { expandHome };

function checkDir(value: unknown, name: string): string {
	const path = typeof value === "string" ? expandHome(value.trim()) : value;
	if (typeof path !== "string" || !isAbsolute(path))
		throw invalidParams(`${name} must be an absolute path (or start with ~/)`);
	const dir = resolve(path);
	let ok = false;
	try {
		ok = statSync(dir).isDirectory();
	} catch {
		ok = false;
	}
	if (!ok) throw invalidParams(`${name} ${dir} is not a directory`);
	return dir;
}

/** A directory to work in (projectDir, cwd): not a bare repository or a place inside a `.git` directory. */
async function checkWorkDir(
	value: unknown,
	name: string,
	configuredRoot: string | undefined,
): Promise<{ dir: string; created: boolean }> {
	if (typeof value !== "string") throw invalidParams(`${name} must be a path`);
	// A missing directory is created (a bare or relative name goes under projects.root); with no
	// root given (a thread's cwd) the directory must exist already.
	let ensured: { dir: string; created: boolean };
	if (configuredRoot === undefined) ensured = { dir: checkDir(value, name), created: false };
	else
		try {
			ensured = await ensureProjectDir(value, name, configuredRoot);
		} catch (error) {
			throw invalidParams((error as Error).message);
		}
	const dir = checkDir(ensured.dir, name);
	if (await insideGitDir(dir))
		throw invalidParams(
			`${name} ${dir} is a bare git repository or inside a .git directory; give a checkout (working tree) of the repository`,
		);
	return { dir, created: ensured.created };
}

/** `limits` of an agent: `maxThreads` a whole number of at least 1 (0 would silently block all thread). */
function checkLimits(value: unknown): AgentLimits {
	if (!value || typeof value !== "object") throw invalidParams("limits must be an object");
	const maxThreads = (value as AgentLimits).maxThreads;
	if (maxThreads !== undefined && (typeof maxThreads !== "number" || !Number.isInteger(maxThreads) || maxThreads < 1))
		throw invalidParams("limits.maxThreads must be a whole number of at least 1");
	const statusChecks = (value as AgentLimits).statusChecks;
	if (statusChecks !== undefined && typeof statusChecks !== "boolean")
		throw invalidParams("limits.statusChecks must be true or false");
	const out: AgentLimits = {};
	if (maxThreads !== undefined) out.maxThreads = maxThreads;
	if (statusChecks !== undefined) out.statusChecks = statusChecks;
	return out;
}

// ------------------------------------------------------------ the handlers

/** What other handler modules use of these (the proposed commands' notes, `commands.ts`). */
export interface SupervisorHandlers {
	/** The thread a caller may act on (`write`), or the scoping error. */
	writableThread: (h: HandlerContext, threadId: string | undefined) => Thread;
	/** Deliver a `[helm]` note to a thread: an agent's through `agent.message`, a thread's directly. */
	/** `hold`: an agent may get it in its wake window instead of at once (`Supervisor.deliver`). */
	notifyThread: (thread: Thread, text: string, options?: { hold?: boolean }) => Promise<void>;
	/**
	 * Deliver the user's message to a thread (queued if busy): an agent's through
	 * `agent.send` (deduplicated by `messageId`), a thread's directly.
	 */
	/** `images`: stored images (`storeImages`) that go with the text. */
	sendAsUser: (thread: Thread, text: string, messageId: string, images?: ImageRef[]) => Promise<DeliveryOutcome>;
}

export function registerSupervisorHandlers(ctx: DaemonContext, parts: SupervisorParts): SupervisorHandlers {
	const { supervisor: sup, digests, scheduler, background } = parts;
	const store = ctx.store;
	const reg = ctx.handlers;
	/** Serializes thread creation per agent (id allocation, thread limit, worktree). */
	const creating = new Map<string, Mutex>();
	// archiveThread is defined with thread.archive below; Tasks only calls it from a handler.
	const tasks = new Tasks(ctx, sup, { archive: (thread) => archiveThread(thread, false) });
	registerTaskHandlers(ctx, tasks);
	/** User message ids already delivered, per agent (agent.send is idempotent on messageId). */
	const seen = new SeenMessages();
	seen.seedFromLog(ctx.events);

	// ---------------------------------------------------------- scoping

	const agentOrThrow = (agentId: string): Agent => {
		const agent = store.getAgent(agentId);
		if (!agent) throw notFound(`agent ${agentId}`);
		return agent;
	};

	/** The agent a call may change. Agents: only their own. Threads: never. */
	const writableAgent = (h: HandlerContext, agentId: string | undefined): Agent => {
		const { role } = h.conn;
		if (role === "agent") {
			if (agentId !== undefined && agentId !== h.conn.agentId) {
				throw forbidden("an agent may only change its own agent and threads");
			}
			return agentOrThrow(h.conn.agentId as string);
		}
		if (role === "thread") throw forbidden("threads may not change agents");
		if (!agentId) throw invalidParams("agentId is required");
		return agentOrThrow(agentId);
	};

	/** The agent a call may read. Agents read any; thread only their own. */
	const readableAgent = (h: HandlerContext, agentId: string | undefined): Agent => {
		const { role } = h.conn;
		if (role === "thread") {
			if (agentId !== undefined && agentId !== h.conn.agentId) throw forbidden("a thread may only read its own agent");
			return agentOrThrow(h.conn.agentId as string);
		}
		if (role === "agent") return agentOrThrow(agentId ?? (h.conn.agentId as string));
		if (!agentId) throw invalidParams("agentId is required");
		return agentOrThrow(agentId);
	};

	/**
	 * A thread the caller may see (`read`) or act on (`write`). Agents: threads of their own
	 * agent, and for writes only threads. Threads: only their own thread.
	 */
	const scopedThread = (h: HandlerContext, threadId: string | undefined, mode: "read" | "write"): Thread => {
		const { role } = h.conn;
		const id = threadId ?? (role === "agent" || role === "thread" ? h.conn.threadId : undefined);
		if (!id) throw invalidParams("threadId is required");
		const thread = store.getThread(id);
		if (!thread) throw notFound(`thread ${id}`);
		if (role === "thread" && thread.id !== h.conn.threadId) throw forbidden("a thread may only act on its own thread");
		if (role === "agent") {
			if (thread.agentId !== h.conn.agentId) throw forbidden("an agent may only act on its own threads");
			if (mode === "write" && thread.role !== "thread") throw forbidden("an agent may only act on its threads");
		}
		return thread;
	};

	const actorOf = (h: HandlerContext): Actor => (h.conn.role === "agent" ? "agent" : "user");
	const taskActor = (h: HandlerContext): "agent" | "user" => (h.conn.role === "agent" ? "agent" : "user");

	const agentInfo = (agent: Agent): AgentInfo => {
		const workThread = store.listThreads({ agentId: agent.id, role: "thread" });
		const thread = store.getThread(agent.threadId);
		if (!thread) throw notFound(`thread ${agent.threadId}`);
		return {
			agent,
			thread,
			digest: store.getDigest(agent.id),
			threadCounts: {
				total: workThread.length,
				running: workThread.filter((t) => t.state === "running").length,
				needsInput: workThread.filter((t) => t.state === "needs_input").length,
			},
		};
	};

	const aliasTaken = (alias: string, exceptId?: string): boolean => {
		const lower = alias.toLowerCase();
		return store
			.listAgents({ includeArchived: true })
			.some((c) => c.id !== exceptId && (c.id === lower || c.alias?.toLowerCase() === lower));
	};

	/** The agent (archived ones too) whose name is `handle`, case-insensitive. */
	const nameOwner = (handle: string): Agent | undefined => {
		const lower = handle.toLowerCase();
		return store.listAgents({ includeArchived: true }).find((c) => c.name.toLowerCase() === lower);
	};

	/** An agent name as stored: trimmed, whitespace collapsed, at most `AGENT_NAME_MAX`. */
	const tidyAgentName = (raw: unknown): string => {
		const value = requireString(raw, "name").trim().replace(/\s+/gu, " ");
		if (!value) throw invalidParams("name is empty");
		if (value.length > AGENT_NAME_MAX) throw invalidParams(`name is longer than ${AGENT_NAME_MAX} characters`);
		return value;
	};

	/**
	 * Refuse a name that is another agent's (archived ones too) name, alias or id, so an exact
	 * `@name` names one agent. `self` is the agent being renamed (it may keep its own name, in
	 * another case); omitted for a new agent.
	 */
	const checkNameFree = (value: string, self?: Agent): void => {
		const lower = value.toLowerCase();
		if (self && lower === self.name.toLowerCase()) return;
		const clash = store
			.listAgents({ includeArchived: true })
			.find((c) => c.id !== self?.id && currentHandles(c).includes(lower));
		if (!clash) return;
		if (!self && clash.state === "archived")
			throw new HelmError(
				ErrorCode.Conflict,
				`"${value}" is already the name, alias or id of the archived agent ${clash.id}; restore it (/agent unarchive ${clash.id}) instead of creating a new one, or pick another name`,
			);
		throw new HelmError(ErrorCode.Conflict, `"${value}" is already agent ${clash.id}'s name, alias or id`);
	};

	const publishAgent = (
		agent: Agent,
		change: "created" | "updated" | "archived" | "unarchived" | "deleted",
		renamedFrom?: Agent,
	) =>
		ctx.publish({
			type: "agent.changed",
			agentId: agent.id,
			change,
			agent,
			...(renamedFrom
				? { renamedFrom: { name: renamedFrom.name, ...(renamedFrom.alias ? { alias: renamedFrom.alias } : {}) } }
				: {}),
		});

	/**
	 * Apply a new name and/or alias to `next` (a copy of `agent`), with the rules of creation plus a
	 * unique name: no other agent may have it as its name, alias or id. The old name and alias
	 * become former handles (`src/protocol/agent-names.ts`). Returns whether either changed.
	 */
	const applyRename = (agent: Agent, next: Agent, name: unknown, alias: unknown): boolean => {
		if (name !== undefined) {
			const value = tidyAgentName(name);
			checkNameFree(value, agent);
			next.name = value;
		}
		if (alias === null || alias === "") delete next.alias;
		else if (alias !== undefined) {
			const value = requireString(alias, "alias").trim().replace(/^@/u, "");
			if (!ALIAS_PATTERN.test(value)) throw invalidParams(ALIAS_RULE);
			if (aliasTaken(value, agent.id)) throw new HelmError(ErrorCode.Conflict, `alias ${value} is taken`);
			const nameClash =
				value.toLowerCase() !== agent.alias?.toLowerCase() &&
				store
					.listAgents({ includeArchived: true })
					.find((c) => c.id !== agent.id && c.name.toLowerCase() === value.toLowerCase());
			if (nameClash) throw new HelmError(ErrorCode.Conflict, `alias ${value} is agent ${nameClash.id}'s name`);
			next.alias = value;
		}
		const changed = next.name !== agent.name || (next.alias ?? "") !== (agent.alias ?? "");
		if (!changed) return false;
		const former = formerAliasesAfterRename(agent, next);
		if (former) next.formerAliases = former;
		else delete next.formerAliases;
		return true;
	};

	/** A profile id that exists, from a param. */
	const checkProfile = (value: unknown, what: string): string => {
		const id = requireString(value, what);
		const registry = readProfiles(ctx.paths);
		if (!registry.profiles.some((c) => c.id === id))
			throw notFound(`no profile ${id} (profiles: ${registry.profiles.map((c) => c.id).join(", ")})`);
		return id;
	};
	const CHOICE_BY: readonly ProfileChoiceBy[] = ["user", "classifier", "default"];

	/**
	 * The profile of a new agent and how it was chosen. With no profiles besides \`main\` and no
	 * explicit one, nothing is recorded (as before profiles existed).
	 */
	const newAgentProfile = (
		params: AgentCreateParams,
		now: string,
	): { profile?: string; profileChoice?: ProfileChoice } => {
		const registry = readProfiles(ctx.paths);
		if (params.profile === undefined || params.profile === null) {
			if (registry.profiles.length <= 1 && registry.defaultId === MAIN_PROFILE_ID) return {};
			return {
				profile: registry.defaultId,
				profileChoice: { by: "default", reason: "the default profile", at: now },
			};
		}
		const profile = checkProfile(params.profile, "profile");
		const given = params.profileChoice;
		const by = given && CHOICE_BY.includes(given.by) ? given.by : "user";
		const reason =
			given && typeof given.reason === "string" && given.reason.trim()
				? given.reason.trim().slice(0, 300)
				: "chosen when it was created";
		return { profile, profileChoice: { by, reason, at: now } };
	};

	// ---------------------------------------------------------- agents

	reg.register("agent.create", async (params, h) => {
		// An agent creating an agent (`agent_create`): recorded, capped, and its brief is a [helm] note.
		const creator = h.conn.role === "agent" ? writableAgent(h, undefined) : undefined;
		const name = tidyAgentName(params.name);
		checkNameFree(name);
		const purpose = requireString(params.purpose, "purpose");
		if (creator) {
			if (params.images !== undefined || params.limits !== undefined || params.messageId !== undefined)
				throw invalidParams("an agent may not pass images, limits or messageId");
			const since = Date.now() - 24 * 60 * 60 * 1000;
			const recent = store
				.listAgents({ includeArchived: true })
				.filter((a) => a.createdBy?.agentId === creator.id && Date.parse(a.createdAt) > since);
			if (recent.length >= AGENT_CREATES_PER_DAY)
				throw new HelmError(
					ErrorCode.Conflict,
					`you created ${recent.length} agents in the last 24 hours (${recent.map((a) => a.id).join(", ")}), the most an agent may; ask the user to create this one (e.g. "@${name} …" in Orchestrator) instead`,
				);
		} else if (params.userRequest !== undefined) throw invalidParams("userRequest is for agents only");
		// Checked first: it awaits git, and nothing below may await before the agent is saved
		// (two creates could get the same id).
		const checkedDir =
			params.projectDir !== undefined && params.projectDir !== null
				? await checkWorkDir(params.projectDir, "projectDir", ctx.config().projects.root)
				: undefined;
		const projectDir = checkedDir?.dir;
		const config = ctx.config();
		const userText = typeof params.firstMessage === "string" ? params.firstMessage.trim() : "";
		if (!userText && Array.isArray(params.images) && params.images.length > 0)
			throw invalidParams("images go with firstMessage; pass firstMessage too");
		// Checked and stored before the agent exists, so a refused image creates nothing.
		const images = userText ? storeImages(ctx.paths.attachments, params.images, config.attachments) : [];
		let id: string;
		if (params.id !== undefined) {
			id = slugify(requireString(params.id, "id"), 24);
			if (store.agentIdTaken(id))
				throw new HelmError(
					ErrorCode.Conflict,
					store.getAgent(id)
						? `agent ${id} exists`
						: `agent id ${id} is taken (files of an earlier agent remain in ${ctx.paths.home})`,
				);
		} else id = store.allocateAgentId(name);
		if (aliasTaken(id)) throw new HelmError(ErrorCode.Conflict, `"${id}" is already another agent's alias`);
		let alias: string | undefined;
		if (params.alias !== undefined && params.alias !== null && params.alias !== "") {
			alias = requireString(params.alias, "alias");
			if (!ALIAS_PATTERN.test(alias)) throw invalidParams(ALIAS_RULE);
			if (aliasTaken(alias, id)) throw new HelmError(ErrorCode.Conflict, `alias ${alias} is taken`);
			const owner = nameOwner(alias);
			if (owner) throw new HelmError(ErrorCode.Conflict, `alias ${alias} is agent ${owner.id}'s name`);
		}
		const idOwner = nameOwner(id);
		if (idOwner) throw new HelmError(ErrorCode.Conflict, `"${id}" is already agent ${idOwner.id}'s name`);
		const now = new Date().toISOString();
		const profile = newAgentProfile(params, now);
		const agent: Agent = {
			id,
			name,
			purpose,
			...profile,
			model: params.model !== undefined ? checkModel(params.model, "model") : mustParseModelRef(config.models.agent),
			threadModels: mergeThreadModels(threadModelPolicy(config), params.threadModels),
			threadId: agentThreadId(id),
			state: "active",
			createdAt: now,
			updatedAt: now,
		};
		if (alias) agent.alias = alias;
		if (creator) agent.createdBy = { agentId: creator.id, name: creator.name };
		if (projectDir !== undefined) agent.projectDir = projectDir;
		if (params.thinking !== undefined) agent.thinking = checkThinking(params.thinking, "thinking");
		if (params.limits !== undefined) {
			agent.limits = checkLimits(params.limits);
		}
		store.createAgent(agent);
		// Created here, so it runs here: on a shared home its lease is claimed (in the background; it
		// runs here meanwhile, and a claim that failed offline is retried on the heartbeat).
		void leaseService(ctx)?.createdLocally(id);
		const drivePath = store.agentPaths(id).drive;
		const thread = store.saveThread({
			id: agent.threadId,
			agentId: id,
			role: "agent",
			name: agent.name,
			cwd: drivePath,
			model: agent.model,
			thinking: agent.thinking ?? DEFAULT_AGENT_THINKING,
			sessionFile: store.sessionFileFor(id, agent.threadId),
			state: "idle",
			usage: emptyUsage(),
			createdAt: now,
			updatedAt: now,
		});
		publishAgent(agent, "created");
		ctx.publish({ type: "thread.created", agentId: id, threadId: thread.id, thread });

		// The first message: helm's setup note, and the user's first message when there is one
		// (delivered as the user's, so the agent's answer shows in Orchestrator).
		const result: AgentCreateResult = {
			agent,
			thread,
			...(checkedDir?.created ? { projectDirCreated: true } : {}),
		};
		try {
			if (creator && agent.createdBy) {
				const request = typeof params.userRequest === "string" ? params.userRequest : undefined;
				const text = createdAgentMessage(agent, drivePath, agent.createdBy, userText, request);
				const sent = await sendToAgent(agent, text, { fromUser: false });
				result.delivery = sent.delivery;
			} else if (userText) {
				const sent = await sendToAgent(agent, firstAgentMessage(agent, drivePath, userText), {
					fromUser: true,
					messageId: params.messageId || randomUUID(),
					shownText: userText,
					images,
				});
				result.messageId = sent.messageId;
				result.delivery = sent.delivery;
				if (images.length > 0) result.images = images;
			} else {
				const sent = await sendToAgent(agent, firstAgentMessage(agent, drivePath), { fromUser: false });
				result.delivery = sent.delivery;
			}
		} catch (error) {
			ctx.log.warn(`agent ${id}: first message not delivered: ${errorMessage(error)}`);
		}
		result.thread = sup.thread(thread.id);
		return result;
	});

	reg.register("agent.list", (params) => ({
		agents: store.listAgents({ includeArchived: params.includeArchived === true }).map(agentInfo),
	}));

	reg.register("agent.get", (params, h) => {
		const agent = readableAgent(h, params.agentId);
		return {
			...agentInfo(agent),
			workThreads: store.listThreads({ agentId: agent.id, role: "thread" }),
			drivePath: store.agentPaths(agent.id).drive,
			threadChoices: threadChoicesFor(agent, ctx.config()),
			threadAllowedOwn: agent.threadAllowed !== undefined,
			threadThinkingDefaults: ctx.config().models.threadThinking,
		};
	});

	reg.register("agent.update", async (params, h) => {
		writableAgent(h, params.agentId); // refuse before running git
		const patch = params.patch;
		if (!patch || typeof patch !== "object") throw invalidParams("patch is required");
		if (h.conn.role === "agent") {
			const others = Object.keys(patch).filter((k) => k !== "purpose" && patch[k as keyof typeof patch] !== undefined);
			if (others.length > 0) throw forbidden(`an agent may only change its own purpose, not ${others.join(", ")}`);
		}
		// Awaited before the agent is read, so a concurrent update is not overwritten.
		const checkedDir =
			patch.projectDir !== undefined && patch.projectDir !== null
				? await checkWorkDir(patch.projectDir, "projectDir", ctx.config().projects.root)
				: undefined;
		const projectDir = checkedDir?.dir;
		const agent = writableAgent(h, params.agentId);
		const next: Agent = { ...agent, updatedAt: new Date().toISOString() };
		const renamed = applyRename(agent, next, patch.name, patch.alias);
		if (patch.purpose !== undefined) next.purpose = requireString(patch.purpose, "purpose");
		if (patch.projectDir === null) delete next.projectDir;
		else if (projectDir !== undefined) next.projectDir = projectDir;
		if (patch.model !== undefined) next.model = checkModel(patch.model, "model");
		if (patch.thinking !== undefined) next.thinking = checkThinking(patch.thinking, "thinking");
		if (patch.threadModels !== undefined) next.threadModels = mergeThreadModels(agent.threadModels, patch.threadModels);
		if (patch.threadThinking !== undefined) {
			next.threadThinking = mergeThreadThinking(agent.threadThinking, patch.threadThinking);
			if (Object.keys(next.threadThinking).length === 0) delete next.threadThinking;
		}
		const allowed = mergeThreadAllowed(agent.threadAllowed, ctx.config().models.threadAllowed ?? [], patch);
		if (allowed === null) delete next.threadAllowed;
		else if (allowed !== undefined) next.threadAllowed = allowed;
		if (patch.limits === null) delete next.limits;
		else if (patch.limits !== undefined) next.limits = checkLimits(patch.limits);
		const profileChanged =
			patch.profile !== undefined && checkProfile(patch.profile, "profile") !== (agent.profile ?? MAIN_PROFILE_ID);
		if (profileChanged) {
			next.profile = patch.profile as string;
			next.profileChoice = { by: "user", reason: "set by the user", at: next.updatedAt };
		}
		store.saveAgent(next);
		if (profileChanged) {
			// No further call on the old login: runs in progress stop now (waiting messages are kept),
			// and every thread of the agent starts its next run on the new profile.
			ctx.log.info(`agent ${agent.id}: profile ${agent.profile ?? MAIN_PROFILE_ID} -> ${next.profile}`);
			await Promise.all(store.listThreads({ agentId: agent.id }).map((t) => sup.switchProfile(t.id)));
		}

		const own = store.getThread(agent.threadId);
		if (own) {
			const threadPatch: Partial<Thread> = {};
			if (next.name !== own.name) threadPatch.name = next.name;
			const thinking = next.thinking ?? own.thinking;
			const modelChanged = next.model.provider !== own.model.provider || next.model.id !== own.model.id;
			if (modelChanged) threadPatch.model = next.model;
			if (thinking !== own.thinking) threadPatch.thinking = thinking;
			if (Object.keys(threadPatch).length > 0) sup.updateThread(own.id, threadPatch);
			if (modelChanged || thinking !== own.thinking) sup.restartBeforeNextRun(own.id);
		}
		if (renamed) store.rewriteAgentDigestMd(next.id);
		publishAgent(next, "updated", renamed ? agent : undefined);
		return { agent: next, ...(checkedDir?.created ? { projectDirCreated: true } : {}) };
	});

	// ---------------------------------------------------------- MCP servers per agent

	const agentPiInput = (agent: Agent) => ({
		profileId: agent.profile,
		helm: ctx.config().pi.mcp,
		agent: agent.pi?.mcp,
	});

	/** Remove generated Pi agent directories no agent or Orchestrator would get now and no Pi uses. */
	const collectPiDirs = (): void => {
		try {
			const keep = new Set<string>();
			const dispatchDir = planChildPiDir(ctx.paths, dispatchPiInput(ctx.config().pi.mcp)).dir;
			if (dispatchDir) keep.add(dispatchDir);
			for (const agent of store.listAgents()) {
				if (agent.state === "archived") continue;
				const dir = planChildPiDir(ctx.paths, agentPiInput(agent)).dir;
				if (dir) keep.add(dir);
			}
			const removed = gcPiDirs(ctx.paths, { keep });
			if (removed.length > 0) ctx.log.info(`removed ${removed.length} unused Pi agent dir(s)`);
		} catch (error) {
			ctx.log.warn("cleaning up Pi agent dirs failed", errorMessage(error));
		}
	};
	collectPiDirs();

	reg.register("agent.mcp", (params, h) => {
		const names = (value: unknown, what: string): string[] | undefined => {
			if (value === undefined) return undefined;
			if (!Array.isArray(value) || !value.every((n) => typeof n === "string" && n.trim()))
				throw invalidParams(`${what} must be a list of server names`);
			return value.map((n: string) => n.trim());
		};
		const edit: McpEdit = {};
		if (params.reset === true) edit.reset = true;
		if (params.only === null) edit.only = null;
		else if (params.only !== undefined) edit.only = names(params.only, "only");
		const disable = names(params.disable, "disable");
		const enable = names(params.enable, "enable");
		const inherit = names(params.inherit, "inherit");
		if (disable) edit.disable = disable;
		if (enable) edit.enable = enable;
		if (inherit) edit.inherit = inherit;
		if (params.add !== undefined) {
			const add = params.add as unknown;
			if (!add || typeof add !== "object" || Array.isArray(add)) throw invalidParams("add must map names to servers");
			for (const [name, server] of Object.entries(add)) {
				if (!name.trim() || !server || typeof server !== "object" || Array.isArray(server))
					throw invalidParams(`add.${name} must be a server object`);
			}
			if (Object.keys(add).length > 0) edit.add = add as Record<string, unknown>;
		}
		const remove = names(params.remove, "remove");
		if (remove) edit.remove = remove;
		const changing = Object.keys(edit).length > 0;
		let agent = changing ? writableAgent(h, params.agentId) : readableAgent(h, params.agentId);
		if (changing) {
			const mcp = editMcpConfig(agent.pi?.mcp, edit);
			const before = JSON.stringify(agent.pi?.mcp ?? null);
			if (JSON.stringify(mcp ?? null) !== before) {
				const next: Agent = { ...agent, updatedAt: new Date().toISOString() };
				const { mcp: _old, ...restPi } = agent.pi ?? {};
				const pi = mcp ? { ...restPi, mcp } : restPi;
				if (Object.keys(pi).length > 0) next.pi = pi;
				else delete next.pi;
				store.saveAgent(next);
				ctx.log.info(`agent ${agent.id}: MCP servers ${before} -> ${JSON.stringify(mcp ?? null)}`);
				// Every thread of the agent (its own included) gets the new servers from its next run.
				for (const t of store.listThreads({ agentId: agent.id })) sup.restartBeforeNextRun(t.id);
				publishAgent(next, "updated");
				agent = next;
				collectPiDirs();
			}
		}
		const plan = planChildPiDir(ctx.paths, agentPiInput(agent));
		return {
			agent,
			servers: plan.servers,
			baseDir: plan.baseDir,
			...(plan.dir ? { agentDir: plan.dir } : {}),
			warnings: plan.warnings,
		};
	});

	reg.register("settings.mcp", (params) => {
		const names = (value: unknown, what: string): string[] | undefined => {
			if (value === undefined) return undefined;
			if (!Array.isArray(value) || !value.every((n) => typeof n === "string" && n.trim()))
				throw invalidParams(`${what} must be a list of server names`);
			return value.map((n: string) => n.trim());
		};
		const edit: McpEdit = {};
		if (params.reset === true) edit.reset = true;
		const disable = names(params.disable, "disable");
		const enable = names(params.enable, "enable");
		const inherit = names(params.inherit, "inherit");
		if (disable) edit.disable = disable;
		if (enable) edit.enable = enable;
		if (inherit) edit.inherit = inherit;
		if (Object.keys(edit).length > 0) {
			const current = ctx.config().pi.mcp;
			const mcp = editMcpConfig(current, edit);
			const before = JSON.stringify(isEmptyMcpConfig(current) ? null : current);
			if (JSON.stringify(mcp ?? null) !== before) {
				// Only `pi.mcp` changes; the rest of the user's config.json stays as written.
				const file = readJson<Record<string, unknown>>(ctx.paths.config) ?? {};
				const pi: Record<string, unknown> =
					file.pi && typeof file.pi === "object" && !Array.isArray(file.pi) ? { ...(file.pi as object) } : {};
				if (mcp) pi.mcp = mcp;
				else delete pi.mcp;
				const next: Record<string, unknown> = { ...file, pi };
				if (Object.keys(pi).length === 0) delete next.pi;
				writeJsonAtomic(ctx.paths.config, next);
				ctx.reloadConfig();
				ctx.log.info(`Helm-wide MCP servers ${before} -> ${JSON.stringify(mcp ?? null)}`);
				// Every thread gets the new servers from its next run; Orchestrator from its next start.
				for (const t of store.listThreads({})) sup.restartBeforeNextRun(t.id);
				collectPiDirs();
			}
		}
		const helm = ctx.config().pi.mcp;
		const plan = planChildPiDir(ctx.paths, dispatchPiInput(helm));
		const agents = store.listAgents().filter((a) => a.state !== "archived");
		const servers = plan.servers.map((s) => {
			const overriddenBy = agents.filter((a) => agentSetting(a.pi?.mcp, s.name) !== "inherit").map((a) => a.name);
			return { ...s, agent: agentSetting(helm, s.name), ...(overriddenBy.length ? { overriddenBy } : {}) };
		});
		return {
			...(helm && !isEmptyMcpConfig(helm) ? { mcp: helm } : {}),
			servers,
			baseDir: plan.baseDir,
			warnings: plan.warnings,
		};
	});

	reg.register("pi.env", (params) => {
		const input = params.agentId ? agentPiInput(agentOrThrow(params.agentId)) : dispatchPiInput(ctx.config().pi.mcp);
		return { env: piChildEnv(ctx.paths, input).env };
	});

	reg.register("agent.rename", (params, h) => {
		const agent = writableAgent(h, params.agentId);
		if (params.name === undefined) throw invalidParams("name is required");
		const next: Agent = { ...agent };
		if (!applyRename(agent, next, params.name, params.alias)) return { agent, changed: false };
		next.updatedAt = new Date().toISOString();
		store.saveAgent(next);
		const own = store.getThread(agent.threadId);
		if (own && own.name !== next.name) sup.updateThread(own.id, { name: next.name });
		store.rewriteAgentDigestMd(next.id);
		ctx.log.info(
			`agent ${agent.id}: renamed "${agent.name}"${agent.alias ? ` @${agent.alias}` : ""} -> "${next.name}"${next.alias ? ` @${next.alias}` : ""}`,
		);
		publishAgent(next, "updated", agent);
		return { agent: next, changed: true };
	});

	reg.register("agent.avatar.set", (params, h) => {
		const agent = writableAgent(h, params.agentId);
		if (!Number.isSafeInteger(params.avatar.seed) || params.avatar.seed < 0) {
			throw invalidParams("avatar.seed must be a whole number >= 0");
		}
		const avatar = store.saveAvatar(agent.id, params.avatar);
		ctx.log.info(`agent ${agent.id}: avatar seed ${avatar.seed}`);
		// The sidebar reads avatars from `status`, which any event refreshes.
		publishAgent(agent, "updated");
		return { avatar };
	});

	reg.register("agent.archive", async (params, h) => {
		const agent = writableAgent(h, params.agentId);
		if (agent.state === "archived") return { agent };
		const now = new Date().toISOString();
		const archived = store.saveAgent({ ...agent, state: "archived", archivedAt: now, updatedAt: now });
		for (const thread of store.listThreads({ agentId: agent.id })) {
			await sup.park(thread.id, "helm");
			await background.stopAll(thread.id, "Its agent was archived.");
		}
		publishAgent(archived, "archived");
		return { agent: archived };
	});

	reg.register("agent.unarchive", (params, h) => {
		const agent = writableAgent(h, params.agentId);
		if (agent.state === "active") return { agent };
		const next: Agent = { ...agent, state: "active", updatedAt: new Date().toISOString() };
		delete next.archivedAt;
		store.saveAgent(next);
		publishAgent(next, "unarchived");
		for (const thread of store.listThreads({ agentId: agent.id })) sup.resume(thread.id);
		return { agent: next };
	});

	reg.register("agent.delete", async (params, h) => {
		const agent = writableAgent(h, params.agentId);
		const now = new Date().toISOString();
		const threads = store.listThreads({ agentId: agent.id, includeArchived: true });
		const keptWorktrees: string[] = [];
		for (const { id } of threads) {
			await sup.retire(id, "helm");
			await background.forget(id);
			const thread = sup.thread(id); // its worktree may have been made meanwhile
			if (thread.state !== "archived") {
				const archived = sup.updateThread(thread.id, { state: "archived", archivedAt: now, queuedSince: undefined });
				ctx.publish({ type: "thread.archived", agentId: agent.id, threadId: thread.id, thread: archived });
			}
			sup.forget(thread.id);
			// Without --force, like thread.archive: git keeps a worktree with uncommitted or
			// untracked work, and the result lists it.
			if (params.removeWorktrees && thread.worktree && !thread.worktreePending && existsSync(thread.worktree.path)) {
				try {
					await removeWorktree(thread.worktree.repo, thread.worktree.path);
				} catch (error) {
					keptWorktrees.push(thread.worktree.path);
					ctx.log.warn(`kept worktree ${thread.worktree.path}: ${errorMessage(error)}`);
				}
			} else if (thread.state !== "archived") dropBuildOutput({ ...thread, state: "archived" });
		}
		if (params.removeWorktrees) {
			try {
				rmdirSync(store.agentPaths(agent.id).worktreesDir); // only when empty
			} catch {
				// kept worktrees or scratch directories remain (or there was none)
			}
		}
		// Threads are archived, never deleted: the agent's directory (Drive, threads, sessions)
		// moves to ~/.helm/deleted/<id>-<time>/.
		const { deletedDir } = ctx.paths;
		mkdirSync(deletedDir, { recursive: true });
		const target = join(deletedDir, `${agent.id}-${now.replace(/[:.]/g, "-")}`);
		try {
			renameSync(store.agentPaths(agent.id).dir, target);
		} catch (error) {
			throw new HelmError(ErrorCode.InternalError, `could not move the agent's directory: ${errorMessage(error)}`);
		}
		store.deleteAgent(agent.id);
		publishAgent(agent, "deleted");
		ctx.log.info(`agent ${agent.id} deleted; its files are in ${target}`);
		const result: AgentDeleteResult = { deleted: true };
		if (keptWorktrees.length > 0) result.keptWorktrees = keptWorktrees;
		return result;
	});

	/**
	 * Deliver a message to an agent and publish `agent.message`. Idempotent on `messageId` per
	 * agent (see seen-messages.ts). `shownText` is what `agent.message` carries when the
	 * delivered text wraps the user's (the first message of a new agent).
	 */
	const sendToAgent = async (
		agent: Agent,
		text: string,
		options: {
			mode?: "queue" | "steer" | "interrupt";
			fromUser: boolean;
			messageId?: string;
			shownText?: string;
			/** Stored images (`storeImages`) that go with the text. */
			images?: ImageRef[];
			/** A `[helm]` notification that may wait in the agent's wake window (`Supervisor.deliver`). */
			hold?: boolean;
		},
	): Promise<AgentSendResult> => {
		const messageId = options.messageId ?? randomUUID();
		const mode = options.mode ?? "queue";
		const source = options.fromUser ? "user" : "system";
		const images = options.images?.length ? options.images : undefined;
		const send = async (): Promise<AgentSendResult> => {
			// Checked here, not before the duplicate check: a retry of a message the agent
			// already has is answered as a duplicate even if the agent was archived since.
			if (agent.state === "archived") throw invalidState(`agent ${agent.id} is archived`);
			// A UI question from the app: a light read-only session answers it, not the agent's own.
			if (options.fromUser && isUiQuestion(text)) {
				const cwd = agent.projectDir ?? store.getThread(agent.threadId)?.cwd ?? store.agentPaths(agent.id).drive;
				void answerUiQuestion(ctx, {
					agent,
					threadId: agent.threadId,
					cwd,
					text,
					messageId,
					...(images ? { images } : {}),
				});
				sup.announceAgentMessage(
					agent.threadId,
					{ text: options.shownText ?? text, mode, source, messageId, ...(images ? { images } : {}) },
					"started",
				);
				const result: AgentSendResult = { agentId: agent.id, threadId: agent.threadId, messageId, delivery: "started" };
				if (images) result.images = images;
				return result;
			}
			// Another machine runs the agent (its lease holder, or the machine it is handed over to):
			// forward the message there through the state repo (mail/). A free agent nobody was handed
			// stays refused, with the lease gate's reason.
			if (!sup.runsHere(agent.id)) {
				const mail = mailService(ctx);
				const to = mail?.forwardTarget(agent.id, sup.isHandingOver(agent.id));
				if (!mail || !to) sup.assertRunsHere(agent.id, "send it messages");
				else {
					const inline = images?.map((ref) => ({
						mimeType: ref.mimeType,
						data: readFileSync(imagePath(ctx.paths.attachments, ref)).toString("base64"),
						...(ref.name ? { name: ref.name } : {}),
					}));
					await mail.forward(
						{
							agentId: agent.id,
							text,
							mode,
							fromUser: options.fromUser,
							messageId,
							...(options.shownText !== undefined ? { shownText: options.shownText } : {}),
							...(options.hold && !options.fromUser ? { hold: true } : {}),
							...(inline ? { images: inline } : {}),
						},
						to,
					);
					sup.announceAgentMessage(
						agent.threadId,
						{ text: options.shownText ?? text, mode, source, messageId, ...(images ? { images } : {}) },
						"queued",
						to,
					);
					const result: AgentSendResult = {
						agentId: agent.id,
						threadId: agent.threadId,
						messageId,
						delivery: "queued",
						forwardedTo: to,
					};
					if (images) result.images = images;
					return result;
				}
			}
			let delivery: AgentSendResult["delivery"];
			try {
				delivery = await sup.deliver(agent.threadId, {
					text,
					mode,
					source,
					messageId,
					...(options.hold && !options.fromUser ? { hold: true } : {}),
					...(options.shownText !== undefined ? { shownText: options.shownText } : {}),
					...(images ? { images } : {}),
				});
			} catch (error) {
				// PiError: helmd kept the message for the next run, so it was accepted. Publish it like
				// any accepted message, so a retry after a restart is recognized (seeded from the log).
				if (error instanceof HelmError && error.code === ErrorCode.PiError) {
					sup.announceAgentMessage(
						agent.threadId,
						{ text: options.shownText ?? text, mode, source, messageId, ...(images ? { images } : {}) },
						"waiting",
					);
				}
				throw error;
			}
			sup.announceAgentMessage(
				agent.threadId,
				{ text: options.shownText ?? text, mode, source, messageId, ...(images ? { images } : {}) },
				delivery,
			);
			const result: AgentSendResult = { agentId: agent.id, threadId: agent.threadId, messageId, delivery };
			if (images) result.images = images;
			return result;
		};
		// Generated ids are unique; only ids a caller chose can repeat.
		if (options.messageId === undefined) {
			const result = await send();
			if (options.fromUser) seen.remember(result);
			return result;
		}
		return seen.once({ agentId: agent.id, threadId: agent.threadId, messageId }, send);
	};

	reg.register("agent.send", (params, h) => {
		const agent = writableAgent(h, params.agentId);
		// Viewer state (portable agents): another machine holds this agent's lease and runs it, or it is
		// being handed over. sendToAgent forwards the message there, or refuses with the reason.
		const images = storeImages(ctx.paths.attachments, params.images, ctx.config().attachments);
		const text = messageText(params.text, "text", images.length > 0);
		const options: Parameters<typeof sendToAgent>[2] = { fromUser: params.fromUser ?? true };
		if (params.mode !== undefined) options.mode = checkMode(params.mode);
		if (params.messageId) options.messageId = params.messageId;
		if (images.length > 0) options.images = images;
		return sendToAgent(agent, text, options);
	});

	// ---------------------------------------------------------- handoffs (DESIGN.md "Handoffs")

	/** An agent by id, alias or name (case-insensitive, a leading @ ignored), archived ones included. */
	const agentByRef = (ref: unknown, name: string): Agent => {
		const wanted = requireString(ref, name).replace(/^@/, "").toLowerCase();
		const all = store.listAgents({ includeArchived: true });
		const found =
			all.find((a) => a.id === wanted) ??
			all.find((a) => a.alias?.toLowerCase() === wanted) ??
			all.find((a) => a.name.toLowerCase() === wanted);
		if (!found) throw notFound(`agent "${wanted}"`);
		return found;
	};

	/** The two ends of a handoff, refused when they are the same or one is archived. */
	const handoffEnds = (from: Agent, toRef: unknown): Agent => {
		const to = agentByRef(toRef, "to");
		if (to.id === from.id) throw invalidParams(`${from.name} cannot hand off to itself`);
		if (to.state === "archived") throw invalidState(`agent ${to.id} is archived`);
		if (from.state === "archived") throw invalidState(`agent ${from.id} is archived`);
		return to;
	};

	reg.register("agent.handoff", async (params, h) => {
		const from = writableAgent(h, undefined);
		const to = handoffEnds(from, params.to);
		const title = requireString(params.title, "title").replace(/\s+/g, " ");
		if (title.length > HANDOFF_TITLE_MAX_CHARS)
			throw invalidParams(`title is longer than ${HANDOFF_TITLE_MAX_CHARS} characters`);
		const body = requireString(params.body, "body");
		if (body.length > HANDOFF_BODY_MAX_CHARS)
			throw invalidParams(
				`body is longer than ${HANDOFF_BODY_MAX_CHARS} characters; save the details in a file and name it in refs`,
			);
		if (params.refs !== undefined && !Array.isArray(params.refs)) throw invalidParams("refs must be a list");
		const refs = (params.refs ?? []).map((r) => String(r).trim()).filter((r) => r.length > 0);
		const dir = store.agentPaths(to.id).handoffs;
		mkdirSync(dir, { recursive: true });
		const time = new Date().toISOString();
		const id = handoffFileId(dir, time, from.id, title);
		const handoff: Handoff = {
			id,
			fromAgentId: from.id,
			fromName: from.name,
			toAgentId: to.id,
			toName: to.name,
			title,
			path: join(dir, `${id}.md`),
			time,
			sourceThreadId: from.threadId,
			messageId: randomUUID(),
		};
		if (refs.length > 0) handoff.refs = refs;
		writeFileAtomic(handoff.path, handoffMarkdown(handoff, body));
		let delivery: DeliveryOutcome;
		try {
			const sent = await sendToAgent(to, handoffMessage(handoff, body), {
				fromUser: false,
				messageId: handoff.messageId,
				hold: true,
			});
			delivery = sent.delivery;
		} catch (error) {
			// PiError: helmd kept the message for the receiver's next run (see sendToAgent).
			if (!(error instanceof HelmError && error.code === ErrorCode.PiError)) throw error;
			delivery = "waiting";
		}
		ctx.publish({ type: "agent.handoff", agentId: to.id, threadId: to.threadId, fromAgentId: from.id, handoff });
		ctx.log.info(`handoff ${from.id} → ${to.id}: ${title} (${delivery})`);
		return { handoff, delivery };
	});

	reg.register("agent.handoffRequest", async (params) => {
		const from = agentByRef(params.from, "from");
		const to = handoffEnds(from, params.to);
		const about = requireString(params.about, "about");
		if (about.length > HANDOFF_ABOUT_MAX_CHARS)
			throw invalidParams(`about is longer than ${HANDOFF_ABOUT_MAX_CHARS} characters`);
		const title = typeof params.title === "string" && params.title.trim() ? params.title.trim() : undefined;
		const options: Parameters<typeof sendToAgent>[2] = { fromUser: true };
		if (params.messageId) options.messageId = params.messageId;
		const sent = await sendToAgent(
			from,
			handoffRequestMessage({ from, to, about, ...(title ? { title } : {}) }),
			options,
		);
		return { ...sent, toAgentId: to.id };
	});

	// ---------------------------------------------------------- threads

	reg.register("thread.start", async (params, h) => {
		const agent = writableAgent(h, params.agentId);
		if (agent.state === "archived") throw invalidState(`agent ${agent.id} is archived`);
		const startId = params.startId !== undefined ? requireString(params.startId, "startId") : undefined;
		const startedBefore = (): Thread | undefined =>
			startId === undefined
				? undefined
				: store
						.listThreads({ agentId: agent.id, role: "thread", includeArchived: true })
						.find((t) => t.startId === startId);
		// Before the checks: the first start made the task active, or used the last free thread.
		const repeated = startedBefore();
		if (repeated) return { thread: repeated, delivery: "waiting" };
		const taskId = params.taskId !== undefined ? requireString(params.taskId, "taskId") : undefined;
		const planned = taskId !== undefined ? tasks.checkStart(agent, taskId, params.force === true) : undefined;
		const name = planned && params.name === undefined ? planned.title : requireString(params.name, "name");
		const task = planned && params.task === undefined ? planned.brief : requireString(params.task, "task");
		const kind: ThreadKind = params.kind ?? planned?.kind ?? "coding";
		if (!THREAD_KINDS.includes(kind)) throw invalidParams(`kind must be one of ${THREAD_KINDS.join(", ")}`);
		// The call's own choice, else the task's, else the kind's model and default thinking.
		const askedModel = params.model !== undefined ? checkModel(params.model, "model") : planned?.model;
		const askedThinking =
			params.thinking !== undefined ? checkThinking(params.thinking, "thinking") : planned?.thinking;
		const model = askedModel ?? agent.threadModels[kind];
		const choices = threadChoicesFor(agent, ctx.config());
		const choice = findThreadModel(choices, model);
		// Agents choose within the user's allowlist; the user may start anything.
		if (h.conn.role === "agent") {
			try {
				checkThreadChoice(choices, model, askedThinking);
			} catch (error) {
				throw invalidParams((error as Error).message);
			}
		}
		// A default thinking level stays within the model's cap.
		const thinking = askedThinking ?? minThinking(kindThinking(agent, ctx.config(), kind), choice?.maxThinking);
		let lock = creating.get(agent.id);
		if (!lock) {
			lock = new Mutex();
			creating.set(agent.id, lock);
		}
		const { thread, isNew } = await lock.run(async () => {
			// The same start sent twice at once.
			const first = startedBefore();
			if (first) return { thread: first, isNew: false };
			const max = agent.limits?.maxThreads ?? ctx.config().limits.maxThreadsPerAgent;
			const workThread = store.listThreads({ agentId: agent.id, role: "thread" });
			if (workThread.length >= max) {
				throw new HelmError(
					ErrorCode.LimitReached,
					`agent ${agent.id} has ${workThread.length} threads (limit ${max}); archive finished ones first`,
				);
			}
			// Checked again under the lock: two starts of the same task race here.
			if (planned) tasks.checkStart(agent, planned.id, true);
			const id = planned ? planned.id : store.allocateThreadId(agent.id);
			// The number, not a slice by the agent id: after a rename the id's prefix is the new name.
			const number = String(idNumber(id));
			const slug = slugify(name, 40);
			// Worktree and scratch names: the slug, then `<slug>-<n>`, then `<slug>-<n>-2`, …
			const slugCandidate = (i: number): string =>
				i === 0 ? slug : i === 1 ? `${slug}-${number}` : `${slug}-${number}-${i}`;
			const MAX_SLUG_TRIES = 100;
			const agentWorktrees = join(ctx.paths.worktreesDir, agent.id);
			// A project directory that was deleted since: say so (Helm does not recreate it, which would
			// silently give a thread an empty folder instead of the repository).
			if (agent.projectDir && !existsSync(agent.projectDir))
				throw invalidState(
					`the project directory ${agent.projectDir} of agent ${agent.name} no longer exists; restore it or set a new one with agent.update`,
				);
			const repo = agent.projectDir ? await repoInfo(agent.projectDir) : undefined;
			// The repository the thread works in: the one `cwd` lies in when given, else the
			// project's. A thread in any git repository (the project, another checkout of it, another
			// repository) gets its own worktree by default and works in the same place of it: every
			// checkout belongs to the user. Only `worktree: false` uses the folder as given.
			const askedCwd = params.cwd !== undefined ? (await checkWorkDir(params.cwd, "cwd", undefined)).dir : undefined;
			const target = askedCwd !== undefined ? await repoInfo(askedCwd) : repo;
			const useWorktree = params.worktree ?? target !== undefined;
			let cwd: string;
			let worktree: Thread["worktree"];
			if (useWorktree) {
				if (!target)
					throw invalidParams(
						askedCwd !== undefined
							? `cwd ${askedCwd} is not inside a git repository; pass worktree: false`
							: "worktree needs an agent projectDir inside a git repository",
					);
				let base: string;
				if (params.baseBranch !== undefined) {
					base = requireString(params.baseBranch, "baseBranch");
					if (!(await isCommit(target.root, base)))
						throw invalidParams(`baseBranch ${JSON.stringify(base)} is not a branch or commit of ${target.root}`);
				} else {
					base = target.head;
					if (!base) throw invalidState(`cannot tell the current branch of ${target.root}; pass baseBranch`);
				}
				// Names of worktrees that are not on disk yet, or are being thrown away.
				const promised = new Set(
					store
						.listThreads({ agentId: agent.id, includeArchived: true })
						.map((t) => (t.worktreePending ? t.worktree?.path : undefined)),
				);
				let threadSlug: string | undefined;
				for (let i = 0; i < MAX_SLUG_TRIES && threadSlug === undefined; i++) {
					const candidate = slugCandidate(i);
					const taken =
						existsSync(worktreePath(ctx.paths, agent.id, candidate)) ||
						promised.has(worktreePath(ctx.paths, agent.id, candidate)) ||
						(await branchExists(target.root, `helm/${agent.id}/${candidate}`));
					if (!taken) threadSlug = candidate;
				}
				if (threadSlug === undefined) throw invalidState(`no free worktree name for "${slug}"`);
				const branch = `helm/${agent.id}/${threadSlug}`;
				const path = worktreePath(ctx.paths, agent.id, threadSlug);
				mkdirSync(agentWorktrees, { recursive: true });
				worktree = { path, branch, baseBranch: base, repo: target.root };
				// Made after the answer (Supervisor.startWorktree): it takes over a minute in a large repository.
				cwd = target.subdir ? join(path, target.subdir) : path;
			} else if (askedCwd !== undefined) {
				cwd = askedCwd;
			} else if (agent.projectDir) {
				cwd = agent.projectDir;
			} else {
				// No project: a new, empty scratch directory of its own (never an existing one, which
				// could be another thread's directory or a deleted agent's worktree).
				mkdirSync(agentWorktrees, { recursive: true });
				let scratch: string | undefined;
				for (let i = 1; i < MAX_SLUG_TRIES && scratch === undefined; i++) {
					const candidate = worktreePath(ctx.paths, agent.id, slugCandidate(i));
					try {
						mkdirSync(candidate);
						scratch = candidate;
					} catch (error) {
						if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
					}
				}
				if (scratch === undefined) throw invalidState(`no free scratch directory name for "${slug}"`);
				cwd = scratch;
			}
			const now = new Date().toISOString();
			const created: Thread = {
				id,
				agentId: agent.id,
				role: "thread",
				name,
				task,
				kind,
				cwd,
				model,
				thinking,
				sessionFile: store.sessionFileFor(agent.id, id),
				state: "idle",
				usage: emptyUsage(),
				createdAt: now,
				updatedAt: now,
			};
			if (params.model !== undefined) delete created.kind;
			if (startId !== undefined) created.startId = startId;
			if (worktree) {
				created.worktree = worktree;
				created.worktreePending = now;
			}
			store.createThread(created);
			ctx.publish({ type: "thread.created", agentId: agent.id, threadId: id, thread: created });
			if (params.needsUserAck !== undefined && typeof params.needsUserAck !== "boolean")
				throw invalidParams("needsUserAck must be true or false");
			tasks.started(created, taskActor(h), planned, params.needsUserAck);
			return { thread: created, isNew: true };
		});
		if (!isNew) return { thread, delivery: "waiting" };
		const delivery = await sup.deliver(thread.id, {
			text: planned ? await tasks.startBrief(planned, task) : task,
			source: h.conn.role === "agent" ? "agent" : "user",
		});
		if (h.conn.role === "agent") sup.noteThreadTouched(thread.agentId, thread.id);
		return { thread: sup.thread(thread.id), delivery };
	});

	reg.register("thread.list", (params, h) => {
		let agentId = params.agentId;
		if (h.conn.role === "agent") {
			if (agentId !== undefined && agentId !== h.conn.agentId)
				throw forbidden("an agent may only list its own threads");
			agentId = h.conn.agentId;
		}
		const filter: Parameters<typeof store.listThreads>[0] = { includeArchived: params.includeArchived === true };
		if (agentId) filter.agentId = agentId;
		if (params.role) filter.role = params.role;
		if (params.states) filter.states = params.states;
		return { threads: store.listThreads(filter) };
	});

	reg.register("thread.get", (params, h) => ({ thread: scopedThread(h, params.threadId, "read") }));

	reg.register("thread.read", (params, h) => {
		const thread = scopedThread(h, params.threadId, "read");
		const result: ThreadReadResult = { thread };
		if (params.fullReply) {
			const answers = sup.reportedAnswers(thread.id);
			const full = answers ? joinAnswers(answers) : lastAssistantText(thread.sessionFile);
			if (full !== undefined) result.lastReplyFull = full;
		}
		if (!params.transcript) return result;
		const options: Parameters<typeof readTranscript>[1] = {
			limit: params.limit ?? 50,
			attachmentsDir: ctx.paths.attachments,
		};
		if (params.sinceEntryId) options.sinceEntryId = params.sinceEntryId;
		if (params.beforeEntryId) options.beforeEntryId = params.beforeEntryId;
		if (params.maxItemChars !== undefined && params.maxItemChars > 0)
			options.maxItemChars = Math.min(Math.floor(params.maxItemChars), MAX_ITEM_CHARS_CEILING);
		result.transcript = readTranscript(thread.sessionFile, options);
		return result;
	});

	reg.register("thread.send", async (params, h) => {
		const thread = scopedThread(h, params.threadId, "write");
		// Viewer state (portable agents): a message to the agent itself is forwarded to the machine that
		// runs it (sendToAgent); its threads take messages only there.
		if (thread.role !== "agent") sup.assertRunsHere(thread.agentId, "send to its threads");
		const text = requireString(params.text, "text");
		const mode = params.mode !== undefined ? checkMode(params.mode) : "queue";
		if (params.images !== undefined && h.conn.role === "agent") throw invalidParams("an agent may not pass images");
		const images = storeImages(ctx.paths.attachments, params.images, ctx.config().attachments);
		if (thread.role === "agent") {
			const result = await sendToAgent(agentOrThrow(thread.agentId), text, { mode, fromUser: true, images });
			return { threadId: thread.id, delivery: result.delivery };
		}
		if (params.model !== undefined || params.thinking !== undefined) {
			if (thread.state === "archived") throw invalidState(`thread ${thread.id} is archived`);
			const model = params.model !== undefined ? checkModel(params.model, "model") : thread.model;
			const asked = params.thinking !== undefined ? checkThinking(params.thinking, "thinking") : undefined;
			const choices = threadChoicesFor(agentOrThrow(thread.agentId), ctx.config());
			let thinking = asked ?? thread.thinking;
			if (h.conn.role === "agent") {
				try {
					const entry = checkThreadChoice(choices, model, asked);
					// Moving to a capped model lowers a level above its cap.
					if (asked === undefined) thinking = minThinking(thinking, entry.maxThinking);
				} catch (error) {
					throw invalidParams((error as Error).message);
				}
			}
			const modelChanged = model.provider !== thread.model.provider || model.id !== thread.model.id;
			if (modelChanged || thinking !== thread.thinking) {
				const patch: Partial<Thread> = { model, thinking };
				if (modelChanged) patch.kind = undefined;
				sup.updateThread(thread.id, patch);
				sup.restartBeforeNextRun(thread.id);
				ctx.log.info(`${thread.id}: now on ${formatModelRef(model)}, thinking ${thinking}`);
			}
		}
		const delivery = await sup.deliver(thread.id, {
			text,
			mode,
			source: h.conn.role === "agent" ? "agent" : "user",
			...(images.length > 0 ? { images } : {}),
		});
		if (h.conn.role === "agent") sup.noteThreadTouched(thread.agentId, thread.id);
		else {
			// The user wrote to a worker thread directly (the app's inspector): its agent learns it
			// with its next run, so the next report is no surprise. Does not wake the agent.
			const agent = store.getAgent(thread.agentId);
			const quote = text.length > 300 ? `${text.slice(0, 300)}…` : text;
			if (agent && agent.state !== "archived") {
				void sup
					.noteForNextRun(agent.threadId, `[helm] The user wrote to ${thread.id} directly: ${quote}`)
					.catch((error) => ctx.log.warn(`${thread.id}: could not note the user's message: ${errorMessage(error)}`));
			}
		}
		return { threadId: thread.id, delivery };
	});

	reg.register("agent.answer", (params, h) => {
		const agent = writableAgent(h, params.agentId);
		const text = requireString(params.text, "text");
		const messageId = params.messageId !== undefined ? requireString(params.messageId, "messageId") : undefined;
		return sup.answerQuestion(agent.id, messageId, text);
	});

	reg.register("thread.stop", async (params, h) => {
		const thread = scopedThread(h, params.threadId, "write");
		if (thread.state === "archived") throw invalidState(`thread ${thread.id} is archived`);
		// Its background commands go on; their results wait for its next turn.
		return { thread: await sup.stopThread(thread.id, actorOf(h)) };
	});

	// Background commands (docs/DESIGN.md "Background commands"). An agent reads and stops its threads'
	// too; it starts them only for itself.
	const backgroundThread = (h: HandlerContext, threadId: string | undefined): Thread => {
		const own = h.conn.role === "agent" && (threadId === undefined || threadId === h.conn.threadId);
		return scopedThread(h, threadId, own ? "read" : "write");
	};
	reg.register("background.start", async (params, h) => {
		const thread = backgroundThread(h, params.threadId);
		if (thread.id !== h.conn.threadId) throw forbidden("a background command runs for the caller's own thread");
		return { threadId: thread.id, background: await background.startCommand(thread, params) };
	});
	reg.register("background.read", (params, h) =>
		background.read(backgroundThread(h, params.threadId).id, requireString(params.id, "id")),
	);
	reg.register("background.stop", async (params, h) => {
		const thread = backgroundThread(h, params.threadId);
		const id = requireString(params.id, "id");
		const by = thread.id === h.conn.threadId ? "self" : actorOf(h) === "agent" ? "agent" : "user";
		return { threadId: thread.id, id, stopped: await background.stop(thread.id, id, by) };
	});

	// Pauses (docs/DESIGN.md "Pause"): one thread, or `all` the caller may touch (the user, from the CLI, the app or
	// Orchestrator: every thread and agent; an agent: its threads). `thread.pause` with `all` takes the running ones,
	// `thread.resume` with `all` the paused ones.
	const pauseTargets = (
		h: Parameters<typeof scopedThread>[0],
		params: ThreadPauseParams,
		action: "pause" | "resume",
	) => {
		if (params.all !== true) {
			if (!params.threadId && (h.conn.role === "cli" || h.conn.role === "dispatch"))
				throw invalidParams("give threadId or all");
			const thread = scopedThread(h, params.threadId, "write");
			if (thread.state === "archived") throw invalidState(`thread ${thread.id} is archived`);
			return [thread];
		}
		if (h.conn.role === "thread") throw invalidParams("a thread cannot pause or resume others");
		return ctx.store
			.listThreads(h.conn.role === "agent" && h.conn.agentId ? { agentId: h.conn.agentId } : {})
			.filter((t) => (h.conn.role === "agent" ? t.role === "thread" : true))
			.filter((t) =>
				action === "pause" ? t.state === "running" && !t.pause : t.pause !== undefined || t.pausedForRestart,
			);
	};
	reg.register("thread.pause", async (params, h) => {
		const threads: Thread[] = [];
		for (const target of pauseTargets(h, params, "pause")) {
			threads.push((await sup.pauseThread(target.id, "user")).thread);
		}
		return { threads };
	});
	reg.register("thread.resume", async (params, h) => {
		const threads: Thread[] = [];
		for (const target of pauseTargets(h, params, "resume")) {
			threads.push((await sup.resumeThread(target.id)).thread);
		}
		return { threads };
	});

	// The user's retry button: check the network now and, when it answers, resume what waits for it
	// without the backoff (docs/DESIGN.md "Offline").
	reg.register("network.retry", async (params, h) => {
		const threadId = params?.threadId ? scopedThread(h, params.threadId, "write").id : undefined;
		const network = await ctx.network.check();
		const resumed = network.state === "online" ? sup.retryNetworkNow(threadId) : [];
		ctx.log.info(
			`network.retry${threadId ? ` (${threadId})` : ""}: ${network.state}${resumed.length ? `; resumed ${resumed.join(", ")}` : ""}`,
		);
		return { network, resumed };
	});

	reg.register("profile.retry", async (params) => {
		const profileId = requireString(params.profileId, "profileId");
		const resumed = await sup.retryAuthFailed(profileId);
		if (resumed.length > 0) ctx.log.info(`profile.retry ${profileId}: restarted ${resumed.join(", ")}`);
		return { resumed };
	});

	reg.register("thread.archive", async (params, h) => {
		const thread = scopedThread(h, params.threadId, "write");
		if (thread.role === "agent") throw invalidParams("archive the agent with agent.archive");
		if (thread.state === "archived") return { thread };
		const archived = await archiveThread(thread, params.removeWorktree === true);
		// Archiving is how an agent accepts work: the thread's active task is done.
		await tasks.archived(archived, taskActor(h));
		return { thread: archived };
	});

	reg.register("thread.unarchive", async (params, h) => {
		const thread = scopedThread(h, params.threadId, "write");
		if (thread.state !== "archived") return { thread };
		const agent = store.getAgent(thread.agentId);
		if (agent?.state === "archived") throw invalidState(`agent ${thread.agentId} is archived; unarchive it first`);
		// A removed worktree is not recreated: the thread's files are gone, so it stays archived.
		// One that was never made is made with the next message.
		if (thread.worktree && !thread.worktreePending && !existsSync(thread.worktree.path))
			throw invalidState(
				`the worktree of ${thread.id} was removed (${thread.worktree.path}); its branch ${thread.worktree.branch} is kept, start a new thread on it instead`,
			);
		const restored = sup.updateThread(thread.id, { state: "stopped", archivedAt: undefined });
		await tasks.unarchived(restored, taskActor(h));
		return { thread: restored };
	});

	/** Stop and archive a thread (optionally removing its worktree), publish `thread.archived`. */
	async function archiveThread(before: Thread, dropWorktree: boolean): Promise<Thread> {
		const { dropped } = await sup.retire(before.id, "helm");
		// Before the worktree goes: they run in it.
		await background.forget(before.id);
		// Its worktree may have been made meanwhile. One that was not is thrown away by `retire`.
		const thread = sup.thread(before.id);
		if (dropped.length > 0) ctx.log.info(`${thread.id}: archived with ${dropped.length} undelivered message(s)`);
		if (dropWorktree && thread.worktree && !thread.worktreePending) {
			try {
				await removeWorktree(thread.worktree.repo, thread.worktree.path);
			} catch (error) {
				sup.unretire(thread.id);
				if (sup.thread(thread.id).state !== "stopped") sup.updateThread(thread.id, { state: "stopped" });
				throw invalidState(
					`could not remove the worktree (${errorMessage(error)}); the thread is stopped but not archived. Commit or discard its changes, or archive without removeWorktree.`,
				);
			}
		}
		const now = new Date().toISOString();
		const archived = sup.updateThread(thread.id, {
			state: "archived",
			archivedAt: now,
			queuedSince: undefined,
			needs: undefined,
		});
		ctx.publish({ type: "thread.archived", agentId: thread.agentId, threadId: thread.id, thread: archived });
		sup.forget(thread.id);
		if (!dropWorktree) dropBuildOutput(archived);
		return archived;
	}

	/**
	 * Delete the rebuildable build output (Cargo `target/` dirs) of an archived thread's own
	 * worktree, in the background (docs/DESIGN.md "Thread worktrees"). Logs what was freed and
	 * failures; skipped silently when a guard in `pruneRefusal` says the worktree is not its alone.
	 */
	function dropBuildOutput(thread: Thread): void {
		if (!thread.worktree || thread.worktreePending) return;
		const root = ctx.paths.worktreesDir;
		if (pruneRefusal(thread, store.listThreads({ includeArchived: true }), root) !== undefined) return;
		void pruneBuildOutput(thread.worktree.path, root).then(
			(r) => {
				for (const e of r.errors) ctx.log.warn(`${thread.id}: build output: ${e}`);
				if (r.dirs.length > 0)
					ctx.log.info(
						`${thread.id}: deleted build output ${r.dirs.join(", ")}${r.bytes !== undefined ? ` (${formatBytes(r.bytes)} freed)` : ""}`,
					);
			},
			(error) => ctx.log.warn(`${thread.id}: build output not deleted: ${errorMessage(error)}`),
		);
	}

	// ------------------------------------------------------------ thread worktrees

	/** States in which a thread whose branch is merged and whose worktree is clean counts as finished. */
	const RESTING: readonly ThreadState[] = ["idle", "stopped"];

	const describeWorktree = async (thread: Thread): Promise<ThreadWorktree> => {
		const wt = thread.worktree!;
		const exists = existsSync(wt.path);
		const hasBranch = await branchExists(wt.repo, wt.branch).catch(() => false);
		const info: ThreadWorktree = {
			threadId: thread.id,
			agentId: thread.agentId,
			threadName: thread.name,
			threadState: thread.state,
			path: wt.path,
			branch: wt.branch,
			baseBranch: wt.baseBranch,
			repo: wt.repo,
			exists,
			branchExists: hasBranch,
			removable: false,
		};
		if (thread.worktreePending) {
			info.note =
				thread.state === "idle" ? "being made: the thread is starting" : "never made; a message to the thread makes it";
			return info;
		}
		const changes = await worktreeChanges(wt.path);
		const dirty = changes === undefined ? undefined : changes.length > 0;
		if (dirty !== undefined) info.dirty = dirty;
		const merged = hasBranch ? await branchMerged(wt.repo, wt.branch, wt.baseBranch) : undefined;
		if (merged !== undefined) info.merged = merged;
		const branchNote = !hasBranch
			? "branch already gone"
			: merged
				? `branch ${wt.branch} is merged into ${wt.baseBranch} and will be deleted`
				: `branch ${wt.branch} is not merged into ${wt.baseBranch} and is kept`;
		if (!exists) {
			info.note = hasBranch && merged ? `worktree removed; ${branchNote}` : "worktree removed";
			info.removable = hasBranch && merged === true;
		} else if (dirty !== false) {
			// Name them: often they are a tool's cache (an editor or linter extension), which the user
			// can delete by hand; Helm never does (they could be work).
			const shown = (changes ?? []).slice(0, 5).map((l) => l.trim());
			const more = (changes?.length ?? 0) > shown.length ? ` and ${(changes?.length ?? 0) - shown.length} more` : "";
			info.note = dirty
				? `has uncommitted or untracked files (${shown.join(", ")}${more}); commit, move or delete them, then remove it`
				: "git status failed";
		} else if (thread.state === "archived") {
			info.removable = true;
			info.note = branchNote;
		} else if (thread.heldBy || thread.queuedSince || !RESTING.includes(thread.state)) {
			info.note = `thread is ${thread.heldBy ? "held by helm open" : thread.queuedSince ? "waiting to run" : thread.state}; archive it when its work is done`;
		} else if (thread.background?.length) {
			info.note = `thread waits on ${thread.background.map((b) => b.waitingOn).join("; ")}; archive it when its work is done`;
		} else if (merged) {
			info.removable = true;
			info.note = `thread is ${thread.state} and its work is merged: it will be archived; ${branchNote}`;
		} else {
			info.note = `thread is ${thread.state} and ${wt.branch} is not merged; archive the thread first if it is done`;
		}
		return info;
	};

	reg.register("worktree.list", async (params) => {
		const filter: Parameters<typeof store.listThreads>[0] = { includeArchived: true, role: "thread" };
		if (params.agentId) filter.agentId = params.agentId;
		const out: ThreadWorktree[] = [];
		for (const thread of store.listThreads(filter)) {
			if (!thread.worktree) continue;
			const info = await describeWorktree(thread);
			if (!info.exists && !info.removable && params.includeRemoved !== true) continue;
			out.push(info);
		}
		return { worktrees: out };
	});

	reg.register("worktree.remove", async (params, h) => {
		const thread = scopedThread(h, params.threadId, "write");
		if (!thread.worktree) throw invalidParams(`thread ${thread.id} has no git worktree`);
		const info = await describeWorktree(thread);
		if (!info.removable)
			throw invalidState(`not removing the worktree of ${thread.id}: ${info.note ?? "not finished"}`);
		let archived = false;
		if (thread.state !== "archived") {
			await sup.retire(thread.id, "helm");
			await background.forget(thread.id);
			const now = new Date().toISOString();
			const done = sup.updateThread(thread.id, {
				state: "archived",
				archivedAt: now,
				queuedSince: undefined,
				needs: undefined,
			});
			ctx.publish({ type: "thread.archived", agentId: thread.agentId, threadId: thread.id, thread: done });
			sup.forget(thread.id);
			archived = true;
		}
		let removed = false;
		if (info.exists) {
			try {
				await removeWorktree(info.repo, info.path); // never --force
				removed = true;
			} catch (error) {
				throw invalidState(`git kept the worktree ${info.path}: ${errorMessage(error)}`);
			}
		}
		let branchDeleted = false;
		if (params.deleteMergedBranch !== false && info.branchExists && info.merged === true) {
			try {
				await deleteBranch(info.repo, info.branch);
				branchDeleted = true;
			} catch (error) {
				ctx.log.warn(`kept branch ${info.branch}: ${errorMessage(error)}`);
			}
		}
		ctx.log.info(
			`${thread.id}: worktree ${removed ? "removed" : "was gone"}${branchDeleted ? `, branch ${info.branch} deleted` : ""}`,
		);
		return { worktree: await describeWorktree(sup.thread(thread.id)), removed, branchDeleted, archived };
	});

	reg.register("thread.release", async (params, h) => {
		const thread = scopedThread(h, params.threadId, "write");
		const heldBy = requireString(params.heldBy, "heldBy");
		if (thread.state === "archived") throw invalidState(`thread ${thread.id} is archived`);
		if (thread.worktreePending)
			throw invalidState(`the worktree of ${thread.id} is not made yet; open it once it has started`);
		if (thread.heldBy)
			throw new HelmError(ErrorCode.Conflict, `thread ${thread.id} is already held by ${thread.heldBy}`);
		const released = await sup.release(thread.id, heldBy, params.waitForTurn === true);
		// The hold lives as long as the holder's connection: if it closes without `thread.reclaim`
		// (`helm open` killed), helmd takes the thread back once the session file is free.
		h.onClose(() => sup.holderGone(thread.id, heldBy));
		const result: { thread: Thread; sessionFile: string; token?: string; env?: Record<string, string> } = {
			thread: released,
			sessionFile: released.sessionFile,
		};
		if (params.withToken === true && h.conn.role === "cli") result.token = ctx.tokens.issue(thread.id);
		if (h.conn.role === "cli") {
			const agent = store.getAgent(thread.agentId);
			const piDir = piChildEnv(ctx.paths, {
				profileId: agent?.profile,
				helm: ctx.config().pi.mcp,
				agent: agent?.pi?.mcp,
			});
			if (Object.keys(piDir.env).length > 0) result.env = piDir.env;
			// The interactive Pi uses the directory while the holder is connected.
			h.onClose(leasePiDir(piDir.dir));
		}
		return result;
	});

	reg.register("thread.reclaim", async (params, h) => {
		const thread = scopedThread(h, params.threadId, "write");
		if (!thread.heldBy) return { thread, delivered: 0 };
		return sup.reclaim(thread.id);
	});

	// ---------------------------------------------------------- thread

	reg.register("thread.report", (params, h) => {
		const thread = scopedThread(h, params.threadId, "write");
		const title = requireString(params.title, "title");
		if (typeof params.body !== "string") throw invalidParams("body must be a string");
		const path = store.writeReport(thread.agentId, thread.id, title, params.body);
		sup.noteReportFile(thread.id, path);
		indexReport(ctx, thread, title, path);
		ctx.publish({ type: "thread.report", agentId: thread.agentId, threadId: thread.id, title, path });
		return { path };
	});

	reg.register("thread.progress", (params, h) => {
		const thread = scopedThread(h, params.threadId, "write");
		const text = requireString(params.text, "text").replace(/\s+/g, " ").trim().slice(0, PROGRESS_MAX_CHARS);
		const progress: ThreadProgress = { text, at: new Date().toISOString() };
		if (params.image !== undefined) {
			const image = requireString(params.image, "image");
			if (!isAbsolute(image)) throw invalidParams("image must be an absolute path");
			if (!existsSync(image)) throw invalidParams(`no file at ${image}`);
			progress.image = image;
		}
		store.updateThread(thread.id, { progress });
		// For the user only: no agent is woken (nothing delivers this event to an agent).
		ctx.publish({ type: "thread.progress", agentId: thread.agentId, threadId: thread.id, progress });
		return { progress };
	});

	reg.register("thread.ask", async (params, h) => {
		const thread = scopedThread(h, params.threadId, "write");
		const question = requireString(params.question, "question");
		if (thread.state === "archived") throw invalidState(`thread ${thread.id} is archived`);
		return { thread: await sup.ask(thread.id, question) };
	});

	// ---------------------------------------------------------- digests

	reg.register("digest.set", (params, h) => {
		const agent = writableAgent(h, params.agentId);
		const input = validateDigestInput(params.digest);
		const source = askedFrom(ctx, h.conn.threadId);
		return { digest: digests.set(agent.id, input, true, { via: "digest" }, source) };
	});

	reg.register("digest.get", (params, h) => {
		if (h.conn.role === "thread") return digests.get(readableAgent(h, params.agentId).id);
		if (params.agentId === undefined) return digests.get(undefined);
		return digests.get(readableAgent(h, params.agentId).id);
	});

	reg.register("digest.needsYou", (params, h) => {
		const agent = writableAgent(h, params.agentId);
		const change: { add?: typeof params.add; resolve?: string; drop?: boolean } = {};
		if (params.add !== undefined) change.add = params.add;
		if (params.resolve !== undefined) change.resolve = params.resolve;
		if (params.drop !== undefined) change.drop = params.drop;
		return digests.needsYou(agent.id, change, change.add ? askedFrom(ctx, h.conn.threadId) : undefined);
	});

	reg.register("digest.done", (params, h) => {
		const agent = writableAgent(h, params.agentId);
		const change: { add: unknown; headline?: unknown } = { add: params.add };
		if (params.headline !== undefined) change.headline = params.headline;
		return digests.done(agent.id, change);
	});

	reg.register("digest.deployment", (params, h) => {
		const agent = writableAgent(h, params.agentId);
		return digests.deployment(agent.id, { set: params.set, remove: params.remove });
	});

	reg.register("digest.pullRequest", (params, h) => {
		// A thread registers on its own agent, as the PR's thread unless it names another.
		const agent = h.conn.role === "thread" ? readableAgent(h, params.agentId) : writableAgent(h, params.agentId);
		const options: { threadId?: string } = {};
		if (h.conn.role === "thread" && h.conn.threadId) options.threadId = h.conn.threadId;
		return digests.pullRequest(agent.id, { set: params.set, remove: params.remove, dismiss: params.dismiss }, options);
	});

	reg.register("needsYou.answer", async (params, h) => {
		const itemId = requireString(params.itemId, "itemId");
		let agent: Agent;
		if (params.agentId !== undefined) agent = writableAgent(h, params.agentId);
		else {
			const owners = store
				.listAgents()
				.filter((c) => store.getDigest(c.id).needsYou.some((item) => item.id === itemId));
			if (owners.length === 0) throw notFound(`needs-you item ${itemId}`);
			if (owners.length > 1) throw invalidParams(`needs-you item ${itemId} is open for several agents; pass agentId`);
			agent = owners[0]!;
		}
		const item = store.getDigest(agent.id).needsYou.find((i) => i.id === itemId);
		if (!item) throw notFound(`needs-you item ${itemId} of agent ${agent.id}`);
		if (item.command)
			throw invalidParams(
				`item ${itemId} is a proposed command, not a question: run, copy or decline it on its card in the Helm app`,
			);
		const answer = checkNeedsYouAnswer(item, params.option, params.text);
		const images = storeImages(ctx.paths.attachments, params.images, ctx.config().attachments);
		const messageId = params.messageId || `a-${randomUUID()}`;
		const options: Parameters<typeof sendToAgent>[2] = {
			fromUser: true,
			messageId,
			shownText: `Answer to ⚑ ${item.id} "${item.text}": ${answerSummary(answer)}`,
		};
		if (params.mode !== undefined) options.mode = checkMode(params.mode);
		if (images.length > 0) options.images = images;
		const send = await sendToAgent(agent, needsYouAnswerMessage(item, answer), options);
		const recorded: NeedsYouAnswer = { ...answer, answeredAt: new Date().toISOString(), messageId: send.messageId };
		if (h.conn.clientName) recorded.by = h.conn.clientName;
		const marked = digests.markAnswered(agent.id, item.id, recorded);
		// Resolved meanwhile (the agent was quick, or a retry): report the item as it was, answered.
		const result: NeedsYouAnswerResult = marked
			? { agentId: agent.id, item: marked.item, digest: marked.digest, send }
			: { agentId: agent.id, item: { ...item, answer: recorded }, digest: store.getDigest(agent.id), send };
		return result;
	});

	// Park: set an open item aside (`parkedAt`), no message to the agent; unpark puts it back.
	for (const method of ["needsYou.park", "needsYou.unpark"] as const) {
		reg.register(method, (params, h) => {
			const itemId = requireString(params.itemId, "itemId");
			let agent: Agent;
			if (params.agentId !== undefined) agent = writableAgent(h, params.agentId);
			else {
				const owners = store
					.listAgents()
					.filter((c) => store.getDigest(c.id).needsYou.some((item) => item.id === itemId));
				if (owners.length === 0) throw notFound(`needs-you item ${itemId}`);
				if (owners.length > 1) throw invalidParams(`needs-you item ${itemId} is open for several agents; pass agentId`);
				agent = owners[0]!;
			}
			const result = digests.park(agent.id, itemId, method === "needsYou.park");
			if (!result) throw notFound(`needs-you item ${itemId} of agent ${agent.id}`);
			return { agentId: agent.id, item: result.item, digest: result.digest };
		});
	}

	reg.register("needsYou.history", (params, h) => {
		if (h.conn.role === "agent") return { records: digests.history(writableAgent(h, params.agentId).id) };
		if (params.agentId === undefined) return { records: digests.history(undefined) };
		return { records: digests.history(agentOrThrow(params.agentId).id) };
	});

	// ---------------------------------------------------------- schedules

	reg.register("schedule.set", (params, h) => {
		const agent = writableAgent(h, params.agentId);
		const input: Parameters<Scheduler["set"]>[1] = { task: params.task, spec: params.spec };
		if (params.scheduleId !== undefined) input.scheduleId = params.scheduleId;
		if (params.enabled !== undefined) input.enabled = params.enabled;
		return { schedule: scheduler.set(agent.id, input) };
	});

	reg.register("schedule.list", (params, h) => {
		if (h.conn.role === "agent") return { schedules: scheduler.list(writableAgent(h, params.agentId).id) };
		if (params.agentId) agentOrThrow(params.agentId);
		return { schedules: scheduler.list(params.agentId) };
	});

	reg.register("schedule.cancel", (params, h) => {
		const scheduleId = requireString(params.scheduleId, "scheduleId");
		const owner = scheduler.agentOf(scheduleId);
		if (owner && h.conn.role === "agent" && owner !== h.conn.agentId) {
			throw forbidden("an agent may only cancel its own schedules");
		}
		return { cancelled: scheduler.cancel(scheduleId, () => true) };
	});

	// ---------------------------------------------------------- routing

	reg.register("routing.correct", async (params) => {
		const to = agentOrThrow(requireString(params.toAgentId, "toAgentId"));
		const decisions = ctx.routing.recent(5000, "decision") as RoutingDecisionRecord[];
		const isAgentTarget = (r: RoutingDecisionRecord): boolean =>
			r.target !== undefined && r.target !== ROUTE_HELM && r.target !== ROUTE_UNCLEAR;
		const part = params.part;
		if (part !== undefined && (!Number.isInteger(part) || part < 1))
			throw invalidParams("part must be a positive integer");
		let decision: RoutingDecisionRecord | undefined;
		if (params.messageId) {
			const all = decisions.filter((r) => r.messageId === params.messageId);
			if (part !== undefined) {
				decision = all.findLast((r) => r.part === part);
				if (!decision) throw notFound(`part ${part} of message ${params.messageId}`);
			} else {
				decision = [...all].reverse().find(isAgentTarget) ?? all.at(-1);
				if (!decision) throw notFound(`routed message ${params.messageId}`);
			}
		} else {
			if (part !== undefined) throw invalidParams("part needs messageId");
			decision = [...decisions].reverse().find(isAgentTarget);
			if (!decision) throw notFound("a routed message to correct");
		}
		// Where the message (or this part of it) is now: the newest correction of it, else the decision.
		const routedId = decision.messageId;
		const allCorrections = (ctx.routing.recent(5000, "correction") as RoutingCorrectionRecord[]).filter(
			(c) => c.messageId === routedId,
		);
		const corrections = part !== undefined ? allCorrections.filter((c) => c.part === part) : allCorrections;
		const fromAgentId = corrections.at(-1)?.toAgentId ?? (isAgentTarget(decision) ? decision.target : undefined);
		const mode = decision.mode ?? "queue";
		// A part of a split message goes framed again, naming the agents of the other parts now.
		let text = decision.text;
		let holdsOtherPart = false;
		if (part !== undefined && decision.parts !== undefined) {
			const others: string[] = [];
			for (let i = 1; i <= decision.parts; i++) {
				if (i === part) continue;
				const moved = allCorrections.findLast((c) => c.part === i)?.toAgentId;
				const target = moved ?? decisions.findLast((r) => r.messageId === routedId && r.part === i)?.target;
				if (!target) continue;
				if (target === to.id) holdsOtherPart = true;
				else others.push(store.getAgent(target)?.name ?? target);
			}
			text = frameSplitPart({ part: decision.text, message: decision.message ?? decision.text, others });
		}
		// Resend first: a resend that fails records no correction.
		let send: AgentSendResult | undefined;
		if (params.resend !== false) {
			// Moving it back to an agent it was moved away from (A → B → A): that agent was told to
			// drop it, so it is a new delivery, not a duplicate of the first one. The same holds for a
			// part moved to an agent that got another part of the message (same message id).
			const lastForTarget = corrections.findLast((c) => c.fromAgentId === to.id || c.toAgentId === to.id);
			if ((lastForTarget?.fromAgentId === to.id && lastForTarget.toAgentId !== to.id) || holdsOtherPart)
				seen.forget(to.id, decision.messageId);
			const images = (decision.images ?? []).flatMap((ref) => {
				const stored = loadRef(ctx.paths.attachments, ref);
				return stored ? [ref.name ? { ...stored, name: ref.name } : stored] : [];
			});
			send = await sendToAgent(to, text, {
				mode,
				fromUser: true,
				messageId: decision.messageId,
				...(images.length > 0 ? { images } : {}),
			});
		}
		const record: RoutingCorrectionRecord = {
			kind: "correction",
			time: new Date().toISOString(),
			messageId: decision.messageId,
			text: decision.text,
			toAgentId: to.id,
		};
		if (part !== undefined) record.part = part;
		if (fromAgentId) record.fromAgentId = fromAgentId;
		ctx.routing.append(record);
		const result: RoutingCorrectResult = { record };
		if (send) {
			result.send = send;
			result.mode = mode;
		}
		// The agent it was taken from may already be working on it: tell it to drop that.
		const from = fromAgentId && fromAgentId !== to.id ? store.getAgent(fromAgentId) : undefined;
		if (from && from.state !== "archived") {
			try {
				const note = part !== undefined ? movedPartNote(decision.text, to) : movedMessageNote(decision.text, to);
				await sendToAgent(from, note, { mode: "steer", fromUser: false });
				result.fromNotified = true;
			} catch (error) {
				result.fromNotified = false;
				ctx.log.warn(`routing.correct: could not tell ${from.id} about the moved message: ${errorMessage(error)}`);
			}
		}
		return result;
	});

	// Messages another machine forwarded for an agent this machine runs (mail/): delivered as the
	// sender's helmd would have, under the same message id (so a repeat is a duplicate).
	setMailDeliverer(ctx, async (m) => {
		const agent = agentOrThrow(m.agentId);
		if (!sup.runsHere(agent.id)) {
			// Never forward it on from here: the next holder takes it from the inbox.
			throw new HelmError(ErrorCode.Unavailable, `agent ${agent.id} does not run on this machine now`);
		}
		const images = m.images?.length ? storeImages(ctx.paths.attachments, m.images, ctx.config().attachments) : [];
		try {
			await sendToAgent(agent, m.text, {
				mode: m.mode,
				fromUser: m.fromUser,
				messageId: m.messageId,
				...(m.shownText !== undefined ? { shownText: m.shownText } : {}),
				...(m.hold ? { hold: true } : {}),
				...(images.length > 0 ? { images } : {}),
			});
		} catch (error) {
			// PiError: helmd kept it for the agent's next run, so it was delivered.
			if (!(error instanceof HelmError && error.code === ErrorCode.PiError)) throw error;
		}
	});

	return {
		writableThread: (h, threadId) => scopedThread(h, threadId, "write"),
		notifyThread: async (thread, text, notifyOptions) => {
			if (thread.role === "agent") {
				await sendToAgent(agentOrThrow(thread.agentId), text, {
					fromUser: false,
					...(notifyOptions?.hold ? { hold: true } : {}),
				});
				return;
			}
			await sup.deliver(thread.id, { text, source: "system" });
		},
		sendAsUser: async (thread, text, messageId, images) => {
			const attached = images?.length ? { images } : {};
			if (thread.role === "agent") {
				const sent = await sendToAgent(agentOrThrow(thread.agentId), text, {
					fromUser: true,
					messageId,
					...attached,
				});
				return sent.delivery;
			}
			return sup.deliver(thread.id, { text, source: "user", messageId, ...attached });
		},
	};
}

/** Longest answer text `needsYou.answer` accepts. */
export const NEEDS_YOU_ANSWER_MAX_CHARS = 8000;

/**
 * Check an answer against the item: `option` must name one of its options (case-insensitive; the
 * item's own label is returned), `text` is refused when the item has `allowText: false`, and one
 * of the two is required.
 */
export function checkNeedsYouAnswer(
	item: Pick<DigestItem, "id" | "options" | "allowText">,
	option: unknown,
	text: unknown,
): { option?: string; text?: string } {
	const out: { option?: string; text?: string } = {};
	if (option !== undefined && option !== null && option !== "") {
		if (typeof option !== "string") throw invalidParams("option must be a string");
		const options = item.options ?? [];
		if (options.length === 0) throw invalidParams(`needs-you item ${item.id} has no options; answer with text`);
		const key = option.replace(/\s+/g, " ").trim().toLowerCase();
		const match = options.find((o) => o.label.toLowerCase() === key);
		if (!match)
			throw invalidParams(`option "${option}" is not one of: ${options.map((o) => `"${o.label}"`).join(", ")}`);
		out.option = match.label;
	}
	if (text !== undefined && text !== null) {
		if (typeof text !== "string") throw invalidParams("text must be a string");
		const trimmed = text.trim();
		if (trimmed) {
			if (item.allowText === false)
				throw invalidParams(`needs-you item ${item.id} takes one of its options, not free text`);
			if (trimmed.length > NEEDS_YOU_ANSWER_MAX_CHARS)
				throw invalidParams(`text is longer than ${NEEDS_YOU_ANSWER_MAX_CHARS} characters`);
			out.text = trimmed;
		}
	}
	if (!out.option && !out.text) {
		throw invalidParams(
			item.allowText === false || (item.options?.length ?? 0) > 0 ? "pass option (or text)" : "text is required",
		);
	}
	return out;
}

function checkMode(mode: unknown): "queue" | "steer" | "interrupt" {
	if (mode !== "queue" && mode !== "steer" && mode !== "interrupt") {
		throw invalidParams('mode must be "queue", "steer", or "interrupt"');
	}
	return mode;
}
