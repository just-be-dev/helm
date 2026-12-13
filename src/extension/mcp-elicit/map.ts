/**
 * MCP elicitation ↔ needs-you mapping (plan-elicit-v2 §3.3). Pure: no I/O.
 *
 * `elicitationItem` turns an elicitation request into the fields of a needs-you item;
 * `elicitationResult` turns the user's answer to that item into the MCP `ElicitResult`, validated
 * against `requestedSchema`. A bad answer gives `{ ok: false, error }`: the caller re-asks.
 */
import type { ElicitationAction, NeedsYouOption } from "../../protocol/index.ts";
import { NEEDS_YOU_DESCRIPTION_MAX, NEEDS_YOU_LABEL_MAX, NEEDS_YOU_OPTIONS_MAX } from "../../protocol/index.ts";

export const OPEN_APPROVAL = "Open approval";
export const DECLINE = "Decline";
export const YES = "Yes";
export const NO = "No";

export type ElicitRequest =
	| { server: string; mode: "url"; message: string; url: string }
	| { server: string; mode: "form"; message: string; requestedSchema: Record<string, unknown> };

/** The MCP `ElicitResult`. */
export interface ElicitResult {
	action: ElicitationAction;
	content?: Record<string, string | number | boolean | string[]>;
}

/** The needs-you fields an elicitation fills in. */
export interface ElicitItem {
	text: string;
	link?: string;
	context?: string;
	options: NeedsYouOption[];
	allowText: boolean;
}

/** The user's answer to the item (option label and/or free text). */
export interface ElicitAnswer {
	option?: string;
	text?: string;
}

export type MapResult = { ok: true; result: ElicitResult } | { ok: false; error: string };

type Prop = Record<string, unknown>;

interface Choice {
	value: string;
	title: string;
}

const clip = (s: string, max: number): string => (s.length <= max ? s : `${s.slice(0, max - 1)}…`);

function properties(schema: Record<string, unknown>): [string, Prop][] {
	const props = schema.properties;
	if (!props || typeof props !== "object") return [];
	return Object.entries(props as Record<string, unknown>).filter(
		(e): e is [string, Prop] => !!e[1] && typeof e[1] === "object",
	);
}

function required(schema: Record<string, unknown>): Set<string> {
	return new Set(Array.isArray(schema.required) ? schema.required.filter((r) => typeof r === "string") : []);
}

/** Single-select choices: `enum` (with optional legacy `enumNames`) or `oneOf: [{const, title}]`. */
function choices(p: Prop): Choice[] | undefined {
	if (Array.isArray(p.oneOf)) {
		const out: Choice[] = [];
		for (const o of p.oneOf as Prop[]) {
			if (o && typeof o.const === "string")
				out.push({ value: o.const, title: typeof o.title === "string" ? o.title : o.const });
		}
		return out;
	}
	if (Array.isArray(p.enum)) {
		const names = Array.isArray(p.enumNames) ? p.enumNames : [];
		return (p.enum as unknown[])
			.filter((v): v is string => typeof v === "string")
			.map((v, i) => ({ value: v, title: typeof names[i] === "string" ? (names[i] as string) : v }));
	}
	return undefined;
}

function hint(name: string, p: Prop): string {
	const parts: string[] = [];
	const title = typeof p.title === "string" ? p.title : name;
	const type = p.type === "integer" ? "integer" : p.type === "number" ? "number" : "text";
	parts.push(`${title} (${type})`);
	if (typeof p.description === "string") parts.push(`: ${p.description}`);
	const extra: string[] = [];
	if (typeof p.format === "string") extra.push(`format ${p.format}`);
	if (typeof p.minLength === "number") extra.push(`min length ${p.minLength}`);
	if (typeof p.maxLength === "number") extra.push(`max length ${p.maxLength}`);
	if (typeof p.minimum === "number") extra.push(`min ${p.minimum}`);
	if (typeof p.maximum === "number") extra.push(`max ${p.maximum}`);
	if (p.default !== undefined) extra.push(`default ${JSON.stringify(p.default)}`);
	const ch = choices(p);
	if (ch) extra.push(`one of ${ch.map((c) => JSON.stringify(c.value)).join(", ")}`);
	if (extra.length) parts.push(` [${extra.join("; ")}]`);
	return parts.join("");
}

