/**
 * Profile definitions on disk (portable agents P0-4): the split into a portable `<id>.json`, a
 * `<id>.private.json` and this machine's `machine.local.json`; the migration of the single
 * `profiles.json`; and the machine policy (`canRunOn`), which fails closed.
 */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { canRunOn, describeMachinePolicy, secretRefProblem } from "../../src/protocol/profiles.ts";
import { helmPaths } from "../../src/store/paths.ts";
import { migrateProfilesSplit, readProfiles, writeProfiles } from "../../src/store/profiles.ts";
import { tempHome, testEnv } from "../helpers.ts";

const read = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"));

describe("profiles: machine policy", () => {
	it("any / allow / local-only, per machine", () => {
		const cases: Array<[string, Parameters<typeof canRunOn>[0], Record<string, boolean>]> = [
			["no policy", { machinePolicy: undefined }, { retro: true, "work-mbp": true }],
			["any", { machinePolicy: { mode: "any" } }, { retro: true, "work-mbp": true }],
			["allow", { machinePolicy: { mode: "allow", machines: ["work-mbp"] } }, { retro: false, "work-mbp": true }],
			[
				"allow two",
				{ machinePolicy: { mode: "allow", machines: ["work-mbp", "retro"] } },
				{ retro: true, "work-mbp": true, "personal-mbp": false },
			],
			["allow none", { machinePolicy: { mode: "allow", machines: [] } }, { retro: false, "work-mbp": false }],
			[
				"local-only",
				{ machinePolicy: { mode: "local-only", machines: ["work-mbp"] } },
				{ retro: false, "work-mbp": true },
			],
			["unknown mode", { machinePolicy: { mode: "everywhere" } }, { retro: false }],
		];
		for (const [label, profile, want] of cases)
			for (const [machine, allowed] of Object.entries(want))
				assert.equal(canRunOn(profile, machine), allowed, `${label} on ${machine}`);
	});

	it("a missing profile fails closed", () => {
		assert.equal(canRunOn(undefined, "retro"), false);
	});

	it("describes a policy and refuses values where a reference belongs", () => {
		assert.equal(describeMachinePolicy(undefined), "any machine");
		assert.equal(describeMachinePolicy({ mode: "allow", machines: ["a", "b"] }), "only on a, b");
		assert.equal(describeMachinePolicy({ mode: "local-only", machines: ["a"] }), "only on a (local)");
		assert.equal(secretRefProblem("ANTHROPIC_API_KEY", "op://Work/Anthropic/credential"), undefined);
		assert.equal(secretRefProblem("TOKEN", "env://TOKEN"), undefined);
		const value = "sk-ant-FAKE-not-a-ref";
		const problem = secretRefProblem("ANTHROPIC_API_KEY", value) ?? "";
		assert.match(problem, /<provider>:\/\/<path>/u);
		assert.ok(!problem.includes(value), "a pasted value is never echoed");
		assert.match(secretRefProblem("bad name", "op://a/b") ?? "", /not a secret name/u);
	});
});

