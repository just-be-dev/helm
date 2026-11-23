/**
 * Newline-delimited JSON-RPC 2.0 framing shared by helmd and its clients.
 *
 * Framing: one JSON object per line, LF-terminated, UTF-8. Split on LF only (not Node's
 * `readline`, which also splits on U+2028/U+2029 inside strings); an optional CR before LF is
 * stripped. The same reader is used for Pi's RPC stdout.
 */

import { StringDecoder } from "node:string_decoder";
import type { HelmErrorShape } from "./errors.ts";

export type JsonRpcId = string | number;

export interface JsonRpcRequest {
	jsonrpc: "2.0";
	id: JsonRpcId;
	method: string;
	params?: unknown;
}

export interface JsonRpcNotification {
	jsonrpc: "2.0";
	method: string;
	params?: unknown;
}

export interface JsonRpcSuccess {
	jsonrpc: "2.0";
	id: JsonRpcId;
	result: unknown;
}

export interface JsonRpcFailure {
	jsonrpc: "2.0";
	id: JsonRpcId | null;
	error: HelmErrorShape;
}

export type JsonRpcResponse = JsonRpcSuccess | JsonRpcFailure;
export type JsonRpcMessage = JsonRpcRequest | JsonRpcNotification | JsonRpcResponse;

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
	private buffer = "";
	private readonly onLine: (line: string) => void;
	private readonly maxLineBytes: number;

	constructor(onLine: (line: string) => void, options: { maxLineBytes?: number } = {}) {
		this.onLine = onLine;
		this.maxLineBytes = options.maxLineBytes ?? 64 * 1024 * 1024;
	}

	push(chunk: Buffer | string): void {
		this.buffer += typeof chunk === "string" ? chunk : this.decoder.write(chunk);
		let start = 0;
		while (true) {
			const nl = this.buffer.indexOf("\n", start);
			if (nl === -1) break;
			this.emit(this.buffer.slice(start, nl));
			start = nl + 1;
		}
		this.buffer = start === 0 ? this.buffer : this.buffer.slice(start);
		if (this.buffer.length > this.maxLineBytes) {
			throw new Error(`line longer than ${this.maxLineBytes} bytes`);
		}
	}

	end(): void {
		this.buffer += this.decoder.end();
		if (this.buffer.length > 0) this.emit(this.buffer);
		this.buffer = "";
	}

	private emit(line: string): void {
		const clean = line.endsWith("\r") ? line.slice(0, -1) : line;
		if (clean.length > 0) this.onLine(clean);
	}
}
