/**
 * Side calls (UI questions `models.question`, activity summaries `models.activity`) run on models
 * the user picks in Helm.app Settings → Helper models. When the picked model's provider has no
 * credentials in the profile ("No API key found for <provider>"), the call is retried once on a
 * fallback model (the agent's own for a question, the trivial thread model for a summary) and one
 * warning says so, not one per call. An error that remains names the setting to change.
 */

const MISSING = /No API key found for ([^\s.:]+)/i;

/** The provider Pi says it has no key for, or undefined when the message is something else. */
export function missingCredentialsProvider(message: string): string | undefined {
	return MISSING.exec(message)?.[1];
}

/** What to tell the user, for an error of a side call: the setting to change, besides Pi's own text. */
export function sideCallErrorText(setting: string, model: string, message: string): string {
	const provider = missingCredentialsProvider(message);
	if (!provider) return message;
	return `${message} (${setting} is "${model}", and this profile has no login for ${provider}: pick another model in Helm.app Settings → Helper models, or log in with /login)`;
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
	 * `attempt(model)` on the configured model; on missing credentials, on `fallback` (when there is
	 * one and it differs). The model is keyed with the profile (`scope`): credentials are per profile.
	 */
	async run<T>(
		setting: string,
		scope: string,
		model: string,
		fallback: string | undefined,
		attempt: (model: string) => Promise<T>,
	): Promise<T> {
		const key = `${scope}\0${model}`;
		const since = this.missing.get(key);
		const skip = since !== undefined && this.now() - since < this.retryAfterMs;
		const canFall = fallback !== undefined && fallback !== model;
		if (!(skip && canFall)) {
			try {
				return await attempt(model);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				const provider = missingCredentialsProvider(message);
				if (!provider) throw error;
				this.missing.set(key, this.now());
				if (!canFall) throw new Error(sideCallErrorText(setting, model, message));
			}
		}
		if (fallback === undefined) throw new Error(sideCallErrorText(setting, model, "No API key found"));
		if (!this.warned.has(key)) {
			this.warned.add(key);
			this.warn(
				`${setting} "${model}" has no credentials in profile ${scope}; using "${fallback}" instead (change it in Helm.app Settings → Helper models)`,
			);
		}
		try {
			return await attempt(fallback);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			throw new Error(sideCallErrorText(setting, fallback, message));
		}
	}
}