describe("profiles: split files and migration", () => {
	let home: string;
	let cleanup: () => void;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-p04-"));
	});
	afterEach(() => cleanup());
	const dir = () => join(home, "profiles");

	/** Today's registry: main plus `warp`, the default. */
	function writeToday(): void {
		mkdirSync(dir(), { recursive: true });
		writeFileSync(
			join(dir(), "profiles.json"),
			JSON.stringify({
				version: 1,
				defaultId: "warp",
				profiles: [
					{ id: "main", name: "Main", createdAt: "1970-01-01T00:00:00.000Z", updatedAt: "1970-01-01T00:00:00.000Z" },
					{
						id: "warp",
						name: "Warp",
						description: "My work profile",
						createdAt: "2026-11-01T00:00:00.000Z",
						updatedAt: "2026-11-02T00:00:00.000Z",
					},
				],
			}),
		);
	}

	it("migrates today's warp: portable definition, private description, local default and timestamps", () => {
		writeToday();
		const paths = helmPaths(home, testEnv(home));
		const before = readProfiles(paths);
		assert.match(migrateProfilesSplit(paths) ?? "", /warp\.json/u);
		assert.ok(!existsSync(join(dir(), "profiles.json")), "the legacy file is retired");
		assert.ok(existsSync(join(dir(), "profiles.json.v1")));
		assert.deepEqual(read(join(dir(), "warp.json")), { id: "warp", name: "Warp" }, "no policy: any machine");
		assert.deepEqual(read(join(dir(), "warp.private.json")), { description: "My work profile" });
		assert.ok(!existsSync(join(dir(), "main.json")), "plain main needs no file");
		assert.deepEqual(read(join(dir(), "machine.local.json")), {
			version: 2,
			defaultId: "warp",
			profiles: {
				main: { createdAt: "1970-01-01T00:00:00.000Z", updatedAt: "1970-01-01T00:00:00.000Z" },
				warp: { createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-02T00:00:00.000Z" },
			},
		});
		assert.deepEqual(readProfiles(paths), before, "the registry reads the same after the split");
		assert.equal(
			canRunOn(
				before.profiles.find((p) => p.id === "warp"),
				"retro",
			),
			true,
		);
		assert.equal(migrateProfilesSplit(paths), undefined, "runs once");
	});

	it("an unreadable legacy file is left alone and reported", () => {
		mkdirSync(dir(), { recursive: true });
		writeFileSync(join(dir(), "profiles.json"), "{not json");
		const paths = helmPaths(home, testEnv(home));
		assert.equal(migrateProfilesSplit(paths), undefined);
		assert.match(readProfiles(paths).problem ?? "", /profiles\.json cannot be read/u);
		assert.ok(existsSync(join(dir(), "profiles.json")));
	});

	it("policy, secrets and logins round-trip; the private file goes when nothing private is left", () => {
		const paths = helmPaths(home, testEnv(home));
		const at = "2026-12-01T00:00:00.000Z";
		writeProfiles(paths, {
			version: 2,
			defaultId: "main",
			profiles: [
				{ id: "main", name: "Main", createdAt: at, updatedAt: at, machinePolicy: { mode: "any" } },
				{
					id: "warp",
					name: "Warp",
					createdAt: at,
					updatedAt: at,
					machinePolicy: { mode: "allow", machines: ["work-mbp"] },
					secrets: { ANTHROPIC_API_KEY: "op://Work/Anthropic/credential" },
					logins: ["anthropic"],
				},
			],
		});
		assert.deepEqual(read(join(dir(), "warp.json")), {
			id: "warp",
			name: "Warp",
			machinePolicy: { mode: "allow", machines: ["work-mbp"] },
		});
		assert.deepEqual(read(join(dir(), "warp.private.json")), {
			secrets: { ANTHROPIC_API_KEY: "op://Work/Anthropic/credential" },
			logins: ["anthropic"],
		});
		assert.ok(existsSync(join(dir(), "main.json")), "main with a policy gets its file");
		const registry = readProfiles(paths);
		const warp = registry.profiles.find((p) => p.id === "warp");
		assert.deepEqual(warp?.secrets, { ANTHROPIC_API_KEY: "op://Work/Anthropic/credential" });
		assert.equal(canRunOn(warp, "work-mbp"), true);
		assert.equal(canRunOn(warp, "retro"), false);

		if (warp) {
			delete warp.secrets;
			delete warp.logins;
		}
		writeProfiles(paths, registry);
		assert.ok(!existsSync(join(dir(), "warp.private.json")));
		writeProfiles(paths, { ...registry, profiles: registry.profiles.filter((p) => p.id !== "warp") });
		assert.ok(!existsSync(join(dir(), "warp.json")), "a removed profile's definition goes too");
	});

	it("a machine the policy excludes sees only id, name and policy; a broken policy fails closed", () => {
		mkdirSync(dir(), { recursive: true });
		// What a sparse checkout gives a disallowed machine: the definition, no private file, no local stamps.
		writeFileSync(
			join(dir(), "warp.json"),
			JSON.stringify({ id: "warp", name: "Warp", machinePolicy: { mode: "allow", machines: ["work-mbp"] } }),
		);
		writeFileSync(join(dir(), "odd.json"), JSON.stringify({ id: "odd", name: "Odd", machinePolicy: { mode: "?" } }));
		const paths = helmPaths(home, testEnv(home));
		const registry = readProfiles(paths);
		assert.equal(registry.problem, undefined);
		const warp = registry.profiles.find((p) => p.id === "warp");
		assert.deepEqual(warp, {
			id: "warp",
			name: "Warp",
			createdAt: new Date(0).toISOString(),
			updatedAt: new Date(0).toISOString(),
			machinePolicy: { mode: "allow", machines: ["work-mbp"] },
		});
		assert.equal(canRunOn(warp, "retro"), false);
		const odd = registry.profiles.find((p) => p.id === "odd");
		assert.equal(canRunOn(odd, "retro"), false);
		assert.equal(canRunOn(odd, "work-mbp"), false);
		// Writing back (a rename here) creates no private file.
		writeProfiles(paths, registry);
		assert.ok(!existsSync(join(dir(), "warp.private.json")));
	});

	it("a definition file that is not one makes the registry read-only", () => {
		mkdirSync(dir(), { recursive: true });
		writeFileSync(join(dir(), "warp.json"), JSON.stringify({ id: "other", name: "Warp" }));
		assert.match(readProfiles(helmPaths(home, testEnv(home))).problem ?? "", /not a profile definition/u);
	});
});
