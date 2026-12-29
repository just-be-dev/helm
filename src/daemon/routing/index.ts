/**
 * helmd plugin: the one-call router, `routing.suggest` (docs/proposals/dispatch-routing.md,
 * phase 1). For a message that names no agent, one model call with no tools and no session
 * (`piModelRunner`, the summarizer's runner) gets every agent's purpose, headline, open
 * needs-you items and recent done items, the last few turns and the recent corrections, and
 * answers an agent id, `unclear` or `new`. `unclear`, a failed call and a timeout go to the
 * agent the user last wrote to within `router.stickyMinutes` (`guessed`); with none the answer
 * stays `unclear` and the caller lets the user pick.
 *
 * helmd appends a `RoutingSuggestionRecord` to `routing.jsonl` for every call, so `router.mode`
 * "shadow" can be compared with what the classifier and the Orchestrator model did (`helm routing
 * report`). helmd never sends the message here: the Orchestrator extension does, with `agent.send`.
 *
 * What it knows of the conversation comes from published events (`agent.message` from the
 * user, `agent.reply` to the user), seeded from `events.jsonl` at start, so it is the same for
 * every client (terminal Orchestrator, the app, `helm send`).
 *
 * Each call runs on a pre-started one-prompt Pi child (`warm.ts`), so Pi's start is not on the
 * message's path.
 */

import { ENV } from "../../protocol/env.ts";
import { invalidParams } from "../../protocol/errors.ts";
import type { HelmEvent } from "../../protocol/events.ts";
import type { RoutingSuggestParams, RoutingSuggestResult } from "../../protocol/methods.ts";
import { ROUTE_HELM, ROUTE_UNCLEAR, type RoutingSuggestionRecord } from "../../protocol/model.ts";
import type { DaemonContext, DaemonPlugin } from "../context.ts";
import { recentOutcomes } from "../../store/digest.ts";
import { errorMessage } from "../supervisor/util.ts";
import type { ModelRunner } from "../work/summarize.ts";
import {
	buildRoutePrompt,
	type PromptAgent,
	type PromptTurn,
	parseRouteAnswer,
	ROUTE_DISPATCH,
	ROUTE_NEW,
	ROUTE_SYSTEM_PROMPT,
} from "./prompt.ts";
import { type WarmLaunch, WarmRunner } from "./warm.ts";
import { MAIN_PROFILE_ID } from "../../protocol/profiles.ts";

export { buildRoutePrompt, parseRouteAnswer, ROUTE_SYSTEM_PROMPT } from "./prompt.ts";

export interface RouterPluginOptions {
	/** Runs the routing prompt. Default: a pre-started one-prompt Pi child from `ctx.piChildFactory` (`warm.ts`). */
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
	lastUserTo: { agentId: string; at: number } | undefined;

