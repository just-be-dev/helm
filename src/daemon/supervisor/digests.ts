/**
 * Digests: `digest.set`, `digest.needsYou`, `digest.done`, `digest.get`, the `digest.changed` event, and the
 * global `~/.helm/DIGEST.md`, which is re-rendered (debounced) whenever a digest, an agent, or
 * a thread state changes, because its counts come from thread states.
 */

import { parseArtifactLink } from "../../protocol/artifacts.ts";
import { invalidParams, notFound } from "../../protocol/errors.ts";
import type { HelmEvent } from "../../protocol/events.ts";
import type { DigestGetResult } from "../../protocol/methods.ts";
import {
	DEPLOYMENT_LABEL_MAX,
	DEPLOYMENT_TEXT_MAX,
	DEPLOYMENT_URL_MAX,
	type Deployment,
	type DeploymentInput,
	type Digest,
	type DigestInput,
	type DigestItem,
	type DigestItemInput,
	NEEDS_YOU_CONTEXT_MAX,
	NEEDS_YOU_DESCRIPTION_MAX,
	NEEDS_YOU_LABEL_MAX,
	NEEDS_YOU_OPTIONS_MAX,
	type NeedsYouAnswer,
	type NeedsYouOption,
	type NeedsYouRecord,
	type NeedsYouSource,
	PULL_REQUESTS_MAX,
	type PullRequest,
	type PullRequestVia,
} from "../../protocol/model.ts";
import { isClosedPullRequest, parsePullRequestRef, pullRequestKey } from "../../protocol/pull-requests.ts";
import { lastMessageEntryId } from "../../pi-child/transcript.ts";
import { readArtifact } from "../../store/artifacts.ts";
import {
	leftNeedsYou,
	needsYouChanged,
	newDigestItemId,
	removeDeployment,
	renderGlobalDigest,
	setDeployment,
} from "../../store/digest.ts";
import type { DaemonContext } from "../context.ts";
import { actsHere } from "../lease/gate.ts";

const GLOBAL_DEBOUNCE_MS = 100;
const ROLLUP_EVENTS = new Set<HelmEvent["type"]>([
	"thread.state",
	"thread.created",
	"thread.archived",
	"digest.changed",
	"agent.changed",
	"task.changed",
]);
/** Events after which an agent's derived "In progress" (its active tasks) may have changed. */
const IN_PROGRESS_EVENTS = new Set<HelmEvent["type"]>([
	"thread.state",
	"thread.created",
	"thread.archived",
	"task.changed",
]);

function checkItem(item: unknown, where: string, needsYou = false): DigestItemInput {
	if (!item || typeof item !== "object") throw invalidParams(`${where} must be an object`);
	const i = item as Record<string, unknown>;
	if (typeof i.text !== "string" || i.text.trim().length === 0) throw invalidParams(`${where}.text is required`);
	for (const key of ["id", "threadId", "link"] as const) {
		if (i[key] !== undefined && typeof i[key] !== "string") throw invalidParams(`${where}.${key} must be a string`);
	}
	const out: DigestItemInput = { text: i.text };
	if (typeof i.id === "string") out.id = i.id;
	if (typeof i.threadId === "string") out.threadId = i.threadId;
	if (typeof i.link === "string") out.link = i.link;
	if (needsYou) {
		if (i.options !== undefined) {
			const options = checkOptions(i.options, `${where}.options`);
			if (options.length > 0) out.options = options;
		}
		if (i.allowText !== undefined) {
			if (typeof i.allowText !== "boolean") throw invalidParams(`${where}.allowText must be a boolean`);
			if (!i.allowText && !out.options) throw invalidParams(`${where}.allowText: false needs options to pick from`);
			if (!i.allowText) out.allowText = false;
		}
		if (out.options?.some((o) => o.openLink) && !out.link)
			throw invalidParams(`${where}: an openLink option needs the item's link`);
		if (i.context !== undefined) {
			if (typeof i.context !== "string") throw invalidParams(`${where}.context must be a string`);
			const context = i.context.trim();
			if (context.length > NEEDS_YOU_CONTEXT_MAX)
				throw invalidParams(`${where}.context is longer than ${NEEDS_YOU_CONTEXT_MAX} characters`);
			if (context) out.context = context;
		}
	}
	return out;
}

