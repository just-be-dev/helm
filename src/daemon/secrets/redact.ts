/**
 * Process-wide redaction of resolved secret values. Every value a `SecretsRegistry` resolves is
 * registered here; helmd's loggers and `ctx.publish` pass their output through `redactText` /
 * `redactDeep`, so a value that leaks into a message or an event payload is replaced with
 * `[redacted]`. Process-wide on purpose: scrubbing more than needed is safe, and several daemons
 * in one test process share the loggers' module.
 */

export const REDACTED = "[redacted]";

/** Values shorter than this are not scrubbed (they would mangle ordinary text). */
const MIN_LENGTH = 4;

const values = new Map<string, number>();

/** Register a value to scrub. Returns a function that unregisters it (counted, so shared values stay). */
export function registerSecretValue(value: string): () => void {
	if (value.length < MIN_LENGTH) return () => {};
	values.set(value, (values.get(value) ?? 0) + 1);
	let done = false;
	return () => {
		if (done) return;
		done = true;
		const n = (values.get(value) ?? 1) - 1;
		if (n <= 0) values.delete(value);
		else values.set(value, n);
	};
}

export function hasSecretValues(): boolean {
	return values.size > 0;
}

export function redactText(text: string): string {
	if (values.size === 0) return text;
	let out = text;
	// Longest first, so a value containing another is replaced whole.
	for (const value of [...values.keys()].sort((a, b) => b.length - a.length)) {
		if (out.includes(value)) out = out.split(value).join(REDACTED);
		// Also its JSON-escaped form, as it appears inside a serialized payload.
		const escaped = JSON.stringify(value).slice(1, -1);
		if (escaped !== value && out.includes(escaped)) out = out.split(escaped).join(REDACTED);
	}
	return out;
}

/** A copy of a JSON-like value with every string scrubbed (the value itself when nothing matches). */
export function redactDeep<T>(value: T): T {
	if (values.size === 0) return value;
	return walk(value) as T;
}

function walk(value: unknown): unknown {
	if (typeof value === "string") return redactText(value);
	if (Array.isArray(value)) {
		let changed = false;
		const out = value.map((v) => {
			const r = walk(v);
			if (r !== v) changed = true;
			return r;
		});
		return changed ? out : value;
	}
	if (value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
		let changed = false;
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(value)) {
			const r = walk(v);
			if (r !== v) changed = true;
			out[k] = r;
		}
		return changed ? out : value;
	}
	return value;
}
