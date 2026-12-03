/**
 * helmd plugin: the one-call router, `routing.suggest` (docs/proposals/dispatch-routing.md,
 * phase 1). For a message that names no captain, one model call with no tools and no session
 * (`piModelRunner`, the summarizer's runner) gets every captain's purpose, headline, open
 * needs-you items and recent done items, the last few turns and the recent corrections, and
 * answers a captain id, `unclear` or `new`. `unclear`, a failed call and a timeout go to the
 * captain the user last wrote to within `router.stickyMinutes` (`guessed`); with none the answer
 * stays `unclear` and the caller lets the user pick.
 *
 * helmd appends a `RoutingSuggestionRecord` to `routing.jsonl` for every call, so `router.mode`
 * "shadow" can be compared with what the classifier and the Dispatch model did (`helm routing
 * report`). helmd never sends the message here: the Dispatch extension does, with `captain.send`.
 *
 * What it knows of the conversation comes from published events (`captain.message` from the
 * user, `captain.reply` to the user), seeded from `events.jsonl` at start, so it is the same for
 * every client (terminal Dispatch, the app, `helm send`).
 *
 * Not done (phase 1): a pre-started Pi child. A cold call measured ~1.2–1.3 s against ~1 s warm;
 * a warm child would need its own restart and staleness handling, so it waits for phase 2.
 */

import { ENV } from "../../protocol/env.ts";
import { invalidParams } from "../../protocol/errors.ts";
import type { HelmEvent } from "../../protocol/events.ts";
import type { RoutingSuggestParams, RoutingSuggestResult } from "../../protocol/methods.ts";
import { ROUTE_HELM, ROUTE_UNCLEAR, type RoutingSuggestionRecord } from "../../protocol/model.ts";
import type { DaemonContext, DaemonPlugin } from "../context.ts";
import { recentOutcomes } from "../../store/digest.ts";
import { errorMessage } from "../supervisor/util.ts";
import { type ModelRunner, piModelRunner } from "../work/summarize.ts";
import {
	buildRoutePrompt,
	type PromptCaptain,
	type PromptTurn,
	parseRouteAnswer,
	ROUTE_NEW,
	ROUTE_SYSTEM_PROMPT,
} from "./prompt.ts";

export { buildRoutePrompt, parseRouteAnswer, ROUTE_SYSTEM_PROMPT } from "./prompt.ts";

export interface RouterPluginOptions {
	/** Runs the routing prompt. Default: a short-lived Pi child from `ctx.piChildFactory`. */
	runner?: ModelRunner;
	/** Clock (tests). */
	now?: () => number;
}

/** Turns kept in memory (the prompt shows the last `PROMPT_TURNS`). */
const KEEP_TURNS = 20;
/** Events read at start to seed the conversation. */
const SEED_EVENTS = 2000;

/** The conversation as helmd saw it: turns, who spoke last, where the user last wrote. */
export class RouterMemory {
	readonly turns: PromptTurn[] = [];
	readonly lastSpokeAt = new Map<string, number>();
	lastUserTo: { captainId: string; at: number } | undefined;

	observe(event: HelmEvent): void {
		const at = Date.parse(event.time);
		if (!Number.isFinite(at)) return;
		if (event.type === "captain.message" && event.source === "user") {
			this.push({ at, from: "user", to: event.captainId, text: event.text });
			this.lastUserTo = { captainId: event.captainId, at };
		} else if (event.type === "captain.reply" && event.inReplyToUser) {
			this.push({ at, from: event.captainId, text: event.text });
			this.lastSpokeAt.set(event.captainId, at);
		}
	}

	private push(turn: PromptTurn): void {
		const last = this.turns[this.turns.length - 1];
		// The parts of a split message arrive as several messages with the same text: keep one turn.
		if (last && last.from === "user" && turn.from === "user" && last.text === turn.text) return;
		this.turns.push(turn);
		if (this.turns.length > KEEP_TURNS) this.turns.splice(0, this.turns.length - KEEP_TURNS);
	}
}

export class Router {
	private readonly ctx: DaemonContext;
	private readonly runner: ModelRunner | undefined;
	private readonly now: () => number;
	readonly memory = new RouterMemory();
	private readonly abort = new AbortController();

	constructor(ctx: DaemonContext, options: RouterPluginOptions = {}) {
		this.ctx = ctx;
		this.runner = options.runner;
		this.now = options.now ?? Date.now;
	}

	seed(): void {
		const head = this.ctx.events.headSeq;
		for (const event of this.ctx.events.readSince(Math.max(0, head - SEED_EVENTS))) this.memory.observe(event);
	}

	close(): void {
		this.abort.abort();
	}

	/** The captain the user last wrote to, when that was within `router.stickyMinutes` and it is still active. */
	sticky(active: ReadonlySet<string>): string | undefined {
		const last = this.memory.lastUserTo;
		const minutes = this.ctx.config().router.stickyMinutes;
		if (!last || minutes <= 0 || !active.has(last.captainId)) return undefined;
		return this.now() - last.at <= minutes * 60_000 ? last.captainId : undefined;
	}

