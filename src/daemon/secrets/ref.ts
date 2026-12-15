/**
 * Secret references: `<provider>://<provider-specific path>`, e.g. `op://Work/Anthropic/credential`,
 * `env://ANTHROPIC_API_KEY`, `file://~/.config/helm/key`. A bare name without a scheme is an error.
 */

import { ErrorCode, HelmError } from "../../protocol/errors.ts";

export interface SecretRef {
	/** The provider id (`op`, `env`, `file`); lower case. */
	readonly provider: string;
	/** Everything after `://`, unchanged (1Password reads it as is). */
	readonly path: string;
	/** The reference as written. */
	readonly raw: string;
}

const SCHEME = /^([a-z][a-z0-9+.-]*):\/\/(.*)$/is;

/** Parse a reference; throws `SecretUnavailable` (`invalid-ref`) for a malformed one. */
export function parseSecretRef(raw: string): SecretRef {
	const ref = tryParseSecretRef(raw);
	if (!ref) {
		throw new HelmError(
			ErrorCode.SecretUnavailable,
			`not a secret reference: expected <provider>://<path>, e.g. env://NAME or op://vault/item/field`,
			{ reason: "invalid-ref" },
		);
	}
	return ref;
}

export function tryParseSecretRef(raw: string): SecretRef | undefined {
	if (typeof raw !== "string") return undefined;
	const match = SCHEME.exec(raw.trim());
	if (!match) return undefined;
	const provider = (match[1] ?? "").toLowerCase();
	const path = match[2] ?? "";
	if (path.length === 0) return undefined;
	return { provider, path, raw: raw.trim() };
}

export function isSecretRef(raw: string): boolean {
	return tryParseSecretRef(raw) !== undefined;
}

export function formatSecretRef(provider: string, path: string): string {
	return `${provider}://${path}`;
}