const declineOption: NeedsYouOption = { label: DECLINE, description: "Refuse this request." };

export function elicitationItem(req: ElicitRequest): ElicitItem {
	const text = `${req.server}: ${req.message}`;
	if (req.mode === "url") {
		return {
			text,
			link: req.url,
			options: [
				{
					label: OPEN_APPROVAL,
					description: "Open the server's page and decide there.",
					recommended: true,
					openLink: true,
				},
				declineOption,
			],
			allowText: false,
		};
	}
	const props = properties(req.requestedSchema);
	if (props.length === 1) {
		const [name, p] = props[0] as [string, Prop];
		const ch = choices(p);
		if (ch && ch.length > 0 && ch.length < NEEDS_YOU_OPTIONS_MAX) {
			return {
				text,
				options: [
					...ch.map((c) => ({
						label: clip(c.title, NEEDS_YOU_LABEL_MAX),
						description: clip(c.value, NEEDS_YOU_DESCRIPTION_MAX),
						...(p.default === c.value ? { recommended: true } : {}),
					})),
					declineOption,
				],
				allowText: false,
			};
		}
		if (p.type === "boolean") {
			const def = typeof p.default === "boolean" ? p.default : undefined;
			const ctx = typeof p.description === "string" ? p.description : undefined;
			return {
				text,
				...(ctx ? { context: ctx } : {}),
				options: [
					{ label: YES, ...(def === true ? { recommended: true } : {}) },
					{ label: NO, ...(def === false ? { recommended: true } : {}) },
					declineOption,
				],
				allowText: false,
			};
		}
		return { text, context: `Answer with ${hint(name, p)}.`, options: [declineOption], allowText: true };
	}
	const req2 = required(req.requestedSchema);
	const lines = props.map(([n, p]) => `- ${JSON.stringify(n)}${req2.has(n) ? " (required)" : ""}: ${hint(n, p)}`);
	return {
		text,
		context: `Answer with a JSON object:\n${lines.join("\n")}`,
		options: [declineOption],
		allowText: true,
	};
}

type Value = string | number | boolean | string[];
type Check = { ok: true; value: Value } | { ok: false; error: string };

/** Validates (and, for text answers, parses) one value against its property schema. */
function checkValue(name: string, p: Prop, raw: unknown, fromText: boolean): Check {
	const bad = (why: string): Check => ({ ok: false, error: `${name}: ${why}` });
	const ch = choices(p);
	if (ch && p.type !== "array") {
		if (typeof raw !== "string") return bad("expected a string");
		const s = fromText ? raw.trim() : raw;
		const hit = ch.find((c) => c.value === s) ?? (fromText ? ch.find((c) => c.title === s) : undefined);
		return hit ? { ok: true, value: hit.value } : bad(`must be one of ${ch.map((c) => c.value).join(", ")}`);
	}
	switch (p.type) {
		case "boolean": {
			if (typeof raw === "boolean") return { ok: true, value: raw };
			if (fromText && typeof raw === "string") {
				const s = raw.trim().toLowerCase();
				if (["true", "yes", "y"].includes(s)) return { ok: true, value: true };
				if (["false", "no", "n"].includes(s)) return { ok: true, value: false };
			}
			return bad("expected true or false");
		}
		case "number":
		case "integer": {
			let n: number;
			if (typeof raw === "number") n = raw;
			else if (fromText && typeof raw === "string" && raw.trim() !== "") n = Number(raw.trim());
			else return bad(`expected a ${p.type}`);
			if (!Number.isFinite(n)) return bad(`expected a ${p.type}`);
			if (p.type === "integer" && !Number.isInteger(n)) return bad("expected an integer");
			if (typeof p.minimum === "number" && n < p.minimum) return bad(`must be at least ${p.minimum}`);
			if (typeof p.maximum === "number" && n > p.maximum) return bad(`must be at most ${p.maximum}`);
			return { ok: true, value: n };
		}
		case "array": {
			const items = (p.items ?? {}) as Prop;
			const ich = choices(items) ?? [];
			if (!Array.isArray(raw) || !raw.every((v) => typeof v === "string")) return bad("expected a list of strings");
			const allowed = new Set(ich.map((c) => c.value));
			const wrong = (raw as string[]).filter((v) => allowed.size && !allowed.has(v));
			if (wrong.length) return bad(`not allowed: ${wrong.join(", ")}`);
			if (typeof p.minItems === "number" && raw.length < p.minItems) return bad(`pick at least ${p.minItems}`);
			if (typeof p.maxItems === "number" && raw.length > p.maxItems) return bad(`pick at most ${p.maxItems}`);
			return { ok: true, value: raw as string[] };
		}
		default: {
			if (typeof raw !== "string") return bad("expected a string");
			if (typeof p.minLength === "number" && raw.length < p.minLength)
				return bad(`must be at least ${p.minLength} characters`);
			if (typeof p.maxLength === "number" && raw.length > p.maxLength)
				return bad(`must be at most ${p.maxLength} characters`);
			const f = p.format;
			if (f === "email" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw)) return bad("expected an email address");
			if (f === "uri" && !URL.canParse(raw)) return bad("expected a URI");
			if (f === "date" && !/^\d{4}-\d{2}-\d{2}$/.test(raw)) return bad("expected a date (YYYY-MM-DD)");
			if (f === "date-time" && (!/^\d{4}-\d{2}-\d{2}T/.test(raw) || Number.isNaN(Date.parse(raw))))
				return bad("expected a date-time (ISO 8601)");
			return { ok: true, value: raw };
		}
	}
}

