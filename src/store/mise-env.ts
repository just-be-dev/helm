/**
 * Leaving a mise task's environment. `mise run app:install` (which live reload runs too) opens Helm.app, and
 * a helmd can be started from a task as well. Both live on after the task, and everything they start would
 * inherit its variables: in another project `MISE_PROJECT_ROOT` then points into this checkout. So helmd
 * (`daemon/main.ts`), the app's installer (`scripts/without-mise-task.ts`) and the app
 * (`blood/mise_env.blood`, the same rules; `test/fixtures/mise-env.json` holds both to them) take them out.
 *
 * What a task run adds: https://mise.jdx.dev/tasks/running-tasks.html#task-environment, and what a real one showed.
 * `__MISE_DIFF` says what the project's `[env]` and tools changed: base64 of zlib of MessagePack,
 * `{ v, old: { NAME: value }, new: { NAME: hash }, path: [dir] }`.
 *
 * Not undone, because nothing in the environment tells: a variable the project unsets (`NAME = false`), one from
 * a task's own `env`, and what a variable of the task's held before it.
 */

import { inflateSync } from "node:zlib";

/** Any of these says that a task run (or a hook) made the environment; an activated shell has none. */
const MARKS = ["MISE_TASK_NAME", "MISE_PROJECT_ROOT", "MISE_CONFIG_ROOT", "MISE_ORIGINAL_CWD"];

/** By name, not `MISE_*` or `MISE_TASK_*`: those hold the user's settings too (`MISE_ENV`, `MISE_TASK_OUTPUT`). */
const TASK_VARS = [
	...MARKS,
	"MISE_MONOREPO_ROOT",
	"MISE_AFFECTED",
	"MISE_AFFECTED_BASE",
	"MISE_AFFECTED_HEAD",
	"MISE_TASK_FILE",
	"MISE_TASK_DIR",
	"MISE_TASK_COLOR",
	"MISE_TASK_MATRIX",
	"MISE_TASK_LOCKS",
	"MISE_TASK_PGID_MANAGED",
	"MISE_TASK_TIMINGS",
	"TRACEPARENT",
	"TRACESTATE",
];

interface MiseDiff {
	old: Record<string, unknown>;
	new: Record<string, unknown>;
	path: string[];
}

/**
 * `env` as it was before the mise task it comes from; a copy of it when it comes from none (an activated shell's
 * `__MISE_*` match its PATH, and stay). The task's PATH entries go behind the others, so that they hide nothing but
 * node and pi are still found, and those inside the project go. `HELM_*` stays whoever set it.
 */
export function withoutMiseTask(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const out = { ...env };
	if (!MARKS.some((name) => env[name])) return out;
	const diff = readDiff(env.__MISE_DIFF);
	for (const name of Object.keys(diff.new)) if (!name.startsWith("HELM_") && name !== "PATH") delete out[name];
	for (const [name, value] of Object.entries(diff.old))
		if (!name.startsWith("HELM_") && name !== "PATH" && typeof value === "string") out[name] = value;
	for (const name of Object.keys(out))
		if (TASK_VARS.includes(name) || name.startsWith("__MISE_") || name.startsWith("usage_")) delete out[name];
	if (env.PATH !== undefined) out.PATH = pathWithout(env, diff.path);
	return out;
}

/** `withoutMiseTask` on this process's own environment, before it starts anything. */
export function leaveMiseTask(env: NodeJS.ProcessEnv = process.env): void {
	const clean = withoutMiseTask(env);
	for (const name of Object.keys(env)) if (!(name in clean)) delete env[name];
	for (const [name, value] of Object.entries(clean)) if (env[name] !== value) env[name] = value;
}

function pathWithout(env: NodeJS.ProcessEnv, added: string[]): string {
	const roots = [env.MISE_PROJECT_ROOT, env.MISE_CONFIG_ROOT].filter((r): r is string => !!r && r !== "/");
	// mise drops a directory it adds from the rest of PATH; this one says which the user had too.
	const before = (env.__MISE_ORIG_PATH ?? "").split(":");
	const kept: string[] = [];
	const behind: string[] = [];
	for (const dir of (env.PATH ?? "").split(":")) {
		if (before.includes(dir)) kept.push(dir);
		else if (!added.includes(dir)) kept.push(dir);
		else if (!roots.some((root) => dir === root || dir.startsWith(`${root}/`))) behind.push(dir);
	}
	return [...kept, ...behind].join(":");
}

function readDiff(text: string | undefined): MiseDiff {
	const none: MiseDiff = { old: {}, new: {}, path: [] };
	if (!text) return none;
	try {
		const value = unpack(inflateSync(Buffer.from(text, "base64")));
		if (!isRecord(value)) return none;
		return {
			old: isRecord(value.old) ? value.old : {},
			new: isRecord(value.new) ? value.new : {},
			path: Array.isArray(value.path) ? value.path.filter((p) => typeof p === "string") : [],
		};
	} catch {
		// Another mise's format: the variables above still go by name.
		return none;
	}
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
	typeof v === "object" && v !== null && !Array.isArray(v) && !Buffer.isBuffer(v);

/** MessagePack's nil, booleans, unsigned integers, strings, arrays and maps: all that a diff holds. */
function unpack(bytes: Buffer): unknown {
	let at = 0;
	const uint = (size: number): number => {
		const n = bytes.readUIntBE(at, size);
		at += size;
		return n;
	};
	const str = (length: number): string => {
		if (at + length > bytes.length) throw new Error("cut short");
		at += length;
		return bytes.toString("utf8", at - length, at);
	};
	const list = (length: number): unknown[] => {
		const out: unknown[] = [];
		for (let i = 0; i < length; i++) out.push(next());
		return out;
	};
	const map = (length: number): Record<string, unknown> => {
		const out: Record<string, unknown> = {};
		for (let i = 0; i < length; i++) {
			const key = String(next());
			out[key] = next();
		}
		return out;
	};
	const next = (): unknown => {
		const tag = uint(1);
		if (tag < 0x80) return tag;
		if (tag < 0x90) return map(tag & 0x0f);
		if (tag < 0xa0) return list(tag & 0x0f);
		if (tag < 0xc0) return str(tag & 0x1f);
		switch (tag) {
			case 0xc0:
				return null;
			case 0xc2:
				return false;
			case 0xc3:
				return true;
			case 0xcc:
				return uint(1);
			case 0xcd:
				return uint(2);
			case 0xce:
				return uint(4);
			case 0xd9:
				return str(uint(1));
			case 0xda:
				return str(uint(2));
			case 0xdb:
				return str(uint(4));
			case 0xdc:
				return list(uint(2));
			case 0xdd:
				return list(uint(4));
			case 0xde:
				return map(uint(2));
			case 0xdf:
				return map(uint(4));
			default:
				throw new Error(`unexpected tag ${tag}`);
		}
	};
	return next();
}
