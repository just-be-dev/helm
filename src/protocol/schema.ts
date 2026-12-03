/**
 * Helpers for the protocol's Effect Schemas.
 *
 * Every shape that crosses a process boundary (the helmd socket, files under `~/.helm`, the
 * app) is an Effect Schema in `src/protocol/*.ts`, with its TS type derived from it. The schemas
 * describe the JSON as it is: no transformations, so a decoded value is the JSON value and
 * helmd keeps writing with `JSON.stringify`. The rest of Helm is plain TS that mutates these
 * records in place, so struct keys and arrays are mutable (`MutableStruct`,
 * `Schema.mutable(Schema.Array(…))`), as the hand-written interfaces were.
 */

import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

/** `Schema.Struct` whose keys are mutable in the derived type (plain TS interfaces were). */
export function MutableStruct<const F extends Schema.Struct.Fields>(fields: F) {
	return Schema.Struct(Struct.map(fields, Schema.mutableKey));
}

/** A schema `decodeJson` takes: no services needed to decode. */
export type DecodableSchema = Schema.Top & { readonly DecodingServices: never };

/**
 * Check a JSON value read at a boundary (a socket line, a file) against a protocol schema.
 *
 * On success it returns the input itself, not Effect's decoded copy: the schemas carry no
 * transformations, and keeping the input keeps keys this version does not know (written by a
 * newer Helm) and the key order, so a record read and written back is byte-for-byte the same.
 * On failure the message names the path and what was expected.
 */
export function decodeJson<S extends DecodableSchema>(
	schema: S,
	value: unknown,
): { ok: true; value: S["Type"] } | { ok: false; error: string } {
	const result = Schema.decodeUnknownResult(schema)(value, { errors: "first" });
	if (Result.isFailure(result)) return { ok: false, error: result.failure.message };
	// SAFETY: the schemas in src/protocol are transformation-free (Type and Encoded agree), so a
	// value that decodes is already of the schema's type; decoding only dropped unknown keys.
	return { ok: true, value: value as S["Type"] };
}

/** `decodeJson`, throwing an `Error` with `what` in its message on failure. */
export function decodeJsonOrThrow<S extends DecodableSchema>(
	schema: S,
	value: unknown,
	what: string,
): S["Type"] {
	const r = decodeJson(schema, value);
	if (!r.ok) throw new Error(`invalid ${what}: ${r.error}`);
	return r.value;
}
