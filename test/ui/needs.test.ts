import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	KeybindingsManager,
	stripTerminalSequences,
	type TUI,
	TUI_KEYBINDINGS,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { interpretEvent } from "../../src/extension/bridge/events.ts";
import { BridgeState } from "../../src/extension/bridge/state.ts";
import { HELM_MESSAGE } from "../../src/extension/shared/messages.ts";
import { needChoices, needContextLines, needEntries, needsText } from "../../src/extension/ui/needs-model.ts";
import { type NeedsActions, NeedsView } from "../../src/extension/ui/needs-view.ts";
import { renderHelmItem } from "../../src/extension/ui/renderers.ts";
import { fromStatus, initialSnapshot, type UiSnapshot } from "../../src/extension/ui/state.ts";
import type { CaptainDigest } from "../../src/protocol/model.ts";
import { captain, digest, status } from "./fixtures.ts";

const NOW = Date.parse("2025-01-01T12:00:00Z");
const DOWN = "\x1b[B";
const ESC = "\x1b";
const ENTER = "\r";
// SAFETY: renderers and the view only call fg, bg and bold on the theme.
const theme = {
	fg: (_c: string, t: string) => t,
	bg: (_c: string, t: string) => t,
	bold: (t: string) => t,
} as unknown as Theme;

function captains(): CaptainDigest[] {
	const board = digest("Board work", ["Which migration strategy?", "Approve the retry policy?"]);
	board.needsYou[0]!.askedAt = "2025-01-01T11:50:00Z";
	board.needsYou[0]!.threadId = "board-3";
	board.needsYou[0]!.options = [
		{ label: "Blue/green", description: "no downtime, 2x cost for an hour" },
		{ label: "In place" },
	];
	board.needsYou[1]!.askedAt = "2025-01-01T11:40:00Z";
	board.needsYou[1]!.answer = { text: "yes", answeredAt: "2025-01-01T11:58:00Z", messageId: "a0" };
	const docs = digest("Docs", ["Publish the 0.4 notes?"]);
	docs.needsYou[0]!.askedAt = "2025-01-01T11:55:00Z";
	return [captain("board", "Board", board, 1, 0, "running", "b"), captain("docs", "Docs", docs)];
}

describe("needs-you model", () => {
	it("lists open items oldest first, then answered ones, with choices and context", () => {
		const entries = needEntries(captains());
		assert.deepEqual(
			entries.map((e) => e.item.text),
			["Which migration strategy?", "Publish the 0.4 notes?", "Approve the retry policy?"],
		);
		const [first] = entries;
		assert.deepEqual(
			needChoices(first!).map((c) => `${c.kind}:${c.label}`),
			[
				"option:Blue/green",
				"option:In place",
				"write:Write something else…",
				"thread:Show thread board-3",
				"captain:Show Board's thread",
			],
		);
		assert.deepEqual(needContextLines(first!, NOW), [
			"⚑ Board (@b) needs you · asked 10m ago · n0",
			"Which migration strategy?",
			"thread board-3",
		]);
		assert.match(needContextLines(entries[2]!, NOW).at(-1)!, /^✓ You answered 2m ago: yes · waiting for Board/);
		// Options only: no write choice.
		first!.item.allowText = false;
		assert.ok(!needChoices(first!).some((c) => c.kind === "write"));
		assert.match(needsText(entries, NOW).join("\n"), /- Blue\/green: no downtime[\s\S]*\/needs <id> <answer>/);
		assert.deepEqual(needsText([], NOW), ["Nothing needs you."]);
	});
});

function setup(itemId?: string) {
	let snap: UiSnapshot = fromStatus(initialSnapshot(), status(captains()), undefined, NOW);
	const listeners = new Set<() => void>();
	const calls: string[] = [];
	let closedWith: string | undefined | null = null;
	const actions: NeedsActions = {
		snapshot: () => snap,
		onChange: (l) => {
			listeners.add(l);
			return () => listeners.delete(l);
		},
		answer: async (entry, answer) => {
			calls.push(`answer:${entry.item.id}:${JSON.stringify(answer)}`);
			return `Sent to ${entry.captainName}.`;
		},
		showThread: (id) => calls.push(`show:${id}`),
	};
	// SAFETY: the view only uses requestRender on the TUI.
	const tui = { terminal: { rows: 40, columns: 100 }, requestRender: () => undefined } as unknown as TUI;
	const view = new NeedsView(
		tui,
		theme,
		new KeybindingsManager(TUI_KEYBINDINGS),
		actions,
		(r) => {
			closedWith = r;
		},
		itemId ? { itemId, now: () => NOW } : { now: () => NOW },
	);
	const screen = (width = 100) => view.render(width).map((l) => stripTerminalSequences(l));
	const type = (keys: string) => {
		for (const k of keys) view.handleInput(k);
	};
	const settle = () => new Promise((r) => setTimeout(r, 5));
	const change = (next: CaptainDigest[]) => {
		snap = fromStatus(snap, status(next), undefined, NOW);
		for (const l of listeners) l();
	};
	return { view, calls, screen, type, settle, change, closed: () => closedWith };
}

