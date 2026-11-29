import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AutocompleteItem, AutocompleteProvider } from "@earendil-works/pi-tui";
import {
	cachedMentionSource,
	createMentionProvider,
	type MentionCaptain,
	mentionQuery,
	mentionRows,
} from "../../src/extension/dispatch/mentions.ts";
import { parseAddress } from "../../src/extension/dispatch/router.ts";

const cap = (id: string, name: string, extra: Partial<MentionCaptain> = {}): MentionCaptain => ({
	id,
	name,
	purpose: `${name} purpose`,
	needsYou: [],
	...extra,
});

const CAPTAINS: MentionCaptain[] = [
	cap("board", "Board", { alias: "brd", headline: "Shipping the v2 board" }),
	cap("clef", "Clef music app", { needsYou: ["pick a font"] }),
	cap("helm", "Helm"),
	cap("old", "Oldie", { archived: true }),
];

describe("mentionQuery", () => {
	it("reads a leading @ token up to the cursor", () => {
		assert.equal(mentionQuery(["@"], 0, 1), "");
		assert.equal(mentionQuery(["  @bo"], 0, 5), "bo");
		assert.equal(mentionQuery(["@board hi"], 0, 4), "boa");
	});
	it("reads an @ that starts a word anywhere: middle, end, after punctuation, later lines", () => {
		assert.equal(mentionQuery(["hi @bo"], 0, 6), "bo");
		assert.equal(mentionQuery(["ask @bo to fix it"], 0, 7), "bo");
		assert.equal(mentionQuery(["fix it, @"], 0, 9), "");
		assert.equal(mentionQuery(["(cc @he"], 0, 7), "he");
		assert.equal(mentionQuery(['"@he'], 0, 4), "he");
		assert.equal(mentionQuery(["x", "@bo"], 1, 3), "bo");
		assert.equal(mentionQuery(["x", "then @cl"], 1, 8), "cl");
	});
	it("ignores paths, emails, code and a finished token", () => {
		assert.equal(mentionQuery(["@src/x"], 0, 6), undefined);
		assert.equal(mentionQuery(['@"a b'], 0, 5), undefined);
		assert.equal(mentionQuery(["@board hi"], 0, 9), undefined);
		assert.equal(mentionQuery(["mail me@bo"], 0, 10), undefined);
		assert.equal(mentionQuery(["see x/@bo"], 0, 9), undefined);
		assert.equal(mentionQuery(["run `npm i @bo"], 0, 14), undefined);
		assert.equal(mentionQuery(["run `x` @bo"], 0, 11), "bo");
		assert.equal(mentionQuery(["```", "@bo"], 1, 3), undefined);
		assert.equal(mentionQuery(["```", "x", "```", "@bo"], 3, 3), "bo");
	});
});

describe("mentionRows", () => {
	it("lists every active captain for a bare @, by name", () => {
		const rows = mentionRows("", CAPTAINS);
		assert.deepEqual(
			rows.map((r) => r.label),
			["@brd", "@clef", "@helm"],
		);
		assert.ok(rows.every((r) => r.kind === "captain"));
	});
	it("describes a captain with name, headline or purpose, and needs-you count", () => {
		const [board, clef] = mentionRows("", CAPTAINS);
		assert.equal(board!.description, "Board · Shipping the v2 board");
		assert.equal(clef!.description, "Clef music app · Clef music app purpose (1 needs you)");
	});
	it("ranks exact and prefix matches first and adds no create row when the router resolves", () => {
		const rows = mentionRows("cl", CAPTAINS);
		assert.deepEqual(
			rows.map((r) => r.handle),
			["clef"],
		);
		assert.equal(mentionRows("music", CAPTAINS)[0]!.handle, "clef");
		assert.equal(mentionRows("brd", CAPTAINS).at(-1)!.kind, "captain");
	});
	it("offers to create a captain when the router would create one", () => {
		const rows = mentionRows("b", CAPTAINS); // one letter: listed, but "@b" itself names no captain
		assert.equal(rows[0]!.handle, "brd");
		const last = rows.at(-1)!;
		assert.equal(last.kind, "create");
		assert.equal(last.label, "Create captain “b”");
		assert.equal(parseAddress("@b hi", CAPTAINS).kind, "unknown");

		const fresh = mentionRows("garden", CAPTAINS);
		assert.deepEqual(
			fresh.map((r) => r.kind),
			["create"],
		);
	});
	it("warns instead when the name belongs to an archived captain", () => {
		const rows = mentionRows("oldie", CAPTAINS);
		assert.equal(rows.length, 1);
		assert.equal(rows[0]!.kind, "archived");
		assert.match(rows[0]!.description, /unarchive old/u);
	});
	it("every captain the router would reach is listed", () => {
		for (const q of ["board", "brd", "bo", "clef", "music", "helm"]) {
			const address = parseAddress(`@${q} x`, CAPTAINS);
			assert.equal(address.kind, "match", q);
			if (address.kind !== "match") continue;
			assert.ok(
				mentionRows(q, CAPTAINS).some((r) => r.kind === "captain" && r.captainId === address.captain.id),
				q,
			);
		}
	});
});

