/**
 * helmd events → items in the Dispatch thread. `interpretEvent` updates `DispatchState` and returns
 * what to show; `summarizeCatchUp` folds what happened while Dispatch was closed into a short
 * summary when there is a lot. Both are pure apart from the state they are handed.
 *
 * Shown (DESIGN.md "The router"): a captain reply when it answers a user message or the
 * captain's needs-you list changed; needs-you changes; failures of a captain's own thread; helmd
 * restarts that interrupted or resumed threads, and a pending restart's phases. Other captain turns stay out of the thread and only move the
 * digest (the ui module's widget).
 */

import type { HelmEvent } from "../../protocol/events.ts";
import { isCaptainThreadId } from "../../store/store.ts";
import type {
	HelmAnswerDetails,
	HelmNeedsYouDetails,
	HelmNoticeDetails,
	HelmReplyDetails,
} from "../shared/messages.ts";
import { restartStatusText } from "./restart.ts";
import type { DispatchState } from "./state.ts";

/** Shown for a captain reply without text (the turn ended after tool calls only). */
export const EMPTY_REPLY_TEXT = "(no reply text; the digest shows what it is doing)";

export type Display =
	| { type: "reply"; details: HelmReplyDetails }
	| { type: "needsYou"; details: HelmNeedsYouDetails }
	/** The user answered a needs-you item (from any client). */
	| { type: "answer"; details: HelmAnswerDetails }
	| { type: "notice"; details: HelmNoticeDetails }
	/** A notice the model should see (catch-up summary). */
	| { type: "summary"; details: HelmNoticeDetails };

/** At most this many catch-up items are shown one by one; more are summarized. */
export const CATCH_UP_INLINE = 4;

function eventTime(event: HelmEvent): number {
	const t = Date.parse(event.time);
	return Number.isFinite(t) ? t : Date.now();
}

/**
 * Whether a captain's reply asks the user something: a sentence of it ends with a question mark.
 * Such a reply is shown even when it answers no user message and the needs-you list did not
 * change (WP8, live: after a crew crash a captain asked "Want me to start a fresh thread to
 * retry?" in prose only, and the user never saw it). Showing one reply too many is cheap; a
 * question nobody sees stalls the work.
 */
