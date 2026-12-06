import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { resolveConfig } from "../../src/protocol/config.ts";
import {
	editMcpConfig,
	formatEffectiveMcp,
	isEmptyMcpConfig,
	mergeMcp,
	readPiMcpConfig,
} from "../../src/protocol/pi-mcp.ts";

const USER = {
	mcpServers: {
		sesh: { command: "seshd", args: ["mcp"], exposure: "direct" },
		linear: { url: "https://mcp.linear.app/mcp" },
		executor: { url: "https://x/mcp", enabled: false },
	},
	workspaceManagedServers: ["keep-me"],
};

describe("mergeMcp", () => {
	it("with no layers is the user's file, every server from the user", () => {
		const merged = mergeMcp(USER, []);
		assert.deepEqual(merged.file, USER);
		assert.deepEqual(
			merged.servers.map((s) => [s.name, s.transport, s.enabled, s.from, s.agent]),
			[
				["sesh", "stdio", true, "user", "inherit"],
				["linear", "http", true, "user", "inherit"],
				["executor", "http", false, "user", "inherit"],
			],
		);
	});

	it("applies Helm-wide then agent layers and says who changed what; the input stays as it was", () => {
		const before = structuredClone(USER);
		const merged = mergeMcp(USER, [
			{ source: "helm", config: { disable: ["sesh"] } },
			{
				source: "agent",
				config: {
					enable: ["executor"],
					exposure: { linear: "deferred" },
					add: { docs: { url: "https://docs/mcp" } },
				},
			},
		]);
		assert.deepEqual(USER, before);
		const servers = merged.file.mcpServers as Record<string, Record<string, unknown>>;
		assert.equal(servers.sesh?.enabled, false);
		assert.equal("enabled" in (servers.executor ?? {}), false, "turned on by dropping enabled:false");
		assert.equal(servers.linear?.exposure, "deferred");
		assert.deepEqual(servers.docs, { url: "https://docs/mcp" });
		assert.deepEqual(merged.file.workspaceManagedServers, ["keep-me"], "other top-level keys kept");
		const by = Object.fromEntries(merged.servers.map((s) => [s.name, s]));
		assert.equal(by.sesh?.changedBy, "helm");
		assert.equal(by.sesh?.agent, "inherit");
		assert.equal(by.executor?.changedBy, "agent");
		assert.equal(by.executor?.agent, "on");
		assert.equal(by.docs?.from, "agent");
		assert.deepEqual(merged.warnings, []);
	});

	it("an agent can turn a server back on that the Helm-wide layer turned off", () => {
		const merged = mergeMcp(USER, [
			{ source: "helm", config: { disable: ["sesh"] } },
			{ source: "agent", config: { enable: ["sesh"] } },
		]);
		assert.equal(merged.servers.find((s) => s.name === "sesh")?.enabled, true);
	});

	it("only keeps the listed servers on; inherit:false starts empty; unknown names warn", () => {
		const only = mergeMcp(USER, [{ source: "agent", config: { only: ["linear", "nope"] } }]);
		assert.deepEqual(
			only.servers.map((s) => [s.name, s.enabled, s.agent]),
			[
				["sesh", false, "off"],
				["linear", true, "on"],
				["executor", false, "off"],
			],
		);
		assert.deepEqual(only.warnings, ['agent pi.mcp.only: no server named "nope"']);
		const clean = mergeMcp(USER, [
			{ source: "agent", config: { inherit: false, add: { docs: { url: "https://docs/mcp" } } } },
		]);
		assert.deepEqual(Object.keys(clean.file.mcpServers as object), ["docs"]);
	});

	it("an add entry without command or url only changes enabled and exposure of the inherited server", () => {
		const merged = mergeMcp(USER, [{ source: "agent", config: { add: { sesh: { exposure: "hidden" } } } }]);
		const sesh = (merged.file.mcpServers as Record<string, Record<string, unknown>>).sesh;
		assert.deepEqual(sesh, { command: "seshd", args: ["mcp"], exposure: "hidden" });
	});
});

describe("editMcpConfig", () => {
	it("keeps enable and disable apart, drops settings on inherit, and reset clears", () => {
		let c = editMcpConfig(undefined, { disable: ["sesh", "solidcraft"] });
		assert.deepEqual(c, { disable: ["sesh", "solidcraft"] });
		c = editMcpConfig(c, { enable: ["sesh"] });
		assert.deepEqual(c, { disable: ["solidcraft"], enable: ["sesh"] });
		c = editMcpConfig(c, { inherit: ["sesh", "solidcraft"] });
		assert.equal(c, undefined, "nothing left");
		c = editMcpConfig({ disable: ["x"], exposure: { y: "direct" } }, { reset: true, only: ["a", "a", "b"] });
		assert.deepEqual(c, { only: ["a", "b"] });
		assert.equal(editMcpConfig(c, { only: null }), undefined);
	});

	it("isEmptyMcpConfig", () => {
		assert.equal(isEmptyMcpConfig(undefined), true);
		assert.equal(isEmptyMcpConfig({ disable: [] }), true);
		assert.equal(isEmptyMcpConfig({ inherit: false }), false);
		assert.equal(isEmptyMcpConfig({ only: [] }), false);
	});
});

describe("config.json pi.mcp", () => {
	it("is read with warnings for the bad parts", () => {
		const read = readPiMcpConfig({ disable: ["sesh"], exposure: { linear: "loud" }, bogus: 1, enable: "x" }, "pi.mcp");
		assert.deepEqual(read.config, { disable: ["sesh"], exposure: {} });
		assert.equal(read.warnings.length, 3);
	});

	it("defaults to no change and takes the file's value", () => {
		assert.deepEqual(resolveConfig({}).config.pi.mcp, {});
		const loaded = resolveConfig({ pi: { mcp: { disable: ["sesh"] } } });
		assert.deepEqual(loaded.config.pi.mcp, { disable: ["sesh"] });
		assert.deepEqual(loaded.warnings, []);
	});
});

describe("formatEffectiveMcp", () => {
	it("prints a table with where each entry came from", () => {
		const merged = mergeMcp(USER, [{ source: "helm", config: { disable: ["sesh"] } }]);
		const lines = formatEffectiveMcp(merged.servers);
		assert.match(lines[0] ?? "", /^SERVER\s+STATE\s+TRANSPORT\s+EXPOSURE\s+FROM$/);
		assert.match(lines[1] ?? "", /^sesh\s+off\s+stdio\s+direct\s+user, off by helm-wide$/);
		assert.match(lines[2] ?? "", /^linear\s+on\s+http\s+codemode\s+user$/);
	});
});
