/**
 * The on-disk half of the captains → agents rename (docs/design/agents-rename.md, section 4).
 * helmd runs `migrateAgents()` on start, under its lock and before it reads anything else, so
 * only helmd ever moves Helm state (the single-writer rule).
 *
 * Layout before → after:
 * - `captains/<id>/` → `agents/<id>/`, `captain.json` → `agent.json`
 * - the agent's own thread `<id>-captain` → `<id>-agent` (`threads/`, `sessions/`, and every
 *   reference in the agent's mutable JSON: tasks, outputs, artifacts, digest, needs-you history)
 * - absolute paths under `<home>/captains/` in that JSON (a thread's `sessionFile`, `cwd`) follow
 * - `drive/CREW.md` → `drive/THREADS.md`
 * - `history.db` (a derived index) is deleted and rebuilt from the session files
 * - `captains` is left as a symlink to `agents`, so absolute paths in old prose (replies,
 *   reports, notes) keep resolving for one release
 *
 * Append-only logs (`events.jsonl`, `usage.jsonl`, `routing.jsonl`, `work/log.jsonl`) are never
 * rewritten; their readers upgrade old ids and paths on read with `LegacyIds`.
 *
 * Safety: a backup of every small mutable file goes to `backups/agents-rename-<time>/` first; the
 * marker `migrations/agents-rename.json` lists the steps done and every file rename, so a crash
 * resumes at the next step and a rollback can undo the renames. Every step checks its own result,
 * so running it again is a no-op. Worktrees and session contents are never copied or edited.
 */

