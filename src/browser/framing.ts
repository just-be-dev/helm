/**
 * Chrome native messaging framing: every message is UTF-8 JSON preceded by its byte length as a
 * 32-bit unsigned integer in native byte order (little-endian on every platform Chrome runs on).
 * Chrome refuses a message from the host larger than 1 MiB; messages to the host may be up to 4 GiB.
 */

/** Largest message the host may send to the browser (Chrome's limit). */
export const MAX_HOST_MESSAGE_BYTES = 1024 * 1024;
/** Largest message the host accepts from the browser (a screenshot is a few MB of base64). */
export const MAX_BROWSER_MESSAGE_BYTES = 64 * 1024 * 1024;

export class FrameTooLargeError extends Error {
	readonly bytes: number;
	constructor(bytes: number, limit: number) {
		super(`native message of ${bytes} bytes is over the ${limit}-byte limit`);
		this.name = "FrameTooLargeError";
		this.bytes = bytes;
	}
}

/** One frame: 4-byte little-endian length, then the JSON. Throws when over `limit`. */
export function encodeFrame(message: unknown, limit = MAX_HOST_MESSAGE_BYTES): Buffer {
	const body = Buffer.from(JSON.stringify(message), "utf8");
	if (body.length > limit) throw new FrameTooLargeError(body.length, limit);
	const header = Buffer.alloc(4);
	header.writeUInt32LE(body.length, 0);
	return Buffer.concat([header, body]);
}

/**
 * Splits a byte stream into messages. Feed it chunks as they arrive; it returns the complete
 * messages so far (parsed JSON) and keeps a partial frame for the next chunk.
 */
export class FrameDecoder {
	private buffer: Buffer = Buffer.alloc(0);
	private readonly limit: number;

	constructor(limit = MAX_BROWSER_MESSAGE_BYTES) {
		this.limit = limit;
	}

	push(chunk: Buffer): unknown[] {
		this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
		const out: unknown[] = [];
		while (this.buffer.length >= 4) {
			const length = this.buffer.readUInt32LE(0);
			if (length > this.limit) throw new FrameTooLargeError(length, this.limit);
			if (this.buffer.length < 4 + length) break;
			const body = this.buffer.subarray(4, 4 + length).toString("utf8");
			this.buffer = this.buffer.subarray(4 + length);
			out.push(JSON.parse(body));
		}
		return out;
	}

	/** Bytes of an incomplete frame still waiting for more input. */
	get pending(): number {
		return this.buffer.length;
	}
}
