/**
 * Where things live in the state repo (portable agents design §6) and which of them this machine may
 * hold. The checkout is `~/.helm` itself; `.gitignore` (src/state/ignore.ts) keeps the per-machine
 * files out. On top of that, each machine checks out a sparse set: an agent whose profile's machine
 * policy does not allow this machine is left out (`!/agents/<id>/`), and so is the private part of
 * such a profile (`!/profiles/<id>.private.json`), so their transcripts and secret references never
 * land here (§3.3 rule 2a). Policy is read from the profile definitions that travel with the repo.
 *
 * Everything here is pure, or reads plain files; git access is in `git.ts`.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Machine } from "../protocol/machine.ts";
import { canRunOn, describeMachinePolicy, MAIN_PROFILE_ID, type ProfileMachinePolicy } from "../protocol/profiles.ts";
import { writeJsonAtomic } from "../store/fs.ts";

/** The one branch every machine syncs. */
export const STATE_BRANCH = "main";
export const STATE_REMOTE = "origin";

/** Raw text of the files policy is read from, keyed by repo-relative path. */
export interface PolicyFiles {
	/** `agents/<id>/agent.json` by agent id (undefined: the directory has none). */
	agents: Map<string, string | undefined>;
	/** `profiles/<name>.json` by file name (`warp.json`, `profiles.json`, …). Private files are not needed. */
	profiles: Map<string, string>;
}

export interface ExcludedAgent {
	id: string;
	profile: string;
	reason: string;
}

export interface ExcludedProfile {
	id: string;
	reason: string;
}

export interface Exclusions {
	agents: ExcludedAgent[];
	profiles: ExcludedProfile[];
}

interface PolicyRecord {
	machinePolicy?: ProfileMachinePolicy;
}

function parse(text: string | undefined): unknown {
	if (text === undefined) return undefined;
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Profile id → its record's policy part, from `<id>.json` (winning) and a legacy `profiles.json`. */
function profilePolicies(files: Map<string, string>): Map<string, PolicyRecord> {
	const out = new Map<string, PolicyRecord>();
	const legacy = parse(files.get("profiles.json"));
	if (isObject(legacy)) {
		const list = Array.isArray(legacy.profiles) ? legacy.profiles : [];
		for (const entry of list) {
			if (isObject(entry) && typeof entry.id === "string") out.set(entry.id, entry as PolicyRecord);
		}
	}
	for (const [name, text] of files) {
		if (name === "profiles.json" || name === "machine.local.json" || !name.endsWith(".json")) continue;
		if (name.endsWith(".private.json")) continue;
		const record = parse(text);
		if (isObject(record)) out.set(name.slice(0, -".json".length), record as PolicyRecord);
	}
	// `main` is Pi's own login and exists on every machine; with no definition it may go anywhere (§3.3 rule 6).
	if (!out.has(MAIN_PROFILE_ID)) out.set(MAIN_PROFILE_ID, {});
	return out;
}

/**
 * The agents and private profile parts `machineId` may not hold. Fails closed: an agent whose
 * agent.json is missing or unreadable, or whose profile has no definition here, is excluded. Pure.
 */
export function policyExclusions(files: PolicyFiles, machineId: string): Exclusions {
	const profiles = profilePolicies(files.profiles);
	const excludedProfiles: ExcludedProfile[] = [];
	for (const [id, record] of [...profiles].sort(([a], [b]) => a.localeCompare(b))) {
		if (!canRunOn(record, machineId)) {
			excludedProfiles.push({ id, reason: `profile ${id} runs ${describeMachinePolicy(record.machinePolicy)}` });
		}
	}
	const agents: ExcludedAgent[] = [];
	for (const [id, text] of [...files.agents].sort(([a], [b]) => a.localeCompare(b))) {
		const json = parse(text);
		if (!isObject(json)) {
			agents.push({ id, profile: "?", reason: "its agent.json is missing or unreadable" });
			continue;
		}
		const profile = typeof json.profile === "string" && json.profile.length > 0 ? json.profile : MAIN_PROFILE_ID;
		const record = profiles.get(profile);
		if (!record) agents.push({ id, profile, reason: `profile ${profile} is not defined here` });
		else if (!canRunOn(record, machineId)) {
			agents.push({ id, profile, reason: `profile ${profile} runs ${describeMachinePolicy(record.machinePolicy)}` });
		}
	}
	return { agents, profiles: excludedProfiles };
}

/** Non-cone sparse-checkout patterns: everything, minus the exclusions. Pure. */
export function sparsePatterns(exclusions: Exclusions): string[] {
	return [
		"/*",
		...exclusions.agents.map((a) => `!/agents/${a.id}/`),
		...exclusions.profiles.map((p) => `!/profiles/${p.id}.private.json`),
	];
}

/** The policy files as they are on disk in `home` (for `helm state init`, before anything is committed). */
export function policyFilesOnDisk(home: string): PolicyFiles {
	const agents = new Map<string, string | undefined>();
	const agentsDir = join(home, "agents");
	if (existsSync(agentsDir)) {
		for (const entry of readdirSync(agentsDir, { withFileTypes: true })) {
			if (!entry.isDirectory()) continue;
			const path = join(agentsDir, entry.name, "agent.json");
			agents.set(entry.name, existsSync(path) ? readFileSync(path, "utf8") : undefined);
		}
	}
	const profiles = new Map<string, string>();
	const profilesDir = join(home, "profiles");
	if (existsSync(profilesDir)) {
		for (const entry of readdirSync(profilesDir, { withFileTypes: true })) {
			if (entry.isFile() && entry.name.endsWith(".json")) {
				profiles.set(entry.name, readFileSync(join(profilesDir, entry.name), "utf8"));
			}
		}
	}
	return { agents, profiles };
}

/** `machines/<id>.json`: this machine's public identity, so others can name it. */
export function machineRecordPath(home: string, machineId: string): string {
	return join(home, "machines", `${machineId}.json`);
}

/** Write `machines/<id>.json` when it is missing or differs. Returns whether it changed. */
export function writeMachineRecord(home: string, machine: Machine): boolean {
	const path = machineRecordPath(home, machine.id);
	const text = `${JSON.stringify(machine, null, 2)}\n`;
	if (existsSync(path) && readFileSync(path, "utf8") === text) return false;
	writeJsonAtomic(path, machine);
	return true;
}
