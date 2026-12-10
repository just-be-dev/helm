import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	threadModelPolicy,
	DEFAULT_CONFIG,
	formatModelRef,
	HELM_METHODS,
	HelmError,
	LineReader,
	METHOD_ROLES,
	parseModelRef,
	readHelmEnv,
	resolveConfig,
} from "../../src/protocol/index.ts";

describe("config", () => {
	it("returns defaults for a missing file", () => {
		const { config, warnings } = resolveConfig(undefined);
		assert.deepEqual(config, DEFAULT_CONFIG);
		assert.deepEqual(warnings, []);
		assert.notEqual(config, DEFAULT_CONFIG, "must be a copy");
	});

	it("applies overrides and ignores wrong types with warnings", () => {
		const { config, warnings } = resolveConfig({
			models: { agent: "anthropic/claude-haiku-4-5", thread: { trivial: 42 } },
			router: { minConfidence: 0.9, classifiers: ["a/b"] },
			limits: { maxRunningThreads: "many" },
			pi: { command: "/opt/pi", extraArgs: ["--offline"], agentArgs: ["--no-mcp"], threadArgs: "nope" },
		});
		assert.equal(config.models.agent, "anthropic/claude-haiku-4-5");
		assert.equal(config.models.thread.trivial, DEFAULT_CONFIG.models.thread.trivial);
		assert.equal(config.router.minConfidence, 0.9);
		assert.deepEqual(config.router.classifiers, ["a/b"]);
		assert.equal(config.limits.maxRunningThreads, 6);
		assert.equal(config.pi.command, "/opt/pi");
		assert.deepEqual(config.pi.extraArgs, ["--offline"]);
		assert.deepEqual(config.pi.agentArgs, ["--no-mcp"]);
		assert.deepEqual(config.pi.threadArgs, [], "a wrong type is ignored");
		assert.equal(warnings.length, 3);
	});

	it("reads the turn timeout and stall check limits, ignoring wrong types and zero", () => {
		const ok = resolveConfig({ limits: { turnTimeoutMinutes: 30, stallMinutes: 2.5 } });
		assert.equal(ok.config.limits.turnTimeoutMinutes, 30);
		assert.equal(ok.config.limits.stallMinutes, 2.5);
		assert.deepEqual(ok.warnings, []);
		const bad = resolveConfig({ limits: { turnTimeoutMinutes: "long", stallMinutes: 0 } });
		assert.equal(bad.config.limits.turnTimeoutMinutes, 180);
		assert.equal(bad.config.limits.stallMinutes, 10);
		assert.deepEqual(bad.warnings, [
			"config.json: ignoring limits.turnTimeoutMinutes (wrong type or out of range)",
			"config.json: ignoring limits.stallMinutes (wrong type or out of range)",
		]);
	});

	it("warns about dispatchThinking, limits below 1 and unknown keys instead of ignoring them silently", () => {
		const ok = resolveConfig({ models: { dispatchThinking: "low" } });
		assert.equal(ok.config.models.dispatchThinking, "low");
		assert.deepEqual(ok.warnings, []);
		const bad = resolveConfig({
			models: { dispatchThinking: "lots" },
			limits: { maxRunningThreads: 0, maxThreadsPerAgent: 0, maxThreads: 3 },
			router: { minConfidnce: 0.5 },
			digests: {},
		});
		assert.equal(bad.config.models.dispatchThinking, undefined);
		assert.equal(bad.config.limits.maxRunningThreads, 6);
		assert.equal(bad.config.limits.maxThreadsPerAgent, 12);
		const text = bad.warnings.join("\n");
		assert.match(text, /ignoring models\.dispatchThinking/u);
		assert.match(text, /ignoring limits\.maxRunningThreads/u);
		assert.match(text, /ignoring limits\.maxThreadsPerAgent/u);
		assert.match(text, /unknown key limits\.maxThreads \(ignored\)/u);
		assert.match(text, /unknown key router\.minConfidnce/u);
		assert.match(text, /unknown key digests/u);
	});

	it("parses model refs whose id contains slashes", () => {
		assert.deepEqual(parseModelRef("cloudflare-workers-ai/@cf/cloudflare/clef"), {
			provider: "cloudflare-workers-ai",
			id: "@cf/cloudflare/clef",
		});
		assert.equal(parseModelRef("noslash"), undefined);
		assert.equal(parseModelRef("/x"), undefined);
		assert.equal(formatModelRef({ provider: "anthropic", id: "claude-haiku-4-5" }), "anthropic/claude-haiku-4-5");
		assert.equal(threadModelPolicy(DEFAULT_CONFIG).trivial.id, "claude-haiku-5-5");
	});
});

describe("methods", () => {
	it("has a role entry for every method and hello is open to all", () => {
		assert.ok(HELM_METHODS.length >= 30);
		assert.deepEqual([...METHOD_ROLES.hello].sort(), ["agent", "cli", "dispatch", "thread"]);
		assert.deepEqual(METHOD_ROLES["thread.report"], ["thread"]);
		assert.ok(METHOD_ROLES["agent.create"].includes("agent"));
		assert.ok(!METHOD_ROLES["agent.create"].includes("thread"));
	});
});

describe("env", () => {
	it("reads Helm variables and ignores unknown roles", () => {
		assert.deepEqual(readHelmEnv({ HELM_ROLE: "thread", HELM_THREAD_ID: "a-1", HELM_TOKEN: "t", HELM_HOME: "" }), {
			role: "thread",
			threadId: "a-1",
			token: "t",
		});
		assert.deepEqual(readHelmEnv({ HELM_ROLE: "admin" }), {});
		// A child an older helmd started (before the agents rename): old role and agent variable.
		assert.deepEqual(readHelmEnv({ HELM_ROLE: "captain", HELM_CAPTAIN_ID: "board" }), {
			role: "agent",
			agentId: "board",
		});
		assert.deepEqual(readHelmEnv({ HELM_ROLE: "thread" }), { role: "thread" });
		assert.deepEqual(readHelmEnv({ HELM_AGENT_ID: "new", HELM_CAPTAIN_ID: "old" }), { agentId: "new" });
	});
});

describe("errors", () => {
	it("serializes with code and data", () => {
		const error = new HelmError(-32004, "agent x not found", { id: "x" });
		assert.deepEqual(error.toJSON(), { code: -32004, message: "agent x not found", data: { id: "x" } });
		assert.equal(HelmError.from(new Error("boom")).code, -32603);
	});
});

describe("LineReader", () => {
	it("splits on LF only, strips CR, and keeps U+2028 inside strings", () => {
		const lines: string[] = [];
		const reader = new LineReader((line) => lines.push(line));
		const payload = JSON.stringify({ text: "a\u2028b\u2029c" });
		reader.push(`${payload}\r\n{"x":`);
		reader.push('1}\n\n{"y":2}');
		reader.end();
		assert.deepEqual(lines, [payload, '{"x":1}', '{"y":2}']);
		assert.equal(JSON.parse(lines[0]!).text, "a\u2028b\u2029c");
	});

	it("handles a multi-byte character split across chunks", () => {
		const lines: string[] = [];
		const reader = new LineReader((line) => lines.push(line));
		const bytes = Buffer.from('{"t":"é✓"}\n', "utf8");
		for (let i = 0; i < bytes.length; i++) reader.push(bytes.subarray(i, i + 1));
		assert.deepEqual(lines, ['{"t":"é✓"}']);
	});
});
