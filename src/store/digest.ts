/**
 * Digest normalization and Markdown rendering (per agent and global). Pure functions; the
 * store writes the results.
 */

import { randomUUID } from "node:crypto";
import {
	type AgentDigest,
	type CommandProposal,
	DEPLOYMENTS_MAX,
	type Deployment,
	type DeploymentInput,
	DIGEST_DONE_MAX,
	DIGEST_HEADLINE_MAX,
	type Digest,
	type DigestInput,
	type DigestItem,
	type DigestItemInput,
	type NeedsYouAnswer,
	type NeedsYouRecord,
	type NeedsYouSource,
	type PullRequest,
} from "../protocol/model.ts";
import { formatPullRequest } from "../protocol/pull-requests.ts";
import type { Task } from "../protocol/tasks.ts";

export function emptyDigest(now = new Date().toISOString()): Digest {
	return { headline: "", needsYou: [], inProgress: [], done: [], updatedAt: now };
}

export function newDigestItemId(): string {
	return randomUUID().slice(0, 8);
}

/**
 * Item fields helmd owns (`askedAt`, `answer`, `command`, `source`): only taken from a stored
 * digest, never from an agent's input.
 */
type StoredItem = DigestItemInput &
	Partial<
		Pick<
			DigestItem,
			"askedAt" | "parkedAt" | "answer" | "command" | "source" | "elicitation" | "pullRequest" | "computer" | "merge"
		>
	>;

function copyCommand(command: CommandProposal): CommandProposal {
	const out: CommandProposal = { ...command };
	if (command.run) out.run = { ...command.run };
	if (command.declined) out.declined = { ...command.declined };
	return out;
}

function normalizeItems(items: StoredItem[] | undefined, keepOwned: boolean): DigestItem[] {
	return (items ?? [])
		.filter((item) => typeof item.text === "string" && item.text.trim().length > 0)
		.map((item) => {
			const out: DigestItem = {
				id: item.id && item.id.length > 0 ? item.id : newDigestItemId(),
				text: item.text.trim(),
			};
			if (item.threadId) out.threadId = item.threadId;
			if (item.link) out.link = item.link;
			if (Array.isArray(item.options) && item.options.length > 0) out.options = item.options.map((o) => ({ ...o }));
			if (item.allowText === false && out.options) out.allowText = false;
			if (typeof item.context === "string" && item.context.trim()) out.context = item.context.trim();
			if (keepOwned && item.source) out.source = { ...item.source };
			if (keepOwned && item.askedAt) out.askedAt = item.askedAt;
			if (keepOwned && item.parkedAt) out.parkedAt = item.parkedAt;
			if (keepOwned && item.answer) out.answer = { ...item.answer };
			if (keepOwned && item.command) out.command = copyCommand(item.command);
			if (keepOwned && item.elicitation) out.elicitation = { ...item.elicitation };
			if (keepOwned && item.pullRequest) out.pullRequest = { ...item.pullRequest };
			if (keepOwned && item.computer) out.computer = { ...item.computer };
			if (keepOwned && item.merge) out.merge = { ...item.merge };
			return out;
		});
}

/**
 * Needs-you items keep what helmd knows about them across a digest replacement: when the item
 * was asked, its options when the new input leaves them out, and the user's answer as long as the
 * question is the same (a reworded item is a new question and drops the answer). New items are
 * stamped with `now`. `source` (where this input was written) goes on new and reworded items;
 * an unchanged item keeps where it was first asked.
 */
