import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { ensureMachine, machineSlug, readMachine, renameMachine, uniqueMachineId } from "../../src/store/machine.ts";
import { tempHome } from "../helpers.ts";

describe("machine identity", () => {
	let home: { home: string; cleanup: () => void };
	let path: string;
	beforeEach(() => {
		home = tempHome();
		path = join(home.home, "machine.json");
	});
	afterEach(() => home.cleanup());

	it("slugs hostnames", () => {
		assert.equal(machineSlug("Justin's MacBook Pro.local"), "justins-macbook-pro");
		assert.equal(machineSlug("build_box-01"), "build-box-01");
		assert.equal(machineSlug("..."), "machine");
	});

	it("creates once and keeps the id across restarts and hostname changes", () => {
		const first = ensureMachine(path, { hostname: "Studio.local", platform: "darwin" });
		assert.deepEqual(
			{ id: first.id, name: first.name, platform: first.platform },
			{
				id: "studio",
				name: "Studio",
				platform: "darwin",
			},
		);
		const before = readFileSync(path, "utf8");
		const again = ensureMachine(path, { hostname: "renamed-host" });
		assert.deepEqual(again, first);
		assert.equal(readFileSync(path, "utf8"), before);
	});

	it("rename changes the name only", () => {
		const m = ensureMachine(path, { hostname: "studio" });
		const r = renameMachine(path, "Office Mac");
		assert.equal(r.id, m.id);
		assert.equal(readMachine(path)?.name, "Office Mac");
	});

	it("suffixes on collision", () => {
		assert.equal(uniqueMachineId("studio", []), "studio");
		assert.equal(uniqueMachineId("studio", ["studio", "studio-2"]), "studio-3");
		assert.equal(ensureMachine(path, { hostname: "studio", taken: ["studio"] }).id, "studio-2");
	});

	it("rejects a malformed file", () => {
		writeFileSync(path, JSON.stringify({ id: 1 }));
		assert.throws(() => ensureMachine(path), /invalid/);
	});
});