/**
 * Where a needs-you item added over this connection was asked (`DigestItem.source`): the
 * connection's thread and the newest message of its session (the assistant message that called
 * the tool). Undefined for connections without a thread (the CLI, the app).
 */
export function askedFrom(ctx: Pick<DaemonContext, "store">, threadId: string | undefined): NeedsYouSource | undefined {
	if (!threadId) return undefined;
	const source: NeedsYouSource = { threadId };
	const sessionFile = ctx.store.getThread(threadId)?.sessionFile;
	const entryId = sessionFile ? lastMessageEntryId(sessionFile) : undefined;
	if (entryId) source.entryId = entryId;
	return source;
}

/**
 * Needs-you options: objects with a short unique label, an optional description, and the
 * optional `recommended` and `openLink` flags.
 */
export function checkOptions(value: unknown, where: string): NeedsYouOption[] {
	if (!Array.isArray(value)) throw invalidParams(`${where} must be an array`);
	if (value.length > NEEDS_YOU_OPTIONS_MAX) throw invalidParams(`${where}: at most ${NEEDS_YOU_OPTIONS_MAX} options`);
	const seen = new Set<string>();
	let recommended = 0;
	return value.map((raw, n) => {
		const at = `${where}[${n}]`;
		if (!raw || typeof raw !== "object") throw invalidParams(`${at} must be an object with a label`);
		const o = raw as Record<string, unknown>;
		const label = typeof o.label === "string" ? o.label.replace(/\s+/g, " ").trim() : "";
		if (!label) throw invalidParams(`${at}.label is required`);
		if (label.length > NEEDS_YOU_LABEL_MAX)
			throw invalidParams(`${at}.label is longer than ${NEEDS_YOU_LABEL_MAX} characters`);
		const key = label.toLowerCase();
		if (seen.has(key)) throw invalidParams(`${at}.label "${label}" is used twice`);
		seen.add(key);
		const option: NeedsYouOption = { label };
		if (o.description !== undefined) {
			if (typeof o.description !== "string") throw invalidParams(`${at}.description must be a string`);
			const description = o.description.replace(/\s+/g, " ").trim();
			if (description.length > NEEDS_YOU_DESCRIPTION_MAX)
				throw invalidParams(`${at}.description is longer than ${NEEDS_YOU_DESCRIPTION_MAX} characters`);
			if (description) option.description = description;
		}
		if (o.recommended !== undefined) {
			if (typeof o.recommended !== "boolean") throw invalidParams(`${at}.recommended must be a boolean`);
			if (o.recommended) {
				recommended += 1;
				if (recommended > 1) throw invalidParams(`${where}: recommend at most one option`);
				option.recommended = true;
			}
		}
		if (o.openLink !== undefined) {
			if (typeof o.openLink !== "boolean") throw invalidParams(`${at}.openLink must be a boolean`);
			if (o.openLink) option.openLink = true;
		}
		return option;
	});
}

export function validateDigestInput(input: unknown): DigestInput {
	if (!input || typeof input !== "object") throw invalidParams("digest is required");
	const d = input as Record<string, unknown>;
	if (typeof d.headline !== "string") throw invalidParams("digest.headline must be a string");
	const out: DigestInput = { headline: d.headline };
	for (const key of ["needsYou", "inProgress", "done"] as const) {
		const list = d[key];
		if (list === undefined) continue;
		if (!Array.isArray(list)) throw invalidParams(`digest.${key} must be an array`);
		out[key] = list.map((item, i) => checkItem(item, `digest.${key}[${i}]`, key === "needsYou"));
	}
	return out;
}