function carryNeedsYou(
	items: DigestItem[],
	previous: DigestItem[] | undefined,
	now: string,
	source: NeedsYouSource | undefined,
): DigestItem[] {
	const before = new Map((previous ?? []).map((item) => [item.id, item]));
	const ids = new Set(items.map((item) => item.id));
	return items.map((item) => {
		const prev = before.get(item.id);
		const out: DigestItem = { ...item };
		delete out.source;
		// Parked is the user's, never the agent's input: kept on the same id (reworded or not), and on
		// a re-added item with the same text (new id) while the old one is parked.
		delete out.parkedAt;
		if (!prev) {
			const twin = (previous ?? []).find((p) => p.parkedAt && p.text === item.text && !ids.has(p.id));
			if (twin) out.parkedAt = twin.parkedAt!;
			out.askedAt ??= now;
			if (source) out.source = { ...source };
			return out;
		}
		out.askedAt = prev.askedAt ?? item.askedAt ?? now;
		if (prev.parkedAt) out.parkedAt = prev.parkedAt;
		const where = prev.text === item.text ? (prev.source ?? source) : (source ?? prev.source);
		if (where) out.source = { ...where };
		if (!out.options && prev.options) out.options = prev.options.map((o) => ({ ...o }));
		if (out.context === undefined && prev.context) out.context = prev.context;
		if (out.allowText === undefined && prev.allowText === false && out.options) out.allowText = false;
		if (prev.answer && prev.text === item.text) out.answer = { ...prev.answer };
		else delete out.answer;
		// A proposed command stays what it is, whatever the agent's digest says (keyed by id).
		if (prev.command) out.command = copyCommand(prev.command);
		// So does an MCP elicitation (helmd-owned, set by elicitation.open): its link, options and
		// answer field are how the user's answer maps to the server's result, so an agent's rewrite
		// (or a copy that lost `openLink`) does not change them.
		if (prev.elicitation) {
			out.elicitation = { ...prev.elicitation };
			if (prev.link) out.link = prev.link;
			else delete out.link;
			if (prev.options) out.options = prev.options.map((o) => ({ ...o }));
			else delete out.options;
			if (prev.allowText === false) out.allowText = false;
			else delete out.allowText;
			if (prev.context) out.context = prev.context;
			else delete out.context;
		} else delete out.elicitation;
		// A computer-use approval card is helmd's (src/daemon/computer): its options stay the card's.
		if (prev.computer) {
			out.computer = { ...prev.computer };
			if (prev.options) out.options = prev.options.map((o) => ({ ...o }));
			if (prev.allowText === false) out.allowText = false;
			if (prev.context) out.context = prev.context;
		} else delete out.computer;
		// A merge offer (src/daemon/merge) belongs to the question it was made with: a reworded item, or
		// one without its option, offers none. One under way stays, so its end is shown.
		const offered = prev.text === item.text && out.options?.some((o) => o.label === prev.merge?.option);
		if (prev.merge && (offered || prev.merge.state === "merging")) out.merge = { ...prev.merge };
		else delete out.merge;
		// A pull request's item is the poller's (src/daemon/pulls): its payload and link stay.
		if (prev.pullRequest) {
			out.pullRequest = { ...prev.pullRequest };
			if (prev.link) out.link = prev.link;
		} else delete out.pullRequest;
		return out;
	});
}

/**
 * The outcomes of a `done` list: without the needs-you items and proposed-command cards that
 * helmd used to move there when they were resolved (an item with an `answer` or a `command`).
 * Those now just leave the needs-you list; digest.json files written before keep them, so the
 * list is filtered wherever it is read or written.
 */
export function outcomesOnly(items: DigestItem[]): DigestItem[] {
	return items.filter((item) => item.answer === undefined && item.command === undefined);
}

/**
 * Apply the digest rules: one-line headline of at most 100 chars, ids assigned, at most 10 done.
 * `done` holds outcomes without a task (see `outcomesOnly`), newest first (agents write it that
 * way, and `digest.done` puts new items on top), so a longer list keeps its first 10. (Before the order was written down
 * this kept the last 10, which dropped the newest items of an agent's newest-first list.)
 * With `previous` (the stored digest), the input is an agent's and helmd-owned needs-you fields
 * come from `previous` (see `carryNeedsYou`); without it, the input is a stored digest and is
 * kept as it is.
 */