describe("/needs overlay", () => {
	it("lists items, opens one in context, picks an option, and goes back with Esc", async () => {
		const { view, calls, screen, settle, closed } = setup();
		let out = screen();
		assert.match(out[0]!, /⚑ Needs you {2}2 need you · 1 answered/);
		assert.ok(out.some((l) => /▶ ⚑ Board +Which migration strategy\? +10m ago/.test(l)));
		assert.ok(out.some((l) => /✓ Board +Approve the retry policy\? +answered: yes/.test(l)));
		for (const width of [100, 60, 40]) for (const l of view.render(width)) assert.ok(visibleWidth(l) <= width);

		view.handleInput(ENTER);
		out = screen();
		assert.ok(out.some((l) => /⚑ Board \(@b\) needs you · asked 10m ago · n0/.test(l)));
		assert.ok(out.some((l) => /▶ 1\. Blue\/green {2}no downtime/.test(l)));
		assert.ok(out.some((l) => /✎ Write something else…/.test(l)));
		assert.ok(out.some((l) => /→ Show thread board-3/.test(l)));
		assert.ok(out.some((l) => /esc back/.test(l)));

		view.handleInput("2"); // quick pick: In place
		await settle();
		assert.deepEqual(calls, ['answer:n0:{"option":"In place"}']);
		assert.ok(screen().some((l) => /Sent to Board\./.test(l)));
		// Back on the list, the next open item selected.
		assert.ok(screen().some((l) => /▶ ⚑ Docs +Publish the 0\.4 notes\?/.test(l)));
		view.handleInput(ESC);
		assert.equal(closed(), undefined, "esc on the list closes");
	});

	it("writes a free answer, adds a note to an option with Tab, and shows a linked thread", async () => {
		const { view, calls, type, settle, closed, screen } = setup();
		view.handleInput(DOWN); // Docs: no options
		view.handleInput(ENTER);
		view.handleInput(ENTER); // Write an answer…
		assert.ok(screen().some((l) => /answer Docs ›/.test(l)));
		type("yes, today");
		view.handleInput(ENTER);
		await settle();
		assert.equal(calls.at(-1), 'answer:n0:{"text":"yes, today"}');

		view.handleInput("k");
		view.handleInput("k");
		view.handleInput(ENTER); // Board's migration item
		view.handleInput("\t");
		assert.ok(screen().some((l) => /Blue\/green \+ note ›/.test(l)));
		type("tonight");
		view.handleInput(ENTER);
		await settle();
		assert.equal(calls.at(-1), 'answer:n0:{"option":"Blue/green","text":"tonight"}');

		view.handleInput("k");
		view.handleInput("k");
		view.handleInput(ENTER);
		for (let i = 0; i < 3; i++) view.handleInput(DOWN);
		view.handleInput(ENTER); // Show thread board-3
		assert.equal(calls.at(-1), "show:board-3");
		assert.equal(closed(), "board-3");
	});

	it("opens straight onto an item (Esc closes), and leaves an item its captain resolved", () => {
		const { view, screen, closed, change } = setup("n0");
		assert.ok(screen().some((l) => /Which migration strategy\?/.test(l) && !/▶ ⚑/.test(l)));
		const next = captains();
		next[0]!.digest.needsYou.splice(0, 1);
		change(next);
		assert.ok(screen().some((l) => /That item was resolved by its captain\./.test(l)));
		view.handleInput(ESC);
		assert.equal(closed(), undefined);
	});
});

describe("needs-you in the bridge thread", () => {
	it("shows an answer once, from whichever client gave it", () => {
		const s = new BridgeState();
		s.upsertCaptain({ id: "board", name: "Board", needsYou: [] });
		const item = { id: "db", text: "Which migration?" };
		const event = (seq: number, answered: boolean) => ({
			type: "digest.changed" as const,
			seq,
			time: "2025-01-01T12:00:00Z",
			captainId: "board",
			needsYouChanged: false,
			digest: {
				headline: "",
				needsYou: [
					answered
						? {
								...item,
								answer: { option: "Blue/green", answeredAt: "2025-01-01T12:00:00Z", messageId: "a1", by: "helm-app" },
							}
						: item,
				],
				inProgress: [],
				done: [],
				updatedAt: "",
			},
		});
		assert.deepEqual(interpretEvent(event(1, false), s), []);
		const shown = interpretEvent(event(2, true), s);
		assert.equal(shown.length, 1);
		assert.equal(shown[0]?.type, "answer");
		assert.equal(shown[0]?.type === "answer" && shown[0].details.option, "Blue/green");
		assert.deepEqual(interpretEvent(event(3, true), s), [], "not again");
	});

	it("renders options, answered items, the way to answer, and the answer line", () => {
		const text = (type: string, details: unknown) =>
			renderHelmItem(type, details, { expanded: false, pad: 0 }, theme, "")
				.render(100)
				.map((l) => stripTerminalSequences(l).trimEnd())
				.join("\n");
		const needs = text(HELM_MESSAGE.needsYou, {
			captainId: "board",
			captainName: "Board",
			items: [
				{ id: "db", text: "Which migration?", options: [{ label: "Blue/green" }, { label: "In place" }] },
				{ id: "ok", text: "Approve?", answer: { text: "yes", answeredAt: "", messageId: "a" } },
			],
			added: ["db"],
			seq: 1,
		});
		assert.match(needs, /⚑ Board needs you\n {2}• Which migration\? {2}new\n {6}1\. Blue\/green {3}2\. In place/);
		assert.match(needs, /✓ Approve\?\n {6}answered: yes/);
		assert.match(needs, /\/needs or alt\+n to answer here/);
		const answer = text(HELM_MESSAGE.answer, {
			captainId: "board",
			captainName: "Board",
			itemId: "db",
			itemText: "Which migration?",
			option: "Blue/green",
			text: "tonight",
			answeredAt: "",
			messageId: "a1",
			by: "helm-app",
			seq: 2,
		});
		assert.match(answer, /^↩ You answered in the Helm app Board {2}⚑ "Which migration\?"\n {2}Blue\/green — tonight$/);
	});
});
