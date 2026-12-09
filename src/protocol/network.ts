/**
 * The network as helmd sees it (docs/DESIGN.md "Offline"). helmd owns one connectivity monitor;
 * the supervisor, the Orchestrator module and background jobs read it, and `network.changed` tells
 * clients when it goes offline or comes back.
 *
 * `isNetworkError` is the one classifier every part uses: it says whether an error message means
 * "the host could not reach the provider" (DNS, connection refused or reset, timeouts, fetch
 * failures, an OAuth refresh that failed for one of these), as opposed to a real error the provider
 * returned (auth rejected, 4xx, model not found). Pure; no Node APIs.
 */

import * as Schema from "effect/Schema";
import { MutableStruct } from "./schema.ts";

/** `online`: the last check (or the last call) reached the network. `offline`: checks fail; helmd retries them with backoff. */
export const NetworkState = Schema.Literals(["online", "offline"]).annotate({ identifier: "NetworkState" });
export type NetworkState = typeof NetworkState.Type;

export const NetworkStatus = MutableStruct({
	state: NetworkState,
	/** ISO 8601: when it entered this state (helmd's start for the first `online`). */
	since: Schema.String,
	/** While offline: the error that showed it (one line). */
	error: Schema.optionalKey(Schema.String),
	/** While offline: when helmd checks again (ISO 8601). */
	nextCheckAt: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "NetworkStatus" });
export interface NetworkStatus extends Schema.Schema.Type<typeof NetworkStatus> {}

/** Error codes of Node's networking layer (and Bun's fetch) that mean the network, not the provider. */
const NETWORK_CODES = [
	"ENOTFOUND",
	"EAI_AGAIN",
	"EAI_NONAME",
	"EAI_FAIL",
	"ECONNRESET",
	"ECONNREFUSED",
	"ECONNABORTED",
	"ETIMEDOUT",
	"ESOCKETTIMEDOUT",
	"ENETUNREACH",
	"ENETDOWN",
	"EHOSTUNREACH",
	"EHOSTDOWN",
	"EPIPE",
	"UND_ERR_CONNECT_TIMEOUT",
	"UND_ERR_SOCKET",
	"UND_ERR_HEADERS_TIMEOUT",
	"ConnectionRefused",
	"ConnectionClosed",
	"FailedToOpenSocket",
];

const NETWORK_PATTERN = new RegExp(
	[
		`(?<![A-Za-z0-9_])(?:${NETWORK_CODES.join("|")})(?![A-Za-z0-9_])`,
		"getaddrinfo",
		"fetch failed",
		"failed to fetch",
		"socket connection was closed",
		"socket hang up",
		"other side closed",
		"network ?(?:error|is unreachable|connection was lost)",
		"connection (?:refused|reset|lost|closed|error|timed out)",
		"unable to connect",
		"dns lookup failed",
		"no internet connection",
		"the internet connection appears to be offline",
	].join("|"),
	"i",
);

/**
 * Real errors that merely mention the network: an HTTP status from the provider means it was
 * reached, and an auth or quota failure is no outage. These win over the network patterns.
 */
const REAL_ERROR_PATTERN =
	/(?<![a-z0-9])(?:400|401|402|403|404|409|413|422)(?![a-z0-9])|invalid[_ ](?:api[_ ])?key|unauthori[sz]ed|forbidden|permission|invalid_grant|invalid_client|refresh token (?:is )?(?:invalid|expired|revoked)|not[_ ]found_error|model.{0,40}not (?:found|exist|available)|quota|billing|credit balance/i;

/** Whether `error` (an Error, its message, or anything with a `code`/`cause`) is a network failure. */
export function isNetworkError(error: unknown): boolean {
	const text = networkErrorText(error);
	if (!text) return false;
	if (REAL_ERROR_PATTERN.test(text)) return false;
	return NETWORK_PATTERN.test(text);
}

/** The text the classifier reads: message, code and causes (fetch hides the reason in `cause`). */
function networkErrorText(error: unknown, depth = 0): string {
	if (error === undefined || error === null || depth > 4) return "";
	if (typeof error === "string") return error;
	if (typeof error !== "object") return String(error);
	const e = error as { message?: unknown; code?: unknown; cause?: unknown; errno?: unknown };
	const parts: string[] = [];
	if (typeof e.message === "string") parts.push(e.message);
	if (typeof e.code === "string") parts.push(e.code);
	if (e.cause !== undefined && e.cause !== error) parts.push(networkErrorText(e.cause, depth + 1));
	return parts.filter(Boolean).join(" ");
}

/** One line, at most `max` characters, for statuses and logs. */
export function networkErrorLine(error: unknown, max = 200): string {
	const text = networkErrorText(error).replace(/\s+/g, " ").trim();
	return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** The line Orchestrator and the app show while offline. */
export const OFFLINE_TEXT = "Offline: waiting for the network; your message will be sent when it's back.";

/**
 * Whether `error` is Pi failing to take its credential-store file lock (another Pi process holds
 * it, typically while several refresh the same subscription OAuth token at once). Transient: helmd
 * retries the run after a short jittered delay (docs/DESIGN.md "Offline").
 */
export function isCredentialLockError(error: unknown): boolean {
	const text = networkErrorText(error);
	return /credential store/i.test(text) && /lock file is already being held|ELOCKED/i.test(text);
}