export function normalizeDigest(
	input: DigestInput | Digest,
	now = new Date().toISOString(),
	previous?: Digest,
	source?: NeedsYouSource,
): Digest {
	let headline = (input.headline ?? "").replace(/\s+/g, " ").trim();
	if (headline.length > DIGEST_HEADLINE_MAX) headline = `${headline.slice(0, DIGEST_HEADLINE_MAX - 1)}…`;
	const fromStore = previous === undefined;
	const needsYou = normalizeItems(input.needsYou, fromStore);
	const digest: Digest = {
		headline,
		needsYou: fromStore ? needsYou : carryNeedsYou(needsYou, previous.needsYou, now, source),
		inProgress: normalizeItems(input.inProgress, false),
		done: outcomesOnly(normalizeItems(input.done, true)).slice(0, DIGEST_DONE_MAX),
		updatedAt: now,
	};
	// Deployments are helmd's: an agent's digest never sets them, so they come from `previous`.
	const deployments = fromStore ? (input as Partial<Digest>).deployments : previous.deployments;
	if (Array.isArray(deployments) && deployments.length > 0) digest.deployments = deployments.map((d) => ({ ...d }));
	// So are pull requests (`digest.pullRequest`, the detector and the poller).
	const pulls = fromStore ? (input as Partial<Digest>).pullRequests : previous.pullRequests;
	if (Array.isArray(pulls) && pulls.length > 0) digest.pullRequests = pulls.map((p) => ({ ...p }));
	return digest;
}

// ------------------------------------------------------------------ deployments

/** The key a deployment replaces by: its label (case-insensitive), else its URL. */
export function deploymentKey(d: Pick<Deployment, "url" | "label">): string {
	return d.label ? `label:${d.label.toLowerCase()}` : `url:${d.url}`;
}

/** Whether `ref` (a label or a URL) names `d`. */
function names(d: Deployment, ref: string): boolean {
	const r = ref.trim();
	return d.url === r || (d.label !== undefined && d.label.toLowerCase() === r.toLowerCase());
}

/**
 * `deployments` with `input` set: the entry with the same key is replaced in place (an unlabeled
 * entry with the same URL is also taken over by a labeled one), a new one goes last, and the
 * oldest are dropped past `DEPLOYMENTS_MAX`. The input must be validated already.
 */
export function setDeployment(
	deployments: readonly Deployment[] | undefined,
	input: DeploymentInput,
	now = new Date().toISOString(),
): { deployments: Deployment[]; deployment: Deployment } {
	const deployment: Deployment = { url: input.url, updatedAt: now };
	if (input.label) deployment.label = input.label;
	if (input.env) deployment.env = input.env;
	if (input.note) deployment.note = input.note;
	const key = deploymentKey(deployment);
	const replaces = (d: Deployment) => deploymentKey(d) === key || (!d.label && d.url === deployment.url);
	const list = [...(deployments ?? [])];
	const at = list.findIndex(replaces);
	const out = list.filter((d) => !replaces(d));
	out.splice(at === -1 ? out.length : Math.min(at, out.length), 0, deployment);
	while (out.length > DEPLOYMENTS_MAX) {
		const others = out.filter((d) => d !== deployment);
		const oldest = others.reduce((o, d) => (d.updatedAt < o.updatedAt ? d : o));
		out.splice(out.indexOf(oldest), 1);
	}
	return { deployments: out, deployment };
}

/** `deployments` without the entries `ref` (a label or a URL) names. */
export function removeDeployment(
	deployments: readonly Deployment[] | undefined,
	ref: string,
): { deployments: Deployment[]; removed: boolean } {
	const list = deployments ?? [];
	const out = list.filter((d) => !names(d, ref));
	return { deployments: out, removed: out.length !== list.length };
}

/** "prod: https://… (Cloudflare Workers) — note". */
export function formatDeployment(d: Deployment): string {
	const env = d.env ? ` (${d.env})` : "";
	const note = d.note ? ` — ${d.note}` : "";
	return `${d.label ? `${d.label}: ` : ""}${d.url}${env}${note}`;
}

function renderDeployments(deployments: readonly Deployment[] | undefined): string[] {
	if (!deployments?.length) return [];
	return [
		"## Live at",
		"",
		...deployments.map((d) => {
			const env = d.env ? ` (${d.env})` : "";
			const note = d.note ? ` — ${d.note}` : "";
			return `- ${d.label ? `${d.label}: ` : ""}<${d.url}>${env}${note}`;
		}),
		"",
	];
}

