/**
 * The protocol handlers the supervisor implements: captain.*, thread.*, crew.*, digest.*,
 * schedule.*, and routing.correct. Ownership is checked here: a captain connection may read
 * every captain (captain.list/get, digest.get) but change only its own captain and crew; a crew
 * connection only its own thread.
 */

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, renameSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { crewModelPolicy, mustParseModelRef } from "../../protocol/config.ts";
import { ErrorCode, forbidden, HelmError, invalidParams, invalidState, notFound } from "../../protocol/errors.ts";
import type {
	CaptainCreateResult,
	CaptainInfo,
	CaptainSendResult,
	RoutingCorrectResult,
} from "../../protocol/methods.ts";
import {
	type Captain,
	CREW_KINDS,
	type CrewKind,
	type CrewModelPolicy,
	type ModelRef,
	type RoutingCorrectionRecord,
	type RoutingDecisionRecord,
	ROUTE_HELM,
	ROUTE_UNCLEAR,
	THINKING_LEVELS,
	type ThinkingLevel,
	type Thread,
} from "../../protocol/model.ts";
import { readTranscript } from "../../pi-child/transcript.ts";
import { worktreePath } from "../../store/paths.ts";
import { captainThreadId, emptyUsage, slugify } from "../../store/store.ts";
import type { DaemonContext } from "../context.ts";
import type { HandlerContext } from "../registry.ts";
import type { Digests } from "./digests.ts";
import { validateDigestInput } from "./digests.ts";
import { firstCaptainMessage, movedMessageNote } from "./messages.ts";
import { Mutex } from "./mutex.ts";
import type { Scheduler } from "./scheduler.ts";
import { SeenMessages } from "./seen-messages.ts";
import type { Actor, Supervisor } from "./supervisor.ts";
import { errorMessage } from "./util.ts";
import { branchExists, createWorktree, GitError, removeWorktree, repoInfo } from "./worktrees.ts";

export interface SupervisorParts {
	supervisor: Supervisor;
	digests: Digests;
	scheduler: Scheduler;
}

const THINKING_BY_KIND: Record<CrewKind, ThinkingLevel> = { coding: "medium", simple: "low", trivial: "off" };
const DEFAULT_CAPTAIN_THINKING: ThinkingLevel = "medium";
const ALIAS_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/i;

// ------------------------------------------------------------ validation helpers

function requireString(value: unknown, name: string): string {
	if (typeof value !== "string" || value.trim().length === 0) throw invalidParams(`${name} is required`);
	return value.trim();
}

function checkModel(value: unknown, name: string): ModelRef {
	if (typeof value === "string") {
		try {
			return mustParseModelRef(value);
		} catch {
			throw invalidParams(`${name} must be "provider/id"`);
		}
	}
	const m = value as Partial<ModelRef> | undefined;
	if (!m || typeof m.provider !== "string" || !m.provider || typeof m.id !== "string" || !m.id) {
		throw invalidParams(`${name} must be { provider, id }`);
	}
	return { provider: m.provider, id: m.id };
}

function checkThinking(value: unknown, name: string): ThinkingLevel {
	if (typeof value !== "string" || !THINKING_LEVELS.includes(value as ThinkingLevel)) {
		throw invalidParams(`${name} must be one of ${THINKING_LEVELS.join(", ")}`);
	}
	return value as ThinkingLevel;
}

function checkDir(value: unknown, name: string): string {
	if (typeof value !== "string" || !isAbsolute(value)) throw invalidParams(`${name} must be an absolute path`);
	const dir = resolve(value);
	let ok = false;
	try {
		ok = statSync(dir).isDirectory();
	} catch {
		ok = false;
	}
	if (!ok) throw invalidParams(`${name} ${dir} is not a directory`);
	return dir;
}

function mergeCrewModels(base: CrewModelPolicy, patch: unknown): CrewModelPolicy {
	if (patch === undefined) return base;
	if (!patch || typeof patch !== "object") throw invalidParams("crewModels must be an object");
	const out = { ...base };
	for (const kind of CREW_KINDS) {
		const value = (patch as Record<string, unknown>)[kind];
		if (value !== undefined) out[kind] = checkModel(value, `crewModels.${kind}`);
	}
	return out;
}

