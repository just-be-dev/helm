/** The panel composer: `@` completion and address (host side), mention insertion and history (panel side). */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { applyMention, InputHistory, isSlashCommand } from "../../browser/src/compose-text.ts";
import { compose } from "../../src/browser/compose.ts";
import type { MentionAgent } from "../../src/extension/dispatch/mentions.ts";
import { parseAddress } from "../../src/extension/dispatch/router.ts";

const agents: MentionAgent[] = [
	{ id: "site", name: "Site", alias: "site", purpose: "the marketing site", needsYou: [] },
	{ id: "docs", name: "Docs", purpose: "documentation", headline: "writing the guide", needsYou: [] },
	{ id: "old", name: "Old", purpose: "retired", needsYou: [], archived: true },
];

describe("compose (host)", () => {
	it("lists every active captain right after @ and none without a mention", () => {
		const r = compose("@", 1, agents);
		assert.equal(r.query, "");
		assert.deepEqual(
			r.rows.map((row) => row.handle),
			["docs", "site"],
		);
		assert.equal(compose("hello", 5, agents).query, undefined);
		assert.deepEqual(compose("hello", 5, agents).rows, []);
		// A @ glued to a word is not a mention.
		assert.equal(compose("me@si", 5, agents).query, undefined);
	});

	it("filters by what is typed and offers to create an unknown captain", () => {
		const r = compose("fix the header @si", 18, agents);
		assert.equal(r.query, "si");
		assert.equal(r.rows[0]?.handle, "site");
		const create = compose("@blog", 5, agents).rows.at(-1);
		assert.equal(create?.kind, "create");
	});

	it("completes at the cursor, not the end of the text", () => {
		const r = compose("@do please", 3, agents);
		assert.equal(r.query, "do");
		assert.equal(r.rows[0]?.handle, "docs");
	});

	it("says where the text goes, as the router reads it", () => {
		assert.deepEqual(compose("@site fix it", 12, agents).address, { kind: "match", agentId: "site", name: "Site" });
		assert.equal(compose("@sit", 4, agents).address, undefined, "still typing the address");
		assert.deepEqual(compose("@blog new post", 14, agents).address, { kind: "create", name: "blog" });
		assert.deepEqual(compose("@old hi", 7, agents).address, { kind: "archived", ref: "old" });
		assert.deepEqual(compose("ask @docs about it", 18, agents).address, {
			kind: "match",
			agentId: "docs",
			name: "Docs",
		});
		assert.deepEqual(compose("@docs and @site", 15, agents).address?.kind, "match", "the leading address wins");
		assert.deepEqual(compose("tell @docs and @site", 20, agents).address, {
			kind: "several",
			names: ["Docs", "Site"],
		});
		assert.equal(compose("/captain list @site", 19, agents).address, undefined);
	});
});

describe("compose (panel text)", () => {
	it("inserts @handle and a space, which the router reads as the address", () => {
		const r = applyMention("@si", 3, "si", "site");
		assert.deepEqual(r, { text: "@site ", cursor: 6 });
		const address = parseAddress(`${r?.text}fix the header`, agents);
		assert.equal(address.kind, "match");
		assert.equal(address.kind === "match" && address.agent.id, "site");
		assert.deepEqual(applyMention("ask @ now", 5, "", "docs"), { text: "ask @docs now", cursor: 10 });
		assert.equal(applyMention("ask x", 5, "", "docs"), undefined);
	});

	it("tells slash commands apart", () => {
		assert.equal(isSlashCommand("/captain list"), true);
		assert.equal(isSlashCommand("  /to site hi"), true);
		assert.equal(isSlashCommand("the /about page"), false);
		assert.equal(isSlashCommand("/ alone"), false);
	});

	it("walks sent messages with ↑/↓ and restores the draft", () => {
		const h = new InputHistory(["one", "two"]);
		assert.equal(h.up("draft"), "two");
		assert.equal(h.up("two"), "one");
		assert.equal(h.up("one"), undefined);
		assert.equal(h.down(), "two");
		assert.equal(h.down(), "draft");
		assert.equal(h.walking, false);
		assert.equal(h.down(), undefined);
		h.record("three");
		h.record("three");
		assert.deepEqual(h.all, ["one", "two", "three"]);
	});
});
