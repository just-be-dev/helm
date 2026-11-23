/**
 * What captain and crew connections may do with the real supervisor's handlers.
 */

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { loadSelf } from "../../src/extension/captain/self.ts";
import { ErrorCode, type HelmError } from "../../src/protocol/index.ts";
import { helmPaths } from "../../src/store/index.ts";
import { tempHome, testEnv, waitFor } from "../helpers.ts";
import { boot, type Harness } from "./harness.ts";

describe("supervisor: role scoping", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness | undefined;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-rol-"));
	});
	afterEach(async () => {
		await h?.close();
		h = undefined;
		cleanup();
	});

	it("a crew connection gets its own captain with captain.get, not another; loadSelf reads it fresh", async () => {
		h = await boot(home);
		await h.client.request("captain.create", { name: "Board", purpose: "p" });
		await h.client.request("captain.create", { name: "Warp", purpose: "q" });
		const { thread } = await h.client.request("thread.start", { captainId: "board", name: "Fix", task: "t" });
		const crew = await h.child("crew", thread.id);

		const mine = await crew.request("captain.get", {});
		assert.equal(mine.captain.id, "board");
		assert.equal((await crew.request("captain.get", { captainId: "board" })).captain.id, "board");
		await assert.rejects(
			crew.request("captain.get", { captainId: "warp" }),
			(e: HelmError) => e.code === ErrorCode.Forbidden,
		);

		// The crew module's view of itself follows changes to the captain (no Forbidden fallback).
		await h.client.request("captain.update", { captainId: "board", patch: { purpose: "new purpose" } });
		const self = await loadSelf({
			client: async () => crew,
			env: { role: "crew", home, captainId: "board", threadId: thread.id },
			paths: helmPaths(home, testEnv(home)),
		});
		assert.equal(self?.source, "helmd");
		assert.equal(self?.captain.purpose, "new purpose");
		await waitFor(() => h?.supervisor.thread(thread.id).state === "idle");
	});
});