import {
	constants,
	copyFileSync,
	existsSync,
	lstatSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";
import { ensureDir, writeFileAtomic, writeJsonAtomic } from "./fs.ts";

export const LEGACY_AGENTS_DIR = "captains";
export const AGENTS_DIR = "agents";
export const LEGACY_AGENT_JSON = "captain.json";
export const AGENT_JSON = "agent.json";
export const LEGACY_OWN_THREAD_SUFFIX = "-captain";
export const OWN_THREAD_SUFFIX = "-agent";
export const LEGACY_THREADS_MD = "CREW.md";
export const THREADS_MD = "THREADS.md";

/** The steps, in order. A later stage appends steps; a home that finished the earlier ones runs only the new ones. */
export const MIGRATION_STEPS = [
	"backup",
	"directory",
	"own-thread-ids",
	"references",
	"threads-md",
	"derived",
	"link",
] as const;
export type MigrationStep = (typeof MIGRATION_STEPS)[number];

export interface MigrationMarker {
	/** Steps finished, in order. */
	done: MigrationStep[];
	startedAt: string;
	finishedAt?: string;
	/** The backup directory (absolute). */
	backup?: string;
	/** Every file rename, for a rollback (paths relative to the Helm home). */
	renames: Array<{ from: string; to: string }>;
}

export interface MigrateOptions {
	/** Tests: throw right after this step is recorded, as a crash would. */
	crashAfter?: MigrationStep;
	now?: () => Date;
	log?: (line: string) => void;
}

export interface MigrateResult {
	/** Steps run now (empty: nothing to do). */
	ran: MigrationStep[];
	marker?: MigrationMarker;
}

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

export class MigrationError extends Error {
	override name = "MigrationError";
}

export function markerPath(home: string): string {
	return join(home, "migrations", "agents-rename.json");
}

function readMarker(home: string): MigrationMarker | undefined {
	try {
		return JSON.parse(readFileSync(markerPath(home), "utf8")) as MigrationMarker;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

function listDirs(dir: string): string[] {
	try {
		return readdirSync(dir, { withFileTypes: true })
			.filter((e) => e.isDirectory() && !e.name.startsWith("."))
			.map((e) => e.name)
			.sort();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
}

function listFiles(dir: string): string[] {
	try {
		return readdirSync(dir, { withFileTypes: true })
			.filter((e) => e.isFile())
			.map((e) => e.name)
			.sort();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
}

function isSymlink(path: string): boolean {
	try {
		return lstatSync(path).isSymbolicLink();
	} catch {
		return false;
	}
}

function isEmptyDir(dir: string): boolean {
	try {
		return readdirSync(dir).filter((n) => n !== ".DS_Store").length === 0;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
		throw error;
	}
}

/**
 * Upgrades ids and paths from before the rename in values read from Helm state: a string that is
 * exactly `<agent>-captain` for a known agent becomes `<agent>-agent`, and a path under
 * `<home>/captains/` moves to `<home>/agents/` (with the own thread's session file renamed).
 * Only whole string values change, never keys or text inside a longer string.
 */
export class LegacyIds {
	private readonly home: string;
	private known: Set<string> | undefined;

	constructor(home: string, agentIds?: Iterable<string>) {
		this.home = home;
		if (agentIds) this.known = new Set(agentIds);
	}

	private agents(): Set<string> {
		this.known ??= new Set([...listDirs(join(this.home, AGENTS_DIR)), ...listDirs(join(this.home, LEGACY_AGENTS_DIR))]);
		return this.known;
	}

	/** `<agent>-captain` → `<agent>-agent` for a known agent; anything else unchanged. */
	threadId(id: string): string {
		if (!id.endsWith(LEGACY_OWN_THREAD_SUFFIX)) return id;
		const agent = id.slice(0, -LEGACY_OWN_THREAD_SUFFIX.length);
		return this.agents().has(agent) ? `${agent}${OWN_THREAD_SUFFIX}` : id;
	}

	/** A path relative to the Helm home (`captains/<id>/sessions/<id>-captain.jsonl`), upgraded. */
	relativePath(rel: string): string {
		const parts = rel.split("/");
		if (parts[0] !== LEGACY_AGENTS_DIR || parts.length < 2) return rel;
		parts[0] = AGENTS_DIR;
		if (parts[2] === LEGACY_AGENT_JSON && parts.length === 3) parts[2] = AGENT_JSON;
		const last = parts.length - 1;
		const name = parts[last] as string;
		const dot = name.indexOf(".");
		if (dot > 0 && (parts[2] === "threads" || parts[2] === "sessions")) {
			parts[last] = this.threadId(name.slice(0, dot)) + name.slice(dot);
		}
		if (parts[2] === "drive" && parts[3] === LEGACY_THREADS_MD && parts.length === 4) parts[3] = THREADS_MD;
		return parts.join("/");
	}

	/** One string value. */
	string(s: string): string {
		const prefix = `${this.home}/${LEGACY_AGENTS_DIR}/`;
		if (s.startsWith(prefix)) return join(this.home, this.relativePath(s.slice(this.home.length + 1)));
		return this.threadId(s);
	}

	/** Whether a raw JSON line may hold an old id or path (a cheap test before parsing deep). */
	static mayHold(line: string): boolean {
		return line.includes(LEGACY_OWN_THREAD_SUFFIX) || line.includes(`/${LEGACY_AGENTS_DIR}/`);
	}

	/** A JSON value, deep; returns the same object when nothing changed. */
	upgrade<T>(value: T): T {
		// SAFETY: walk only replaces string values with strings, so the shape of T is kept.
		return this.walk(value as unknown as JsonValue) as unknown as T;
	}

	private walk(value: JsonValue): JsonValue {
		if (typeof value === "string") return this.string(value);
		if (Array.isArray(value)) {
			let changed = false;
			const out = value.map((v) => {
				const w = this.walk(v);
				if (w !== v) changed = true;
				return w;
			});
			return changed ? out : value;
		}
		if (value && typeof value === "object") {
			let out: { [key: string]: JsonValue } | undefined;
			for (const [k, v] of Object.entries(value)) {
				const w = this.walk(v);
				if (w !== v) {
					out ??= { ...value };
					out[k] = w;
				}
			}
			return out ?? value;
		}
		return value;
	}
}

/** The mutable JSON files of one agent that may carry its old thread id or paths (relative to its dir). */
function agentJsonFiles(dir: string): string[] {
	const out: string[] = [];
	for (const f of listFiles(dir)) if (f.endsWith(".json")) out.push(f);
	for (const sub of ["threads", "tasks", "pending"]) {
		for (const f of listFiles(join(dir, sub))) if (f.endsWith(".json")) out.push(`${sub}/${f}`);
	}
	if (existsSync(join(dir, "work", "summary.json"))) out.push("work/summary.json");
	if (existsSync(join(dir, "drive", "digest.json"))) out.push("drive/digest.json");
	for (const a of listDirs(join(dir, "drive", "artifacts"))) {
		for (const f of listFiles(join(dir, "drive", "artifacts", a))) {
			if (f.endsWith(".json")) out.push(`drive/artifacts/${a}/${f}`);
		}
	}
	return out;
}

/** Small files worth a copy before anything moves (relative to the agent's dir). */
function agentBackupFiles(dir: string): string[] {
	const out = agentJsonFiles(dir);
	for (const f of ["drive/NOTES.md", "drive/AGENTS.md", `drive/${LEGACY_THREADS_MD}`, `drive/${THREADS_MD}`]) {
		if (existsSync(join(dir, f))) out.push(f);
	}
	return out;
}

function copyClone(from: string, to: string): void {
	ensureDir(dirname(to));
	try {
		copyFileSync(from, to, constants.COPYFILE_FICLONE);
	} catch {
		copyFileSync(from, to);
	}
}

/**
 * Migrate a Helm home from the captains layout to the agents layout. Returns what it ran.
 * Throws `MigrationError` on a state it cannot read safely (both `captains/` and a non-empty
 * `agents/` without a marker): helmd then refuses to start rather than guess.
 */
export function migrateAgents(home: string, options: MigrateOptions = {}): MigrateResult {
	const now = options.now ?? (() => new Date());
	const log = options.log ?? (() => {});
	const legacyDir = join(home, LEGACY_AGENTS_DIR);
	const agentsDir = join(home, AGENTS_DIR);
	let marker = readMarker(home);

	if (!marker) {
		if (!existsSync(legacyDir) || isSymlink(legacyDir)) return { ran: [] }; // fresh home, or migrated before the marker existed
		if (!isEmptyDir(agentsDir)) {
			throw new MigrationError(
				`both ${legacyDir} and a non-empty ${agentsDir} exist and no migration is recorded in ${markerPath(home)}: ` +
					"move one of them away by hand (docs/design/agents-rename.md, section 4)",
			);
		}
		marker = { done: [], startedAt: now().toISOString(), renames: [] };
	}
	const pending = MIGRATION_STEPS.filter((s) => !marker?.done.includes(s));
	if (pending.length === 0) return { ran: [], marker };

	const m = marker;
	const save = () => writeJsonAtomic(markerPath(home), m);
	const rename = (from: string, to: string) => {
		renameSync(from, to);
		m.renames.push({ from: relative(home, from), to: relative(home, to) });
	};
	const ran: MigrationStep[] = [];
	save();

	for (const step of pending) {
		switch (step) {
			case "backup": {
				const stamp = m.startedAt.replace(/[:.]/g, "-");
				const backup = join(home, "backups", `agents-rename-${stamp}`);
				let count = 0;
				for (const f of ["config.json", "DIGEST.md"]) {
					if (existsSync(join(home, f))) {
						copyClone(join(home, f), join(backup, f));
						count++;
					}
				}
				const root = existsSync(legacyDir) && !isSymlink(legacyDir) ? legacyDir : agentsDir;
				for (const id of listDirs(root)) {
					for (const f of agentBackupFiles(join(root, id))) {
						copyClone(join(root, id, f), join(backup, relative(home, root), id, f));
						count++;
					}
				}
				m.backup = backup;
				log(`agents rename: backed up ${count} files to ${backup}`);
				break;
			}
			case "directory": {
				if (existsSync(legacyDir) && !isSymlink(legacyDir)) {
					// an empty agents/ (checked above) made by a newer store before the move
					if (existsSync(agentsDir)) rmSync(agentsDir, { recursive: true });
					rename(legacyDir, agentsDir);
				}
				let moved = 0;
				for (const id of listDirs(agentsDir)) {
					const from = join(agentsDir, id, LEGACY_AGENT_JSON);
					const to = join(agentsDir, id, AGENT_JSON);
					if (existsSync(from) && !existsSync(to)) {
						rename(from, to);
						moved++;
					}
				}
				log(`agents rename: ${LEGACY_AGENTS_DIR}/ is now ${AGENTS_DIR}/ (${moved} agent.json)`);
				break;
			}
			case "own-thread-ids": {
				let moved = 0;
				for (const id of listDirs(agentsDir)) {
					const oldId = `${id}${LEGACY_OWN_THREAD_SUFFIX}`;
					const newId = `${id}${OWN_THREAD_SUFFIX}`;
					for (const sub of ["threads", "sessions"]) {
						for (const f of listFiles(join(agentsDir, id, sub))) {
							if (!f.startsWith(`${oldId}.`)) continue;
							const to = join(agentsDir, id, sub, newId + f.slice(oldId.length));
							if (existsSync(to)) {
								throw new MigrationError(`${to} exists already: will not overwrite it with ${f}`);
							}
							rename(join(agentsDir, id, sub, f), to);
							moved++;
						}
					}
				}
				log(`agents rename: ${moved} files of agents' own threads renamed (-captain → -agent)`);
				break;
			}
			case "references": {
				const ids = new LegacyIds(home, listDirs(agentsDir));
				let rewritten = 0;
				for (const id of listDirs(agentsDir)) {
					for (const f of agentJsonFiles(join(agentsDir, id))) {
						const path = join(agentsDir, id, f);
						const text = readFileSync(path, "utf8");
						let value: unknown;
						try {
							value = JSON.parse(text);
						} catch {
							log(`agents rename: skipped ${path} (not JSON)`);
							continue;
						}
						const next = ids.upgrade(value);
						if (next === value) continue;
						const indented = /^[[{]\n/.test(text);
						const body = indented ? `${JSON.stringify(next, null, 2)}\n` : JSON.stringify(next);
						writeFileAtomic(path, text.endsWith("\n") || indented ? body.replace(/\n?$/, "\n") : body, {
							mode: statSync(path).mode & 0o777,
						});
						rewritten++;
					}
				}
				log(`agents rename: rewrote old thread ids and paths in ${rewritten} files`);
				break;
			}
			case "threads-md": {
				let moved = 0;
				for (const id of listDirs(agentsDir)) {
					const from = join(agentsDir, id, "drive", LEGACY_THREADS_MD);
					const to = join(agentsDir, id, "drive", THREADS_MD);
					if (existsSync(from) && !existsSync(to)) {
						rename(from, to);
						moved++;
					}
				}
				log(`agents rename: ${moved} ${LEGACY_THREADS_MD} renamed to ${THREADS_MD}`);
				break;
			}
			case "link": {
				// Old absolute paths in prose (replies, reports, notes) keep resolving for one release.
				if (!existsSync(legacyDir) && !isSymlink(legacyDir)) symlinkSync(AGENTS_DIR, legacyDir);
				log(`agents rename: ${LEGACY_AGENTS_DIR} links to ${AGENTS_DIR} for old paths`);
				break;
			}
			case "derived": {
				for (const f of ["history.db", "history.db-wal", "history.db-shm"]) rmSync(join(home, f), { force: true });
				log("agents rename: history.db removed; it is rebuilt from the session files");
				break;
			}
		}
		m.done.push(step);
		if (m.done.length === MIGRATION_STEPS.length) m.finishedAt = now().toISOString();
		save();
		ran.push(step);
		if (options.crashAfter === step) throw new Error(`crash after ${step} (test)`);
	}
	return { ran, marker: m };
}