export function asksQuestion(text: string): boolean {
	return /\?["'”’)\]*_`]*(\s|$)/u.test(text.trim());
}

/** Apply one event to the state and return what to put into the thread. */
export function interpretEvent(event: HelmEvent, state: DispatchState, catchUp = false): Display[] {
	if (event.seq > state.cursor) state.cursor = event.seq;
	switch (event.type) {
		case "captain.changed": {
			const c = event.captain;
			if (event.change === "deleted") {
				state.captains.delete(c.id);
			} else {
				const known = { id: c.id, name: c.name, needsYou: state.captains.get(c.id)?.needsYou ?? [] };
				state.upsertCaptain(
					c.alias
						? { ...known, alias: c.alias, archived: c.state === "archived" }
						: { ...known, archived: c.state === "archived" },
				);
			}
			return [];
		}
		case "digest.changed": {
			const prev = state.captains.get(event.captainId);
			const before = state.needsYouSeen.get(event.captainId) ?? new Map<string, string>();
			const items = event.digest.needsYou;
			state.upsertCaptain({ id: event.captainId, name: prev?.name ?? event.captainId, needsYou: items });
			state.needsYouSeen.set(event.captainId, new Map(items.map((i) => [i.id, i.text])));
			const answers = newAnswers(event, state);
			if (!event.needsYouChanged) return answers;
			// New ids, and open items whose text changed (a captain may reword a question under the same id).
			const added = items.filter((i) => !before.has(i.id)).map((i) => i.id);
			const changed = items.filter((i) => before.has(i.id) && before.get(i.id) !== i.text).map((i) => i.id);
			const removed = [...before.keys()].some((id) => !items.some((i) => i.id === id));
			if (added.length === 0 && changed.length === 0 && !removed) return answers;
			// Only new or reworded items mean the captain is asking something (not an item it resolved).
			if (added.length > 0 || changed.length > 0) state.askedSinceReply.add(event.captainId);
			const details: HelmNeedsYouDetails = {
				captainId: event.captainId,
				captainName: state.captainName(event.captainId),
				items: items.map((i) => ({ ...i })),
				added,
				seq: event.seq,
			};
			if (changed.length > 0) details.changed = changed;
			return [...answers, { type: "needsYou", details }];
		}
		case "captain.message": {
			// Messages the user sent from elsewhere (`helm send`) still belong to the conversation.
			if (event.source === "user" && !state.isOwnMessage(event.messageId)) {
				state.addTurn({ from: "user", to: event.captainId, text: event.text, at: eventTime(event) });
			}
			return [];
		}
		case "captain.reply": {
			const question = asksQuestion(event.text);
			// A later turn that answers an open question (DESIGN.md "Open questions") shows too: it is
			// the answer the user waits for, though no user message started that turn.
			const answers = event.question?.status === "answered";
			if (!event.inReplyToUser && !event.needsYouChanged && !question && !answers) return [];
			const at = eventTime(event);
			// Asked: the turn added (or reworded) a needs-you item, or the text asks a question.
			// A turn that only resolved items did not ask anything.
			const addedItems = event.needsYouChanged && state.askedSinceReply.has(event.captainId);
			state.askedSinceReply.delete(event.captainId);
			const asked = addedItems || question;
			state.lastSpeaker = { captainId: event.captainId, at, text: event.text, asked };
			state.addTurn({ from: event.captainId, text: event.text, at, asked });
			const details: HelmReplyDetails = {
				captainId: event.captainId,
				captainName: state.captainName(event.captainId),
				threadId: event.threadId,
				// Live (Haiku): a captain can end a turn with tool calls only. Say so instead of
				// showing an empty reply under its name.
				text: event.text.trim() ? event.text : EMPTY_REPLY_TEXT,
				seq: event.seq,
			};
			if (event.inReplyTo) {
				details.inReplyTo = event.inReplyTo;
				const split = state.noteSplitReply(event.inReplyTo, event.captainId);
				if (split) details.split = split;
			}
			if (event.question) details.question = { ...event.question, threadIds: [...event.question.threadIds] };
			if (catchUp) details.catchUp = true;
			// `error` (helmd ≥ the WP7 protocol additions): the run that wrote this text ended in an error.
			const failed = (event as typeof event & { error?: unknown }).error;
			if (typeof failed === "string" && failed) details.error = failed;
			return [{ type: "reply", details }];
		}
		case "thread.created":
		case "thread.reply":
			return crewLifecycle(event, state, catchUp);
		case "thread.state": {
			const isCaptainThread = isCaptainThreadId(event.threadId, event.captainId);
			if (!isCaptainThread) return crewLifecycle(event, state, catchUp);
			if (event.state !== "error") return [];
			return [
				{
					type: "notice",
					details: {
						level: "warning",
						text: `${state.captainName(event.captainId)} stopped with an error${event.error ? `: ${event.error}` : ""}. Send it a message to retry.`,
						captainId: event.captainId,
						threadId: event.threadId,
						threadState: event.state,
						seq: event.seq,
					},
				},
			];
		}
		case "daemon.started": {
			state.restartPhase = undefined;
			const out: Display[] = [];
			const resumed = event.resumed ?? [];
			if (resumed.length > 0 && !catchUp)
				out.push({
					type: "notice",
					details: {
						level: "info",
						text: `helmd restarted; ${resumed.length} thread(s) paused for it resume now (${resumed.join(", ")}).`,
						seq: event.seq,
					},
				});
			if (event.interrupted.length > 0)
				out.push({
					type: "notice",
					details: {
						level: "warning",
						text: `helmd restarted; ${event.interrupted.length} thread(s) were interrupted (${event.interrupted.join(", ")}). Their captains have been told.`,
						seq: event.seq,
					},
				});
			return out;
		}
		case "daemon.restart": {
			// One quiet line when a restart moves to another phase; the footer (restart.ts) counts down.
			const prev = state.restartPhase;
			const phase = event.phase === "cancelled" || event.phase === "restarting" ? undefined : event.phase;
			state.restartPhase = phase;
			if (catchUp || prev === phase || event.phase === "restarting" || event.phase === "waiting") return [];
			const p = event.pending;
			let text: string;
			if (event.phase === "cancelled") text = "helmd restart cancelled.";
			else if (!p) return [];
			else if (event.phase === "scheduled") text = `${restartStatusText(p, eventTime(event))} (${event.reason}).`;
			else if (event.phase === "draining")
				text = `${restartStatusText(p, eventTime(event))}: new turns wait until it is back; running ones finish or pause and resume after it.`;
			else text = `${restartStatusText(p, eventTime(event))}; they resume after the restart.`;
			return [{ type: "notice", details: { level: "info", text, seq: event.seq } }];
		}
		case "dev.reload": {
			// Live reload: say what failed; the rest happens quietly (reload.ts, helmd's log).
			if (event.phase !== "deps_failed" && event.phase !== "app_failed") return [];
			const detail = event.error ? `\n${excerpt(event.error, 600)}` : "";
			return [{ type: "notice", details: { level: "warning", text: `${event.text}${detail}`, seq: event.seq } }];
		}
		default:
			return [];
	}
}

/** Answers on the items of a `digest.changed` Dispatch has not shown yet. */
function newAnswers(event: Extract<HelmEvent, { type: "digest.changed" }>, state: DispatchState): Display[] {
	const out: Display[] = [];
	for (const item of event.digest.needsYou) {
		const a = item.answer;
		if (!a?.messageId || state.answersSeen.has(a.messageId)) continue;
		state.answersSeen.add(a.messageId);
		const details: HelmAnswerDetails = {
			captainId: event.captainId,
			captainName: state.captainName(event.captainId),
			itemId: item.id,
			itemText: item.text,
			answeredAt: a.answeredAt,
			messageId: a.messageId,
			seq: event.seq,
		};
		if (a.option) details.option = a.option;
		if (a.text) details.text = a.text;
		if (a.by) details.by = a.by;
		out.push({ type: "answer", details });
	}
	return out;
}

/** "40s", "4m", "1h 5m". */
export function shortDuration(ms: number): string {
	const s = Math.max(0, Math.round(ms / 1000));
	if (s < 60) return `${s}s`;
	const m = Math.round(s / 60);
	if (m < 60) return `${m}m`;
	return `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ""}`;
}

function money(usd: number): string {
	return usd >= 10 ? `$${usd.toFixed(0)}` : `$${usd.toFixed(2)}`;
}

type CrewEvent = Extract<HelmEvent, { type: "thread.created" | "thread.reply" | "thread.state" }>;

/**
 * A crew thread's lifecycle as short notices (entries, never model context): started, finished,
 * failed, asking its captain. Catch-up replays only update what Dispatch knows: after a restart
 * the activity of the time it was closed is not worth a line each.
 */
export function crewLifecycle(event: CrewEvent, state: DispatchState, catchUp = false): Display[] {
	const known = state.crew.get(event.threadId) ?? {};
	state.crew.set(event.threadId, known);
	const label = (): string => (known.name ? `${event.threadId} "${known.name}"` : event.threadId);
	const notice = (
		level: HelmNoticeDetails["level"],
		lifecycle: NonNullable<HelmNoticeDetails["lifecycle"]>,
		text: string,
	): Display[] => {
		if (catchUp) return [];
		const details: HelmNoticeDetails = {
			level,
			text,
			captainId: event.captainId,
			threadId: event.threadId,
			seq: event.seq,
			lifecycle,
		};
		if (event.type === "thread.state") details.threadState = event.state;
		return [{ type: "notice", details }];
	};
	switch (event.type) {
		case "thread.created": {
			if (event.thread.role !== "crew") return [];
			known.name = event.thread.name;
			return notice("info", "started", `${state.captainName(event.captainId)} started ${label()}`);
		}
		case "thread.reply": {
			if (event.role !== "crew") return [];
			known.lastCostUsd = event.usage.costUsd;
			known.lastReply = event.aborted ? undefined : event.text;
			return [];
		}
		case "thread.state": {
			const at = eventTime(event);
			if (event.state === "running") {
				known.runningSince = at;
				return [];
			}
			if (event.prev !== "running") return [];
			const since = known.runningSince;
			known.runningSince = undefined;
			if (event.state === "idle") {
				const facts = [since ? shortDuration(at - since) : "", known.lastCostUsd ? money(known.lastCostUsd) : ""];
				const how = facts.some(Boolean) ? ` (${facts.filter(Boolean).join(", ")})` : "";
				const reply = known.lastReply?.trim() ? `: ${excerpt(known.lastReply, 140)}` : "";
				return notice("info", "finished", `${label()} finished${how}${reply}`);
			}
			if (event.state === "error") {
				// Its captain is told and handles it: a quiet line, not a warning (no ui.notify).
				return notice("info", "failed", `${label()} failed${event.error ? `: ${excerpt(event.error, 200)}` : ""}`);
			}
			if (event.state === "needs_input") {
				const what = event.needs ? `: ${excerpt(event.needs, 140)}` : "";
				return notice("info", "asking", `${label()} is asking ${state.captainName(event.captainId)}${what}`);
			}
			return [];
		}
	}
}

function excerpt(text: string, max: number): string {
	const flat = text.replace(/\s+/gu, " ").trim();
	return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

/**
 * What to show for the events of a catch-up. A few items are shown as they are; more become one
 * summary: per captain the number of replies and the latest one, the needs-you items that are
 * still open, and warnings.
 */
export function summarizeCatchUp(items: Display[], state: DispatchState): Display[] {
	if (items.length <= CATCH_UP_INLINE) return items;
	const replies = new Map<string, HelmReplyDetails[]>();
	const needs = new Map<string, HelmNeedsYouDetails>();
	const warnings: string[] = [];
	for (const item of items) {
		if (item.type === "reply") {
			const list = replies.get(item.details.captainId) ?? [];
			list.push(item.details);
			replies.set(item.details.captainId, list);
		} else if (item.type === "needsYou") {
			needs.set(item.details.captainId, item.details); // the latest list wins
		} else if (item.type === "answer") {
			// The needs-you lines below say what is still open; answers need no line of their own.
		} else if (item.details.level !== "info") {
			warnings.push(item.details.text);
		}
	}
	const lines: string[] = [];
	const captainIds = new Set([...replies.keys(), ...needs.keys()]);
	for (const id of captainIds) {
		const name = state.captainName(id);
		const list = replies.get(id);
		if (list && list.length > 0) {
			const latest = list[list.length - 1]!;
			const count = list.length === 1 ? "replied" : `replied ${list.length} times`;
			lines.push(`- ${name} ${count}. Latest: "${excerpt(latest.text, 400)}" (/thread ${latest.threadId})`);
		}
		const open = needs.get(id)?.items ?? [];
		if (open.length > 0) lines.push(`- ${name} needs you: ${open.map((i) => i.text).join("; ")}`);
	}
	for (const warning of warnings) lines.push(`- ${warning}`);
	const text = `While Dispatch was closed (${items.length} updates):\n${lines.join("\n")}`;
	return [{ type: "summary", details: { level: "info", text } }];
}