/** An absolute http(s) URL, or an `InvalidParams` error saying what is wrong. */
export function checkDeploymentUrl(value: unknown, where = "url"): string {
	if (typeof value !== "string" || value.trim().length === 0) throw invalidParams(`${where} is required`);
	const url = value.trim();
	if (url.length > DEPLOYMENT_URL_MAX) throw invalidParams(`${where} is longer than ${DEPLOYMENT_URL_MAX} characters`);
	if (/\s/.test(url)) throw invalidParams(`${where} must not contain spaces`);
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		throw invalidParams(`${where} must be an absolute http(s) URL, e.g. https://example.com, got "${url}"`);
	}
	if (parsed.protocol !== "https:" && parsed.protocol !== "http:")
		throw invalidParams(`${where} must be an http(s) URL, got a ${parsed.protocol} URL`);
	if (!parsed.hostname) throw invalidParams(`${where} has no host`);
	return url;
}

function oneLineField(value: unknown, where: string, max: number): string | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "string") throw invalidParams(`${where} must be a string`);
	const text = value.replace(/\s+/g, " ").trim();
	if (text.length > max) throw invalidParams(`${where} is longer than ${max} characters`);
	return text || undefined;
}

export function validateDeploymentInput(input: unknown, where = "set"): DeploymentInput {
	if (!input || typeof input !== "object") throw invalidParams(`${where} must be an object with a url`);
	const d = input as Record<string, unknown>;
	const out: DeploymentInput = { url: checkDeploymentUrl(d.url, `${where}.url`) };
	const label = oneLineField(d.label, `${where}.label`, DEPLOYMENT_LABEL_MAX);
	const env = oneLineField(d.env, `${where}.env`, DEPLOYMENT_TEXT_MAX);
	const note = oneLineField(d.note, `${where}.note`, DEPLOYMENT_TEXT_MAX);
	if (label) out.label = label;
	if (env) out.env = env;
	if (note) out.note = note;
	return out;
}

/** A checked `digest.pullRequest` set: the PR it names and the optional fields. */
export interface PullRequestSet {
	repo: string;
	number: number;
	url: string;
	threadId?: string;
	taskId?: string;
	note?: string;
}

export function validatePullRequestInput(input: unknown, where = "set"): PullRequestSet {
	if (!input || typeof input !== "object") throw invalidParams(`${where} must be an object with a url`);
	const d = input as Record<string, unknown>;
	const r = parsePullRequestRef({
		...(typeof d.url === "string" ? { url: d.url } : {}),
		...(typeof d.repo === "string" ? { repo: d.repo } : {}),
		...(typeof d.number === "number" ? { number: d.number } : {}),
	});
	if (!r)
		throw invalidParams(
			`${where} needs a GitHub pull request: url https://github.com/<owner>/<name>/pull/<number>, or repo "owner/name" and number`,
		);
	const out: PullRequestSet = { ...r };
	const threadId = oneLineField(d.threadId, `${where}.threadId`, 200);
	const taskId = oneLineField(d.taskId, `${where}.taskId`, 200);
	const note = oneLineField(d.note, `${where}.note`, DEPLOYMENT_TEXT_MAX);
	if (threadId) out.threadId = threadId;
	if (taskId) out.taskId = taskId;
	if (note) out.note = note;
	return out;
}

/**
 * `pulls` with `set` registered: an entry with the same key gets the new thread, task and note (and
 * `via: "tool"` wins over `detected`); a new one goes on top, unpolled. Over `PULL_REQUESTS_MAX`,
 * the oldest merged or closed entry goes first, else the oldest.
 */
export function registerPullRequest(
	pulls: readonly PullRequest[] | undefined,
	set: PullRequestSet,
	via: PullRequestVia,
	now: string,
): { pullRequests: PullRequest[]; pullRequest: PullRequest } {
	const key = pullRequestKey(set);
	const list = [...(pulls ?? [])];
	const at = list.findIndex((p) => pullRequestKey(p) === key);
	if (at !== -1) {
		const p: PullRequest = { ...list[at]! };
		if (set.threadId) p.threadId = set.threadId;
		if (set.taskId) p.taskId = set.taskId;
		if (set.note) p.note = set.note;
		if (via === "tool") p.via = "tool";
		list[at] = p;
		return { pullRequests: list, pullRequest: p };
	}
	const p: PullRequest = {
		repo: set.repo,
		number: set.number,
		url: set.url,
		via,
		state: "open",
		attention: "unknown",
		registeredAt: now,
	};
	if (set.threadId) p.threadId = set.threadId;
	if (set.taskId) p.taskId = set.taskId;
	if (set.note) p.note = set.note;
	const out = [p, ...list];
	while (out.length > PULL_REQUESTS_MAX) {
		const closed = out.findLastIndex((x) => x !== p && isClosedPullRequest(x));
		out.splice(closed === -1 ? out.length - 1 : closed, 1);
	}
	return { pullRequests: out, pullRequest: p };
}