	observe(event: HelmEvent): void {
		const at = Date.parse(event.time);
		if (!Number.isFinite(at)) return;
		if (event.type === "agent.message" && event.source === "user") {
			this.push({ at, from: "user", to: event.agentId, text: event.text });
			this.lastUserTo = { agentId: event.agentId, at };
		} else if (event.type === "agent.reply" && event.inReplyToUser) {
			this.push({ at, from: event.agentId, text: event.text });
			this.lastSpokeAt.set(event.agentId, at);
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
	readonly warm: WarmRunner;

	constructor(ctx: DaemonContext, options: RouterPluginOptions = {}) {
		this.ctx = ctx;
		this.runner = options.runner;
		this.now = options.now ?? Date.now;
		this.warm = new WarmRunner(ctx.piChildFactory, "Helm router");
	}

	/** What the warm child is started with, from the config of now. */
	launch(): WarmLaunch {
		const config = this.ctx.config();
		const piBin = process.env[ENV.piBin];
		return {
			command: piBin && piBin.length > 0 ? piBin : config.pi.command,
			extraArgs: [...config.pi.extraArgs],
			model: config.router.model || config.models.dispatch,
			system: ROUTE_SYSTEM_PROMPT,
		};
	}

	seed(): void {
		const head = this.ctx.events.headSeq;
		for (const event of this.ctx.events.readSince(Math.max(0, head - SEED_EVENTS))) this.memory.observe(event);
	}

	close(): void {
		this.abort.abort();
		this.warm.close();
	}

	/** The agent the user last wrote to, when that was within `router.stickyMinutes` and it is still active. */
	sticky(active: ReadonlySet<string>): string | undefined {
		const last = this.memory.lastUserTo;
		const minutes = this.ctx.config().router.stickyMinutes;
		if (!last || minutes <= 0 || !active.has(last.agentId)) return undefined;
		return this.now() - last.at <= minutes * 60_000 ? last.agentId : undefined;
	}

	async suggest(params: RoutingSuggestParams): Promise<RoutingSuggestResult> {
		if (!params || typeof params.messageId !== "string" || typeof params.text !== "string")
			throw invalidParams("routing.suggest needs messageId and text");
		const config = this.ctx.config();
		const configured = config.router.mode;
		const mode = params.mode ?? (configured === "direct" || configured === "hybrid" ? configured : "shadow");
		const model = config.router.model || config.models.dispatch;
		const store = this.ctx.store;
		const agents = store.listAgents();
		const active = new Set(agents.map((c) => c.id));
		// Gathered now, before the caller sends the message (its own agent.message would show up).
		const now = this.now();
		const promptAgents: PromptAgent[] = agents.map((c) => {
			const digest = store.getDigest(c.id);
			const p: PromptAgent = {
				id: c.id,
				name: c.name,
				purpose: c.purpose,
				needsYou: digest.needsYou.filter((i) => !i.parkedAt || i.answer).map((i) => i.text),
				// Done tasks' outcomes, then outcomes without a task; newest first.
				done: recentOutcomes(store.listTasks({ agentId: c.id }), digest.done).map((i) => i.text),
			};
			if (c.alias) p.alias = c.alias;
			if (digest.headline) p.headline = digest.headline;
			const spoke = this.memory.lastSpokeAt.get(c.id);
			if (spoke !== undefined) p.lastSpokeAt = spoke;
			return p;
		});
		const corrections = this.ctx.routing.recent(config.router.maxCorrections, "correction").flatMap((r) => {
			if (r.kind !== "correction") return [];
			return [{ text: r.text, toAgentId: r.toAgentId, ...(r.fromAgentId ? { fromAgentId: r.fromAgentId } : {}) }];
		});
		const prompt = buildRoutePrompt({
			now,
			agents: promptAgents,
			recent: [...this.memory.turns],
			corrections,
			message: params.text,
			...(params.hasImages ? { hasImages: true } : {}),
		});
		// "hybrid" never guesses: what the model does not name goes to the Orchestrator agent.
		const sticky = mode === "hybrid" ? undefined : this.sticky(active);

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
		if (agents.length === 0) {
			// Nothing to choose from: the caller creates an agent (today: the Orchestrator model).
			record.target = ROUTE_HELM;
			record.modelTarget = ROUTE_HELM;
			record.forDispatch = true;
			record.why = "no agents";
		} else {
			try {
				const answer = await this.call(prompt, model, config.router.suggestTimeoutMs);
				record.latencyMs = Date.now() - started;
				if (answer.costUsd > 0) record.costUsd = answer.costUsd;
				const parsed = parseRouteAnswer(answer.text, agents);
				if (!parsed.ok) record.error = parsed.error;
				else {
					if (parsed.answer.why) record.why = parsed.answer.why;
					// `new` and `dispatch` are Helm's job: the Orchestrator agent creates the agent or answers.
					const route = parsed.answer.route;
					if (route === ROUTE_NEW || route === ROUTE_DISPATCH) {
						record.modelTarget = ROUTE_HELM;
						record.forDispatch = true;
					} else record.modelTarget = route;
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
		const launch = { ...this.launch(), model };
		const runner: ModelRunner =
			this.runner ?? ((call, signal) => this.warm.run(launch, { prompt: call.prompt }, signal, timeoutMs));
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
		const off = ctx.onEvent((event) => {
			router.memory.observe(event);
			// The router runs on Main's login: a spare started before a new one would use the old.
			if (event.type === "settings.changed" && event.fields.includes(`profile:${MAIN_PROFILE_ID}`)) router.warm.reset();
		});
		ctx.handlers.register("routing.suggest", (params) => router.suggest(params));
		return () => {
			off();
			router.close();
		};
	};
}

export const defaultRouterPlugin: DaemonPlugin = routerPlugin();
