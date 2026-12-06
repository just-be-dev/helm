/**
 * Renaming an agent (`agent.rename`): a new name and alias, the same id; the old handles keep
 * routing; only the user may do it; everything that shows the name picks it up.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { CliIO } from "../../src/cli/io.ts";
import { runCli } from "../../src/cli/main.ts";
import { buildAgentPrompt } from "../../src/extension/agent/prompt.ts";
import { loadSelf } from "../../src/extension/agent/self.ts";
import { parseAgentRename } from "../../src/extension/dispatch/commands.ts";
import { toRouteAgent } from "../../src/extension/dispatch/dispatch.ts";
import { mentionRows, toMentionAgent } from "../../src/extension/dispatch/mentions.ts";
import { classifierLabels, matchAgents } from "../../src/extension/dispatch/router.ts";
import { ErrorCode, formerAliasesAfterRename, type HelmError } from "../../src/protocol/index.ts";
import { helmPaths } from "../../src/store/index.ts";
import { tempHome, testEnv } from "../helpers.ts";
import { boot, type Harness } from "./harness.ts";

function captureIO(env: NodeJS.ProcessEnv): CliIO & { out: string[] } {
	const out: string[] = [];
	return { env, out, stdout: (t) => out.push(t), stderr: () => {}, readStdin: async () => "" };
}

const code = (c: number) => (e: HelmError) => e.code === c;

describe("former aliases", () => {
	it("keep the old name and alias, newest first, without the current handles or duplicates", () => {
		const v1 = { id: "b1", name: "Board", alias: "brd" };
		const v2 = { id: "b1", name: "Pinboard", alias: "pin" };
		assert.deepEqual(formerAliasesAfterRename(v1, v2), ["Board", "brd"]);
		const v3 = { id: "b1", name: "Board", alias: "pin", formerAliases: ["Board", "brd"] };
		// Back to "Board": it is current again, so it is no longer a former handle.
		assert.deepEqual(formerAliasesAfterRename({ ...v2, formerAliases: ["Board", "brd"] }, v3), ["Pinboard", "brd"]);
		// Only the case of the name changed: nothing to remember.
		assert.equal(formerAliasesAfterRename({ id: "x", name: "board" }, { id: "x", name: "Board" }), undefined);
	});
});

describe("agent.rename", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness | undefined;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-ren-"));
	});
	afterEach(async () => {
		await h?.close();
		h = undefined;
		cleanup();
	});

	it("changes the name and alias, keeps the id, and publishes agent.changed with renamedFrom", async () => {
		h = await boot(home);
		const { agent } = await h.client.request("agent.create", { name: "Board", purpose: "p", alias: "brd" });
		const { agent: renamed, changed } = await h.client.request("agent.rename", {
			agentId: "board",
			name: "  Pin   board ",
			alias: "@pin",
		});
		assert.equal(changed, true);
		assert.equal(renamed.id, "board");
		assert.equal(renamed.threadId, agent.threadId);
		assert.equal(renamed.name, "Pin board");
		assert.equal(renamed.alias, "pin");
		// "Board" is its id too, which still resolves, so only the alias is kept.
		assert.deepEqual(renamed.formerAliases, ["brd"]);
		assert.equal(h.ctx.store.getAgent("board")?.name, "Pin board");
		// Its own thread carries the name too (the app's headers and feed read it).
		assert.equal(h.ctx.store.getThread(agent.threadId)?.name, "Pin board");
		const event = await h.event("agent.changed", (e) => e.change === "updated" && e.renamedFrom !== undefined);
		assert.deepEqual(event.renamedFrom, { name: "Board", alias: "brd" });
		assert.equal(event.agent.name, "Pin board");
		// DIGEST.md's heading follows.
		assert.match(readFileSync(h.ctx.store.agentPaths("board").digestMd, "utf8"), /Pin board/u);
		// The digest roll-up shows the new name.
		const status = await h.client.request("status", {});
		assert.equal(status.agents.find((c) => c.agentId === "board")?.name, "Pin board");

		// The same name again changes nothing and publishes nothing.
		const before = h.eventsOf("agent.changed").length;
		const again = await h.client.request("agent.rename", { agentId: "board", name: "Pin board" });
		assert.equal(again.changed, false);
		assert.equal(h.eventsOf("agent.changed").length, before);
		// Omitting the alias keeps it; null removes it.
		assert.equal((await h.client.request("agent.rename", { agentId: "board", name: "Pins" })).agent.alias, "pin");
		const noAlias = await h.client.request("agent.rename", { agentId: "board", name: "Pins", alias: null });
		assert.equal(noAlias.agent.alias, undefined);
		assert.deepEqual(noAlias.agent.formerAliases, ["pin", "Pin board", "brd"]);
	});

	it("validates the name and alias like creation, and refuses another captain's handles", async () => {
		h = await boot(home);
		await h.client.request("agent.create", { name: "Board", purpose: "p" });
		await h.client.request("agent.create", { name: "Warp", purpose: "q", alias: "wp" });
		const rename = (name: string, alias?: string) =>
			h!.client.request("agent.rename", { agentId: "board", name, ...(alias !== undefined ? { alias } : {}) });
		await assert.rejects(rename("   "), code(ErrorCode.InvalidParams));
		await assert.rejects(rename("x".repeat(65)), code(ErrorCode.InvalidParams));
		await assert.rejects(rename("Board 2", "has space"), code(ErrorCode.InvalidParams));
		await assert.rejects(rename("warp"), code(ErrorCode.Conflict)); // another's name (any case)
		await assert.rejects(rename("WP"), code(ErrorCode.Conflict)); // another's alias
		await assert.rejects(rename("Board 2", "wp"), code(ErrorCode.Conflict)); // alias taken
		await assert.rejects(rename("Board 2", "warp"), code(ErrorCode.Conflict)); // another's id
		await assert.rejects(h.client.request("agent.rename", { agentId: "nope", name: "X" }), code(ErrorCode.NotFound));
		// A case-only change of its own name is fine.
		assert.equal((await rename("BOARD")).agent.name, "BOARD");
		// So is taking a handle that only another agent's *former* alias holds.
		await h.client.request("agent.rename", { agentId: "warp", name: "Warp drive", alias: "wd" });
		assert.equal((await rename("Board", "wp")).agent.alias, "wp");
	});

	it("is the user's only: captains and crew are refused", async () => {
		h = await boot(home);
		const { agent } = await h.client.request("agent.create", { name: "Board", purpose: "p" });
		const { thread } = await h.client.request("thread.start", { agentId: "board", name: "Fix", task: "t" });
		const asAgent = await h.child("agent", agent.threadId);
		const asThread = await h.child("thread", thread.id);
		await assert.rejects(
			asAgent.request("agent.rename", { agentId: "board", name: "Mine" }),
			code(ErrorCode.Forbidden),
		);
		await assert.rejects(
			asThread.request("agent.rename", { agentId: "board", name: "Mine" }),
			code(ErrorCode.Forbidden),
		);
		assert.equal(h.ctx.store.getAgent("board")?.name, "Board");
	});

	it("the old handles still route, unless another captain has them now; completions show the current one", async () => {
		h = await boot(home);
		await h.client.request("agent.create", { name: "Board", purpose: "p", alias: "brd" });
		await h.client.request("agent.create", { name: "Clef", purpose: "music" });
		await h.client.request("agent.rename", { agentId: "board", name: "Pinboard", alias: "pin" });
		const infos = (await h.client.request("agent.list", { includeArchived: true })).agents;
		const route = infos.map(toRouteAgent);
		assert.deepEqual(
			matchAgents("brd", route).map((c) => c.id),
			["board"],
		);
		assert.deepEqual(
			matchAgents("board", route).map((c) => c.id),
			["board"],
		);
		// The store (helm send, agent.send by name) and the CLI's resolver agree.
		assert.equal(h.ctx.store.findAgent("Board")?.id, "board");
		const io = captureIO(testEnv(home));
		assert.equal(await runCli(["digest", "brd"], io), 0);
		assert.match(io.out.join(""), /Pinboard/u);

		// Typing the exact old handle lists it under its new handle; a prefix of it does not.
		const mentions = infos.map(toMentionAgent);
		assert.deepEqual(
			mentionRows("brd", mentions).map((r) => r.label),
			["@pin"],
		);
		assert.ok(!mentionRows("br", mentions).some((r) => r.label === "@brd"));
		// The classifier sees the new name; its label is the stable id.
		assert.deepEqual([...classifierLabels(route).keys()].sort(), ["board", "clef"]);
		assert.equal(route.find((c) => c.id === "board")?.name, "Pinboard");

		// Clef takes the old alias: the current handle wins.
		await h.client.request("agent.rename", { agentId: "clef", name: "Clef", alias: "brd" });
		const after = (await h.client.request("agent.list", {})).agents.map(toRouteAgent);
		assert.deepEqual(
			matchAgents("brd", after).map((c) => c.id),
			["clef"],
		);
		assert.equal(h.ctx.store.findAgent("brd")?.id, "clef");
	});

	it("the captain's prompt says the new name on its next turn", async () => {
		h = await boot(home);
		const { agent } = await h.client.request("agent.create", { name: "Board", purpose: "p" });
		const asAgent = await h.child("agent", agent.threadId);
		await h.client.request("agent.rename", { agentId: "board", name: "Pinboard", alias: "pin" });
		const self = await loadSelf({
			client: async () => asAgent,
			env: { role: "agent", home, agentId: "board", threadId: agent.threadId },
			paths: helmPaths(home, testEnv(home)),
		});
		assert.ok(self);
		const prompt = buildAgentPrompt({ agent: self.agent, drivePath: "/d" });
		assert.match(prompt, /^You are Pinboard, a captain in Helm \(the user may call you "pin"\)/u);
	});

	it("the CLI renames by any handle and prints what stays", async () => {
		h = await boot(home);
		await h.client.request("agent.create", { name: "Board", purpose: "p", alias: "brd" });
		const env = testEnv(home);
		let io = captureIO(env);
		assert.equal(await runCli(["agent", "rename", "brd", "Pin", "board", "--alias", "pin"], io), 0);
		assert.match(io.out.join(""), /Renamed: Pin board \(id board, @pin\)\. "brd" still reach it/u);
		io = captureIO(env);
		assert.equal(await runCli(["agent", "rename", "brd", "Pins", "--alias", "", "--json"], io), 0);
		const json = JSON.parse(io.out.join(""));
		assert.equal(json.agent.name, "Pins");
		assert.equal(json.agent.alias, undefined);
		await assert.rejects(runCli(["agent", "rename", "board"], captureIO(env)), /usage: helm captain rename/u);
		await assert.rejects(
			runCli(["agent", "set", "board", "--alias", "x"], captureIO(env)),
			/--alias is for helm captain rename/u,
		);
	});
});

describe("/captain rename", () => {
	it("parses the captain, the new name and --alias", () => {
		assert.deepEqual(parseAgentRename("board Pin board"), { ref: "board", name: "Pin board" });
		assert.deepEqual(parseAgentRename('@board "Pin board" --alias pin'), {
			ref: "@board",
			name: "Pin board",
			alias: "pin",
		});
		assert.deepEqual(parseAgentRename("board --alias=@pin Pins"), { ref: "board", name: "Pins", alias: "pin" });
		assert.deepEqual(parseAgentRename('board Pins --alias ""'), { ref: "board", name: "Pins", alias: null });
		assert.deepEqual(parseAgentRename("board"), { ref: "board", name: "" });
	});
});