const byDaemon = new WeakMap<DaemonContext, Digests>();

/** The supervisor's `Digests` of this helmd (for plugins that add helmd-owned items), if it runs. */
export function digestsOf(ctx: DaemonContext): Digests | undefined {
	return byDaemon.get(ctx);
}

export class Digests {
	private readonly ctx: DaemonContext;
	private timer: NodeJS.Timeout | undefined;
	private readonly off: () => void;
	/** Agents whose "In progress" is re-derived on the next microtask. */
	private readonly stale = new Set<string>();

	constructor(ctx: DaemonContext) {
		this.ctx = ctx;
		byDaemon.set(ctx, this);
		this.off = ctx.onEvent((event) => {
			if (ROLLUP_EVENTS.has(event.type)) this.scheduleGlobal();
			if (IN_PROGRESS_EVENTS.has(event.type) && "agentId" in event && event.agentId)
				this.refreshInProgress(event.agentId);
		});
	}

	/**
	 * Re-derive an agent's "In progress" from its tasks (or every agent's) and publish
	 * `digest.changed` when it differs (else only re-render DIGEST.md). Batched: an event burst writes the digest once.
	 */
	refreshInProgress(agentId?: string): void {
		const ids = agentId ? [agentId] : this.ctx.store.listAgents().map((c) => c.id);
		const first = this.stale.size === 0;
		for (const id of ids) this.stale.add(id);
		if (!first) return;
		queueMicrotask(() => {
			const due = [...this.stale];
			this.stale.clear();
			for (const id of due) {
				try {
					if (!this.ctx.store.getAgent(id)) continue;
					// An agent this machine does not act for (shared home): its digest is its holder's to write.
					if (!actsHere(this.ctx, id)) continue;
					const current = this.ctx.store.getDigest(id);
					const next = this.ctx.store.derivedInProgress(id);
					if (JSON.stringify(next) !== JSON.stringify(current.inProgress)) this.set(id, current, false);
					// DIGEST.md lists done tasks' outcomes, which change without changing "In progress".
					else this.ctx.store.rewriteAgentDigestMd(id);
				} catch (error) {
					this.ctx.log.error(`could not refresh the digest of ${id}`, error);
				}
			}
		});
	}

	/**
	 * Replace an agent's digest and publish `digest.changed`. `fromAgent` (default true): the
	 * input is the agent's, so needs-you items keep `askedAt` and `answer` from the stored digest.
	 * Needs-you items that left the open list are recorded (`NeedsYouRecord`) and listed in the
	 * event's `resolved`; `how` says how they left (default: a whole-digest replacement). `source`:
	 * where an agent's input was written (`askedFrom`), for its new and reworded needs-you items.
	 */
	set(
		agentId: string,
		input: DigestInput | Digest,
		fromAgent = true,
		how: { via: "needsYou" | "digest"; dropped?: ReadonlySet<string> } = { via: "digest" },
		source?: NeedsYouSource,
	): Digest {
		const before = this.ctx.store.getDigest(agentId);
		const digest = this.ctx.store.setDigest(agentId, input, source ? { fromAgent, source } : { fromAgent });
		this.markCovered(agentId, digest);
		const resolved = leftNeedsYou(agentId, before, digest, how);
		if (resolved.length > 0) {
			try {
				this.ctx.store.recordNeedsYou(agentId, resolved);
			} catch (error) {
				// The digest is written; a lost record only makes an old card say "closed".
				this.ctx.log.error("could not record resolved needs-you items", error);
			}
		}
		this.ctx.publish({
			type: "digest.changed",
			agentId,
			digest,
			needsYouChanged: needsYouChanged(before, digest),
			...(resolved.length > 0 ? { resolved } : {}),
		});
		return digest;
	}

