/**
 * What the state repo never tracks, as `.gitignore` and `.gitattributes` text, plus the check that
 * runs on every staged path before a state commit (a second guard behind `.gitignore`, which a file
 * tracked before the rule existed, or `git add -f`, gets past).
 *
 * `.gitignore` is an allowlist: everything at the top of `~/.helm` is ignored except the paths that
 * travel (portable agents design §6), so a file Helm adds later stays on this machine until someone
 * decides it should travel. Inside the travelling directories, per-machine files are ignored by name.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "../store/fs.ts";

/** Top-level entries of `~/.helm` that travel. Everything else is ignored. */
export const TRAVELLING_PATHS: readonly string[] = [
	"agents/",
	"profiles/",
	"leases/",
	"machines/",
	"attachments/",
	"config.json",
	"routing.jsonl",
];

export const GITIGNORE = `# Helm state repo: written by \`helm state\` (src/state/ignore.ts); edits here are overwritten.
# Only what travels between machines is tracked. Everything else in ~/.helm (history.db, events.jsonl,
# run/, logs/, worktrees/, pi-dirs/, the Orchestrator's sessions, …) stays on this machine.
/*
!/.gitignore
!/.gitattributes
${TRAVELLING_PATHS.map((p) => `!/${p}`).join("\n")}

# Never travels, wherever it appears: logins, machine-local settings, indexes, runtime files.
auth.json
auth.json.*
mcp-auth.json
config.local.json
machine.json
history.db*
*.sock
*.lock
*.pid
.*.tmp
.DS_Store

# Per machine inside the travelling directories.
/agents/*/pending/
/agents/*/background/
/profiles/*/
/profiles/machine.local.json
/profiles/profiles.json.v1
`;

export const GITATTRIBUTES = `# Helm state repo: written by \`helm state\` (src/state/ignore.ts); edits here are overwritten.
# Merge drivers (src/state/merge-drivers.ts), registered in .git/config by \`helm state\`.
# JSON stores (digest, tasks, questions, threads, …) merge per key and record id.
/agents/**/*.json merge=helm-json
# JSONL (sessions, work logs, the routing log) keeps both sides' entries, each once.
/agents/**/*.jsonl merge=helm-jsonl
/routing.jsonl merge=helm-jsonl
# Content-addressed: never merged, never diffed.
/attachments/** binary
`;

const NEVER_BASENAMES = new Set(["auth.json", "mcp-auth.json", "config.local.json", "machine.json"]);

/**
 * May this repo-relative path (forward slashes) never be committed? Matches logins
 * (`auth.json`, `auth.json.*`, `mcp-auth.json`) anywhere, machine-local files, the history index,
 * and anything inside a profile's Pi agent directory (`profiles/<id>/…`). Pure.
 */
export function isNeverTracked(path: string): boolean {
	const parts = path.split("/");
	const base = parts[parts.length - 1] ?? "";
	if (NEVER_BASENAMES.has(base) || base.startsWith("auth.json.") || base.startsWith("history.db")) return true;
	if (parts[0] === "profiles" && parts.length > 2) return true;
	if (parts[0] === "agents" && parts[2] === "pending") return true;
	return false;
}

/** Write `.gitignore` and `.gitattributes` into the checkout when they differ. Returns the files changed. */
export function writeIgnoreFiles(home: string): string[] {
	const changed: string[] = [];
	for (const [name, text] of [
		[".gitignore", GITIGNORE],
		[".gitattributes", GITATTRIBUTES],
	] as const) {
		const path = join(home, name);
		if (existsSync(path) && readFileSync(path, "utf8") === text) continue;
		writeFileAtomic(path, text);
		changed.push(name);
	}
	return changed;
}
