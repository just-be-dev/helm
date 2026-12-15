/**
 * Which parts of the state repo this machine may hold (portable agents design §3.3 rule 2a): an agent
 * whose profile's machine policy does not allow this machine is left out of the sparse checkout
 * (`!/agents/<id>/`), and so is the private part of such a profile (`!/profiles/<id>.private.json`),
 * so their transcripts and secret references never land here. Policy is read from the profile
 * definitions that travel with the repo. Fails closed.
 *
 * This is advisory against a machine that has the whole repo: git fetches every object, and a
 * checkout can read what its sparse set leaves out. Real isolation (an employer's requirement) needs
 * a separate remote per policy group (docs/guide.md "Syncing state between machines").
 *
 * Everything here is pure, or reads plain files; git access is in `git.ts`.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { canRunOn, describeMachinePolicy, MAIN_PROFILE_ID, type ProfileMachinePolicy } from "../protocol/profiles.ts";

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
