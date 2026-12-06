/**
 * Generate `app/src/protocol_gen.rs`: Rust structs for the protocol types the Helm app reads,
 * from the protocol's JSON Schema (`src/protocol/json-schema.ts`) and the list in `types.ts`.
 * `mise run protocol:gen` writes it; `test/protocol/schema.test.ts` fails when it is stale.
 */

import { protocolJsonSchema } from "../../src/protocol/json-schema.ts";
import { COPY, FIELD_TYPES, FLATTEN, INLINE_NAMES, INTEGERS, ROOTS, SERIALIZE } from "./types.ts";

interface JsonSchema {
	$ref?: string;
	type?: string;
	enum?: unknown[];
	const?: unknown;
	properties?: Record<string, JsonSchema>;
	required?: string[];
	additionalProperties?: boolean | JsonSchema;
	items?: JsonSchema;
	anyOf?: JsonSchema[];
	oneOf?: JsonSchema[];
	allOf?: JsonSchema[];
}

interface Field {
	prop: string;
	/** The Rust type, `Option<…>` included. */
	type: string;
	kind: "option" | "vec" | "map" | "bool" | "plain";
}

interface Struct {
	name: string;
	/** `$defs` name or `Def.prop` path, for the doc comment. */
	source: string;
	fields: Field[];
	flatten: [field: string, type: string][];
}

const RUST_KEYWORDS = new Set(
	"as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut pub ref return self static struct super trait true type unsafe use where while abstract become box do final macro override priv try typeof unsized virtual yield".split(
		" ",
	),
);

const refName = (ref: string): string => ref.replace("#/$defs/", "");

/** serde's `rename_all = "camelCase"` applied to a snake_case field name. */
function serdeCamel(snake: string): string {
	return snake.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());
}

function snake(prop: string): string {
	return prop.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
}

function isStruct(s: JsonSchema): boolean {
	return s.type === "object" && s.properties !== undefined;
}