	/**
	 * Stamp the feed reply a turn ended with (`NeedsYouSource.replySeq`) on the needs-you items that
	 * turn asked: those whose source names `threadId` and changed since `before` (the digest when
	 * the turn started), not stamped yet. Publishes `digest.changed` when it stamps any.
	 */
	stampReply(agentId: string, threadId: string, replySeq: number, before: Digest): void {
		const was = new Map(before.needsYou.map((item) => [item.id, item.source]));
		const current = this.ctx.store.getDigest(agentId);
		let stamped = false;
		const needsYou = current.needsYou.map((item) => {
			const source = item.source;
			if (!source || source.threadId !== threadId || source.replySeq !== undefined) return item;
			const prev = was.get(item.id);
			if (prev && prev.threadId === source.threadId && prev.entryId === source.entryId) return item;
			stamped = true;
			return { ...item, source: { ...source, replySeq } };
		});
		if (stamped) this.set(agentId, { ...current, needsYou }, false);
	}

	/** An agent's digest as stored. */
	current(agentId: string): Digest {
		return this.ctx.store.getDigest(agentId);
	}

	/** How an agent's needs-you items ended (or every active agent's), oldest first. */
	history(agentId: string | undefined): NeedsYouRecord[] {
		const store = this.ctx.store;
		if (agentId) return store.needsYouHistory(agentId);
		return store
			.listAgents()
			.flatMap((c) => store.needsYouHistory(c.id))
			.sort((a, b) => a.resolvedAt.localeCompare(b.resolvedAt));
	}

	/**
	 * Add or resolve one needs-you item. A resolved item leaves the list (it does not go to `done`,
	 * which holds outcomes); `drop` records it as dropped instead of resolved.
	 */
	needsYou(
		agentId: string,
		change: { add?: DigestItemInput; resolve?: string; drop?: boolean },
		source?: NeedsYouSource,
	): { digest: Digest; itemId?: string } {
		if (!change.add && !change.resolve) throw invalidParams("pass add or resolve");
		const current = this.ctx.store.getDigest(agentId);
		const next: Digest = {
			...current,
			needsYou: [...current.needsYou],
			done: [...current.done],
		};
		let itemId: string | undefined;
		if (change.resolve) {
			const index = next.needsYou.findIndex((item) => item.id === change.resolve);
			if (index === -1) throw notFound(`needs-you item ${change.resolve}`);
			next.needsYou.splice(index, 1);
		}
		if (change.add) {
			const add = checkItem(change.add, "add", true);
			itemId = add.id && add.id.length > 0 ? add.id : newDigestItemId();
			next.needsYou = next.needsYou.filter((item) => item.id !== itemId);
			next.needsYou.push({ ...add, id: itemId, text: add.text.trim() });
		}
		// Owned fields of the other items come from the stored digest (fromAgent).
		const dropped = new Set(change.resolve && change.drop ? [change.resolve] : []);
		const digest = this.set(agentId, next, true, { via: "needsYou", dropped }, source);
		return itemId ? { digest, itemId } : { digest };
	}

	/**
	 * Put one item on top of `done` (newest first; the store keeps the first `DIGEST_DONE_MAX`).
	 * An existing item with the same id or text moves to the top instead of showing twice.
	 * `headline` replaces the headline in the same write.
	 */
	done(agentId: string, change: { add: unknown; headline?: unknown }): { digest: Digest; itemId: string } {
		if (change.add === undefined) throw invalidParams("add is required");
		const add = checkItem(change.add, "add");
		if (change.headline !== undefined && typeof change.headline !== "string")
			throw invalidParams("headline must be a string");
		const text = add.text.replace(/\s+/g, " ").trim();
		const current = this.ctx.store.getDigest(agentId);
		const same = current.done.find((item) => (add.id ? item.id === add.id : item.text.trim() === text));
		const itemId = add.id || same?.id || newDigestItemId();
		const item: DigestItemInput = { id: itemId, text };
		const threadId = add.threadId ?? same?.threadId;
		const link = add.link ?? same?.link;
		if (threadId) item.threadId = threadId;
		if (link) item.link = link;
		const next: Digest = {
			...current,
			done: [
				item as DigestItem,
				...current.done.filter((i) => i.id !== itemId && (add.id !== undefined || i.text.trim() !== text)),
			],
		};
		if (typeof change.headline === "string") next.headline = change.headline;
		// As stored (fromAgent false): the needs-you items and their helmd-owned fields stay as they are.
		return { digest: this.set(agentId, next, false), itemId };
	}

