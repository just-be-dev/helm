/**
 * Renaming a captain (`captain.rename`): a new name and alias, the same id; the old handles keep
 * routing; only the user may do it; everything that shows the name picks it up.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { CliIO } from "../../src/cli/io.ts";
import { runCli } from "../../src/cli/main.ts";
import { buildCaptainPrompt } from "../../src/extension/captain/prompt.ts";
import { loadSelf } from "../../src/extension/captain/self.ts";
import { parseCaptainRename } from "../../src/extension/dispatch/commands.ts";
import { toRouteCaptain } from "../../src/extension/dispatch/dispatch.ts";
import { mentionRows, toMentionCaptain } from "../../src/extension/dispatch/mentions.ts";
import { classifierLabels, matchCaptains } from "../../src/extension/dispatch/router.ts";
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

describe("captain.rename", () => {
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

	it("changes the name and alias, keeps the id, and publishes captain.changed with renamedFrom", async () => {
		h = await boot(home);
		const { captain } = await h.client.request("captain.create", { name: "Board", purpose: "p", alias: "brd" });
		const { captain: renamed, changed } = await h.client.request("captain.rename", {
			captainId: "board",
			name: "  Pin   board ",
			alias: "@pin",
		});
		assert.equal(changed, true);
		assert.equal(renamed.id, "board");
		assert.equal(renamed.threadId, captain.threadId);
		assert.equal(renamed.name, "Pin board");
		assert.equal(renamed.alias, "pin");
		// "Board" is its id too, which still resolves, so only the alias is kept.
		assert.deepEqual(renamed.formerAliases, ["brd"]);
		assert.equal(h.ctx.store.getCaptain("board")?.name, "Pin board");
		// Its own thread carries the name too (the app's headers and feed read it).
		assert.equal(h.ctx.store.getThread(captain.threadId)?.name, "Pin board");
		const event = await h.event("captain.changed", (e) => e.change === "updated" && e.renamedFrom !== undefined);
		assert.deepEqual(event.renamedFrom, { name: "Board", alias: "brd" });
		assert.equal(event.captain.name, "Pin board");
		// DIGEST.md's heading follows.
		assert.match(readFileSync(h.ctx.store.captainPaths("board").digestMd, "utf8"), /Pin board/u);
		// The digest roll-up shows the new name.
		const status = await h.client.request("status", {});
		assert.equal(status.captains.find((c) => c.captainId === "board")?.name, "Pin board");

		// The same name again changes nothing and publishes nothing.
		const before = h.eventsOf("captain.changed").length;
		const again = await h.client.request("captain.rename", { captainId: "board", name: "Pin board" });
		assert.equal(again.changed, false);
		assert.equal(h.eventsOf("captain.changed").length, before);
		// Omitting the alias keeps it; null removes it.
		assert.equal((await h.client.request("captain.rename", { captainId: "board", name: "Pins" })).captain.alias, "pin");
		const noAlias = await h.client.request("captain.rename", { captainId: "board", name: "Pins", alias: null });
		assert.equal(noAlias.captain.alias, undefined);
		assert.deepEqual(noAlias.captain.formerAliases, ["pin", "Pin board", "brd"]);
	});

	it("validates the name and alias like creation, and refuses another captain's handles", async () => {
		h = await boot(home);
		await h.client.request("captain.create", { name: "Board", purpose: "p" });
		await h.client.request("captain.create", { name: "Warp", purpose: "q", alias: "wp" });
		const rename = (name: string, alias?: string) =>
			h!.client.request("captain.rename", { captainId: "board", name, ...(alias !== undefined ? { alias } : {}) });
		await assert.rejects(rename("   "), code(ErrorCode.InvalidParams));
		await assert.rejects(rename("x".repeat(65)), code(ErrorCode.InvalidParams));
		await assert.rejects(rename("Board 2", "has space"), code(ErrorCode.InvalidParams));
		await assert.rejects(rename("warp"), code(ErrorCode.Conflict)); // another's name (any case)
		await assert.rejects(rename("WP"), code(ErrorCode.Conflict)); // another's alias
		await assert.rejects(rename("Board 2", "wp"), code(ErrorCode.Conflict)); // alias taken
		await assert.rejects(rename("Board 2", "warp"), code(ErrorCode.Conflict)); // another's id
		await assert.rejects(
			h.client.request("captain.rename", { captainId: "nope", name: "X" }),
			code(ErrorCode.NotFound),
		);
		// A case-only change of its own name is fine.
		assert.equal((await rename("BOARD")).captain.name, "BOARD");
		// So is taking a handle that only another captain's *former* alias holds.
		await h.client.request("captain.rename", { captainId: "warp", name: "Warp drive", alias: "wd" });
		assert.equal((await rename("Board", "wp")).captain.alias, "wp");
	});

	it("is the user's only: captains and crew are refused", async () => {
		h = await boot(home);
		const { captain } = await h.client.request("captain.create", { name: "Board", purpose: "p" });
		const { thread } = await h.client.request("thread.start", { captainId: "board", name: "Fix", task: "t" });
		const asCaptain = await h.child("captain", captain.threadId);
		const asCrew = await h.child("crew", thread.id);
		await assert.rejects(
			asCaptain.request("captain.rename", { captainId: "board", name: "Mine" }),
			code(ErrorCode.Forbidden),
		);
		await assert.rejects(
			asCrew.request("captain.rename", { captainId: "board", name: "Mine" }),
			code(ErrorCode.Forbidden),
		);
		assert.equal(h.ctx.store.getCaptain("board")?.name, "Board");
	});

	it("the old handles still route, unless another captain has them now; completions show the current one", async () => {
		h = await boot(home);
		await h.client.request("captain.create", { name: "Board", purpose: "p", alias: "brd" });
		await h.client.request("captain.create", { name: "Clef", purpose: "music" });
		await h.client.request("captain.rename", { captainId: "board", name: "Pinboard", alias: "pin" });
		const infos = (await h.client.request("captain.list", { includeArchived: true })).captains;
		const route = infos.map(toRouteCaptain);
		assert.deepEqual(
			matchCaptains("brd", route).map((c) => c.id),
			["board"],
		);
		assert.deepEqual(
			matchCaptains("board", route).map((c) => c.id),
			["board"],
		);
		// The store (helm send, captain.send by name) and the CLI's resolver agree.
		assert.equal(h.ctx.store.findCaptain("Board")?.id, "board");
		const io = captureIO(testEnv(home));
		assert.equal(await runCli(["digest", "brd"], io), 0);
		assert.match(io.out.join(""), /Pinboard/u);

		// Typing the exact old handle lists it under its new handle; a prefix of it does not.
		const mentions = infos.map(toMentionCaptain);
		assert.deepEqual(
			mentionRows("brd", mentions).map((r) => r.label),
			["@pin"],
		);
		assert.ok(!mentionRows("br", mentions).some((r) => r.label === "@brd"));
		// The classifier sees the new name; its label is the stable id.
		assert.deepEqual([...classifierLabels(route).keys()].sort(), ["board", "clef"]);
		assert.equal(route.find((c) => c.id === "board")?.name, "Pinboard");

		// Clef takes the old alias: the current handle wins.
		await h.client.request("captain.rename", { captainId: "clef", name: "Clef", alias: "brd" });
		const after = (await h.client.request("captain.list", {})).captains.map(toRouteCaptain);
		assert.deepEqual(
			matchCaptains("brd", after).map((c) => c.id),
			["clef"],
		);
		assert.equal(h.ctx.store.findCaptain("brd")?.id, "clef");
	});

	it("the captain's prompt says the new name on its next turn", async () => {
		h = await boot(home);
		const { captain } = await h.client.request("captain.create", { name: "Board", purpose: "p" });
		const asCaptain = await h.child("captain", captain.threadId);
		await h.client.request("captain.rename", { captainId: "board", name: "Pinboard", alias: "pin" });
		const self = await loadSelf({
			client: async () => asCaptain,
			env: { role: "captain", home, captainId: "board", threadId: captain.threadId },
			paths: helmPaths(home, testEnv(home)),
		});
		assert.ok(self);
		const prompt = buildCaptainPrompt({ captain: self.captain, drivePath: "/d" });
		assert.match(prompt, /^You are Pinboard, a captain in Helm \(the user may call you "pin"\)/u);
	});

	it("the CLI renames by any handle and prints what stays", async () => {
		h = await boot(home);
		await h.client.request("captain.create", { name: "Board", purpose: "p", alias: "brd" });
		const env = testEnv(home);
		let io = captureIO(env);
		assert.equal(await runCli(["captain", "rename", "brd", "Pin", "board", "--alias", "pin"], io), 0);
		assert.match(io.out.join(""), /Renamed: Pin board \(id board, @pin\)\. "brd" still reach it/u);
		io = captureIO(env);
		assert.equal(await runCli(["captain", "rename", "brd", "Pins", "--alias", "", "--json"], io), 0);
		const json = JSON.parse(io.out.join(""));
		assert.equal(json.captain.name, "Pins");
		assert.equal(json.captain.alias, undefined);
		await assert.rejects(runCli(["captain", "rename", "board"], captureIO(env)), /usage: helm captain rename/u);
		await assert.rejects(
			runCli(["captain", "set", "board", "--alias", "x"], captureIO(env)),
			/--alias is for helm captain rename/u,
		);
	});
});

describe("/captain rename", () => {
	it("parses the captain, the new name and --alias", () => {
		assert.deepEqual(parseCaptainRename("board Pin board"), { ref: "board", name: "Pin board" });
		assert.deepEqual(parseCaptainRename('@board "Pin board" --alias pin'), {
			ref: "@board",
			name: "Pin board",
			alias: "pin",
		});
		assert.deepEqual(parseCaptainRename("board --alias=@pin Pins"), { ref: "board", name: "Pins", alias: "pin" });
		assert.deepEqual(parseCaptainRename('board Pins --alias ""'), { ref: "board", name: "Pins", alias: null });
		assert.deepEqual(parseCaptainRename("board"), { ref: "board", name: "" });
	});
});