export function protocolRustText(): string {
	const defs = protocolJsonSchema().$defs as Record<string, JsonSchema>;
	const structs = new Map<string, Struct>();
	const queue: [name: string, source: string, schema: JsonSchema][] = [];
	const used = { map: false, value: false };

	/** Each Rust name's schema and where it was first found: two schemas may share a name only when equal. */
	const named = new Map<string, { source: string; json: string }>();
	const enqueue = (name: string, source: string, schema: JsonSchema): string => {
		const json = JSON.stringify(schema);
		const seen = named.get(name);
		if (seen && seen.json !== json) throw new Error(`${source} and ${seen.source} differ but are both named ${name}`);
		if (!seen) {
			named.set(name, { source, json });
			queue.push([name, source, schema]);
		}
		return name;
	};

	/** The Rust type of a schema at `path` (`Def.prop`), without the optional wrapper. */
	const rustType = (s: JsonSchema, path: string, prop: string): { type: string; nullable: boolean } => {
		if (s.$ref) {
			const name = refName(s.$ref);
			const def = defs[name];
			if (!def) throw new Error(`${path}: unknown $ref ${s.$ref}`);
			if (isStruct(def)) return { type: enqueue(name, name, def), nullable: false };
			return rustType(def, path, prop);
		}
		const union = s.anyOf ?? s.oneOf;
		if (union) {
			const nonNull = union.filter((u) => u.type !== "null");
			const nullable = nonNull.length < union.length;
			const only = nonNull.length === 1 ? nonNull[0] : undefined;
			if (only) return { type: rustType(only, path, prop).type, nullable };
			if (nonNull.every((u) => isStringy(u))) return { type: "String", nullable };
			used.value = true;
			return { type: "Value", nullable };
		}
		if (s.const !== undefined) return { type: rustType({ type: typeof s.const }, path, prop).type, nullable: false };
		switch (s.type) {
			case "string":
				return { type: "String", nullable: false };
			case "boolean":
				return { type: "bool", nullable: false };
			case "integer":
				return { type: INTEGERS[path] ?? INTEGERS[prop] ?? "i64", nullable: false };
			case "number":
				return { type: INTEGERS[path] ?? INTEGERS[prop] ?? "f64", nullable: false };
			case "array": {
				const item = s.items ? rustType(s.items, `${path}[]`, prop).type : "Value";
				if (!s.items) used.value = true;
				return { type: `Vec<${item}>`, nullable: false };
			}
			case "object": {
				if (s.properties) {
					const name = INLINE_NAMES[path];
					if (!name)
						throw new Error(`${path}: inline object; name it in INLINE_NAMES (scripts/protocol-rust/types.ts)`);
					return { type: enqueue(name, path, s), nullable: false };
				}
				if (typeof s.additionalProperties === "object") {
					used.map = true;
					return {
						type: `BTreeMap<String, ${rustType(s.additionalProperties, `${path}{}`, prop).type}>`,
						nullable: false,
					};
				}
				used.value = true;
				return { type: "Value", nullable: false };
			}
			default:
				used.value = true;
				return { type: "Value", nullable: false };
		}
	};

	const isStringy = (s: JsonSchema): boolean => {
		if (s.$ref) {
			const def = defs[refName(s.$ref)];
			return def !== undefined && isStringy(def);
		}
		if (s.anyOf ?? s.oneOf) return (s.anyOf ?? s.oneOf ?? []).every(isStringy);
		return s.type === "string" || typeof s.const === "string";
	};

	const build = (name: string, source: string, schema: JsonSchema): Struct => {
		const flattenSpec = Object.entries(FLATTEN[name] ?? {});
		const flattened = new Set<string>();
		for (const [, type] of flattenSpec) {
			const inner = defs[type];
			if (!inner || !isStruct(inner)) throw new Error(`FLATTEN ${name}: ${type} is not a struct schema`);
			enqueue(type, type, inner);
			for (const p of Object.keys(inner.properties ?? {})) {
				if (!schema.properties?.[p]) throw new Error(`FLATTEN ${name}: no property ${p} of ${type}`);
				flattened.add(p);
			}
		}
		const required = new Set(schema.required ?? []);
		const fields: Field[] = [];
		for (const [prop, s] of Object.entries(schema.properties ?? {})) {
			if (flattened.has(prop)) continue;
			const path = `${name}.${prop}`;
			const override = FIELD_TYPES[`${name}.${prop}`];
			if (override) {
				if (override.includes("BTreeMap")) used.map = true;
				if (override.includes("Value")) used.value = true;
				const kind = override.startsWith("Option<") ? "option" : "plain";
				fields.push({ prop, type: override, kind });
				continue;
			}
			const { type, nullable } = rustType(s, path, prop);
			const optional = nullable || !required.has(prop);
			const kind = type.startsWith("Vec<")
				? "vec"
				: type.startsWith("BTreeMap<")
					? "map"
					: type === "bool"
						? "bool"
						: optional
							? "option"
							: "plain";
			fields.push({ prop, type: kind === "option" ? `Option<${type}>` : type, kind: optional ? kind : "plain" });
		}
		return { name, source, fields, flatten: flattenSpec };
	};

	for (const root of ROOTS) {
		const def = defs[root];
		if (!def || !isStruct(def)) throw new Error(`ROOTS: ${root} is not a struct schema in $defs`);
		enqueue(root, root, def);
	}
	for (let next = queue.shift(); next; next = queue.shift()) {
		const [name, source, schema] = next;
		if (!structs.has(name)) structs.set(name, build(name, source, schema));
	}
	for (const key of [...Object.keys(FIELD_TYPES), ...Object.keys(FLATTEN), ...SERIALIZE, ...COPY]) {
		const name = key.split(".")[0] ?? "";
		if (!structs.has(name)) throw new Error(`types.ts names ${key}, but ${name} is not generated`);
	}

	const out: string[] = [
		"// @generated by `mise run protocol:gen` (scripts/protocol-rust/) from the protocol's schemas",
		"// (docs/protocol.schema.json). Do not edit: change src/protocol/ or scripts/protocol-rust/types.ts.",
		"//! The protocol types the app reads, one struct per schema, every field included.",
		"//! App-side helpers on them live in `protocol.rs`.",
		"",
		"#![allow(dead_code)]",
		"",
	];
	const imports = ["use serde::{Deserialize, Serialize};"];
	if (used.value) imports.push("use serde_json::Value;");
	if (used.map) imports.unshift("use std::collections::BTreeMap;", "");
	out.push(...imports);

	for (const s of [...structs.values()].sort((a, b) => a.name.localeCompare(b.name))) {
		const derives = ["Clone", "Debug", "Default", "Deserialize", "PartialEq"];
		if (COPY.includes(s.name)) derives.unshift("Copy");
		const ser = SERIALIZE.includes(s.name);
		if (ser) derives.push("Serialize");
		out.push("");
		out.push(s.source === s.name ? `/// \`${s.name}\`.` : `/// \`${s.source}\`.`);
		out.push(`#[derive(${derives.join(", ")})]`);
		out.push('#[serde(rename_all = "camelCase", default)]');
		out.push(`pub struct ${s.name} {`);
		for (const f of s.fields) {
			let rust = snake(f.prop);
			const attrs: string[] = [];
			if (rust === "type") rust = "kind";
			if (serdeCamel(rust) !== f.prop) attrs.push(`rename = "${f.prop}"`);
			if (RUST_KEYWORDS.has(rust)) rust = `r#${rust}`;
			if (ser && f.kind !== "plain") {
				const skip = {
					option: "Option::is_none",
					vec: "Vec::is_empty",
					map: "BTreeMap::is_empty",
					bool: "std::ops::Not::not",
				}[f.kind];
				attrs.push(`skip_serializing_if = "${skip}"`);
			}
			if (attrs.length) out.push(`    #[serde(${attrs.join(", ")})]`);
			out.push(`    pub ${rust}: ${f.type},`);
		}
		for (const [field, type] of s.flatten) {
			out.push("    #[serde(flatten)]");
			out.push(`    pub ${field}: ${type},`);
		}
		out.push("}");
	}
	if (structs.size === 0) throw new Error("no types");
	return `${out.join("\n")}\n`;
}

/** How many structs the generated file has (for the report and the test). */
export function protocolRustStructNames(text = protocolRustText()): string[] {
	return [...text.matchAll(/^pub struct (\w+)/gm)].map((m) => m[1] ?? "");
}