	/** Set (replace by label, else URL) or remove (by label or URL) one deployment. */
	deployment(
		agentId: string,
		change: { set?: unknown; remove?: unknown },
	): { digest: Digest; deployment?: Deployment; removed?: boolean } {
		if ((change.set === undefined) === (change.remove === undefined)) throw invalidParams("pass set or remove");
		const current = this.ctx.store.getDigest(agentId);
		const next: Digest = { ...current };
		const result: { deployment?: Deployment; removed?: boolean } = {};
		if (change.set !== undefined) {
			const { deployments, deployment } = setDeployment(current.deployments, validateDeploymentInput(change.set));
			next.deployments = deployments;
			result.deployment = deployment;
		} else {
			if (typeof change.remove !== "string" || !change.remove.trim())
				throw invalidParams("remove must be a deployment's label or URL");
			const { deployments, removed } = removeDeployment(current.deployments, change.remove);
			if (!removed) return { digest: current, removed };
			next.deployments = deployments;
			result.removed = true;
		}
		if (next.deployments?.length === 0) delete next.deployments;
		return { digest: this.set(agentId, next, false), ...result };
	}

	/**
	 * Register (`set`) or stop tracking (`remove`, by URL or `owner/name#number`) one pull request,
	 * or `dismiss` its open needs-you item ("Not now"). Stopping and dismissing take the item off the
	 * list (dropped); a dismissed one comes back only on a new signal (`PullRequest.notified` stays).
	 */
	pullRequest(
		agentId: string,
		change: { set?: unknown; remove?: unknown; dismiss?: unknown },
		options: { via?: PullRequestVia; threadId?: string } = {},
	): { digest: Digest; pullRequest?: PullRequest; removed?: boolean; dismissed?: boolean } {
		const given = [change.set, change.remove, change.dismiss].filter((v) => v !== undefined).length;
		if (given !== 1) throw invalidParams("pass one of set, remove and dismiss");
		const current = this.ctx.store.getDigest(agentId);
		if (change.dismiss !== undefined) {
			const r = typeof change.dismiss === "string" ? parsePullRequestRef(change.dismiss) : undefined;
			if (!r) throw invalidParams("dismiss must be a pull request's URL or owner/name#number");
			const key = pullRequestKey(r);
			const at = (current.pullRequests ?? []).findIndex((p) => pullRequestKey(p) === key);
			const pr = current.pullRequests?.[at];
			const item = pr?.itemId ? current.needsYou.find((i) => i.id === pr.itemId) : undefined;
			if (!pr || !item) return { digest: current, dismissed: false };
			const pullRequests = [...(current.pullRequests ?? [])];
			const next: PullRequest = { ...pr };
			delete next.itemId;
			pullRequests[at] = next;
			const digest: Digest = { ...current, pullRequests, needsYou: current.needsYou.filter((i) => i !== item) };
			return {
				digest: this.set(agentId, digest, false, { via: "needsYou", dropped: new Set([item.id]) }),
				dismissed: true,
			};
		}
		if (change.set !== undefined) {
			const set = validatePullRequestInput(change.set);
			if (!set.threadId && options.threadId) set.threadId = options.threadId;
			const now = new Date(this.ctx.clock.now()).toISOString();
			const { pullRequests, pullRequest } = registerPullRequest(current.pullRequests, set, options.via ?? "tool", now);
			return { digest: this.set(agentId, { ...current, pullRequests }, false), pullRequest };
		}
		if (typeof change.remove !== "string")
			throw invalidParams("remove must be a pull request's URL or owner/name#number");
		const r = parsePullRequestRef(change.remove);
		if (!r) throw invalidParams("remove must be a pull request's URL or owner/name#number");
		const key = pullRequestKey(r);
		const gone = current.pullRequests?.find((p) => pullRequestKey(p) === key);
		if (!gone) return { digest: current, removed: false };
		const pullRequests = (current.pullRequests ?? []).filter((p) => p !== gone);
		const next: Digest = { ...current, pullRequests };
		if (pullRequests.length === 0) delete next.pullRequests;
		const item = gone.itemId ? next.needsYou.find((i) => i.id === gone.itemId) : undefined;
		if (item) next.needsYou = next.needsYou.filter((i) => i !== item);
		const dropped = new Set(item ? [item.id] : []);
		return { digest: this.set(agentId, next, false, { via: "needsYou", dropped }), removed: true };
	}

