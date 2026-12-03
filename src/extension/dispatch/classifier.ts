/**
 * The router's classifier. The router talks to `RouteClassifier`; the default implementation
 * (`PiRegistryClassifier`) calls a System One classifier model through Pi's model registry
 * (`ctx.modelRegistry.classify`), trying `router.classifiers` in order and using the first model
 * that exists and has credentials.
 *
 * Cloudflare AI Gateway: Pi's Workers AI classifier transport posts to
 * `https://api.cloudflare.com/client/v4/accounts/<account>/ai/run` with `{ model, input }`. That is
 * AI Gateway's universal endpoint: a request with a `cf-aig-gateway-id` header is routed through
 * that gateway (Cloudflare docs, "AI Gateway › REST API › Call a Workers AI model"). So no base-URL
 * override and no direct client are needed: when `CLOUDFLARE_GATEWAY_ID` is set (environment, or
 * the `env` of a stored `cloudflare-ai-gateway` credential), Helm adds that header to every
 * Workers AI classifier request. A gateway with authentication turned on also needs
 * `cf-aig-authorization: Bearer <token>`: Helm sends it from `CLOUDFLARE_GATEWAY_TOKEN`, else the
 * header Pi resolves for a stored `cloudflare-ai-gateway` credential (Pi's own gateway provider
 * sends that credential's API key there). Unverified live: this machine has no Cloudflare
 * credentials.
 *
 * Cloudflare OAuth (`helm cloudflare login`, `src/daemon/settings/cloudflare-oauth.ts`): when the
 * `cloudflareOAuth` option yields a token, Workers AI calls carry it as the request's API key (Pi
 * sends it as `Authorization: Bearer …`) with the login's account id, and a Workers AI model
 * counts as available even with no API key stored. Without a login, or when its refresh fails,
 * Pi's own credentials (API key + account id) are used as before.
 *
 * Failure is a supported state: no model, no credentials, a timeout, an error answer, or a
 * malformed one all make `classify` return `undefined`, and the router escalates.
 */

import type {
	AuthResult,
	ClassifierApi,
	ClassifierContext,
	ClassifierModel,
	ClassifierResult,
	JsonObject,
	ModelsClassifierOptions,
} from "@earendil-works/pi-ai";
import type { FreshToken } from "../../daemon/settings/cloudflare-oauth.ts";
import { parseModelRef } from "../../protocol/config.ts";
import { ROUTE_HELM, ROUTE_UNCLEAR } from "../../protocol/model.ts";
import { classifierLabels, type RouteCaptain, type RouteScores } from "./router.ts";

/** A captain as the classifier sees it: the router's view plus when it last spoke to the user. */
export interface ClassifierCaptain extends RouteCaptain {
	/** Epoch ms of its last reply shown to the user. */
	lastSpokeAt?: number;
}

/** One line of the recent Dispatch conversation. */
export interface ConversationTurn {
	/** `user` for a message the user sent (with `to`), or a captain id for its reply. */
	from: "user" | string;
	/** For user messages: the captain id it went to, if it was routed. */
	to?: string;
	text: string;
	/** Epoch ms. */
	at: number;
	/** For captain replies: the reply changed the captain's needs-you list or ended in a question. */
	asked?: boolean;
}

export interface CorrectionExample {
	text: string;
	fromCaptainId?: string;
	toCaptainId: string;
}

/** Everything the classifier is asked about one message. */
export interface RouteInput {
	message: string;
	/** Epoch ms (Dispatch's clock; tests pass a fixed value). */
	now: number;
	captains: ClassifierCaptain[];
	/** The captain that spoke to the user last, and what it said. */
	lastSpeaker?: { captainId: string; at: number; text: string; asked?: boolean };
	/** The last few user messages and captain replies, oldest first. */
	recent: ConversationTurn[];
	/** Recent `/reroute` corrections, oldest first. */
	corrections: CorrectionExample[];
	/**
	 * Sent from the browser extension (`src/browser/context-block.ts`): the page, and the captains
	 * Helm matched to it (by deployment URL, crew worktree or dev-server directory), best first.
	 */
	browserPage?: { url?: string; matched: Array<{ captainId: string; name: string; why: string }> };
}

