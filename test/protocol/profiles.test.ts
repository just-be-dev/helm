/**
 * Profiles, the pure parts: choosing a new captain's profile, the captain settings patch, the
 * registry on disk, and a profile's agent directory (links to Pi's shared one, its own auth.json).
 */

import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { captainSettingsPatch, describeCaptainSettings } from "../../src/protocol/captain-settings.ts";
import type { Captain } from "../../src/protocol/model.ts";
import { decideProfile, findProfile, pickProfile } from "../../src/protocol/profiles.ts";
import { helmPaths } from "../../src/store/paths.ts";
import {
	describeCredentials,
	prepareProfileAgentDir,
	profileChildEnv,
	readProfiles,
	writeProfiles,
} from "../../src/store/profiles.ts";
import { tempHome, testEnv } from "../helpers.ts";

const main = { id: "main", name: "Main" };
const personal = { id: "personal", name: "Personal", description: "my own side projects" };
const work = { id: "work", name: "Work", description: "Acme, the day job" };

describe("profiles: choosing one for a new captain", () => {
	it("an explicit choice wins, by id or name; an unknown one is an error", () => {
		const list = { profiles: [main, personal, work], defaultId: "main" };
		assert.deepEqual(decideProfile(list, "work"), { kind: "explicit", profileId: "work" });
		assert.deepEqual(decideProfile(list, "Personal"), { kind: "explicit", profileId: "personal" });
		assert.throws(() => decideProfile(list, "nope"), /no profile "nope" \(profiles: main, personal, work\)/u);
	});

	it("asks the classifier only when more than one profile has a description", () => {
		const two = decideProfile({ profiles: [main, personal, work], defaultId: "main" });
		assert.equal(two.kind, "classify");
		assert.deepEqual(two.kind === "classify" ? two.candidates.map((c) => c.id) : [], ["personal", "work"]);
		const one = decideProfile({ profiles: [main, personal, { id: "work", name: "Work" }], defaultId: "work" });
		assert.deepEqual([one.kind, one.kind === "default" ? one.profileId : ""], ["default", "work"]);
		const only = decideProfile({ profiles: [main], defaultId: "main" });
		assert.deepEqual(only, { kind: "default", profileId: "main", reason: "the only profile" });
	});

	it("takes the classifier's top profile when it is confident, else the default with the reason", () => {
		const candidates = [personal, work];
		assert.deepEqual(pickProfile({ personal: 0.86, work: 0.1 }, candidates, "main"), {
			profileId: "personal",
			by: "classifier",
			reason: "classifier: Personal 0.86",
		});
		const unsure = pickProfile({ personal: 0.4, work: 0.35 }, candidates, "main");
		assert.deepEqual([unsure.profileId, unsure.by], ["main", "default"]);
		assert.match(unsure.reason, /classifier unsure: Personal 0.40/u);
		const none = pickProfile(undefined, candidates, "work", "no classifier available");
		assert.deepEqual(none, {
			profileId: "work",
			by: "default",
			reason: "the default profile (no classifier available)",
		});
		assert.equal(findProfile([main, personal], "pers")?.id, "personal");
	});
});

describe("profiles: captain settings", () => {
	it("--profile becomes patch.profile; a bad id is refused", () => {
		assert.deepEqual(captainSettingsPatch({ profile: " Personal " }).patch, { profile: "personal" });
		assert.throws(() => captainSettingsPatch({ profile: "no spaces allowed" }), /--profile must be a profile id/u);
	});

	it("shows the profile and why only when the captain has one", () => {
		const captain = {
			model: { provider: "anthropic", id: "m" },
			crewModels: {
				coding: { provider: "anthropic", id: "m" },
				simple: { provider: "anthropic", id: "m" },
				trivial: { provider: "anthropic", id: "m" },
			},
		} as Captain;
		assert.equal(describeCaptainSettings(captain).length, 4);
		const lines = describeCaptainSettings({
			...captain,
			profile: "personal",
			profileChoice: { by: "classifier", reason: "classifier: Personal 0.86", at: "" },
		});
		assert.equal(lines.at(-1), "profile:  personal (classifier: Personal 0.86)");
	});
});

