/**
 * JSON-RPC error codes used by helmd. Standard JSON-RPC 2.0 codes plus Helm codes in the
 * implementation-defined range (-32000 to -32099).
 */

import * as Schema from "effect/Schema";
import { MutableStruct } from "./schema.ts";

export const ErrorCode = {
	// JSON-RPC 2.0
	ParseError: -32700,
	InvalidRequest: -32600,
	MethodNotFound: -32601,
	InvalidParams: -32602,
	InternalError: -32603,
	// Helm
	/** The method exists in the protocol but this helmd does not implement it yet. */
	NotImplemented: -32000,
	/** No `hello` yet, a bad token, or an unknown thread. */
	Unauthorized: -32001,
	/** The connection's role may not call this method, or may not act on this agent/thread. */
	Forbidden: -32002,
	/** Agent, thread, schedule, or digest item not found. */
	NotFound: -32004,
	/** Already exists (e.g. an agent slug or alias). */
	Conflict: -32009,
	/** The object is in the wrong state for this call (e.g. sending to an archived thread). */
	InvalidState: -32010,
	/** A configured limit was reached (e.g. `limits.maxThreadsPerAgent`). */
	LimitReached: -32011,
	/** A Pi child failed to start or answer. */
	PiError: -32020,
	/** helmd is shutting down or the connection dropped; retry after reconnecting. */
	Unavailable: -32030,
	/** Protocol version mismatch in `hello`. */
	VersionMismatch: -32040,
	/** A secret reference could not be resolved; `data` is `{ provider, reason }` (see `secrets.ts`). */
	SecretUnavailable: -32050,
} as const;

export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

export const HelmErrorShape = MutableStruct({
	code: Schema.Finite,
	message: Schema.String,
	data: Schema.optionalKey(Schema.Unknown),
}).annotate({ identifier: "HelmErrorShape" });
export interface HelmErrorShape extends Schema.Schema.Type<typeof HelmErrorShape> {}

/** An error with a JSON-RPC code. Thrown by handlers; rejected by the client. */
export class HelmError extends Error {
	readonly code: number;
	readonly data: unknown;

	constructor(code: number, message: string, data?: unknown) {
		super(message);
		this.name = "HelmError";
		this.code = code;
		this.data = data;
	}

	toJSON(): HelmErrorShape {
		return this.data === undefined
			? { code: this.code, message: this.message }
			: { code: this.code, message: this.message, data: this.data };
	}

	static from(error: unknown): HelmError {
		if (error instanceof HelmError) return error;
		const message = error instanceof Error ? error.message : String(error);
		return new HelmError(ErrorCode.InternalError, message);
	}
}

export function isHelmError(error: unknown, code?: number): error is HelmError {
	return error instanceof HelmError && (code === undefined || error.code === code);
}

export const notImplemented = (method: string): HelmError =>
	new HelmError(ErrorCode.NotImplemented, `${method} is not implemented yet`);
export const notFound = (what: string): HelmError => new HelmError(ErrorCode.NotFound, `${what} not found`);
export const invalidParams = (message: string): HelmError => new HelmError(ErrorCode.InvalidParams, message);
export const forbidden = (message: string): HelmError => new HelmError(ErrorCode.Forbidden, message);
export const invalidState = (message: string): HelmError => new HelmError(ErrorCode.InvalidState, message);