export interface RouteClassifier {
	/** Short label for display and the routing log, e.g. "clef". */
	readonly label: string;
	/** Scores, or `undefined` when unavailable (no model, no credentials, timeout, error, bad answer). */
	classify(input: RouteInput, signal: AbortSignal): Promise<RouteScores | undefined>;
	/** Why the last call returned `undefined`. */
	readonly lastError?: string | undefined;
	/** For `/helm-doctor`: which model would answer and through which endpoint. */
	describe?(): Promise<ClassifierDescription>;
	/**
	 * Any other single-choice question through the same model (choosing a new captain's profile).
	 * Probabilities by label, or `undefined` when unavailable (`lastError` says why).
	 */
	choose?(context: ClassifierContext, questionId: string, signal: AbortSignal): Promise<ChoiceResult | undefined>;
}

export interface ChoiceResult {
	probabilities: Record<string, number>;
	/** Short label of the model, e.g. "clef". */
	label: string;
	/** "provider/id". */
	model: string;
}

export interface ClassifierDescription {
	/** "provider/id" of the model in use, if one is available. */
	model?: string;
	/** Where requests go, e.g. "AI Gateway my-gw (…/ai/run, cf-aig-gateway-id)". */
	endpoint?: string;
	/** How the chosen model authenticates, e.g. "Cloudflare OAuth login (account 0123…)". */
	auth?: string;
	/** Models tried and why each was skipped. */
	tried: Array<{ model: string; status: "available" | "no-credentials" | "unknown-model" | "invalid" }>;
}

// ---------------------------------------------------------------- the question

const MAX_MESSAGE = 4000;
const MAX_EXCERPT = 400;
const MAX_RECENT = 6;

