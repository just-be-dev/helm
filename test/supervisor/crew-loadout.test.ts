/**
 * A crew child's fixed prompt: the tools it leaves out (`pi.crewExcludeTools`, passed to Pi as
 * `--exclude-tools`). Skills (`pi.crewExcludeSkills`) and the task section are the crew module's
 * (test/crew/crew.test.ts).
 */

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import {
	crewExcludeToolArgs,
	DEFAULT_CONFIG,
	DEFAULT_CREW_EXCLUDE_TOOLS,
	matchesNamePattern,
	resolveConfig,
} from "../../src/protocol/config.ts";
import { tempHome, waitFor } from "../helpers.ts";
import { boot, type Harness } from "./harness.ts";

describe("pi.crewExcludeTools / pi.crewExcludeSkills config", () => {
	it("leaves todo, lens_diagnostics and pi-lens's skills out by default", () => {
		assert.ok(DEFAULT_CREW_EXCLUDE_TOOLS.includes("todo"));
		assert.ok(DEFAULT_CREW_EXCLUDE_TOOLS.includes("lens_diagnostics"));
		for (const kept of ["codemode", "web_search", "fetch_content", "bash", "read", "report"])
			assert.ok(!DEFAULT_CREW_EXCLUDE_TOOLS.includes(kept), kept);
		assert.deepEqual(crewExcludeToolArgs(DEFAULT_CONFIG), ["--exclude-tools", DEFAULT_CREW_EXCLUDE_TOOLS.join(",")]);
		assert.deepEqual(DEFAULT_CONFIG.pi.crewExcludeSkills, ["pi-lens-*"]);
	});

	it("reads both lists; [] keeps every tool; a wrong type is ignored with a warning", () => {
		const { config } = resolveConfig({ pi: { crewExcludeTools: [], crewExcludeSkills: ["effect*", "web-perf"] } });
		assert.deepEqual(crewExcludeToolArgs(config), []);
		assert.deepEqual(config.pi.crewExcludeSkills, ["effect*", "web-perf"]);
		const bad = resolveConfig({ pi: { crewExcludeTools: "todo" } });
		assert.deepEqual(bad.config.pi.crewExcludeTools, [...DEFAULT_CREW_EXCLUDE_TOOLS]);
		assert.ok(bad.warnings.some((w) => w.includes("pi.crewExcludeTools")));
	});

	it("matches names exactly or with * patterns", () => {
		assert.ok(matchesNamePattern("effect-setup", ["effect*"]));
		assert.ok(matchesNamePattern("web-perf", ["web-perf"]));
		assert.ok(!matchesNamePattern("web-perf-x", ["web-perf"]));
		assert.ok(matchesNamePattern("a.b", ["a.b"]));
		assert.ok(!matchesNamePattern("axb", ["a.b"]), "a dot is literal");
		assert.ok(matchesNamePattern("durable-objects", ["*objects"]));
	});
});

describe("supervisor: crew tool loadout", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness | undefined;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-loadout-"));
	});
	afterEach(async () => {
		await h?.close();
		h = undefined;
		cleanup();
	});

	async function startCrew(world: FakePiWorld) {
		await h!.client.request("captain.create", { name: "Board", purpose: "Run the board." });
		await h!.event("captain.reply");
		const { thread } = await h!.client.request("thread.start", { captainId: "board", name: "Fix", task: "x" });
		await waitFor(() => world.children.find((c) => c.options.env?.HELM_THREAD_ID === thread.id));
		return {
			captain: world.children.find((c) => c.options.env?.HELM_ROLE === "captain")!,
			crew: world.children.find((c) => c.options.env?.HELM_THREAD_ID === thread.id)!,
		};
	}

	it("passes --exclude-tools to crew only, before pi.crewArgs", async () => {
		const world = new FakePiWorld();
		h = await boot(home, { world, config: { pi: { crewArgs: ["--no-mcp"], crewExcludeTools: ["todo", "x_*"] } } });
		const { captain, crew } = await startCrew(world);
		assert.deepEqual(crew.options.extraArgs, ["--exclude-tools", "todo,x_*", "--no-mcp"]);
		assert.ok(!captain.options.extraArgs?.includes("--exclude-tools"), "captains keep every tool");
	});

	it("passes no --exclude-tools when the list is empty", async () => {
		const world = new FakePiWorld();
		h = await boot(home, { world, config: { pi: { crewExcludeTools: [] } } });
		const { crew } = await startCrew(world);
		assert.deepEqual(crew.options.extraArgs, []);
	});
});