describe("profiles: on disk", () => {
	let home: string;
	let cleanup: () => void;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-chs-"));
	});
	afterEach(() => cleanup());

	it("a missing or broken registry is today's behaviour: main only, the default", () => {
		const paths = helmPaths(home, testEnv(home));
		assert.deepEqual(readProfiles(paths), {
			version: 1,
			defaultId: "main",
			profiles: [
				{ id: "main", name: "Main", createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString() },
			],
		});
		mkdirSync(join(home, "profiles"));
		writeFileSync(join(home, "profiles", "profiles.json"), "{not json");
		assert.equal(readProfiles(paths).profiles.length, 1);
		writeProfiles(paths, {
			version: 1,
			defaultId: "gone",
			profiles: [{ id: "personal", name: "Personal", createdAt: "a", updatedAt: "b" }],
		});
		const read = readProfiles(paths);
		assert.deepEqual(
			[read.defaultId, read.profiles.map((c) => c.id)],
			["main", ["main", "personal"]],
			"main is always there, and a default that does not exist falls back to it",
		);
	});

	it("links every shared entry except auth.json and sessions, keeps real files, and follows changes", () => {
		const shared = join(home, "shared");
		const dir = join(home, "profile");
		mkdirSync(join(shared, "extensions"), { recursive: true });
		mkdirSync(join(shared, "sessions"));
		for (const f of ["auth.json", "settings.json", "models.json", "mcp.json"]) writeFileSync(join(shared, f), "{}");
		mkdirSync(join(shared, "auth.json.lock"));
		prepareProfileAgentDir(dir, shared);
		assert.equal(statSync(dir).mode & 0o777, 0o700);
		for (const name of ["extensions", "settings.json", "models.json", "mcp.json"])
			assert.equal(readlinkSync(join(dir, name)), join(shared, name), name);
		for (const name of ["auth.json", "auth.json.lock", "sessions"])
			assert.equal(existsSync(join(dir, name)), false, name);

		// Pi wrote a real file of its own: left alone. A link to something removed: dropped.
		rmSync(join(dir, "models.json"));
		writeFileSync(join(dir, "models.json"), '{"own":true}');
		rmSync(join(shared, "mcp.json"));
		writeFileSync(join(shared, "trust.json"), "{}");
		symlinkSync(join(home, "elsewhere"), join(dir, "keybindings.json"));
		writeFileSync(join(shared, "keybindings.json"), "{}");
		prepareProfileAgentDir(dir, shared);
		assert.equal(lstatSync(join(dir, "models.json")).isSymbolicLink(), false);
		assert.equal(existsSync(join(dir, "mcp.json")), false);
		assert.equal(lstatSync(join(dir, "mcp.json"), { throwIfNoEntry: false }), undefined);
		assert.equal(readlinkSync(join(dir, "trust.json")), join(shared, "trust.json"));
		assert.equal(readlinkSync(join(dir, "keybindings.json")), join(shared, "keybindings.json"));
	});

	it("the child environment: PI_CODING_AGENT_DIR for a profile, nothing for main", () => {
		const paths = helmPaths(home, testEnv(home));
		const env = { PI_CODING_AGENT_DIR: join(home, "shared") };
		mkdirSync(env.PI_CODING_AGENT_DIR);
		assert.deepEqual(profileChildEnv(paths, undefined, env), {});
		assert.deepEqual(profileChildEnv(paths, "main", env), {});
		assert.deepEqual(profileChildEnv(paths, "personal", env), {
			PI_CODING_AGENT_DIR: join(home, "profiles", "personal"),
		});
		assert.ok(existsSync(join(home, "profiles", "personal")));
	});

	it("describes stored credentials by kind, never by value", () => {
		const described = describeCredentials({
			anthropic: { type: "oauth", access: "a", refresh: "r", expires: 0 },
			openai: { type: "api_key", key: "sk-FAKE" },
			odd: { type: "something" },
			junk: "x",
		});
		assert.deepEqual(described, [
			{ provider: "anthropic", kind: "oauth", expiresAt: new Date(0).toISOString() },
			{ provider: "odd", kind: "other" },
			{ provider: "openai", kind: "api_key" },
		]);
		assert.ok(!JSON.stringify(described).includes("FAKE"));
	});

	it("gives only the last 4 characters of a long key as a hint", () => {
		const [long] = describeCredentials({ a: { type: "api_key", key: "sk-ant-FAKE-0123456789-wxyz" } });
		assert.equal(long?.keyHint, "wxyz");
		assert.equal(JSON.stringify(long).includes("0123"), false);
	});
});
