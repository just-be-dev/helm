/**
 * What the Pi that renews a login (`src/extension/renew-login`) tells helmd (`daemon/usage/renew.ts`):
 * its exit code. Pure; no Node APIs.
 */

import { isNetworkError } from "./network.ts";

export const RENEW_EXIT = {
	ok: 0,
	/** The provider refused the login for good: only signing in again helps. */
	refused: 41,
	/** The provider could not be reached. */
	network: 42,
	/** The provider failed (5xx, 429), or anything else. */
	failed: 43,
	/** Another process held auth.json's lock for too long. */
	busy: 44,
	/** Renewed, but not saved. */
	unsaved: 45,
	/** auth.json cannot be written, so nothing was asked. */
	readOnly: 46,
} as const;

/** The exit code for an error of Pi's `getProviderAuth`, whose `cause` is the provider's or the file's. */
export function renewFailure(error: unknown): number {
	const { message, cause } = error instanceof Error ? error : { message: String(error), cause: undefined };
	if (message.startsWith("Credential store modify failed")) {
		return (cause as { code?: unknown } | undefined)?.code === "ELOCKED" ? RENEW_EXIT.busy : RENEW_EXIT.unsaved;
	}
	const text = cause instanceof Error ? cause.message : message;
	// "… failed (401): {…}" (ChatGPT), "HTTP 400: {…}" (pi-sub-anthropic), "status=400; …" (Pi's anthropic).
	const status = Number(/(?:\(|HTTP |status=)([45]\d\d)\b/.exec(text)?.[1]);
	if (status) {
		const final = /invalid_grant|refresh_token_(?:expired|reused|invalidated|revoked)/.test(text);
		return status === 401 || (status < 500 && final) ? RENEW_EXIT.refused : RENEW_EXIT.failed;
	}
	return isNetworkError(cause ?? error) ? RENEW_EXIT.network : RENEW_EXIT.failed;
}