	async suggest(params: RoutingSuggestParams): Promise<RoutingSuggestResult> {
		if (!params || typeof params.messageId !== "string" || typeof params.text !== "string")
			throw invalidParams("routing.suggest needs messageId and text");
		const config = this.ctx.config();
		const configured = config.router.mode;
		const mode = params.mode ?? (configured === "direct" ? "direct" : "shadow");
		const model = config.router.model || config.models.dispatch;
		const store = this.ctx.store;
		const captains = store.listCaptains();
		const active = new Set(captains.map((c) => c.id));
		// Gathered now, before the caller sends the message (its own captain.message would show up).
		const now = this.now();
		const promptCaptains: PromptCaptain[] = captains.map((c) => {
			const digest = store.getDigest(c.id);
			const p: PromptCaptain = {
				id: c.id,
				name: c.name,
				purpose: c.purpose,
				needsYou: digest.needsYou.map((i) => i.text),
				// Done tasks' outcomes, then outcomes without a task; newest first.
				done: recentOutcomes(store.listTasks({ captainId: c.id }), digest.done).map((i) => i.text),
			};
			if (c.alias) p.alias = c.alias;
			if (digest.headline) p.headline = digest.headline;
			const spoke = this.memory.lastSpokeAt.get(c.id);
			if (spoke !== undefined) p.lastSpokeAt = spoke;
			return p;
		});
		const corrections = this.ctx.routing.recent(config.router.maxCorrections, "correction").flatMap((r) => {
			if (r.kind !== "correction") return [];
			return [
				{ text: r.text, toCaptainId: r.toCaptainId, ...(r.fromCaptainId ? { fromCaptainId: r.fromCaptainId } : {}) },
			];
		});
		const prompt = buildRoutePrompt({
			now,
			captains: promptCaptains,
			recent: [...this.memory.turns],
			corrections,
			message: params.text,
			...(params.hasImages ? { hasImages: true } : {}),
		});
		const sticky = this.sticky(active);

		const record: RoutingSuggestionRecord = {
			kind: "suggestion",
			time: new Date(now).toISOString(),
			messageId: params.messageId,
			text: params.text,
			mode,
			target: ROUTE_UNCLEAR,
			model,
			latencyMs: 0,
		};
		const started = Date.now();
		if (captains.length === 0) {
			// Nothing to choose from: the caller creates a captain (today: the Dispatch model).
			record.target = ROUTE_HELM;
			record.modelTarget = ROUTE_HELM;
			record.why = "no captains";
		} else {
			try {
				const answer = await this.call(prompt, model, config.router.suggestTimeoutMs);
				record.latencyMs = Date.now() - started;
				if (answer.costUsd > 0) record.costUsd = answer.costUsd;
				const parsed = parseRouteAnswer(answer.text, captains);
				if (!parsed.ok) record.error = parsed.error;
				else {
					if (parsed.answer.why) record.why = parsed.answer.why;
					// `new` is Helm's job: the Dispatch model (phase 1) creates the captain.
					record.modelTarget = parsed.answer.route === ROUTE_NEW ? ROUTE_HELM : parsed.answer.route;
					if (record.modelTarget !== ROUTE_UNCLEAR) record.target = record.modelTarget;
				}
			} catch (error) {
				record.latencyMs = Date.now() - started;
				record.error = errorMessage(error);
			}
			if (record.target === ROUTE_UNCLEAR && sticky) {
				record.target = sticky;
				record.guessed = true;
			}
		}
		this.ctx.routing.append(record);
		return { record };
	}

	private async call(prompt: string, model: string, timeoutMs: number): Promise<{ text: string; costUsd: number }> {
		const config = this.ctx.config();
		const piBin = process.env[ENV.piBin];
		const runner =
			this.runner ??
			piModelRunner(this.ctx.piChildFactory, {
				command: piBin && piBin.length > 0 ? piBin : config.pi.command,
				extraArgs: [...config.pi.extraArgs],
				timeoutMs,
				name: "Helm router",
			});
		const own = new AbortController();
		const signal = AbortSignal.any([own.signal, this.abort.signal]);
		let timer: NodeJS.Timeout | undefined;
		const timeout = new Promise<never>((_, reject) => {
			timer = setTimeout(() => {
				// Reject first: the runner's own "aborted" must not win the race.
				reject(new Error(`no answer within ${timeoutMs} ms`));
				own.abort();
			}, timeoutMs);
		});
		try {
			return await Promise.race([runner({ system: ROUTE_SYSTEM_PROMPT, prompt, model }, signal), timeout]);
		} finally {
			clearTimeout(timer);
		}
	}
}

export function routerPlugin(options: RouterPluginOptions = {}): DaemonPlugin {
	return (ctx) => {
		const router = new Router(ctx, options);
		try {
			router.seed();
		} catch (error) {
			ctx.log.error("router: reading events failed", error);
		}
		const off = ctx.onEvent((event) => router.memory.observe(event));
		ctx.handlers.register("routing.suggest", (params) => router.suggest(params));
		return () => {
			off();
			router.close();
		};
	};
}

export const defaultRouterPlugin: DaemonPlugin = routerPlugin();