describe("createMentionProvider", () => {
	const file: AutocompleteItem = { value: "@board.md", label: "board.md" };
	const calls: string[] = [];
	const current: AutocompleteProvider = {
		async getSuggestions(lines, _l, col) {
			calls.push(lines[0]!.slice(0, col));
			const before = lines[0]!.slice(0, col);
			const at = /@\S*$/u.exec(before);
			return at ? { items: [file], prefix: at[0] } : null;
		},
		applyCompletion(lines, cursorLine, cursorCol) {
			return { lines: [...lines, "delegated"], cursorLine, cursorCol };
		},
	};
	const provider = createMentionProvider(current, async () => CAPTAINS);
	const signal = new AbortController().signal;

	it("lists captains first, then Pi's file matches", async () => {
		const s = await provider.getSuggestions(["@bo"], 0, 3, { signal });
		assert.equal(s!.prefix, "@bo");
		assert.deepEqual(
			s!.items.map((i) => i.label),
			["@brd", "board.md"],
		);
		// The best row carries the prefix as its value, so the editor preselects it.
		assert.equal(s!.items[0]!.value, "@bo");
	});
	it("preselects the best captain over the create row", async () => {
		const s = await provider.getSuggestions(["@b"], 0, 2, { signal });
		assert.deepEqual(
			s!.items.map((i) => i.label),
			["@brd", "Create captain “b”", "board.md"],
		);
		assert.equal(
			s!.items.findIndex((i) => i.value === s!.prefix),
			0,
		);
		const created = provider.applyCompletion(["@b"], 0, 2, s!.items[1]!, s!.prefix);
		assert.deepEqual(created.lines, ["@b "]);
	});
	it("inserts @handle and a space, and delegates file items", async () => {
		const s = await provider.getSuggestions(["@bo hello"], 0, 3, { signal });
		const applied = provider.applyCompletion(["@bo hello"], 0, 3, s!.items[0]!, s!.prefix);
		assert.deepEqual(applied, { lines: ["@brd hello"], cursorLine: 0, cursorCol: 5 });
		const fresh = provider.applyCompletion(["@bo"], 0, 3, s!.items[0]!, s!.prefix);
		assert.deepEqual(fresh, { lines: ["@brd "], cursorLine: 0, cursorCol: 5 });
		const delegated = provider.applyCompletion(["@bo"], 0, 3, s!.items[1]!, s!.prefix);
		assert.equal(delegated.lines.at(-1), "delegated");
	});
	it("lists captains for @ in the middle of a message too, and inserts there", async () => {
		const s = await provider.getSuggestions(["see @bo now"], 0, 7, { signal });
		assert.deepEqual(
			s!.items.map((i) => i.label),
			["@brd", "board.md"],
		);
		const applied = provider.applyCompletion(["see @bo now"], 0, 7, s!.items[0]!, s!.prefix);
		assert.deepEqual(applied, { lines: ["see @brd now"], cursorLine: 0, cursorCol: 9 });
	});
	it("leaves an @ glued to a word to Pi", async () => {
		const s = await provider.getSuggestions(["me@bo"], 0, 5, { signal });
		assert.deepEqual(
			s!.items.map((i) => i.value),
			["@board.md"],
		);
	});
	it("still completes files when helmd is unreachable", async () => {
		const offline = createMentionProvider(current, async () => undefined);
		const s = await offline.getSuggestions(["@bo"], 0, 3, { signal });
		assert.deepEqual(
			s!.items.map((i) => i.value),
			["@board.md"],
		);
	});
});

describe("cachedMentionSource", () => {
	it("reuses the list within the ttl and keeps the last good list on failure", async () => {
		let t = 0;
		let loads = 0;
		let fail = false;
		const source = cachedMentionSource(
			async () => {
				loads++;
				if (fail) throw new Error("down");
				return CAPTAINS;
			},
			{ ttlMs: 1000, now: () => t },
		);
		const signal = new AbortController().signal;
		assert.equal(await source(signal), CAPTAINS);
		assert.equal(await source(signal), CAPTAINS);
		assert.equal(loads, 1);
		t = 2000;
		fail = true;
		assert.equal(await source(signal), CAPTAINS);
		assert.equal(loads, 2);
	});
	it("does not wait longer than the timeout", async () => {
		const source = cachedMentionSource(() => new Promise(() => {}), { timeoutMs: 10 });
		assert.equal(await source(new AbortController().signal), undefined);
	});
});