	/**
	 * Apply the poller's change to one agent's digest as stored (`src/daemon/pulls`): `change` gets a
	 * copy and returns the next digest, or undefined for no change (nothing written, no event).
	 * `dropped` names the needs-you items it took off as no longer needed (the rest resolved).
	 */
	updatePullRequests(
		agentId: string,
		change: (digest: Digest) => { digest: Digest; dropped?: ReadonlySet<string> } | undefined,
	): Digest | undefined {
		const current = this.ctx.store.getDigest(agentId);
		const copy: Digest = {
			...current,
			needsYou: current.needsYou.map((i) => ({ ...i })),
			...(current.pullRequests ? { pullRequests: current.pullRequests.map((p) => ({ ...p })) } : {}),
		};
		const next = change(copy);
		if (!next) return undefined;
		if (next.digest.pullRequests?.length === 0) delete next.digest.pullRequests;
		return this.set(agentId, next.digest, false, { via: "needsYou", dropped: next.dropped ?? new Set() });
	}

	/**
	 * Record the user's answer on an open needs-you item (after it was delivered). Returns undefined
	 * when the item is gone (the agent resolved it meanwhile): nothing to mark.
	 */
	markAnswered(
		agentId: string,
		itemId: string,
		answer: NeedsYouAnswer,
	): { digest: Digest; item: DigestItem } | undefined {
		const current = this.ctx.store.getDigest(agentId);
		const index = current.needsYou.findIndex((item) => item.id === itemId);
		if (index === -1) return undefined;
		// An answer takes the item off the parked list: it shows as answered, waiting for the agent.
		const item: DigestItem = { ...current.needsYou[index]!, answer };
		delete item.parkedAt;
		const needsYou = current.needsYou.map((it, i) => (i === index ? item : it));
		const digest = this.set(agentId, { ...current, needsYou }, false);
		return { digest, item: digest.needsYou.find((i) => i.id === itemId) ?? item };
	}

	/**
	 * Park (`parked`) or unpark an open needs-you item: sets or clears `parkedAt`. Undefined when the
	 * item is not open. Already in that state: nothing is written and no event is published.
	 */
	park(agentId: string, itemId: string, parked: boolean): { digest: Digest; item: DigestItem } | undefined {
		const current = this.ctx.store.getDigest(agentId);
		const item = current.needsYou.find((i) => i.id === itemId);
		if (!item) return undefined;
		if (Boolean(item.parkedAt) === parked) return { digest: current, item };
		return this.updateItem(agentId, itemId, (it) => {
			if (parked) it.parkedAt = new Date().toISOString();
			else delete it.parkedAt;
			return it;
		});
	}