/** Validates a whole `content` object against `requestedSchema` (MCP clients must, before sending). */
export function validateContent(schema: Record<string, unknown>, content: Record<string, unknown>): MapResult {
	const props = new Map(properties(schema));
	const out: Record<string, Value> = {};
	for (const [k, v] of Object.entries(content)) {
		const p = props.get(k);
		if (!p) return { ok: false, error: `unknown field ${JSON.stringify(k)}` };
		const c = checkValue(k, p, v, false);
		if (!c.ok) return c;
		out[k] = c.value;
	}
	for (const r of required(schema)) {
		if (!(r in out)) return { ok: false, error: `${r}: required` };
	}
	return { ok: true, result: { action: "accept", content: out } };
}

const eq = (a: string | undefined, b: string) => a !== undefined && a.trim().toLowerCase() === b.toLowerCase();

/** Turns the user's answer into the `ElicitResult`; `{ ok: false }` means re-ask with `error`. */
export function elicitationResult(req: ElicitRequest, answer: ElicitAnswer): MapResult {
	if (eq(answer.option, DECLINE)) return { ok: true, result: { action: "decline" } };
	if (req.mode === "url") {
		if (eq(answer.option, OPEN_APPROVAL)) return { ok: true, result: { action: "accept" } };
		return { ok: false, error: `pick ${OPEN_APPROVAL} or ${DECLINE}` };
	}
	const schema = req.requestedSchema;
	const props = properties(schema);
	if (props.length === 1) {
		const [name, p] = props[0] as [string, Prop];
		const ch = choices(p);
		if (answer.option !== undefined) {
			let value: Value | undefined;
			if (p.type === "boolean") value = eq(answer.option, YES) ? true : eq(answer.option, NO) ? false : undefined;
			else if (ch) value = (ch.find((c) => eq(answer.option, clip(c.title, NEEDS_YOU_LABEL_MAX))) ?? undefined)?.value;
			if (value === undefined) return { ok: false, error: `unknown option ${JSON.stringify(answer.option)}` };
			return validateContent(schema, { [name]: value });
		}
		if (answer.text === undefined) return { ok: false, error: "no answer" };
		if (answer.text.trim() === "" && !required(schema).has(name))
			return { ok: true, result: { action: "accept", content: {} } };
		const c = checkValue(name, p, answer.text, true);
		if (!c.ok) return c;
		return validateContent(schema, { [name]: c.value });
	}
	if (answer.text === undefined) return { ok: false, error: "answer with a JSON object" };
	let parsed: unknown;
	try {
		parsed = JSON.parse(answer.text);
	} catch {
		return { ok: false, error: "answer is not valid JSON" };
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
		return { ok: false, error: "answer must be a JSON object" };
	return validateContent(schema, parsed as Record<string, unknown>);
}

/** Expiry or abort of the waiting call. */
export const cancelResult = (): ElicitResult => ({ action: "cancel" });