// ------------------------------------------------------------ the handlers

export function registerSupervisorHandlers(ctx: DaemonContext, parts: SupervisorParts): void {
	const { supervisor: sup, digests, scheduler } = parts;
	const store = ctx.store;
	const reg = ctx.handlers;
	/** Serializes thread creation per captain (id allocation, crew limit, worktree). */
	const creating = new Map<string, Mutex>();
	/** User message ids already delivered, per captain (captain.send is idempotent on messageId). */
	const seen = new SeenMessages();
	seen.seedFromLog(ctx.events);

	// ---------------------------------------------------------- scoping

	const captainOrThrow = (captainId: string): Captain => {
		const captain = store.getCaptain(captainId);
		if (!captain) throw notFound(`captain ${captainId}`);
		return captain;
	};

	/** The captain a call may change. Captains: only their own. Crew: never. */
	const writableCaptain = (h: HandlerContext, captainId: string | undefined): Captain => {
		const { role } = h.conn;
		if (role === "captain") {
			if (captainId !== undefined && captainId !== h.conn.captainId) {
				throw forbidden("a captain may only change its own captain and crew");
			}
			return captainOrThrow(h.conn.captainId as string);
		}
		if (role === "crew") throw forbidden("crew threads may not change captains");
		if (!captainId) throw invalidParams("captainId is required");
		return captainOrThrow(captainId);
	};

	/** The captain a call may read. Captains read any; crew only their own. */
	const readableCaptain = (h: HandlerContext, captainId: string | undefined): Captain => {
		const { role } = h.conn;
		if (role === "crew") {
			if (captainId !== undefined && captainId !== h.conn.captainId)
				throw forbidden("crew may only read its own captain");
			return captainOrThrow(h.conn.captainId as string);
		}
		if (role === "captain") return captainOrThrow(captainId ?? (h.conn.captainId as string));
		if (!captainId) throw invalidParams("captainId is required");
		return captainOrThrow(captainId);
	};

	/**
	 * A thread the caller may see (`read`) or act on (`write`). Captains: threads of their own
	 * captain, and for writes only crew threads. Crew: only their own thread.
	 */
	const scopedThread = (h: HandlerContext, threadId: string | undefined, mode: "read" | "write"): Thread => {
		const { role } = h.conn;
		const id = threadId ?? (role === "captain" || role === "crew" ? h.conn.threadId : undefined);
		if (!id) throw invalidParams("threadId is required");
		const thread = store.getThread(id);
		if (!thread) throw notFound(`thread ${id}`);
		if (role === "crew" && thread.id !== h.conn.threadId) throw forbidden("crew may only act on its own thread");
		if (role === "captain") {
			if (thread.captainId !== h.conn.captainId) throw forbidden("a captain may only act on its own crew");
			if (mode === "write" && thread.role !== "crew") throw forbidden("a captain may only act on its crew threads");
		}
		return thread;
	};

	const actorOf = (h: HandlerContext): Actor => (h.conn.role === "captain" ? "captain" : "user");

	const captainInfo = (captain: Captain): CaptainInfo => {
		const crew = store.listThreads({ captainId: captain.id, role: "crew" });
		const thread = store.getThread(captain.threadId);
		if (!thread) throw notFound(`thread ${captain.threadId}`);
		return {
			captain,
			thread,
			digest: store.getDigest(captain.id),
			crew: {
				total: crew.length,
				running: crew.filter((t) => t.state === "running").length,
				needsInput: crew.filter((t) => t.state === "needs_input").length,
			},
		};
	};

	const aliasTaken = (alias: string, exceptId?: string): boolean => {
		const lower = alias.toLowerCase();
		return store
			.listCaptains({ includeArchived: true })
			.some((c) => c.id !== exceptId && (c.id === lower || c.alias?.toLowerCase() === lower));
	};

	const publishCaptain = (captain: Captain, change: "created" | "updated" | "archived" | "unarchived" | "deleted") =>
		ctx.publish({ type: "captain.changed", captainId: captain.id, change, captain });

	// ---------------------------------------------------------- captains

	reg.register("captain.create", async (params) => {
		const name = requireString(params.name, "name");
		const purpose = requireString(params.purpose, "purpose");
		const config = ctx.config();
		let id: string;
		if (params.id !== undefined) {
			id = slugify(requireString(params.id, "id"), 24);
			if (store.getCaptain(id) || existsSync(store.captainPaths(id).dir))
				throw new HelmError(ErrorCode.Conflict, `captain ${id} exists`);
		} else id = store.allocateCaptainId(name);
		if (aliasTaken(id)) throw new HelmError(ErrorCode.Conflict, `"${id}" is already another captain's alias`);
		let alias: string | undefined;
		if (params.alias !== undefined && params.alias !== null && params.alias !== "") {
			alias = requireString(params.alias, "alias");
			if (!ALIAS_PATTERN.test(alias)) throw invalidParams("alias may hold letters, digits, - and _ (at most 32)");
			if (aliasTaken(alias, id)) throw new HelmError(ErrorCode.Conflict, `alias ${alias} is taken`);
		}
		const now = new Date().toISOString();
		const captain: Captain = {
			id,
			name,
			purpose,
			model: params.model !== undefined ? checkModel(params.model, "model") : mustParseModelRef(config.models.captain),
			crewModels: mergeCrewModels(crewModelPolicy(config), params.crewModels),
			threadId: captainThreadId(id),
			state: "active",
			createdAt: now,
			updatedAt: now,
		};
		if (alias) captain.alias = alias;
		if (params.projectDir !== undefined && params.projectDir !== null)
			captain.projectDir = checkDir(params.projectDir, "projectDir");
		if (params.thinking !== undefined) captain.thinking = checkThinking(params.thinking, "thinking");
		if (params.limits !== undefined) {
			const maxCrew = params.limits?.maxCrew;
			if (maxCrew !== undefined && (typeof maxCrew !== "number" || maxCrew < 0))
				throw invalidParams("limits.maxCrew must be a number >= 0");
			captain.limits = { ...params.limits };
		}
		store.createCaptain(captain);
		const drivePath = store.captainPaths(id).drive;
		const thread = store.saveThread({
			id: captain.threadId,
			captainId: id,
			role: "captain",
			name: captain.name,
			cwd: drivePath,
			model: captain.model,
			thinking: captain.thinking ?? DEFAULT_CAPTAIN_THINKING,
			sessionFile: store.sessionFileFor(id, captain.threadId),
			state: "idle",
			usage: emptyUsage(),
			createdAt: now,
			updatedAt: now,
		});
		publishCaptain(captain, "created");
		ctx.publish({ type: "thread.created", captainId: id, threadId: thread.id, thread });

		// The first message: helm's setup note, and the user's first message when there is one
		// (delivered as the user's, so the captain's answer shows in the bridge).
		const userText = typeof params.firstMessage === "string" ? params.firstMessage.trim() : "";
		const result: CaptainCreateResult = { captain, thread };
		try {
			if (userText) {
				const sent = await sendToCaptain(captain, firstCaptainMessage(captain, drivePath, userText), {
					fromUser: true,
					messageId: params.messageId || randomUUID(),
					shownText: userText,
				});
				result.messageId = sent.messageId;
				result.delivery = sent.delivery;
			} else {
				const sent = await sendToCaptain(captain, firstCaptainMessage(captain, drivePath), { fromUser: false });
				result.delivery = sent.delivery;
			}
		} catch (error) {
			ctx.log.warn(`captain ${id}: first message not delivered: ${errorMessage(error)}`);
		}
		result.thread = sup.thread(thread.id);
		return result;
	});

	reg.register("captain.list", (params) => ({
		captains: store.listCaptains({ includeArchived: params.includeArchived === true }).map(captainInfo),
	}));

	reg.register("captain.get", (params, h) => {
		const captain = readableCaptain(h, params.captainId);
		return {
			...captainInfo(captain),
			crewThreads: store.listThreads({ captainId: captain.id, role: "crew" }),
			drivePath: store.captainPaths(captain.id).drive,
		};
	});

	reg.register("captain.update", (params, h) => {
		const captain = writableCaptain(h, params.captainId);
		const patch = params.patch;
		if (!patch || typeof patch !== "object") throw invalidParams("patch is required");
		const next: Captain = { ...captain, updatedAt: new Date().toISOString() };
		if (patch.name !== undefined) next.name = requireString(patch.name, "name");
		if (patch.purpose !== undefined) next.purpose = requireString(patch.purpose, "purpose");
		if (patch.alias === null || patch.alias === "") delete next.alias;
		else if (patch.alias !== undefined) {
			const alias = requireString(patch.alias, "alias");
			if (!ALIAS_PATTERN.test(alias)) throw invalidParams("alias may hold letters, digits, - and _ (at most 32)");
			if (aliasTaken(alias, captain.id)) throw new HelmError(ErrorCode.Conflict, `alias ${alias} is taken`);
			next.alias = alias;
		}
		if (patch.projectDir === null) delete next.projectDir;
		else if (patch.projectDir !== undefined) next.projectDir = checkDir(patch.projectDir, "projectDir");
		if (patch.model !== undefined) next.model = checkModel(patch.model, "model");
		if (patch.thinking !== undefined) next.thinking = checkThinking(patch.thinking, "thinking");
		if (patch.crewModels !== undefined) next.crewModels = mergeCrewModels(captain.crewModels, patch.crewModels);
		if (patch.limits === null) delete next.limits;
		else if (patch.limits !== undefined) next.limits = { ...patch.limits };
		store.saveCaptain(next);

		const own = store.getThread(captain.threadId);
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
		publishCaptain(next, "updated");
		return { captain: next };
	});

	reg.register("captain.archive", async (params, h) => {
		const captain = writableCaptain(h, params.captainId);
		if (captain.state === "archived") return { captain };
		const now = new Date().toISOString();
		const archived = store.saveCaptain({ ...captain, state: "archived", archivedAt: now, updatedAt: now });
		for (const thread of store.listThreads({ captainId: captain.id })) await sup.park(thread.id, "helm");
		publishCaptain(archived, "archived");
		return { captain: archived };
	});

	reg.register("captain.unarchive", (params, h) => {
		const captain = writableCaptain(h, params.captainId);
		if (captain.state === "active") return { captain };
		const next: Captain = { ...captain, state: "active", updatedAt: new Date().toISOString() };
		delete next.archivedAt;
		store.saveCaptain(next);
		publishCaptain(next, "unarchived");
		for (const thread of store.listThreads({ captainId: captain.id })) sup.resume(thread.id);
		return { captain: next };
	});

	reg.register("captain.delete", async (params, h) => {
		const captain = writableCaptain(h, params.captainId);
		const now = new Date().toISOString();
		const threads = store.listThreads({ captainId: captain.id, includeArchived: true });
		for (const thread of threads) {
			await sup.retire(thread.id, "helm");
			if (thread.state !== "archived") {
				const archived = sup.updateThread(thread.id, { state: "archived", archivedAt: now, queuedSince: undefined });
				ctx.publish({ type: "thread.archived", captainId: captain.id, threadId: thread.id, thread: archived });
			}
			sup.forget(thread.id);
			if (params.removeWorktrees && thread.worktree) {
				try {
					await removeWorktree(thread.worktree.repo, thread.worktree.path, true);
				} catch (error) {
					ctx.log.warn(`could not remove worktree ${thread.worktree.path}: ${errorMessage(error)}`);
				}
			}
		}
		// Threads are archived, never deleted: the captain's directory (Drive, threads, sessions)
		// moves to ~/.helm/deleted/<id>-<time>/.
		const deletedDir = join(ctx.paths.home, "deleted");
		mkdirSync(deletedDir, { recursive: true });
		const target = join(deletedDir, `${captain.id}-${now.replace(/[:.]/g, "-")}`);
		try {
			renameSync(store.captainPaths(captain.id).dir, target);
		} catch (error) {
			throw new HelmError(ErrorCode.InternalError, `could not move the captain's directory: ${errorMessage(error)}`);
		}
		store.deleteCaptain(captain.id);
		publishCaptain(captain, "deleted");
		ctx.log.info(`captain ${captain.id} deleted; its files are in ${target}`);
		return { deleted: true };
	});

	/**
	 * Deliver a message to a captain and publish `captain.message`. Idempotent on `messageId` per
	 * captain (see seen-messages.ts). `shownText` is what `captain.message` carries when the
	 * delivered text wraps the user's (the first message of a new captain).
	 */
	const sendToCaptain = async (
		captain: Captain,
		text: string,
		options: {
			mode?: "queue" | "steer" | "interrupt";
			fromUser: boolean;
			messageId?: string;
			shownText?: string;
		},
	): Promise<CaptainSendResult> => {
		const messageId = options.messageId ?? randomUUID();
		const mode = options.mode ?? "queue";
		const source = options.fromUser ? "user" : "system";
		const send = async (): Promise<CaptainSendResult> => {
			// Checked here, not before the duplicate check: a retry of a message the captain
			// already has is answered as a duplicate even if the captain was archived since.
			if (captain.state === "archived") throw invalidState(`captain ${captain.id} is archived`);
			const delivery = await sup.deliver(captain.threadId, { text, mode, source, messageId });
			sup.announceCaptainMessage(
				captain.threadId,
				{ text: options.shownText ?? text, mode, source, messageId },
				delivery,
			);
			return { captainId: captain.id, threadId: captain.threadId, messageId, delivery };
		};
		// Generated ids are unique; only ids a caller chose can repeat.
		if (options.messageId === undefined) {
			const result = await send();
			if (options.fromUser) seen.remember(result);
			return result;
		}
		return seen.once({ captainId: captain.id, threadId: captain.threadId, messageId }, send);
	};

	reg.register("captain.send", (params, h) => {
		const captain = writableCaptain(h, params.captainId);
		const text = requireString(params.text, "text");
		const options: { mode?: "queue" | "steer" | "interrupt"; fromUser: boolean; messageId?: string } = {
			fromUser: params.fromUser ?? true,
		};
		if (params.mode !== undefined) options.mode = checkMode(params.mode);
		if (params.messageId) options.messageId = params.messageId;
		return sendToCaptain(captain, text, options);
	});

	// ---------------------------------------------------------- threads

	reg.register("thread.start", async (params, h) => {
		const captain = writableCaptain(h, params.captainId);
		if (captain.state === "archived") throw invalidState(`captain ${captain.id} is archived`);
		const name = requireString(params.name, "name");
		const task = requireString(params.task, "task");
		const kind: CrewKind = params.kind ?? "coding";
		if (!CREW_KINDS.includes(kind)) throw invalidParams(`kind must be one of ${CREW_KINDS.join(", ")}`);
		const model = params.model !== undefined ? checkModel(params.model, "model") : captain.crewModels[kind];
		const thinking =
			params.thinking !== undefined ? checkThinking(params.thinking, "thinking") : THINKING_BY_KIND[kind];
		let lock = creating.get(captain.id);
		if (!lock) {
			lock = new Mutex();
			creating.set(captain.id, lock);
		}
		const thread = await lock.run(async () => {
			const max = captain.limits?.maxCrew ?? ctx.config().limits.maxCrewPerCaptain;
			const crew = store.listThreads({ captainId: captain.id, role: "crew" });
			if (crew.length >= max) {
				throw new HelmError(
					ErrorCode.LimitReached,
					`captain ${captain.id} has ${crew.length} crew threads (limit ${max}); archive finished ones first`,
				);
			}
			const id = store.allocateThreadId(captain.id);
			const number = id.slice(captain.id.length + 1);
			const slug = slugify(name, 40);
			const repo = captain.projectDir ? await repoInfo(captain.projectDir) : undefined;
			// A cwd inside the project's repository names a place in the project. By default the
			// thread still gets its own worktree and works in that place of it: the original
			// checkout belongs to the user. A cwd elsewhere is used as given.
			const askedCwd = params.cwd !== undefined ? checkDir(params.cwd, "cwd") : undefined;
			const cwdRepo = askedCwd !== undefined && repo ? await repoInfo(askedCwd) : undefined;
			const cwdInProject = cwdRepo !== undefined && cwdRepo.root === repo?.root;
			const useWorktree = params.worktree ?? (repo !== undefined && (askedCwd === undefined || cwdInProject));
			let cwd: string;
			let worktree: Thread["worktree"];
			if (useWorktree) {
				if (!repo) throw invalidParams("worktree needs a captain projectDir inside a git repository");
				if (askedCwd !== undefined && !cwdInProject)
					throw invalidParams(
						`cwd ${askedCwd} is not inside the project's repository ${repo.root}; pass worktree: false`,
					);
				const base = params.baseBranch ?? repo.head;
				if (!base) throw invalidState(`cannot tell the current branch of ${repo.root}; pass baseBranch`);
				let threadSlug = slug;
				let branch = `helm/${captain.id}/${threadSlug}`;
				let path = worktreePath(ctx.paths, captain.id, threadSlug);
				if (existsSync(path) || (await branchExists(repo.root, branch))) {
					threadSlug = `${slug}-${number}`;
					branch = `helm/${captain.id}/${threadSlug}`;
					path = worktreePath(ctx.paths, captain.id, threadSlug);
				}
				mkdirSync(join(ctx.paths.worktreesDir, captain.id), { recursive: true });
				try {
					await createWorktree({ repo: repo.root, path, branch, base });
				} catch (error) {
					const detail = error instanceof GitError ? error.message : errorMessage(error);
					throw invalidState(`could not create a worktree: ${detail}`);
				}
				worktree = { path, branch, baseBranch: base, repo: repo.root };
				const subdir = cwdInProject ? (cwdRepo?.subdir ?? "") : repo.subdir;
				const sub = subdir ? join(path, subdir) : path;
				cwd = existsSync(sub) ? sub : path;
			} else if (askedCwd !== undefined) {
				cwd = askedCwd;
			} else if (captain.projectDir) {
				cwd = captain.projectDir;
			} else {
				// No project: a scratch directory of its own.
				cwd = worktreePath(ctx.paths, captain.id, `${slug}-${number}`);
				mkdirSync(cwd, { recursive: true });
			}
			const now = new Date().toISOString();
			const created: Thread = {
				id,
				captainId: captain.id,
				role: "crew",
				name,
				task,
				kind,
				cwd,
				model,
				thinking,
				sessionFile: store.sessionFileFor(captain.id, id),
				state: "idle",
				usage: emptyUsage(),
				createdAt: now,
				updatedAt: now,
			};
			if (params.model !== undefined) delete created.kind;
			if (worktree) created.worktree = worktree;
			store.saveThread(created);
			ctx.publish({ type: "thread.created", captainId: captain.id, threadId: id, thread: created });
			return created;
		});
		const delivery = await sup.deliver(thread.id, {
			text: task,
			source: h.conn.role === "captain" ? "captain" : "user",
		});
		return { thread: sup.thread(thread.id), delivery };
	});

	reg.register("thread.list", (params, h) => {
		let captainId = params.captainId;
		if (h.conn.role === "captain") {
			if (captainId !== undefined && captainId !== h.conn.captainId)
				throw forbidden("a captain may only list its own threads");
			captainId = h.conn.captainId;
		}
		const filter: Parameters<typeof store.listThreads>[0] = { includeArchived: params.includeArchived === true };
		if (captainId) filter.captainId = captainId;
		if (params.role) filter.role = params.role;
		if (params.states) filter.states = params.states;
		return { threads: store.listThreads(filter) };
	});

	reg.register("thread.get", (params, h) => ({ thread: scopedThread(h, params.threadId, "read") }));

	reg.register("thread.read", (params, h) => {
		const thread = scopedThread(h, params.threadId, "read");
		if (!params.transcript) return { thread };
		const options: Parameters<typeof readTranscript>[1] = { limit: params.limit ?? 50 };
		if (params.sinceEntryId) options.sinceEntryId = params.sinceEntryId;
		return { thread, transcript: readTranscript(thread.sessionFile, options) };
	});

	reg.register("thread.send", async (params, h) => {
		const thread = scopedThread(h, params.threadId, "write");
		const text = requireString(params.text, "text");
		const mode = params.mode !== undefined ? checkMode(params.mode) : "queue";
		if (thread.role === "captain") {
			const result = await sendToCaptain(captainOrThrow(thread.captainId), text, { mode, fromUser: true });
			return { threadId: thread.id, delivery: result.delivery };
		}
		const delivery = await sup.deliver(thread.id, {
			text,
			mode,
			source: h.conn.role === "captain" ? "captain" : "user",
		});
		return { threadId: thread.id, delivery };
	});

	reg.register("thread.stop", async (params, h) => {
		const thread = scopedThread(h, params.threadId, "write");
		if (thread.state === "archived") throw invalidState(`thread ${thread.id} is archived`);
		return { thread: await sup.stopThread(thread.id, actorOf(h)) };
	});

	reg.register("thread.archive", async (params, h) => {
		const thread = scopedThread(h, params.threadId, "write");
		if (thread.role === "captain") throw invalidParams("archive the captain with captain.archive");
		if (thread.state === "archived") return { thread };
		const { dropped } = await sup.retire(thread.id, "helm");
		if (dropped.length > 0) ctx.log.info(`${thread.id}: archived with ${dropped.length} undelivered message(s)`);
		if (params.removeWorktree && thread.worktree) {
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
		ctx.publish({ type: "thread.archived", captainId: thread.captainId, threadId: thread.id, thread: archived });
		sup.forget(thread.id);
		return { thread: archived };
	});

	reg.register("thread.release", async (params, h) => {
		const thread = scopedThread(h, params.threadId, "write");
		const heldBy = requireString(params.heldBy, "heldBy");
		if (thread.state === "archived") throw invalidState(`thread ${thread.id} is archived`);
		if (thread.heldBy)
			throw new HelmError(ErrorCode.Conflict, `thread ${thread.id} is already held by ${thread.heldBy}`);
		const released = await sup.release(thread.id, heldBy, params.waitForTurn === true);
		const result: { thread: Thread; sessionFile: string; token?: string } = {
			thread: released,
			sessionFile: released.sessionFile,
		};
		if (params.withToken === true && h.conn.role === "cli") result.token = ctx.tokens.issue(thread.id);
		return result;
	});

	reg.register("thread.reclaim", async (params, h) => {
		const thread = scopedThread(h, params.threadId, "write");
		if (!thread.heldBy) return { thread, delivered: 0 };
		return sup.reclaim(thread.id);
	});

	// ---------------------------------------------------------- crew

	reg.register("crew.report", (params, h) => {
		const thread = scopedThread(h, params.threadId, "write");
		const title = requireString(params.title, "title");
		if (typeof params.body !== "string") throw invalidParams("body must be a string");
		const path = store.writeReport(thread.captainId, thread.id, title, params.body);
		sup.noteReportFile(thread.id, path);
		ctx.publish({ type: "thread.report", captainId: thread.captainId, threadId: thread.id, title, path });
		return { path };
	});

	reg.register("crew.ask", async (params, h) => {
		const thread = scopedThread(h, params.threadId, "write");
		const question = requireString(params.question, "question");
		if (thread.state === "archived") throw invalidState(`thread ${thread.id} is archived`);
		return { thread: await sup.ask(thread.id, question) };
	});

	// ---------------------------------------------------------- digests

	reg.register("digest.set", (params, h) => {
		const captain = writableCaptain(h, params.captainId);
		return { digest: digests.set(captain.id, validateDigestInput(params.digest)) };
	});

	reg.register("digest.get", (params, h) => {
		if (h.conn.role === "crew") return digests.get(readableCaptain(h, params.captainId).id);
		if (params.captainId === undefined) return digests.get(undefined);
		return digests.get(readableCaptain(h, params.captainId).id);
	});

	reg.register("digest.needsYou", (params, h) => {
		const captain = writableCaptain(h, params.captainId);
		const change: { add?: typeof params.add; resolve?: string; drop?: boolean } = {};
		if (params.add !== undefined) change.add = params.add;
		if (params.resolve !== undefined) change.resolve = params.resolve;
		if (params.drop !== undefined) change.drop = params.drop;
		return digests.needsYou(captain.id, change);
	});

	// ---------------------------------------------------------- schedules

	reg.register("schedule.set", (params, h) => {
		const captain = writableCaptain(h, params.captainId);
		const input: Parameters<Scheduler["set"]>[1] = { task: params.task, spec: params.spec };
		if (params.scheduleId !== undefined) input.scheduleId = params.scheduleId;
		if (params.enabled !== undefined) input.enabled = params.enabled;
		return { schedule: scheduler.set(captain.id, input) };
	});

	reg.register("schedule.list", (params, h) => {
		if (h.conn.role === "captain") return { schedules: scheduler.list(writableCaptain(h, params.captainId).id) };
		if (params.captainId) captainOrThrow(params.captainId);
		return { schedules: scheduler.list(params.captainId) };
	});

	reg.register("schedule.cancel", (params, h) => {
		const scheduleId = requireString(params.scheduleId, "scheduleId");
		const owner = scheduler.captainOf(scheduleId);
		if (owner && h.conn.role === "captain" && owner !== h.conn.captainId) {
			throw forbidden("a captain may only cancel its own schedules");
		}
		return { cancelled: scheduler.cancel(scheduleId, () => true) };
	});

	// ---------------------------------------------------------- routing

	reg.register("routing.correct", async (params) => {
		const to = captainOrThrow(requireString(params.toCaptainId, "toCaptainId"));
		const decisions = ctx.routing.recent(5000, "decision") as RoutingDecisionRecord[];
		const isCaptainTarget = (r: RoutingDecisionRecord): boolean =>
			r.target !== undefined && r.target !== ROUTE_HELM && r.target !== ROUTE_UNCLEAR;
		let decision: RoutingDecisionRecord | undefined;
		if (params.messageId) {
			const all = decisions.filter((r) => r.messageId === params.messageId);
			decision = [...all].reverse().find(isCaptainTarget) ?? all.at(-1);
			if (!decision) throw notFound(`routed message ${params.messageId}`);
		} else {
			decision = [...decisions].reverse().find(isCaptainTarget);
			if (!decision) throw notFound("a routed message to correct");
		}
		// Where the message is now: the newest correction of it (a second /reroute), else the decision.
		const routedId = decision.messageId;
		const corrections = (ctx.routing.recent(5000, "correction") as RoutingCorrectionRecord[]).filter(
			(c) => c.messageId === routedId,
		);
		const fromCaptainId = corrections.at(-1)?.toCaptainId ?? (isCaptainTarget(decision) ? decision.target : undefined);
		const mode = decision.mode ?? "queue";
		// Resend first: a resend that fails records no correction.
		let send: CaptainSendResult | undefined;
		if (params.resend !== false) {
			send = await sendToCaptain(to, decision.text, { mode, fromUser: true, messageId: decision.messageId });
		}
		const record: RoutingCorrectionRecord = {
			kind: "correction",
			time: new Date().toISOString(),
			messageId: decision.messageId,
			text: decision.text,
			toCaptainId: to.id,
		};
		if (fromCaptainId) record.fromCaptainId = fromCaptainId;
		ctx.routing.append(record);
		const result: RoutingCorrectResult = { record };
		if (send) {
			result.send = send;
			result.mode = mode;
		}
		// The captain it was taken from may already be working on it: tell it to drop that.
		const from = fromCaptainId && fromCaptainId !== to.id ? store.getCaptain(fromCaptainId) : undefined;
		if (from && from.state !== "archived") {
			try {
				await sendToCaptain(from, movedMessageNote(decision.text, to), { mode: "steer", fromUser: false });
				result.fromNotified = true;
			} catch (error) {
				result.fromNotified = false;
				ctx.log.warn(`routing.correct: could not tell ${from.id} about the moved message: ${errorMessage(error)}`);
			}
		}
		return result;
	});
}

function checkMode(mode: unknown): "queue" | "steer" | "interrupt" {
	if (mode !== "queue" && mode !== "steer" && mode !== "interrupt") {
		throw invalidParams('mode must be "queue", "steer", or "interrupt"');
	}
	return mode;
}