	/**
	 * Mark the tasks the open items ask about (`Task.coveredByNeedsYou`, stored on the task so it
	 * survives the item and a restart, and costs no history): an item's thread id, or the thread
	 * ids of the artifact it links. The app shows no delivered row for a marked task.
	 */
	private markCovered(agentId: string, digest: Digest): void {
		try {
			const ids = new Set<string>();
			for (const item of digest.needsYou) {
				if (item.threadId) ids.add(item.threadId);
				if (item.source?.threadId) ids.add(item.source.threadId);
				const target = item.link ? parseArtifactLink(item.link) : undefined;
				if (target?.agentId !== agentId) continue;
				const artifact = readArtifact(this.ctx.store.agentPaths(agentId), target.id);
				for (const v of artifact?.versions ?? []) if (v.threadId) ids.add(v.threadId);
			}
			const marked = [];
			for (const id of ids) {
				const task = this.ctx.store.getTask(id);
				if (task?.agentId !== agentId || task.coveredByNeedsYou) continue;
				marked.push(this.ctx.store.updateTask(id, { coveredByNeedsYou: true }));
			}
			if (marked.length > 0) this.ctx.publish({ type: "task.changed", agentId, tasks: marked });
		} catch (error) {
			this.ctx.log.error("could not mark tasks covered by needs-you items", error);
		}
	}

	/**
	 * Add a needs-you item that carries a proposed command (`command.propose`). The command is a
	 * helmd-owned field, so it goes in as stored state, not as an agent's input.
	 */
	addCommandItem(agentId: string, item: DigestItem): Digest {
		const current = this.ctx.store.getDigest(agentId);
		const needsYou = [...current.needsYou.filter((i) => i.id !== item.id), item];
		return this.set(agentId, { ...current, needsYou }, false);
	}

	/**
	 * Change an open item in place (a command's run): `change` gets a copy of the item and returns the
	 * new one. Undefined when the item is no longer open.
	 */
	updateItem(
		agentId: string,
		itemId: string,
		change: (item: DigestItem) => DigestItem,
	): { digest: Digest; item: DigestItem } | undefined {
		const current = this.ctx.store.getDigest(agentId);
		const index = current.needsYou.findIndex((item) => item.id === itemId);
		if (index === -1) return undefined;
		const item = change(structuredClone(current.needsYou[index]!));
		const needsYou = current.needsYou.map((it, i) => (i === index ? item : it));
		const digest = this.set(agentId, { ...current, needsYou }, false);
		return { digest, item: digest.needsYou.find((i) => i.id === itemId) ?? item };
	}

	/**
	 * Take an open item off the list as stored (helmd-owned fields kept), recorded as dropped when
	 * `drop`, else resolved. Undefined when it is not open.
	 */
	closeItem(agentId: string, itemId: string, drop: boolean, last?: DigestItem): Digest | undefined {
		const current = this.ctx.store.getDigest(agentId);
		const index = current.needsYou.findIndex((item) => item.id === itemId);
		if (index === -1) return undefined;
		// Written as stored first, so the record keeps the item's last state.
		const item = last ?? current.needsYou[index]!;
		const before = { ...current, needsYou: current.needsYou.map((it, i) => (i === index ? item : it)) };
		if (last) this.ctx.store.setDigest(agentId, before, { fromAgent: false });
		const next: Digest = {
			...before,
			needsYou: before.needsYou.filter((_, i) => i !== index),
		};
		return this.set(agentId, next, false, { via: "needsYou", dropped: drop ? new Set([itemId]) : new Set() });
	}

	get(agentId: string | undefined): DigestGetResult {
		const store = this.ctx.store;
		if (agentId) {
			const agent = store.getAgent(agentId);
			if (!agent) throw notFound(`agent ${agentId}`);
			return { agents: [store.agentDigest(agent)], markdown: store.readAgentDigestMarkdown(agentId) };
		}
		const agents = store.agentDigests();
		return { agents, markdown: renderGlobalDigest(agents) };
	}

	scheduleGlobal(): void {
		if (this.timer) return;
		this.timer = setTimeout(() => {
			this.timer = undefined;
			this.writeGlobal();
		}, GLOBAL_DEBOUNCE_MS);
		this.timer.unref();
	}

	writeGlobal(): void {
		try {
			this.ctx.store.writeGlobalDigest();
		} catch (error) {
			this.ctx.log.error("could not write the global digest", error);
		}
	}

	dispose(): void {
		this.off();
		if (this.timer) clearTimeout(this.timer);
		this.timer = undefined;
		this.writeGlobal();
	}
}
