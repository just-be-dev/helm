/**
 * The protocol handlers the supervisor implements: captain.*, thread.*, crew.*, digest.*,
 * schedule.*, and routing.correct. Ownership is checked here: a captain connection may read
 * every captain (captain.list/get, digest.get) but change only its own captain and crew; a crew
 * connection only its own thread.
 */

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, renameSync, rmdirSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { lastAssistantText, readTranscript } from "../../pi-child/transcript.ts";
import type { ImageRef } from "../../protocol/attachments.ts";
import {
	ALIAS_PATTERN,
	ALIAS_RULE,
	CAPTAIN_NAME_MAX,
	currentHandles,
	formerAliasesAfterRename,
} from "../../protocol/captain-names.ts";
import { DEFAULT_CAPTAIN_THINKING } from "../../protocol/captain-settings.ts";
import { crewModelPolicy, formatModelRef, mustParseModelRef } from "../../protocol/config.ts";
import {
	type CrewModelChoice,
	checkCrewChoice,
	crewChoicesFor,
	findCrewModel,
	minThinking,
	parseCrewModelChoice,
	sameModel,
} from "../../protocol/crew-models.ts";
import { ErrorCode, forbidden, HelmError, invalidParams, invalidState, notFound } from "../../protocol/errors.ts";
import type {
	CaptainCreateParams,
	CaptainCreateResult,
	CaptainDeleteResult,
	CaptainInfo,
	CaptainSendResult,
	CaptainUpdateParams,
	CrewWorktree,
	NeedsYouAnswerResult,
	RoutingCorrectResult,
	ThreadReadResult,
} from "../../protocol/methods.ts";
import {
	type Captain,
	type CaptainLimits,
	CREW_KINDS,
	type CrewKind,
	type CrewModelPolicy,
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
	type ThreadState,
} from "../../protocol/model.ts";
import { MAIN_PROFILE_ID, type ProfileChoice, type ProfileChoiceBy } from "../../protocol/profiles.ts";
import { frameSplitPart } from "../../protocol/split.ts";
import { loadRef, storeImages } from "../../store/attachments.ts";
import { answerSummary } from "../../store/digest.ts";
import { worktreePath } from "../../store/paths.ts";
import { profileChildEnv, readProfiles } from "../../store/profiles.ts";
import { captainThreadId, emptyUsage, slugify } from "../../store/store.ts";
import type { DaemonContext } from "../context.ts";
import { ensureProjectDir, expandHome } from "../projects.ts";
import type { HandlerContext } from "../registry.ts";
import { indexReport } from "./artifact-handlers.ts";
import type { Digests } from "./digests.ts";
import { askedFrom, validateDigestInput } from "./digests.ts";
import { firstCaptainMessage, movedMessageNote, movedPartNote, needsYouAnswerMessage } from "./messages.ts";
import { Mutex } from "./mutex.ts";
import type { Scheduler } from "./scheduler.ts";
import { SeenMessages } from "./seen-messages.ts";
import type { Actor, Supervisor } from "./supervisor.ts";
import { registerTaskHandlers, Tasks } from "./tasks.ts";
import { errorMessage } from "./util.ts";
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
}

const THINKING_BY_KIND: Record<CrewKind, ThinkingLevel> = { coding: "medium", simple: "low", trivial: "off" };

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