/** "Live: prod <url> · docs <url>" for the roll-up line (empty without deployments). */
export function deploymentsLine(deployments: readonly Deployment[] | undefined): string {
	if (!deployments?.length) return "";
	return `Live: ${deployments.map((d) => (d.label ? `${d.label} <${d.url}>` : `<${d.url}>`)).join(" · ")}`;
}

function renderPullRequests(pulls: readonly PullRequest[] | undefined): string[] {
	if (!pulls?.length) return [];
	return ["## Pull requests", "", ...pulls.map((p) => `- ${formatPullRequest(p)}`), ""];
}

/** Whether the needs-you lists differ (by id and text). */
export function needsYouChanged(a: Digest, b: Digest): boolean {
	if (a.needsYou.length !== b.needsYou.length) return true;
	return a.needsYou.some((item, i) => item.id !== b.needsYou[i]?.id || item.text !== b.needsYou[i]?.text);
}

/**
 * Records of the needs-you items that `before` had open and `after` does not (see
 * `NeedsYouRecord`). `via: "needsYou"`: the agent resolved one item, dropped when `dropped`
 * names it. `via: "digest"`: a whole-digest replacement; an item it lists as done (by id or text)
 * or that the user had answered counts as resolved, any other as dropped.
 */
export function leftNeedsYou(
	agentId: string,
	before: Digest,
	after: Digest,
	options: { via: NeedsYouRecord["via"]; dropped?: ReadonlySet<string>; now?: string },
): NeedsYouRecord[] {
	const still = new Set(after.needsYou.map((i) => i.id));
	const doneIds = new Set(after.done.map((i) => i.id));
	const doneTexts = new Set(after.done.map((i) => i.text));
	const now = options.now ?? new Date().toISOString();
	return before.needsYou
		.filter((item) => !still.has(item.id))
		.map((item) => {
			const resolved =
				options.via === "needsYou"
					? !options.dropped?.has(item.id)
					: doneIds.has(item.id) || doneTexts.has(item.text) || item.answer !== undefined;
			const record: NeedsYouRecord = {
				agentId,
				itemId: item.id,
				text: item.text,
				outcome: resolved ? "resolved" : "dropped",
				via: options.via,
				resolvedAt: now,
			};
			if (item.answer) record.answer = { ...item.answer };
			if (item.command) record.command = copyCommand(item.command);
			if (item.askedAt) record.askedAt = item.askedAt;
			return record;
		});
}

/** Short label of an answer: "Option — text", "Option", or the text. */
export function answerSummary(answer: Pick<NeedsYouAnswer, "option" | "text">): string {
	const text = answer.text?.replace(/\s+/g, " ").trim() ?? "";
	if (answer.option && text) return `${answer.option} — ${text}`;
	return answer.option ?? text;
}

/** " — proposed command", ", running", ", exit 0"; empty for other items. */
function commandNote(command: CommandProposal | undefined): string {
	if (!command) return "";
	const run = command.run;
	if (!run) return " — proposed command";
	return run.exitCode === undefined ? " — proposed command, running" : ` — proposed command, exit ${run.exitCode}`;
}

function renderItem(item: DigestItem): string {
	const refs = [item.threadId ? `\`${item.threadId}\`` : "", item.link ? `<${item.link}>` : ""].filter(Boolean);
	const answered = item.answer ? ` — answered: ${answerSummary(item.answer)}` : commandNote(item.command);
	const parked = item.parkedAt ? " — parked by the user (set aside: do not re-ask or chase it)" : "";
	return `- ${item.text}${refs.length ? ` (${refs.join(", ")})` : ""}${answered}${parked}`;
}

/**
 * An agent's recent outcomes, newest first, at most `max`: its done tasks' outcomes (by
 * `endedAt`), then the digest's `done` items (outcomes without a task, `digest_done`). A `done`
 * item about a task already listed (an older `task_update digest: true`) is left out. This is the
 * "recently done" of DIGEST.md and the router; the app shows outcomes on the task rows.
 */
