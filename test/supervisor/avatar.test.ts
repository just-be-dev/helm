/**
 * Agent avatars: `status` carries each agent's avatar (seed 0 and purpose traits without an
 * `avatar.json`); `agent.avatar.set` writes the file and the next status shows it.
 */

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { avatarTraits } from "../../src/store/avatar.ts";
import { tempHome } from "../helpers.ts";
import { boot, type Harness } from "./harness.ts";

describe("avatarTraits", () => {
	it("maps the name first, then the purpose, else a stable pick", () => {
		assert.equal(avatarTraits("Helm", "anything").hat, "captain");
		assert.equal(avatarTraits("x", "Manages the Bark browser repo").hat, "dogears");
		// "ai" matches whole-word starts only, not "maintain".
		assert.equal(avatarTraits("q", "maintain stuff").hat, "hardhat");
		assert.deepEqual(avatarTraits("zzz", "nothing known"), avatarTraits("zzz", "nothing known"));
	});
});

describe("agent.avatar.set", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness | undefined;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-avatar-"));
	});
	afterEach(async () => {
		await h?.close();
		h = undefined;
		cleanup();
	});

	it("defaults to seed 0, then saves avatar.json and shows it in status", async () => {
		h = await boot(home);
		await h.client.request("agent.create", { name: "Board", purpose: "Owns the podcast studio" });
		const file = join(home, "agents", "board", "avatar.json");
		const before = (await h.client.request("status", {})).agents.find((a) => a.agentId === "board");
		assert.deepEqual(before?.avatar, { kind: "procedural", seed: 0, traits: { hat: "phones", item: "mic", hue: 350 } });
		assert.equal(existsSync(file), false);

		const { avatar } = await h.client.request("agent.avatar.set", {
			agentId: "board",
			avatar: { kind: "procedural", seed: 1 },
		});
		assert.deepEqual(avatar, { kind: "procedural", seed: 1 });
		assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { kind: "procedural", seed: 1 });
		const after = (await h.client.request("status", {})).agents.find((a) => a.agentId === "board");
		assert.equal(after?.avatar?.seed, 1);

		await assert.rejects(
			h.client.request("agent.avatar.set", { agentId: "board", avatar: { kind: "procedural", seed: -1 } }),
		);

		// The character creator's explicit traits override the keyword-derived ones.
		const traits = {
			hat: "catears",
			item: "coffee",
			hue: 120,
			hair: "pink",
			face: "happy",
			body: "cape",
			palette: "neon",
		};
		await h.client.request("agent.avatar.set", { agentId: "board", avatar: { kind: "procedural", seed: 4, traits } });
		const made = (await h.client.request("status", {})).agents.find((a) => a.agentId === "board");
		assert.deepEqual(made?.avatar, { kind: "procedural", seed: 4, traits });
	});
});