function excerpt(text: string, max = MAX_EXCERPT): string {
	const flat = text.replace(/\s+/gu, " ").trim();
	return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

function minutesAgo(now: number, at: number): number {
	return Math.max(0, Math.round((now - at) / 60_000));
}

export const ROUTE_QUESTION_ID = "route";

/**
 * The classifier request for one message: a JSON state and one `choice` question whose options
 * are the captains (by label), `helm`, and `unclear`. Pure.
 */
export function buildClassifierContext(input: RouteInput): ClassifierContext {
	const labels = classifierLabels(input.captains);
	const labelOf = new Map<string, string>([...labels].map(([label, id]) => [id, label]));
	const label = (captainId: string): string => labelOf.get(captainId) ?? captainId;

	const captains = input.captains.map((c) => {
		const entry: JsonObject = { label: label(c.id), name: c.name, purpose: excerpt(c.purpose, 600) };
		if (c.alias) entry.alias = c.alias;
		if (c.headline) entry.headline = excerpt(c.headline, 200);
		entry.needs_you = c.needsYou.slice(0, 8).map((t) => excerpt(t, 200));
		if (c.lastSpokeAt !== undefined) entry.last_spoke_to_user_minutes_ago = minutesAgo(input.now, c.lastSpokeAt);
		return entry;
	});

	const state: JsonObject = {
		message: excerpt(input.message, MAX_MESSAGE),
		captains,
	};

	const last = input.lastSpeaker;
	if (last && labelOf.has(last.captainId)) {
		const captain = input.captains.find((c) => c.id === last.captainId);
		state.last_captain_to_speak = {
			label: label(last.captainId),
			name: captain?.name ?? last.captainId,
			minutes_ago: minutesAgo(input.now, last.at),
			said: excerpt(last.text),
			asked_user_something: last.asked === true || (captain?.needsYou.length ?? 0) > 0,
			open_needs_you: (captain?.needsYou ?? []).slice(0, 8).map((t) => excerpt(t, 200)),
		};
	} else {
		state.last_captain_to_speak = null;
	}

	state.recent_conversation = input.recent.slice(-MAX_RECENT).map((turn) => {
		const entry: JsonObject = {
			from: turn.from === "user" ? "user" : label(turn.from),
			text: excerpt(turn.text, 300),
			minutes_ago: minutesAgo(input.now, turn.at),
		};
		if (turn.to) entry.to = label(turn.to);
		return entry;
	});

	if (input.browserPage) {
		const page: JsonObject = {
			matched_captains: input.browserPage.matched.map((m) => ({ label: label(m.captainId), why: excerpt(m.why, 200) })),
		};
		if (input.browserPage.url) page.url = excerpt(input.browserPage.url, 300);
		state.browser_page = page;
	}

	state.past_corrections = input.corrections.map((c) => {
		const entry: JsonObject = { message: excerpt(c.text, 300), correct_label: label(c.toCaptainId) };
		if (c.fromCaptainId) entry.wrongly_sent_to = label(c.fromCaptainId);
		return entry;
	});

	const criteria: Record<string, string> = {};
	for (const c of input.captains) {
		const headline = c.headline ? ` Now: ${excerpt(c.headline, 120)}` : "";
		criteria[label(c.id)] = `Captain ${c.name}: ${excerpt(c.purpose, 300)}${headline}`;
	}
	criteria[ROUTE_HELM] =
		"About Helm itself: status or progress across all captains, creating, renaming, archiving or listing captains, or how Helm works.";
	criteria[ROUTE_UNCLEAR] =
		"Fits no captain, could fit several captains equally, or is too vague to send anywhere without asking.";

	return {
		state,
		questions: {
			[ROUTE_QUESTION_ID]: {
				type: "choice",
				instructions: [
					"Which captain should receive `message`? Each captain owns one area of work, described by its purpose, headline and open needs_you items in `captains`.",
					"A short reply or answer such as 'yes', 'no', 'merge it', 'go ahead', 'option 2' or 'do that' almost always answers `last_captain_to_speak`, above all when it asked the user something or has open needs_you items, and it spoke recently.",
					"`recent_conversation` shows where the user's last messages went; a follow-up usually goes to the same captain.",
					"`past_corrections` are messages the user moved to another captain: route similar messages the corrected way.",
					...(input.browserPage
						? [
								"The user sent this from a web page (`browser_page`). `matched_captains` are the captains whose deployment URL or dev-server directory is that page: strong evidence that the message is for the first of them, unless it clearly concerns another captain's area.",
							]
						: []),
				].join(" "),
				criteria,
			},
		},
	};
}

/**
 * Turn a classifier result into scores, or a reason it cannot be used. Probabilities must be
 * finite numbers in [0, 1]; labels outside the question are dropped. Pure.
 */
export function parseClassifierResult(
	result: ClassifierResult,
	allowedLabels: ReadonlySet<string>,
): { probabilities: Record<string, number> } | { error: string } {
	if (result.stopReason !== "stop") return { error: result.errorMessage ?? `classifier ${result.stopReason}` };
	const answer = result.answers?.[ROUTE_QUESTION_ID];
	if (answer?.type !== "choice") return { error: "classifier returned no choice answer" };
	const raw = answer.probabilities;
	if (!raw || typeof raw !== "object") return { error: "classifier returned no probabilities" };
	const probabilities: Record<string, number> = {};
	for (const [label, p] of Object.entries(raw)) {
		if (!allowedLabels.has(label)) continue;
		if (typeof p !== "number" || !Number.isFinite(p) || p < 0 || p > 1)
			return { error: `classifier returned an invalid probability for ${label}` };
		probabilities[label] = p;
	}
	const total = Object.values(probabilities).reduce((a, b) => a + b, 0);
	if (Object.keys(probabilities).length === 0 || total <= 0) return { error: "classifier returned no usable labels" };
	if (total > 1.05) return { error: `classifier probabilities sum to ${total.toFixed(2)}` };
	return { probabilities };
}

// ---------------------------------------------------------------- Pi registry implementation

/** The part of Pi's `ModelRegistry` the classifier uses (so tests can fake it). */
export interface ClassifierRegistry {
	findOfType(type: "classifier", provider: string, modelId: string): ClassifierModel<ClassifierApi> | undefined;
	getAvailableOfType(type: "classifier", provider?: string): Promise<readonly ClassifierModel<ClassifierApi>[]>;
	classify(
		model: ClassifierModel<ClassifierApi>,
		context: ClassifierContext,
		options?: ModelsClassifierOptions,
	): Promise<ClassifierResult>;
	getProviderAuth?(provider: string): Promise<AuthResult | undefined>;
}

export const WORKERS_AI_PROVIDER = "cloudflare-workers-ai";
export const AI_GATEWAY_PROVIDER = "cloudflare-ai-gateway";
export const GATEWAY_ID_ENV = "CLOUDFLARE_GATEWAY_ID";
export const GATEWAY_HEADER = "cf-aig-gateway-id";
export const GATEWAY_TOKEN_ENV = "CLOUDFLARE_GATEWAY_TOKEN";
export const GATEWAY_AUTH_HEADER = "cf-aig-authorization";

/**
 * Cloudflare's Clef schema lists `input.model` ("clef" or "clef-flash") as required, and its REST
 * examples send it; Pi 1.5.2 sends the model only in the `/ai/run` envelope. Add the selector when
 * it is missing so the request matches the published schema either way. Unverified live.
 */
export interface WorkersAiRunPayload {
	model: string;
	input: Record<string, unknown>;
}

export function addClefSelector(payload: unknown): WorkersAiRunPayload | undefined {
	if (!payload || typeof payload !== "object") return undefined;
	const envelope = payload as { model?: unknown; input?: unknown };
	const match =
		typeof envelope.model === "string" ? /^@cf\/cloudflare\/(clef|clef-flash)$/u.exec(envelope.model) : null;
	if (!match || !envelope.input || typeof envelope.input !== "object") return undefined;
	const input = envelope.input as Record<string, unknown>;
	if (input.model !== undefined) return undefined;
	return { ...envelope, model: match[0], input: { model: match[1], ...input } };
}

/** How a provider's classifier models get credentials in Pi (Pi's docs/models.md, "Use classifier models"). */
const CREDENTIAL_HINTS: Record<string, string> = {
	"cloudflare-workers-ai": "CLOUDFLARE_API_KEY and CLOUDFLARE_ACCOUNT_ID (or run helm cloudflare login)",
	openrouter: "OPENROUTER_API_KEY or /login openrouter",
	typesafe: "TYPESAFE_API_KEY",
	"vercel-ai-gateway": "AI_GATEWAY_API_KEY",
	opencode: "OPENCODE_API_KEY",
	openai: "OPENAI_API_KEY",
	"github-copilot": "COPILOT_GITHUB_TOKEN or /login github-copilot",
};

/**
 * Why no classifier could be used, per candidate, with what would make the skipped ones work:
 * "no classifier available: a/x (no credentials), b/y (not in Pi's catalog); set ENV_A".
 */
export function unavailableReason(tried: ClassifierDescription["tried"]): string {
	if (tried.length === 0) return "no classifier available (router.classifiers is empty)";
	const label = {
		"no-credentials": "no credentials",
		"unknown-model": "not in Pi's catalog",
		invalid: "not provider/id",
	};
	const parts = tried.map((t) => (t.status === "available" ? t.model : `${t.model} (${label[t.status]})`));
	const hints = [
		...new Set(
			tried
				.filter((t) => t.status === "no-credentials")
				.map((t) => CREDENTIAL_HINTS[parseModelRef(t.model)?.provider ?? ""])
				.filter((h): h is string => h !== undefined),
		),
	];
	const fix =
		hints.length > 0 ? `; set ${hints.join(", or ")} in Dispatch's environment or in the Helm app's Settings` : "";
	return `no classifier available: ${parts.join(", ")}${fix}`;
}

/** Short display label of a classifier model. */
export function classifierLabelFor(modelId: string): string {
	const id = modelId.toLowerCase();
	if (id.includes("clef")) return "clef";
	if (id.includes("jev")) return "jev";
	if (id.includes("luna")) return "luna";
	return modelId.split("/").at(-1) ?? modelId;
}

export interface PiRegistryClassifierOptions {
	registry: ClassifierRegistry;
	/** "provider/id" in order of preference (`router.classifiers`). */
	candidates: readonly string[];
	/** Budget for one classification, retries included (`router.timeoutMs`). */
	timeoutMs: number;
	/** Environment for `CLOUDFLARE_GATEWAY_ID`. Default `process.env`. */
	env?: NodeJS.ProcessEnv;
	/** How long the chosen model is reused before availability is checked again. Default 60 s. */
	resolveTtlMs?: number;
	/**
	 * A Cloudflare OAuth access token and account for Workers AI, refreshed when needed
	 * (`cachedCloudflareToken`); undefined when there is no usable login. Throws when a refresh fails.
	 */
	cloudflareOAuth?: () => Promise<FreshToken | undefined>;
}

interface Resolved {
	model: ClassifierModel<ClassifierApi> | undefined;
	description: ClassifierDescription;
	headers: Record<string, string>;
	at: number;
}

export class PiRegistryClassifier implements RouteClassifier {
	private readonly options: PiRegistryClassifierOptions;
	private resolved: Resolved | undefined;
	lastError: string | undefined;

	constructor(options: PiRegistryClassifierOptions) {
		this.options = options;
	}

	get label(): string {
		const model = this.resolved?.model;
		return model ? classifierLabelFor(model.id) : "classifier";
	}

	/** Forget the chosen model (after `/login`, a config change, or a failure). */
	invalidate(): void {
		this.resolved = undefined;
	}

	async describe(): Promise<ClassifierDescription> {
		this.invalidate();
		return (await this.resolve()).description;
	}

	private async gatewayId(): Promise<string | undefined> {
		const fromEnv = (this.options.env ?? process.env)[GATEWAY_ID_ENV];
		if (fromEnv) return fromEnv;
		try {
			const auth = await this.options.registry.getProviderAuth?.(AI_GATEWAY_PROVIDER);
			const id = auth?.env?.[GATEWAY_ID_ENV];
			return typeof id === "string" && id ? id : undefined;
		} catch {
			return undefined;
		}
	}

	/** The `cf-aig-authorization` value for an authenticated gateway, if one is configured. */
	private async gatewayAuthorization(): Promise<string | undefined> {
		const token = (this.options.env ?? process.env)[GATEWAY_TOKEN_ENV]?.trim();
		if (token) return /^bearer\s/iu.test(token) ? token : `Bearer ${token}`;
		try {
			const auth = await this.options.registry.getProviderAuth?.(AI_GATEWAY_PROVIDER);
			const headers = (auth?.auth as { headers?: Record<string, unknown> } | undefined)?.headers;
			const value = headers?.[GATEWAY_AUTH_HEADER];
			return typeof value === "string" && value ? value : undefined;
		} catch {
			return undefined;
		}
	}

	/** The OAuth login's token, or undefined (no login, or it failed: `oauthError` says why). */
	private oauthError: string | undefined;
	private async oauthToken(): Promise<FreshToken | undefined> {
		if (!this.options.cloudflareOAuth) return undefined;
		try {
			const token = await this.options.cloudflareOAuth();
			this.oauthError = undefined;
			return token;
		} catch (error) {
			this.oauthError = `Cloudflare OAuth login unusable (${errorText(error)}); run helm cloudflare login`;
			return undefined;
		}
	}

	/** Request options that carry the OAuth token for a Workers AI call. */
	private async addOAuth(model: ClassifierModel<ClassifierApi>, options: ModelsClassifierOptions): Promise<void> {
		if (model.provider !== WORKERS_AI_PROVIDER) return;
		const token = await this.oauthToken();
		if (!token) return;
		options.apiKey = token.token;
		options.env = { ...(options.env ?? {}), CLOUDFLARE_ACCOUNT_ID: token.accountId };
	}

	private async resolve(): Promise<Resolved> {
		const ttl = this.options.resolveTtlMs ?? 60_000;
		if (this.resolved && Date.now() - this.resolved.at < ttl) return this.resolved;
		const { registry } = this.options;
		const tried: ClassifierDescription["tried"] = [];
		const availableByProvider = new Map<string, Set<string>>();
		let chosen: ClassifierModel<ClassifierApi> | undefined;
		let oauth: FreshToken | undefined;
		let oauthChecked = false;
		for (const candidate of this.options.candidates) {
			const ref = parseModelRef(candidate);
			if (!ref) {
				tried.push({ model: candidate, status: "invalid" });
				continue;
			}
			const model = registry.findOfType("classifier", ref.provider, ref.id);
			if (!model) {
				tried.push({ model: candidate, status: "unknown-model" });
				continue;
			}
			let available = availableByProvider.get(ref.provider);
			if (!available) {
				try {
					available = new Set((await registry.getAvailableOfType("classifier", ref.provider)).map((m) => m.id));
				} catch {
					available = new Set();
				}
				availableByProvider.set(ref.provider, available);
			}
			if (!available.has(model.id) && ref.provider === WORKERS_AI_PROVIDER) {
				if (!oauthChecked) {
					oauth = await this.oauthToken();
					oauthChecked = true;
				}
				if (oauth) available.add(model.id);
			}
			if (!available.has(model.id)) {
				tried.push({ model: candidate, status: "no-credentials" });
				continue;
			}
			tried.push({ model: candidate, status: "available" });
			chosen ??= model;
		}
		const headers: Record<string, string> = {};
		const description: ClassifierDescription = { tried };
		if (chosen) {
			description.model = `${chosen.provider}/${chosen.id}`;
			description.endpoint = chosen.baseUrl;
			if (chosen.provider === WORKERS_AI_PROVIDER) {
				if (!oauthChecked) oauth = await this.oauthToken();
				description.auth = oauth
					? `Cloudflare OAuth login (account ${oauth.accountId})`
					: `Cloudflare API key${this.oauthError ? `; ${this.oauthError}` : ""}`;
				const gateway = await this.gatewayId();
				if (gateway) {
					headers[GATEWAY_HEADER] = gateway;
					const authorization = await this.gatewayAuthorization();
					if (authorization) headers[GATEWAY_AUTH_HEADER] = authorization;
					description.endpoint = `Cloudflare AI Gateway "${gateway}" (${chosen.baseUrl}/run with ${GATEWAY_HEADER}${authorization ? ` and ${GATEWAY_AUTH_HEADER}` : `; no ${GATEWAY_TOKEN_ENV}, so an authenticated gateway will refuse it`})`;
				} else {
					description.endpoint = `Workers AI direct (${chosen.baseUrl}/run; set ${GATEWAY_ID_ENV} to go through AI Gateway)`;
				}
			}
		}
		this.resolved = { model: chosen, description, headers, at: Date.now() };
		return this.resolved;
	}

	/** A single-choice question other than routing, through the same model (`RouteClassifier.choose`). */
	async choose(context: ClassifierContext, questionId: string, signal: AbortSignal): Promise<ChoiceResult | undefined> {
		const timeoutMs = Math.max(1, this.options.timeoutMs);
		const combined = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
		try {
			const resolved = await this.resolve();
			const model = resolved.model;
			if (!model) {
				this.lastError = unavailableReason(resolved.description.tried);
				return undefined;
			}
			const question = context.questions[questionId];
			const allowed = new Set(question?.type === "choice" ? Object.keys(question.criteria) : []);
			const options: ModelsClassifierOptions = { signal: combined, timeoutMs, maxRetries: 0 };
			if (Object.keys(resolved.headers).length > 0) options.headers = { ...resolved.headers };
			if (model.provider === WORKERS_AI_PROVIDER) options.onPayload = addClefSelector;
			await this.addOAuth(model, options);
			const result = await this.options.registry.classify(model, context, options);
			const parsed = parseChoice(result, questionId, allowed);
			if ("error" in parsed) {
				this.lastError = parsed.error;
				return undefined;
			}
			this.lastError = undefined;
			return {
				probabilities: parsed.probabilities,
				label: classifierLabelFor(model.id),
				model: `${model.provider}/${model.id}`,
			};
		} catch (error) {
			this.lastError = combined.aborted ? `classifier timed out after ${timeoutMs} ms` : errorText(error);
			return undefined;
		}
	}

	async classify(input: RouteInput, signal: AbortSignal): Promise<RouteScores | undefined> {
		const started = Date.now();
		const timeoutMs = Math.max(1, this.options.timeoutMs);
		const timeout = AbortSignal.timeout(timeoutMs);
		const combined = AbortSignal.any([signal, timeout]);
		let timer: NodeJS.Timeout | undefined;
		const deadline = new Promise<"timeout">((resolve) => {
			timer = setTimeout(() => resolve("timeout"), timeoutMs);
		});
		try {
			const work = (async (): Promise<RouteScores | undefined> => {
				const resolved = await this.resolve();
				const model = resolved.model;
				if (!model) {
					this.lastError = unavailableReason(resolved.description.tried);
					return undefined;
				}
				const context = buildClassifierContext(input);
				const question = context.questions[ROUTE_QUESTION_ID];
				const allowed = new Set(question?.type === "choice" ? Object.keys(question.criteria) : []);
				const options: ModelsClassifierOptions = {
					signal: combined,
					timeoutMs,
					maxRetries: 0,
				};
				if (Object.keys(resolved.headers).length > 0) options.headers = { ...resolved.headers };
				if (model.provider === WORKERS_AI_PROVIDER) options.onPayload = addClefSelector;
				await this.addOAuth(model, options);
				const result = await this.options.registry.classify(model, context, options);
				const parsed = parseClassifierResult(result, allowed);
				if ("error" in parsed) {
					this.lastError = parsed.error;
					// Credentials or the catalog may have changed; look again next time.
					this.invalidate();
					return undefined;
				}
				this.lastError = undefined;
				return {
					label: classifierLabelFor(model.id),
					model: `${model.provider}/${model.id}`,
					probabilities: parsed.probabilities,
					latencyMs: Date.now() - started,
				};
			})();
			const outcome = await Promise.race([work, deadline]);
			if (outcome === "timeout") {
				this.lastError = `classifier timed out after ${timeoutMs} ms`;
				work.catch(() => undefined);
				return undefined;
			}
			if (signal.aborted) {
				this.lastError = "classification aborted";
				return undefined;
			}
			return outcome;
		} catch (error) {
			this.lastError = error instanceof Error ? error.message : String(error);
			this.invalidate();
			return undefined;
		} finally {
			if (timer) clearTimeout(timer);
		}
	}
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** `parseClassifierResult` for another question id. Pure. */
export function parseChoice(
	result: ClassifierResult,
	questionId: string,
	allowedLabels: ReadonlySet<string>,
): { probabilities: Record<string, number> } | { error: string } {
	const answer = result.answers?.[questionId];
	return parseClassifierResult(
		answer ? { ...result, answers: { ...result.answers, [ROUTE_QUESTION_ID]: answer } } : { ...result, answers: {} },
		allowedLabels,
	);
}

/** A classifier that is never available: every message that is not addressed escalates. */
export class NoClassifier implements RouteClassifier {
	readonly label = "none";
	readonly lastError = "no classifier configured";
	async classify(): Promise<RouteScores | undefined> {
		return undefined;
	}
	async describe(): Promise<ClassifierDescription> {
		return { tried: [] };
	}
}