export function recentOutcomes(
	tasks: readonly Task[],
	done: readonly DigestItem[],
	max = DIGEST_DONE_MAX,
): DigestItem[] {
	const finished = tasks
		.filter((t) => t.status === "done" && t.outcome?.trim())
		.sort((a, b) => (b.endedAt ?? "").localeCompare(a.endedAt ?? ""))
		.slice(0, max)
		.map((t): DigestItem => ({ id: `task-${t.id}`, text: `${t.title}: ${t.outcome?.trim()}`, threadId: t.id }));
	const listed = new Set(finished.map((i) => i.threadId));
	const others = outcomesOnly([...done]).filter((i) => !i.threadId || !listed.has(i.threadId));
	return [...finished, ...others].slice(0, max);
}

function renderSection(title: string, items: DigestItem[]): string[] {
	if (items.length === 0) return [];
	return [`## ${title}`, "", ...items.map(renderItem), ""];
}

/** `agents/<slug>/drive/DIGEST.md`. */
export function renderAgentDigest(name: string, digest: Digest, tasks: readonly Task[] = []): string {
	const lines = [`# ${name}`, "", digest.headline || "_No headline yet._", ""];
	lines.push(...renderSection("Needs you", digest.needsYou));
	lines.push(...renderSection("In progress", digest.inProgress));
	lines.push(...renderSection("Recently done", recentOutcomes(tasks, digest.done)));
	lines.push(...renderDeployments(digest.deployments));
	lines.push(...renderPullRequests(digest.pullRequests));
	lines.push(`_Updated ${digest.updatedAt}_`, "");
	return lines.join("\n");
}

/** Sort for the roll-up: agents with needs-you items first, then running, then by name. */
export function sortAgentDigests(entries: AgentDigest[]): AgentDigest[] {
	return [...entries].sort((a, b) => {
		const needs =
			Number(b.digest.needsYou.some((i) => !i.parkedAt)) - Number(a.digest.needsYou.some((i) => !i.parkedAt));
		if (needs !== 0) return needs;
		const running = Number(b.running > 0) - Number(a.running > 0);
		if (running !== 0) return running;
		return a.name.localeCompare(b.name);
	});
}

/** `~/.helm/DIGEST.md`: one block per agent, needs-you first. No model call. */
export function renderGlobalDigest(entries: AgentDigest[], now = new Date().toISOString()): string {
	const sorted = sortAgentDigests(entries);
	const running = sorted.reduce((n, e) => n + e.running, 0);
	const needs = sorted.reduce((n, e) => n + e.digest.needsYou.filter((i) => !i.parkedAt).length, 0);
	const lines = [
		"# Helm digest",
		"",
		`${sorted.length} agent${sorted.length === 1 ? "" : "s"} · ${running} running · ${needs} need${needs === 1 ? "s" : ""} you`,
		"",
	];
	for (const entry of sorted) {
		const counts = [
			entry.running > 0 ? `${entry.running} running` : "",
			entry.needsInput > 0 ? `${entry.needsInput} waiting on input` : "",
		].filter(Boolean);
		lines.push(`## ${entry.name}${entry.alias ? ` (@${entry.alias})` : ""}`, "");
		lines.push(`${entry.digest.headline || "_No headline yet._"}${counts.length ? ` — ${counts.join(", ")}` : ""}`);
		const live = deploymentsLine(entry.digest.deployments);
		if (live) lines.push("", live);
		const open = (entry.digest.pullRequests ?? []).filter((p) => p.state === "open");
		if (open.length > 0) lines.push("", "Pull requests:", ...open.map((p) => `- ${formatPullRequest(p)}`));
		if (entry.digest.needsYou.length > 0) {
			lines.push("", "Needs you:", ...entry.digest.needsYou.map(renderItem));
		}
		lines.push("");
	}
	lines.push(`_Updated ${now}_`, "");
	return lines.join("\n");
}
