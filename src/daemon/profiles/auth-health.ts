/**
 * Auth health: which profile logins failed on a model call and have not worked since. helmd's
 * supervisor reports a failed run (`report`) and a good one (`succeed`); the profiles plugin tells
 * it when a profile's auth.json changed (`recheck`), which clears a problem once the credential is a
 * different one that looks good, and when nothing on the profile uses the provider any more
 * (`prune`, with `provider-users.ts`). The state is in memory (a restart forgets it; the next failure sets
 * it again) and holds no secret: a credential is remembered only as a hash.
 *
 * Shared through `authHealthFor(ctx)`: one per daemon context, whichever plugin asks first.
 */

import { createHash } from "node:crypto";
import { MAIN_PROFILE_ID, type ProfileAuthProblem } from "../../protocol/profiles.ts";
import { isAuthError, neutralProvider } from "../../protocol/provider-map.ts";
import type { DaemonContext } from "../context.ts";

type Kind = ProfileAuthProblem["kind"];

/** What an auth failure is, or `undefined` when the message is not about a login. */
export function classifyAuthError(message: string): Kind | undefined {
	if (
		/invalid_grant|refresh token (has )?(expired|is invalid|was revoked)|refresh (request )?failed|token (has )?expired/i.test(
			message,
		)
	)
		return "expired";
	if (
		/no working login|has no login for|no api key|no credentials|not logged in|api key (is )?(missing|not set|required)/i.test(
			message,
		)
	)
		return "missing";
	if (isAuthError(message)) return "rejected";
	return undefined;
}

/**
 * The provider an auth error names ("OAuth refresh failed for anthropic: …"), when it does; the
 * thread's model provider otherwise. A provider name has the shape of `PROVIDER_PATTERN`.
 */
export function authErrorProvider(message: string, fallback: string): string {
	const m = /(?:refresh failed|login|credentials?|key) for ([a-z0-9][a-z0-9._-]{0,63})\b/i.exec(message);
	return m?.[1]?.toLowerCase() ?? fallback;
}

/** The first line of an error, cut to a card's length. */
function firstLine(message: string): string {
	const line = message.split("\n")[0]?.trim() ?? message;
	return line.length > 400 ? `${line.slice(0, 400)}…` : line;
}

interface Entry {
	profile: string;
	provider: string;
	kind: Kind;
	message: string;
	since: string;
	threads: Set<string>;
	/** The provider that failed, and those of the models that failed on it (an error may name another one). */
	providers: Set<string>;
	/** Hash of the credential when it failed ("none": there was none). */
	fingerprint: string;
}

export interface AuthHealthHooks {
	/** The profile's stored credential for the provider (auth.json entry), or undefined. */
	readCredential(profileId: string, provider: string): unknown;
	/** What on the profile still runs on one of these providers, by name. */
	users(profileId: string, providers: ReadonlySet<string>, missing: boolean): string[];
	now(): number;
	/** A profile's problems changed: publish it. */
	changed(profileId: string): void;
}

export class AuthHealth {
	private readonly entries = new Map<string, Entry>();
	private hooks: AuthHealthHooks = {
		readCredential: () => undefined,
		users: () => [],
		now: Date.now,
		changed: () => {},
	};

	attach(hooks: AuthHealthHooks): void {
		this.hooks = hooks;
	}

	/** Both Claude providers are one login of the profile: whichever runs, a new one ends the problem. */
	private key(profile: string, provider: string): string {
		return `${profile}\u0000${neutralProvider(provider)}`;
	}

	private fingerprint(profile: string, provider: string): string {
		const cred = this.read(profile, provider);
		return cred === undefined ? "none" : createHash("sha256").update(JSON.stringify(cred)).digest("hex");
	}

	private read(profile: string, provider: string): unknown {
		try {
			return this.hooks.readCredential(profile, provider);
		} catch {
			return undefined;
		}
	}

	/**
	 * A model call on `profile` failed with `message`. Returns whether it was a login problem.
	 * `modelProvider`: the provider of the model it ran, when the error names another one.
	 */
	report(
		profile: string | undefined,
		provider: string,
		message: string,
		threadId?: string,
		modelProvider = provider,
	): boolean {
		const kind = classifyAuthError(message);
		if (!kind) return false;
		const id = profile ?? MAIN_PROFILE_ID;
		const key = this.key(id, provider);
		const old = this.entries.get(key);
		if (old) {
			old.threads.add(threadId ?? "");
			old.providers.add(modelProvider);
			if (old.kind === kind && old.message === firstLine(message)) return true;
			old.kind = kind;
			old.message = firstLine(message);
			this.hooks.changed(id);
			return true;
		}
		this.entries.set(key, {
			profile: id,
			provider,
			kind,
			message: firstLine(message),
			since: new Date(this.hooks.now()).toISOString(),
			threads: new Set(threadId ? [threadId] : []),
			providers: new Set([provider, modelProvider]),
			fingerprint: this.fingerprint(id, provider),
		});
		this.hooks.changed(id);
		return true;
	}

	/** A model call on `profile` and `provider` worked. */
	succeed(profile: string | undefined, provider: string): void {
		const id = profile ?? MAIN_PROFILE_ID;
		if (this.entries.delete(this.key(id, provider))) this.hooks.changed(id);
	}

	/**
	 * The profile's auth.json changed: a problem is over when its provider now has a credential
	 * that is not the one that failed (and, for a login, is not already expired).
	 */
	recheck(profile: string): void {
		let cleared = false;
		for (const [key, e] of this.entries) {
			if (e.profile !== profile) continue;
			const cred = this.read(profile, e.provider);
			if (cred === undefined || this.fingerprint(profile, e.provider) === e.fingerprint) continue;
			const expires = (cred as { type?: unknown; expires?: unknown }).expires;
			if (typeof expires === "number" && expires <= this.hooks.now()) continue;
			this.entries.delete(key);
			cleared = true;
		}
		if (cleared) this.hooks.changed(profile);
	}

	/** Drop the problems of providers nothing on their profile uses any more (a model or profile changed). */
	prune(): void {
		const cleared = new Set<string>();
		for (const [key, e] of this.entries) {
			if (this.hooks.users(e.profile, e.providers, e.kind === "missing").length > 0) continue;
			this.entries.delete(key);
			cleared.add(e.profile);
		}
		for (const profile of cleared) this.hooks.changed(profile);
	}

	/** The profile's problems, oldest first. `liveThreads` keeps the thread ids it still lists. */
	problems(profile: string, liveThreads: (id: string) => boolean): ProfileAuthProblem[] {
		return [...this.entries.values()]
			.filter((e) => e.profile === profile)
			.sort((a, b) => a.since.localeCompare(b.since))
			.map((e) => ({
				provider: e.provider,
				kind: e.kind,
				message: e.message,
				since: e.since,
				threads: [...e.threads].filter((t) => t !== "" && liveThreads(t)),
				users: this.hooks.users(profile, e.providers, e.kind === "missing"),
			}))
			.filter((p) => p.users.length > 0);
	}

	/** Whether the profile has a problem with this provider. */
	has(profile: string | undefined, provider: string): boolean {
		return this.entries.has(this.key(profile ?? MAIN_PROFILE_ID, provider));
	}
}

const registry = new WeakMap<DaemonContext, AuthHealth>();

/** The daemon's auth health (created on first use). */
export function authHealthFor(ctx: DaemonContext): AuthHealth {
	let health = registry.get(ctx);
	if (!health) {
		health = new AuthHealth();
		registry.set(ctx, health);
	}
	return health;
}
