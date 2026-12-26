/**
 * The protocol types the app reads, out of the protocol's JSON Schema and the list in `types.ts`.
 * `generate.ts` writes them as Rust, `../protocol-blood/generate.ts` as Blood; both describe a type
 * with Rust's names (`Option<…>`, `Vec<…>`, `BTreeMap<String, …>`, `Value`).
 */

import { COPY, FIELD_TYPES, FLATTEN, INLINE_NAMES, INTEGERS, ROOTS, SERIALIZE } from "./types.ts";

export interface JsonSchema {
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

export interface Field {
	prop: string;
	/** The Rust type, `Option<…>` included. */
	type: string;
	kind: "option" | "vec" | "map" | "bool" | "plain";
}

export interface Struct {
	name: string;
	/** `$defs` name or `Def.prop` path, for the doc comment. */
	source: string;
	fields: Field[];
	flatten: [field: string, type: string][];
}

export interface ProtocolStructs {
	/** By name, sorted. */
	structs: Struct[];
	/** Whether any field is a map, or a value of no fixed shape. */
	used: { map: boolean; value: boolean };
}

const refName = (ref: string): string => ref.replace("#/$defs/", "");

export function snake(prop: string): string {
	return prop.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
}

function isStruct(s: JsonSchema): boolean {
	return s.type === "object" && s.properties !== undefined;
}

/** `defs`: the `$defs` of the protocol's JSON Schema. */
export function protocolStructs(defs: Record<string, JsonSchema>): ProtocolStructs {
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
	if (structs.size === 0) throw new Error("no types");
	return { structs: [...structs.values()].sort((a, b) => a.name.localeCompare(b.name)), used };
}
