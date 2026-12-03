/**
 * Newline-delimited JSON-RPC 2.0 framing shared by helmd and its clients.
 *
 * Framing: one JSON object per line, LF-terminated, UTF-8. Split on LF only (not Node's
 * `readline`, which also splits on U+2028/U+2029 inside strings); an optional CR before LF is
 * stripped. The same reader is used for Pi's RPC stdout.
 */

import { StringDecoder } from "node:string_decoder";
import * as Schema from "effect/Schema";
import { HelmErrorShape } from "./errors.ts";
import { MutableStruct } from "./schema.ts";

export const JsonRpcId = Schema.Union([Schema.String, Schema.Finite]).annotate({ identifier: "JsonRpcId" });
export type JsonRpcId = typeof JsonRpcId.Type;

export const JsonRpcRequest = MutableStruct({
	jsonrpc: Schema.Literal("2.0"),
	id: JsonRpcId,
	method: Schema.String,
	params: Schema.optionalKey(Schema.Unknown),
}).annotate({ identifier: "JsonRpcRequest" });
export interface JsonRpcRequest extends Schema.Schema.Type<typeof JsonRpcRequest> {}

export const JsonRpcNotification = MutableStruct({
	jsonrpc: Schema.Literal("2.0"),
	method: Schema.String,
	params: Schema.optionalKey(Schema.Unknown),
}).annotate({ identifier: "JsonRpcNotification" });
export interface JsonRpcNotification extends Schema.Schema.Type<typeof JsonRpcNotification> {}

export const JsonRpcSuccess = MutableStruct({
	jsonrpc: Schema.Literal("2.0"),
	id: JsonRpcId,
	result: Schema.Unknown,
}).annotate({ identifier: "JsonRpcSuccess" });
export interface JsonRpcSuccess extends Schema.Schema.Type<typeof JsonRpcSuccess> {}

export const JsonRpcFailure = MutableStruct({
	jsonrpc: Schema.Literal("2.0"),
	id: Schema.NullOr(JsonRpcId),
	error: HelmErrorShape,
}).annotate({ identifier: "JsonRpcFailure" });
export interface JsonRpcFailure extends Schema.Schema.Type<typeof JsonRpcFailure> {}

export const JsonRpcResponse = Schema.Union([JsonRpcSuccess, JsonRpcFailure]).annotate({
	identifier: "JsonRpcResponse",
});
export type JsonRpcResponse = typeof JsonRpcResponse.Type;
export const JsonRpcMessage = Schema.Union([JsonRpcRequest, JsonRpcNotification, JsonRpcResponse]).annotate({
	identifier: "JsonRpcMessage",
});
export type JsonRpcMessage = typeof JsonRpcMessage.Type;

export function isRequest(msg: unknown): msg is JsonRpcRequest {
	const m = msg as Partial<JsonRpcRequest> | null;
	return (
		typeof m === "object" &&
		m !== null &&
		typeof m.method === "string" &&
		(typeof m.id === "string" || typeof m.id === "number")
	);
}

export function isNotification(msg: unknown): msg is JsonRpcNotification {
	const m = msg as Partial<JsonRpcRequest> | null;
	return typeof m === "object" && m !== null && typeof m.method === "string" && m.id === undefined;
}

export function isResponse(msg: unknown): msg is JsonRpcResponse {
	const m = msg as Record<string, unknown> | null;
	return typeof m === "object" && m !== null && "id" in m && ("result" in m || "error" in m) && !("method" in m);
}

/** Serialize one record with its terminating LF. */
export function encodeLine(value: unknown): string {
	return `${JSON.stringify(value)}\n`;
}

/**
 * Incremental LF-only line splitter. Feed it chunks (Buffer or string); it calls `onLine`
 * for each complete line. `end()` flushes a trailing line without LF.
 */
export class LineReader {
	private readonly decoder = new StringDecoder("utf8");
	/** Pieces of the current unfinished line, joined only when its LF arrives (linear time). */
	private parts: string[] = [];
	private partialLength = 0;
	private readonly onLine: (line: string) => void;
	private readonly maxLineBytes: number;

	constructor(onLine: (line: string) => void, options: { maxLineBytes?: number } = {}) {
		this.onLine = onLine;
		this.maxLineBytes = options.maxLineBytes ?? 64 * 1024 * 1024;
	}

	push(chunk: Buffer | string): void {
		// Only the new text is searched for LF, so a long line costs linear time, not quadratic.
		const text = typeof chunk === "string" ? chunk : this.decoder.write(chunk);
		let start = 0;
		let nl = text.indexOf("\n");
		while (nl !== -1) {
			this.emit(this.takeLine(text.slice(start, nl)));
			start = nl + 1;
			nl = text.indexOf("\n", start);
		}
		if (start < text.length) {
			const rest = start === 0 ? text : text.slice(start);
			this.parts.push(rest);
			this.partialLength += rest.length;
		}
		if (this.partialLength > this.maxLineBytes) {
			throw new Error(`line longer than ${this.maxLineBytes} bytes`);
		}
	}

	end(): void {
		const line = this.takeLine(this.decoder.end());
		if (line.length > 0) this.emit(line);
	}

	/** The unfinished line's pieces followed by `tail`; resets the unfinished line. */
	private takeLine(tail: string): string {
		if (this.parts.length === 0) return tail;
		this.parts.push(tail);
		const line = this.parts.join("");
		this.parts = [];
		this.partialLength = 0;
		return line;
	}

	private emit(line: string): void {
		const clean = line.endsWith("\r") ? line.slice(0, -1) : line;
		if (clean.length > 0) this.onLine(clean);
	}
}