/** `limits` of a captain: `maxCrew` a whole number of at least 1 (0 would silently block all crew). */
function checkLimits(value: unknown): CaptainLimits {
	if (!value || typeof value !== "object") throw invalidParams("limits must be an object");
	const maxCrew = (value as CaptainLimits).maxCrew;
	if (maxCrew !== undefined && (typeof maxCrew !== "number" || !Number.isInteger(maxCrew) || maxCrew < 1))
		throw invalidParams("limits.maxCrew must be a whole number of at least 1");
	return maxCrew === undefined ? {} : { maxCrew };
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

/** One list of `CrewModelChoice` from the protocol, checked. */
function checkCrewChoices(value: unknown, name: string): CrewModelChoice[] {
	if (!Array.isArray(value)) throw invalidParams(`${name} must be a list`);
	return value.map((v, i) => {
		const entry = parseCrewModelChoice(v);
		if (typeof entry === "string") throw invalidParams(`${name}[${i}]: ${entry}`);
		return entry;
	});
}

/**
 * The captain's next `crewAllowed` from a `captain.update` patch: undefined when unchanged, null
 * to return to the global list. Adding to or removing from a captain without a list of its own
 * starts from a copy of the global list.
 */
function mergeCrewAllowed(
	own: CrewModelChoice[] | undefined,
	global: readonly CrewModelChoice[],
	patch: CaptainUpdateParams["patch"],
): CrewModelChoice[] | null | undefined {
	const { crewAllowed, crewAllowedAdd, crewAllowedRemove } = patch;
	if (crewAllowed === undefined && crewAllowedAdd === undefined && crewAllowedRemove === undefined) return undefined;
	if (crewAllowed === null) {
		if (crewAllowedAdd !== undefined || crewAllowedRemove !== undefined)
			throw invalidParams("crewAllowed null (back to the global list) cannot be combined with crewAllowedAdd/Remove");
		return null;
	}
	let list = crewAllowed !== undefined ? checkCrewChoices(crewAllowed, "crewAllowed") : [...(own ?? global)];
	if (crewAllowedRemove !== undefined) {
		if (!Array.isArray(crewAllowedRemove)) throw invalidParams("crewAllowedRemove must be a list");
		const gone = crewAllowedRemove.map((m, i) => checkModel(m, `crewAllowedRemove[${i}]`));
		list = list.filter((e) => !gone.some((g) => sameModel(g, e.model)));
	}
	if (crewAllowedAdd !== undefined) {
		for (const entry of checkCrewChoices(crewAllowedAdd, "crewAllowedAdd")) {
			const at = list.findIndex((e) => sameModel(e.model, entry.model));
			// Re-adding a model replaces its cap and keeps a note or price it had.
			if (at >= 0) list[at] = { ...list[at], ...entry };
			else list.push(entry);
		}
	}
	return list;
}

// ------------------------------------------------------------ the handlers

/** What other handler modules use of these (the proposed commands' notes, `commands.ts`). */
export interface SupervisorHandlers {
	/** Deliver a `[helm]` note to a thread: a captain's through `captain.message`, a crew thread's directly. */
	notifyThread: (thread: Thread, text: string) => Promise<void>;
	/**
	 * Deliver the user's message to a thread (queued if busy): a captain's through
	 * `captain.send` (deduplicated by `messageId`), a crew thread's directly.
	 */
	sendAsUser: (thread: Thread, text: string, messageId: string) => Promise<DeliveryOutcome>;
}

export function registerSupervisorHandlers(ctx: DaemonContext, parts: SupervisorParts): SupervisorHandlers {
	const { supervisor: sup, digests, scheduler } = parts;
	const store = ctx.store;
	const reg = ctx.handlers;
	/** Serializes thread creation per captain (id allocation, crew limit, worktree). */
	const creating = new Map<string, Mutex>();
	// archiveThread is defined with thread.archive below; Tasks only calls it from a handler.
	const tasks = new Tasks(ctx, sup, { archive: (thread) => archiveThread(thread, false) });
	registerTaskHandlers(ctx, tasks);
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
	const taskActor = (h: HandlerContext): "captain" | "user" => (h.conn.role === "captain" ? "captain" : "user");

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

	/** The captain (archived ones too) whose name is `handle`, case-insensitive. */
	const nameOwner = (handle: string): Captain | undefined => {
		const lower = handle.toLowerCase();
		return store.listCaptains({ includeArchived: true }).find((c) => c.name.toLowerCase() === lower);
	};

	/** A captain name as stored: trimmed, whitespace collapsed, at most `CAPTAIN_NAME_MAX`. */
	const tidyCaptainName = (raw: unknown): string => {
		const value = requireString(raw, "name").trim().replace(/\s+/gu, " ");
		if (!value) throw invalidParams("name is empty");
		if (value.length > CAPTAIN_NAME_MAX) throw invalidParams(`name is longer than ${CAPTAIN_NAME_MAX} characters`);
		return value;
	};

	/**
	 * Refuse a name that is another captain's (archived ones too) name, alias or id, so an exact
	 * `@name` names one captain. `self` is the captain being renamed (it may keep its own name, in
	 * another case); omitted for a new captain.
	 */
	const checkNameFree = (value: string, self?: Captain): void => {
		const lower = value.toLowerCase();
		if (self && lower === self.name.toLowerCase()) return;
		const clash = store
			.listCaptains({ includeArchived: true })
			.find((c) => c.id !== self?.id && currentHandles(c).includes(lower));
		if (clash) throw new HelmError(ErrorCode.Conflict, `"${value}" is already captain ${clash.id}'s name, alias or id`);
	};

	const publishCaptain = (
		captain: Captain,
		change: "created" | "updated" | "archived" | "unarchived" | "deleted",
		renamedFrom?: Captain,
	) =>
		ctx.publish({
			type: "captain.changed",
			captainId: captain.id,
			change,
			captain,
			...(renamedFrom
				? { renamedFrom: { name: renamedFrom.name, ...(renamedFrom.alias ? { alias: renamedFrom.alias } : {}) } }
				: {}),
		});

	/**
	 * Apply a new name and/or alias to `next` (a copy of `captain`), with the rules of creation plus a
	 * unique name: no other captain may have it as its name, alias or id. The old name and alias
	 * become former handles (`src/protocol/captain-names.ts`). Returns whether either changed.
	 */
	const applyRename = (captain: Captain, next: Captain, name: unknown, alias: unknown): boolean => {
		if (name !== undefined) {
			const value = tidyCaptainName(name);
			checkNameFree(value, captain);
			next.name = value;
		}
		if (alias === null || alias === "") delete next.alias;
		else if (alias !== undefined) {
			const value = requireString(alias, "alias").trim().replace(/^@/u, "");
			if (!ALIAS_PATTERN.test(value)) throw invalidParams(ALIAS_RULE);
			if (aliasTaken(value, captain.id)) throw new HelmError(ErrorCode.Conflict, `alias ${value} is taken`);
			const nameClash =
				value.toLowerCase() !== captain.alias?.toLowerCase() &&
				store
					.listCaptains({ includeArchived: true })
					.find((c) => c.id !== captain.id && c.name.toLowerCase() === value.toLowerCase());
			if (nameClash) throw new HelmError(ErrorCode.Conflict, `alias ${value} is captain ${nameClash.id}'s name`);
			next.alias = value;
		}
		const changed = next.name !== captain.name || (next.alias ?? "") !== (captain.alias ?? "");
		if (!changed) return false;
		const former = formerAliasesAfterRename(captain, next);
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
	 * The profile of a new captain and how it was chosen. With no profiles besides \`main\` and no
	 * explicit one, nothing is recorded (as before profiles existed).
	 */
	const newCaptainProfile = (
		params: CaptainCreateParams,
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

	// ---------------------------------------------------------- captains

	reg.register("captain.create", async (params) => {
		const name = tidyCaptainName(params.name);
		checkNameFree(name);
		const purpose = requireString(params.purpose, "purpose");
		// Checked first: it awaits git, and nothing below may await before the captain is saved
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
		// Checked and stored before the captain exists, so a refused image creates nothing.
		const images = userText ? storeImages(ctx.paths.attachments, params.images, config.attachments) : [];
		let id: string;
		if (params.id !== undefined) {
			id = slugify(requireString(params.id, "id"), 24);
			if (store.captainIdTaken(id))
				throw new HelmError(
					ErrorCode.Conflict,
					store.getCaptain(id)
						? `captain ${id} exists`
						: `captain id ${id} is taken (files of an earlier captain remain in ${ctx.paths.home})`,
				);
		} else id = store.allocateCaptainId(name);
		if (aliasTaken(id)) throw new HelmError(ErrorCode.Conflict, `"${id}" is already another captain's alias`);
		let alias: string | undefined;
		if (params.alias !== undefined && params.alias !== null && params.alias !== "") {
			alias = requireString(params.alias, "alias");
			if (!ALIAS_PATTERN.test(alias)) throw invalidParams(ALIAS_RULE);
			if (aliasTaken(alias, id)) throw new HelmError(ErrorCode.Conflict, `alias ${alias} is taken`);
			const owner = nameOwner(alias);
			if (owner) throw new HelmError(ErrorCode.Conflict, `alias ${alias} is captain ${owner.id}'s name`);
		}
		const idOwner = nameOwner(id);
		if (idOwner) throw new HelmError(ErrorCode.Conflict, `"${id}" is already captain ${idOwner.id}'s name`);
		const now = new Date().toISOString();
		const profile = newCaptainProfile(params, now);
		const captain: Captain = {
			id,
			name,
			purpose,
			...profile,
			model: params.model !== undefined ? checkModel(params.model, "model") : mustParseModelRef(config.models.captain),
			crewModels: mergeCrewModels(crewModelPolicy(config), params.crewModels),
			threadId: captainThreadId(id),
			state: "active",
			createdAt: now,
			updatedAt: now,
		};
		if (alias) captain.alias = alias;
		if (projectDir !== undefined) captain.projectDir = projectDir;
		if (params.thinking !== undefined) captain.thinking = checkThinking(params.thinking, "thinking");
		if (params.limits !== undefined) {
			captain.limits = checkLimits(params.limits);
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
		// (delivered as the user's, so the captain's answer shows in Dispatch).
		const result: CaptainCreateResult = {
			captain,
			thread,
			...(checkedDir?.created ? { projectDirCreated: true } : {}),
		};
		try {
			if (userText) {
				const sent = await sendToCaptain(captain, firstCaptainMessage(captain, drivePath, userText), {
					fromUser: true,
					messageId: params.messageId || randomUUID(),
					shownText: userText,
					images,
				});
				result.messageId = sent.messageId;
				result.delivery = sent.delivery;
				if (images.length > 0) result.images = images;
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
			crewChoices: crewChoicesFor(captain, ctx.config()),
		};
	});

	reg.register("captain.update", async (params, h) => {
		writableCaptain(h, params.captainId); // refuse before running git
		const patch = params.patch;
		if (!patch || typeof patch !== "object") throw invalidParams("patch is required");
		// Awaited before the captain is read, so a concurrent update is not overwritten.
		const checkedDir =
			patch.projectDir !== undefined && patch.projectDir !== null
				? await checkWorkDir(patch.projectDir, "projectDir", ctx.config().projects.root)
				: undefined;
		const projectDir = checkedDir?.dir;
		const captain = writableCaptain(h, params.captainId);
		const next: Captain = { ...captain, updatedAt: new Date().toISOString() };
		const renamed = applyRename(captain, next, patch.name, patch.alias);
		if (patch.purpose !== undefined) next.purpose = requireString(patch.purpose, "purpose");
		if (patch.projectDir === null) delete next.projectDir;
		else if (projectDir !== undefined) next.projectDir = projectDir;
		if (patch.model !== undefined) next.model = checkModel(patch.model, "model");
		if (patch.thinking !== undefined) next.thinking = checkThinking(patch.thinking, "thinking");
		if (patch.crewModels !== undefined) next.crewModels = mergeCrewModels(captain.crewModels, patch.crewModels);
		const allowed = mergeCrewAllowed(captain.crewAllowed, ctx.config().models.crewAllowed ?? [], patch);
		if (allowed === null) delete next.crewAllowed;
		else if (allowed !== undefined) next.crewAllowed = allowed;
		if (patch.limits === null) delete next.limits;
		else if (patch.limits !== undefined) next.limits = checkLimits(patch.limits);
		const profileChanged =
			patch.profile !== undefined && checkProfile(patch.profile, "profile") !== (captain.profile ?? MAIN_PROFILE_ID);
		if (profileChanged) {
			next.profile = patch.profile as string;
			next.profileChoice = { by: "user", reason: "set by the user", at: next.updatedAt };
		}
		store.saveCaptain(next);
		if (profileChanged) {
			// Every thread of the captain picks up the new credentials from its next run.
			ctx.log.info(`captain ${captain.id}: profile ${captain.profile ?? MAIN_PROFILE_ID} -> ${next.profile}`);
			for (const t of store.listThreads({ captainId: captain.id })) sup.restartBeforeNextRun(t.id);
		}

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
		if (renamed) store.rewriteCaptainDigestMd(next.id);
		publishCaptain(next, "updated", renamed ? captain : undefined);
		return { captain: next, ...(checkedDir?.created ? { projectDirCreated: true } : {}) };
	});

	reg.register("captain.rename", (params, h) => {
		const captain = writableCaptain(h, params.captainId);
		if (params.name === undefined) throw invalidParams("name is required");
		const next: Captain = { ...captain };
		if (!applyRename(captain, next, params.name, params.alias)) return { captain, changed: false };
		next.updatedAt = new Date().toISOString();
		store.saveCaptain(next);
		const own = store.getThread(captain.threadId);
		if (own && own.name !== next.name) sup.updateThread(own.id, { name: next.name });
		store.rewriteCaptainDigestMd(next.id);
		ctx.log.info(
			`captain ${captain.id}: renamed "${captain.name}"${captain.alias ? ` @${captain.alias}` : ""} -> "${next.name}"${next.alias ? ` @${next.alias}` : ""}`,
		);
		publishCaptain(next, "updated", captain);
		return { captain: next, changed: true };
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
		const keptWorktrees: string[] = [];
		for (const thread of threads) {
			await sup.retire(thread.id, "helm");
			if (thread.state !== "archived") {
				const archived = sup.updateThread(thread.id, { state: "archived", archivedAt: now, queuedSince: undefined });
				ctx.publish({ type: "thread.archived", captainId: captain.id, threadId: thread.id, thread: archived });
			}
			sup.forget(thread.id);
			// Without --force, like thread.archive: git keeps a worktree with uncommitted or
			// untracked work, and the result lists it.
			if (params.removeWorktrees && thread.worktree && existsSync(thread.worktree.path)) {
				try {
					await removeWorktree(thread.worktree.repo, thread.worktree.path);
				} catch (error) {
					keptWorktrees.push(thread.worktree.path);
					ctx.log.warn(`kept worktree ${thread.worktree.path}: ${errorMessage(error)}`);
				}
			}
		}
		if (params.removeWorktrees) {
			try {
				rmdirSync(store.captainPaths(captain.id).worktreesDir); // only when empty
			} catch {
				// kept worktrees or scratch directories remain (or there was none)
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
		const result: CaptainDeleteResult = { deleted: true };
		if (keptWorktrees.length > 0) result.keptWorktrees = keptWorktrees;
		return result;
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
			/** Stored images (`storeImages`) that go with the text. */
			images?: ImageRef[];
		},
	): Promise<CaptainSendResult> => {
		const messageId = options.messageId ?? randomUUID();
		const mode = options.mode ?? "queue";
		const source = options.fromUser ? "user" : "system";
		const images = options.images?.length ? options.images : undefined;
		const send = async (): Promise<CaptainSendResult> => {
			// Checked here, not before the duplicate check: a retry of a message the captain
			// already has is answered as a duplicate even if the captain was archived since.
			if (captain.state === "archived") throw invalidState(`captain ${captain.id} is archived`);
			let delivery: CaptainSendResult["delivery"];
			try {
				delivery = await sup.deliver(captain.threadId, {
					text,
					mode,
					source,
					messageId,
					...(options.shownText !== undefined ? { shownText: options.shownText } : {}),
					...(images ? { images } : {}),
				});
			} catch (error) {
				// PiError: helmd kept the message for the next run, so it was accepted. Publish it like
				// any accepted message, so a retry after a restart is recognized (seeded from the log).
				if (error instanceof HelmError && error.code === ErrorCode.PiError) {
					sup.announceCaptainMessage(
						captain.threadId,
						{ text: options.shownText ?? text, mode, source, messageId, ...(images ? { images } : {}) },
						"waiting",
					);
				}
				throw error;
			}
			sup.announceCaptainMessage(
				captain.threadId,
				{ text: options.shownText ?? text, mode, source, messageId, ...(images ? { images } : {}) },
				delivery,
			);
			const result: CaptainSendResult = { captainId: captain.id, threadId: captain.threadId, messageId, delivery };
			if (images) result.images = images;
			return result;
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
		const images = storeImages(ctx.paths.attachments, params.images, ctx.config().attachments);
		const text = messageText(params.text, "text", images.length > 0);
		const options: Parameters<typeof sendToCaptain>[2] = { fromUser: params.fromUser ?? true };
		if (params.mode !== undefined) options.mode = checkMode(params.mode);
		if (params.messageId) options.messageId = params.messageId;
		if (images.length > 0) options.images = images;
		return sendToCaptain(captain, text, options);
	});

	// ---------------------------------------------------------- threads

	reg.register("thread.start", async (params, h) => {
		const captain = writableCaptain(h, params.captainId);
		if (captain.state === "archived") throw invalidState(`captain ${captain.id} is archived`);
		const taskId = params.taskId !== undefined ? requireString(params.taskId, "taskId") : undefined;
		const planned = taskId !== undefined ? tasks.checkStart(captain, taskId, params.force === true) : undefined;
		const name = planned && params.name === undefined ? planned.title : requireString(params.name, "name");
		const task = planned && params.task === undefined ? planned.brief : requireString(params.task, "task");
		const kind: CrewKind = params.kind ?? planned?.kind ?? "coding";
		if (!CREW_KINDS.includes(kind)) throw invalidParams(`kind must be one of ${CREW_KINDS.join(", ")}`);
		// The call's own choice, else the task's, else the kind's model and default thinking.
		const askedModel = params.model !== undefined ? checkModel(params.model, "model") : planned?.model;
		const askedThinking =
			params.thinking !== undefined ? checkThinking(params.thinking, "thinking") : planned?.thinking;
		const model = askedModel ?? captain.crewModels[kind];
		const choices = crewChoicesFor(captain, ctx.config());
		const choice = findCrewModel(choices, model);
		// Captains choose within the user's allowlist; the user may start anything.
		if (h.conn.role === "captain") {
			try {
				checkCrewChoice(choices, model, askedThinking);
			} catch (error) {
				throw invalidParams((error as Error).message);
			}
		}
		// A default thinking level stays within the model's cap.
		const thinking = askedThinking ?? minThinking(THINKING_BY_KIND[kind], choice?.maxThinking);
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
			// Checked again under the lock: two starts of the same task race here.
			if (planned) tasks.checkStart(captain, planned.id, true);
			const id = planned ? planned.id : store.allocateThreadId(captain.id);
			const number = id.slice(captain.id.length + 1);
			const slug = slugify(name, 40);
			// Worktree and scratch names: the slug, then `<slug>-<n>`, then `<slug>-<n>-2`, …
			const slugCandidate = (i: number): string =>
				i === 0 ? slug : i === 1 ? `${slug}-${number}` : `${slug}-${number}-${i}`;
			const MAX_SLUG_TRIES = 100;
			const captainWorktrees = join(ctx.paths.worktreesDir, captain.id);
			// A project directory that was deleted since: say so (Helm does not recreate it, which would
			// silently give crew an empty folder instead of the repository).
			if (captain.projectDir && !existsSync(captain.projectDir))
				throw invalidState(
					`the project directory ${captain.projectDir} of captain ${captain.name} no longer exists; restore it or set a new one with captain.update`,
				);
			const repo = captain.projectDir ? await repoInfo(captain.projectDir) : undefined;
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
							: "worktree needs a captain projectDir inside a git repository",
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
				let threadSlug: string | undefined;
				for (let i = 0; i < MAX_SLUG_TRIES && threadSlug === undefined; i++) {
					const candidate = slugCandidate(i);
					const taken =
						existsSync(worktreePath(ctx.paths, captain.id, candidate)) ||
						(await branchExists(target.root, `helm/${captain.id}/${candidate}`));
					if (!taken) threadSlug = candidate;
				}
				if (threadSlug === undefined) throw invalidState(`no free worktree name for "${slug}"`);
				const branch = `helm/${captain.id}/${threadSlug}`;
				const path = worktreePath(ctx.paths, captain.id, threadSlug);
				mkdirSync(captainWorktrees, { recursive: true });
				try {
					await createWorktree({ repo: target.root, path, branch, base });
				} catch (error) {
					const detail = error instanceof GitError ? error.message : errorMessage(error);
					throw invalidState(`could not create a worktree: ${detail}`);
				}
				worktree = { path, branch, baseBranch: base, repo: target.root };
				const sub = target.subdir ? join(path, target.subdir) : path;
				cwd = existsSync(sub) ? sub : path;
			} else if (askedCwd !== undefined) {
				cwd = askedCwd;
			} else if (captain.projectDir) {
				cwd = captain.projectDir;
			} else {
				// No project: a new, empty scratch directory of its own (never an existing one, which
				// could be another thread's directory or a deleted captain's worktree).
				mkdirSync(captainWorktrees, { recursive: true });
				let scratch: string | undefined;
				for (let i = 1; i < MAX_SLUG_TRIES && scratch === undefined; i++) {
					const candidate = worktreePath(ctx.paths, captain.id, slugCandidate(i));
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
			tasks.started(created, taskActor(h), planned);
			return created;
		});
		const delivery = await sup.deliver(thread.id, {
			text: planned ? await tasks.startBrief(planned, task) : task,
			source: h.conn.role === "captain" ? "captain" : "user",
		});
		if (h.conn.role === "captain") sup.noteCrewTouched(thread.captainId, thread.id);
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
		const result: ThreadReadResult = { thread };
		if (params.fullReply) {
			const full = lastAssistantText(thread.sessionFile);
			if (full !== undefined) result.lastReplyFull = full;
		}
		if (!params.transcript) return result;
		const options: Parameters<typeof readTranscript>[1] = { limit: params.limit ?? 50 };
		if (params.sinceEntryId) options.sinceEntryId = params.sinceEntryId;
		if (params.beforeEntryId) options.beforeEntryId = params.beforeEntryId;
		result.transcript = readTranscript(thread.sessionFile, options);
		return result;
	});

	reg.register("thread.send", async (params, h) => {
		const thread = scopedThread(h, params.threadId, "write");
		const text = requireString(params.text, "text");
		const mode = params.mode !== undefined ? checkMode(params.mode) : "queue";
		if (thread.role === "captain") {
			const result = await sendToCaptain(captainOrThrow(thread.captainId), text, { mode, fromUser: true });
			return { threadId: thread.id, delivery: result.delivery };
		}
		if (params.model !== undefined || params.thinking !== undefined) {
			if (thread.state === "archived") throw invalidState(`thread ${thread.id} is archived`);
			const model = params.model !== undefined ? checkModel(params.model, "model") : thread.model;
			const asked = params.thinking !== undefined ? checkThinking(params.thinking, "thinking") : undefined;
			const choices = crewChoicesFor(captainOrThrow(thread.captainId), ctx.config());
			let thinking = asked ?? thread.thinking;
			if (h.conn.role === "captain") {
				try {
					const entry = checkCrewChoice(choices, model, asked);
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
			source: h.conn.role === "captain" ? "captain" : "user",
		});
		if (h.conn.role === "captain") sup.noteCrewTouched(thread.captainId, thread.id);
		return { threadId: thread.id, delivery };
	});

	reg.register("captain.answer", (params, h) => {
		const captain = writableCaptain(h, params.captainId);
		const text = requireString(params.text, "text");
		const messageId = params.messageId !== undefined ? requireString(params.messageId, "messageId") : undefined;
		return sup.answerQuestion(captain.id, messageId, text);
	});

	reg.register("thread.stop", async (params, h) => {
		const thread = scopedThread(h, params.threadId, "write");
		if (thread.state === "archived") throw invalidState(`thread ${thread.id} is archived`);
		return { thread: await sup.stopThread(thread.id, actorOf(h)) };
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

	reg.register("thread.archive", async (params, h) => {
		const thread = scopedThread(h, params.threadId, "write");
		if (thread.role === "captain") throw invalidParams("archive the captain with captain.archive");
		if (thread.state === "archived") return { thread };
		const archived = await archiveThread(thread, params.removeWorktree === true);
		// Archiving is how a captain accepts work: the thread's active task is done.
		await tasks.archived(archived, taskActor(h));
		return { thread: archived };
	});

	/** Stop and archive a crew thread (optionally removing its worktree), publish `thread.archived`. */
	async function archiveThread(thread: Thread, dropWorktree: boolean): Promise<Thread> {
		const { dropped } = await sup.retire(thread.id, "helm");
		if (dropped.length > 0) ctx.log.info(`${thread.id}: archived with ${dropped.length} undelivered message(s)`);
		if (dropWorktree && thread.worktree) {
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
		return archived;
	}

	// ------------------------------------------------------------ crew worktrees

	/** States in which a thread whose branch is merged and whose worktree is clean counts as finished. */
	const RESTING: readonly ThreadState[] = ["idle", "stopped"];

	const describeWorktree = async (thread: Thread): Promise<CrewWorktree> => {
		const wt = thread.worktree!;
		const exists = existsSync(wt.path);
		const hasBranch = await branchExists(wt.repo, wt.branch).catch(() => false);
		const info: CrewWorktree = {
			threadId: thread.id,
			captainId: thread.captainId,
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
		} else if (merged) {
			info.removable = true;
			info.note = `thread is ${thread.state} and its work is merged: it will be archived; ${branchNote}`;
		} else {
			info.note = `thread is ${thread.state} and ${wt.branch} is not merged; archive the thread first if it is done`;
		}
		return info;
	};

	reg.register("worktree.list", async (params) => {
		const filter: Parameters<typeof store.listThreads>[0] = { includeArchived: true, role: "crew" };
		if (params.captainId) filter.captainId = params.captainId;
		const out: CrewWorktree[] = [];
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
			const now = new Date().toISOString();
			const done = sup.updateThread(thread.id, {
				state: "archived",
				archivedAt: now,
				queuedSince: undefined,
				needs: undefined,
			});
			ctx.publish({ type: "thread.archived", captainId: thread.captainId, threadId: thread.id, thread: done });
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
			const profileEnv = profileChildEnv(ctx.paths, store.getCaptain(thread.captainId)?.profile);
			if (Object.keys(profileEnv).length > 0) result.env = profileEnv;
		}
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
		indexReport(ctx, thread, title, path);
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
		const input = validateDigestInput(params.digest);
		const source = askedFrom(ctx, h.conn.threadId);
		return { digest: digests.set(captain.id, input, true, { via: "digest" }, source) };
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
		return digests.needsYou(captain.id, change, change.add ? askedFrom(ctx, h.conn.threadId) : undefined);
	});

	reg.register("digest.done", (params, h) => {
		const captain = writableCaptain(h, params.captainId);
		const change: { add: unknown; headline?: unknown } = { add: params.add };
		if (params.headline !== undefined) change.headline = params.headline;
		return digests.done(captain.id, change);
	});

	reg.register("digest.deployment", (params, h) => {
		const captain = writableCaptain(h, params.captainId);
		return digests.deployment(captain.id, { set: params.set, remove: params.remove });
	});

	reg.register("needsYou.answer", async (params, h) => {
		const itemId = requireString(params.itemId, "itemId");
		let captain: Captain;
		if (params.captainId !== undefined) captain = writableCaptain(h, params.captainId);
		else {
			const owners = store
				.listCaptains()
				.filter((c) => store.getDigest(c.id).needsYou.some((item) => item.id === itemId));
			if (owners.length === 0) throw notFound(`needs-you item ${itemId}`);
			if (owners.length > 1)
				throw invalidParams(`needs-you item ${itemId} is open for several captains; pass captainId`);
			captain = owners[0]!;
		}
		const item = store.getDigest(captain.id).needsYou.find((i) => i.id === itemId);
		if (!item) throw notFound(`needs-you item ${itemId} of captain ${captain.id}`);
		if (item.command)
			throw invalidParams(
				`item ${itemId} is a proposed command, not a question: run, copy or decline it on its card in the Helm app`,
			);
		const answer = checkNeedsYouAnswer(item, params.option, params.text);
		const images = storeImages(ctx.paths.attachments, params.images, ctx.config().attachments);
		const messageId = params.messageId || `a-${randomUUID()}`;
		const options: Parameters<typeof sendToCaptain>[2] = {
			fromUser: true,
			messageId,
			shownText: `Answer to ⚑ ${item.id} "${item.text}": ${answerSummary(answer)}`,
		};
		if (params.mode !== undefined) options.mode = checkMode(params.mode);
		if (images.length > 0) options.images = images;
		const send = await sendToCaptain(captain, needsYouAnswerMessage(item, answer), options);
		const recorded: NeedsYouAnswer = { ...answer, answeredAt: new Date().toISOString(), messageId: send.messageId };
		if (h.conn.clientName) recorded.by = h.conn.clientName;
		const marked = digests.markAnswered(captain.id, item.id, recorded);
		// Resolved meanwhile (the captain was quick, or a retry): report the item as it was, answered.
		const result: NeedsYouAnswerResult = marked
			? { captainId: captain.id, item: marked.item, digest: marked.digest, send }
			: { captainId: captain.id, item: { ...item, answer: recorded }, digest: store.getDigest(captain.id), send };
		return result;
	});

	reg.register("needsYou.history", (params, h) => {
		if (h.conn.role === "captain") return { records: digests.history(writableCaptain(h, params.captainId).id) };
		if (params.captainId === undefined) return { records: digests.history(undefined) };
		return { records: digests.history(captainOrThrow(params.captainId).id) };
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
				decision = [...all].reverse().find(isCaptainTarget) ?? all.at(-1);
				if (!decision) throw notFound(`routed message ${params.messageId}`);
			}
		} else {
			if (part !== undefined) throw invalidParams("part needs messageId");
			decision = [...decisions].reverse().find(isCaptainTarget);
			if (!decision) throw notFound("a routed message to correct");
		}
		// Where the message (or this part of it) is now: the newest correction of it, else the decision.
		const routedId = decision.messageId;
		const allCorrections = (ctx.routing.recent(5000, "correction") as RoutingCorrectionRecord[]).filter(
			(c) => c.messageId === routedId,
		);
		const corrections = part !== undefined ? allCorrections.filter((c) => c.part === part) : allCorrections;
		const fromCaptainId = corrections.at(-1)?.toCaptainId ?? (isCaptainTarget(decision) ? decision.target : undefined);
		const mode = decision.mode ?? "queue";
		// A part of a split message goes framed again, naming the captains of the other parts now.
		let text = decision.text;
		let holdsOtherPart = false;
		if (part !== undefined && decision.parts !== undefined) {
			const others: string[] = [];
			for (let i = 1; i <= decision.parts; i++) {
				if (i === part) continue;
				const moved = allCorrections.findLast((c) => c.part === i)?.toCaptainId;
				const target = moved ?? decisions.findLast((r) => r.messageId === routedId && r.part === i)?.target;
				if (!target) continue;
				if (target === to.id) holdsOtherPart = true;
				else others.push(store.getCaptain(target)?.name ?? target);
			}
			text = frameSplitPart({ part: decision.text, message: decision.message ?? decision.text, others });
		}
		// Resend first: a resend that fails records no correction.
		let send: CaptainSendResult | undefined;
		if (params.resend !== false) {
			// Moving it back to a captain it was moved away from (A → B → A): that captain was told to
			// drop it, so it is a new delivery, not a duplicate of the first one. The same holds for a
			// part moved to a captain that got another part of the message (same message id).
			const lastForTarget = corrections.findLast((c) => c.fromCaptainId === to.id || c.toCaptainId === to.id);
			if ((lastForTarget?.fromCaptainId === to.id && lastForTarget.toCaptainId !== to.id) || holdsOtherPart)
				seen.forget(to.id, decision.messageId);
			const images = (decision.images ?? []).flatMap((ref) => {
				const stored = loadRef(ctx.paths.attachments, ref);
				return stored ? [ref.name ? { ...stored, name: ref.name } : stored] : [];
			});
			send = await sendToCaptain(to, text, {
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
			toCaptainId: to.id,
		};
		if (part !== undefined) record.part = part;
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
				const note = part !== undefined ? movedPartNote(decision.text, to) : movedMessageNote(decision.text, to);
				await sendToCaptain(from, note, { mode: "steer", fromUser: false });
				result.fromNotified = true;
			} catch (error) {
				result.fromNotified = false;
				ctx.log.warn(`routing.correct: could not tell ${from.id} about the moved message: ${errorMessage(error)}`);
			}
		}
		return result;
	});

	return {
		notifyThread: async (thread, text) => {
			if (thread.role === "captain") {
				await sendToCaptain(captainOrThrow(thread.captainId), text, { fromUser: false });
				return;
			}
			await sup.deliver(thread.id, { text, source: "system" });
		},
		sendAsUser: async (thread, text, messageId) => {
			if (thread.role === "captain") {
				const sent = await sendToCaptain(captainOrThrow(thread.captainId), text, { fromUser: true, messageId });
				return sent.delivery;
			}
			return sup.deliver(thread.id, { text, source: "user", messageId });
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
