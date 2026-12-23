/**
 * Helper calls (UI questions `models.question`, activity summaries `models.activity`, recent work
 * `recentWork.model`/`compaction.model`) run on models the user picks for all of Helm, but on the
 * login of the profile they are about. When that profile has no login for the picked model's
 * provider, the call runs on a fallback model with the same profile (the last one is the agent's or
 * thread's own model), never on another profile's login, and one warning says so. An error that
 * remains names the setting to change.
 */

import { parseModelRef } from "../protocol/config.ts";
import { MAIN_PROFILE_ID } from "../protocol/profiles.ts";
import { loadProviderMap } from "../store/config.ts";
import { missingModelLogin } from "../store/profiles.ts";
import type { DaemonContext } from "./context.ts";

const MISSING = /No API key found for ([^\s.:]+)/i;

/** The provider Pi says it has no key for, or undefined when the message is something else. */
export function missingCredentialsProvider(message: string): string | undefined {
	return MISSING.exec(message)?.[1];
}

const settingPlace = (setting: string): string =>
	setting.startsWith("models.") ? "Helm.app Settings → Helper models" : "Helm's config.json";

/** What to tell the user, for an error of a side call: the setting to change, besides Pi's own text. */
export function sideCallErrorText(setting: string, model: string, message: string): string {
	const provider = missingCredentialsProvider(message);
	if (!provider) return message;
	return `${message} (${setting} is "${model}", and this profile has no login for ${provider}: pick another model in ${settingPlace(setting)}, or log in with /login)`;
}

/** Whether a profile has a login for a "provider/id" model, on the machine's provider map (`main` is not checked). */
export function profileHasLogin(
	ctx: Pick<DaemonContext, "paths">,
	profileId: string | undefined,
	env: NodeJS.ProcessEnv = process.env,
): (model: string) => boolean {
	if (profileId === undefined || profileId === MAIN_PROFILE_ID) return () => true;
	const map = loadProviderMap(ctx.paths.configLocal);
	return (model) =>
		missingModelLogin(ctx.paths, profileId, parseModelRef(model)?.provider ?? model, map, env) === undefined;
}

/** Remembers models without credentials for a while, so a failing model is not tried on every call. */
export class SideModelFallback {
	private readonly missing = new Map<string, number>();
	private readonly warned = new Set<string>();
	private readonly now: () => number;
	private readonly warn: (message: string) => void;
	private readonly retryAfterMs: number;

	constructor(options: { warn: (message: string) => void; now?: () => number; retryAfterMs?: number }) {
		this.warn = options.warn;
		this.now = options.now ?? Date.now;
		this.retryAfterMs = options.retryAfterMs ?? 5 * 60_000;
	}

	/**
	 * `attempt(model)` on the configured model; without credentials for it, on the next of
	 * `fallbacks`. `hasLogin` skips a model before a call is made; the "No API key found" of a call
	 * does the same for what it cannot know (`main`). Models are remembered per profile (`scope`).
	 */
	async run<T>(
		setting: string,
		scope: string,
		model: string,
		fallbacks: readonly (string | undefined)[],
		attempt: (model: string) => Promise<T>,
		hasLogin: (model: string) => boolean = () => true,
	): Promise<T> {
		const all = [...new Set([model, ...fallbacks.filter((m) => m !== undefined)])];
		const usable = all.filter(hasLogin);
		const last = usable.at(-1);
		if (last === undefined)
			throw new Error(
				sideCallErrorText(setting, model, `No API key found for ${parseModelRef(model)?.provider ?? model}`),
			);
		const recentlyMissing = (m: string): boolean => {
			const since = this.missing.get(`${scope}\0${m}`);
			return since !== undefined && this.now() - since < this.retryAfterMs;
		};
		for (const m of usable) {
			if (m !== last && recentlyMissing(m)) continue;
			if (m !== model) this.warnOnce(setting, scope, model, m);
			try {
				return await attempt(m);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				if (!missingCredentialsProvider(message)) throw error;
				this.missing.set(`${scope}\0${m}`, this.now());
				if (m === last) throw new Error(sideCallErrorText(setting, m, message));
			}
		}
		throw new Error(`${setting}: no model to run on`);
	}

	private warnOnce(setting: string, scope: string, model: string, used: string): void {
		const key = `${scope}\0${model}\0${used}`;
		if (this.warned.has(key)) return;
		this.warned.add(key);
		this.warn(
			`${setting} "${model}" has no credentials in profile ${scope}; using "${used}" instead (change it in ${settingPlace(setting)})`,
		);
	}
}
