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
import { interpretEvent } from "../../src/extension/dispatch/events.ts";
import { DispatchState } from "../../src/extension/dispatch/state.ts";
import { HELM_MESSAGE, type HelmNeedsYouDetails } from "../../src/extension/shared/messages.ts";
import { type NeedsLookup, needsCardModel, setNeedsLookup } from "../../src/extension/ui/needs-card.ts";
import { needChoices, needContextLines, needEntries, needsText } from "../../src/extension/ui/needs-model.ts";
import { type NeedsActions, NeedsView } from "../../src/extension/ui/needs-view.ts";
import { renderHelmItem } from "../../src/extension/ui/renderers.ts";
import { applyEvent, fromStatus, initialSnapshot, type UiSnapshot } from "../../src/extension/ui/state.ts";
import type { AgentDigest, DigestItem, NeedsYouAnswer, NeedsYouRecord } from "../../src/protocol/model.ts";
import { indexRecords, needsYouCardState, needsYouItemState } from "../../src/protocol/needs-you.ts";
import { agent, digest, status } from "./fixtures.ts";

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

function agents(): AgentDigest[] {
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
	return [agent("board", "Board", board, 1, 0, "running", "b"), agent("docs", "Docs", docs)];
}

describe("needs-you model", () => {
	it("lists open items oldest first, then answered ones, with choices and context", () => {
		const entries = needEntries(agents());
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
				"agent:Show Board's thread",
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

	it("shows an elicitation's link and waits for the decision in the browser", () => {
		const entry = {
			agentId: "board",
			agentName: "Board",
			item: {
				id: "mcp",
				text: "Approve?",
				link: "https://example.com/a",
				elicitation: { threadId: "t", server: "linear", mode: "url" as const },
				options: [{ label: "Open approval", openLink: true }],
			},
		};
		assert.equal(needChoices(entry)[0]?.description, "opens https://example.com/a");
		assert.match(needsText([entry], NOW).join("\n"), /https:\/\/example\.com\/a[\s\S]*- Open approval \(opens https/);
		const answered = {
			...entry,
			item: { ...entry.item, answer: { option: "Open approval", answeredAt: "x", messageId: "m", by: "helm-app" } },
		};
		assert.match(needContextLines(answered, NOW).at(-1)!, /waiting for decision in browser$/);
	});
});

function setup(itemId?: string) {
	let snap: UiSnapshot = fromStatus(initialSnapshot(), status(agents()), undefined, NOW);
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
			return `Sent to ${entry.agentName}.`;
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
	const change = (next: AgentDigest[]) => {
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

	it("opens straight onto an item (Esc closes), and leaves an item its agent resolved", () => {
		const { view, screen, closed, change } = setup("n0");
		assert.ok(screen().some((l) => /Which migration strategy\?/.test(l) && !/▶ ⚑/.test(l)));
		const next = agents();
		next[0]!.digest.needsYou.splice(0, 1);
		change(next);
		assert.ok(screen().some((l) => /That item was resolved by its agent\./.test(l)));
		view.handleInput(ESC);
		assert.equal(closed(), undefined);
	});
});

describe("needs-you in the Dispatch thread", () => {
	it("shows an answer once, from whichever client gave it", () => {
		const s = new DispatchState();
		s.upsertAgent({ id: "board", name: "Board", needsYou: [] });
		const item = { id: "db", text: "Which migration?" };
		const event = (seq: number, answered: boolean) => ({
			type: "digest.changed" as const,
			seq,
			time: "2025-01-01T12:00:00Z",
			agentId: "board",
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
			agentId: "board",
			agentName: "Board",
			items: [
				{ id: "db", text: "Which migration?", options: [{ label: "Blue/green" }, { label: "In place" }] },
				{ id: "ok", text: "Approve?", answer: { text: "yes", answeredAt: "", messageId: "a" } },
			],
			added: ["db"],
			seq: 1,
		});
		assert.match(needs, /⚑ Board needs you\n {2}• Which migration\? {2}new\n {6}1\. Blue\/green {3}2\. In place/);
		assert.match(needs, /✓ Approve\?\n {6}You wrote "yes" · waiting for Board/);
		assert.match(needs, /\/needs or alt\+n to answer here/);
		const answer = text(HELM_MESSAGE.answer, {
			agentId: "board",
			agentName: "Board",
			itemId: "db",
			itemText: "Which migration?",
			option: "Blue/green",
			text: "tonight",
			answeredAt: "",
			messageId: "a1",
			by: "helm-app",
			seq: 2,
		});
		// The answer is in the card; this is only a one-line marker of when.
		assert.equal(answer, "↩ You answered Board in the Helm app: Blue/green — tonight  ⚑ above");
	});
});

describe("needs-you cards follow their items", () => {
	const plain = (lines: readonly string[]) => lines.map((l) => stripTerminalSequences(l).trimEnd()).join("\n");
	const answer = (option?: string, text?: string): NeedsYouAnswer => ({
		...(option ? { option } : {}),
		...(text ? { text } : {}),
		answeredAt: "2025-01-01T12:00:00Z",
		messageId: `m-${option ?? text}`,
	});
	const card: HelmNeedsYouDetails = {
		agentId: "helm",
		agentName: "Helm",
		items: [{ id: "merge", text: "Merge the branch?", options: [{ label: "Merge" }, { label: "Wait" }] }],
		added: ["merge"],
		seq: 1,
	};
	const record = (itemId: string, outcome: "resolved" | "dropped", a?: NeedsYouAnswer): NeedsYouRecord => ({
		agentId: "helm",
		itemId,
		text: "Merge the branch?",
		outcome,
		via: "needsYou",
		resolvedAt: "2025-01-01T12:05:00Z",
		...(a ? { answer: a } : {}),
	});
	const lookup = (needsYou: DigestItem[], records: NeedsYouRecord[] = [], done: DigestItem[] = []): NeedsLookup => {
		const c = agent("helm", "Helm", digest("h"));
		c.digest.needsYou = needsYou;
		c.digest.done = done;
		return { agents: [c], records: indexRecords(records) };
	};
	const render = (d: HelmNeedsYouDetails = card) =>
		plain(renderHelmItem(HELM_MESSAGE.needsYou, d, { expanded: false, pad: 0 }, theme, "").render(100));

	it("looks each item up: open, answered, resolved (with or without an answer), dropped, closed", () => {
		const open = card.items[0]!;
		assert.equal(needsYouItemState("helm", "merge", lookup([open]).agents[0]!.digest, new Map()).state, "open");
		const answered = lookup([{ ...open, answer: answer("Merge") }]);
		assert.deepEqual(
			needsYouItemState("helm", "merge", answered.agents[0]!.digest, answered.records).answer?.option,
			"Merge",
		);
		const cases: Array<[NeedsLookup, string, string | undefined]> = [
			[lookup([open]), "open", undefined],
			[lookup([{ ...open, answer: answer("Merge", "squash it") }]), "answered", "Merge"],
			[lookup([], [record("merge", "resolved", answer("Merge"))]), "resolved", "Merge"],
			[lookup([], [record("merge", "resolved")]), "resolved", undefined],
			[lookup([], [record("merge", "dropped")]), "dropped", undefined],
			// Before the record existed: the done list still knows; otherwise the end is unknown.
			[lookup([], [], [{ id: "merge", text: "Merge the branch?", answer: answer("Wait") }]), "resolved", "Wait"],
			[lookup([]), "closed", undefined],
		];
		for (const [l, state, option] of cases) {
			const model = needsCardModel(card, "Helm", l);
			assert.equal(model?.items[0]?.state, state);
			assert.equal(model?.items[0]?.answer?.main, option);
			assert.equal(model?.state, state);
		}
		// Without a live picture: the snapshot (answered when it carries an answer).
		assert.equal(needsCardModel(card, "Helm", undefined)?.state, "open");
		assert.equal(needsYouCardState(["resolved", "open"]), "open");
		assert.equal(needsYouCardState(["resolved", "answered"]), "answered");
		assert.equal(needsYouCardState(["dropped", "resolved"]), "resolved");
		assert.equal(needsYouCardState(["closed", "dropped"]), "dropped");
		assert.equal(needsYouCardState(["closed"]), "closed");
	});

	it("draws each state inside the card; badges and options go once an item is answered", () => {
		let current: NeedsLookup | undefined = lookup([card.items[0]!]);
		setNeedsLookup(() => current);
		try {
			const component = renderHelmItem(HELM_MESSAGE.needsYou, card, { expanded: false, pad: 0 }, theme, "");
			const draw = () => plain(component.render(100));
			assert.equal(
				draw(),
				[
					"⚑ Helm needs you",
					"  • Merge the branch?  new",
					"      1. Merge   2. Wait",
					'  /needs or alt+n to answer here, or reply "@helm …"',
				].join("\n"),
			);
			// The same component, a later frame: the item was answered.
			current = lookup([{ ...card.items[0]!, answer: answer("Merge", "squash it") }]);
			assert.equal(
				draw(),
				[
					"✓ Helm: answered, waiting for the agent",
					"  ✓ Merge the branch?",
					"      You chose Merge — squash it · waiting for Helm",
				].join("\n"),
			);
			current = lookup([], [record("merge", "resolved", answer("Merge"))]);
			assert.equal(
				draw(),
				["✓ Helm: resolved", "  ✓ Merge the branch?", "      ✓ Resolved · you chose Merge"].join("\n"),
			);
			current = lookup([], [record("merge", "resolved")]);
			assert.match(draw(), /\n {6}✓ Resolved$/);
			current = lookup([], [record("merge", "dropped")]);
			assert.equal(draw(), ["– Helm: no longer needed", "  – Merge the branch?", "      No longer needed"].join("\n"));
			current = lookup([]);
			assert.equal(draw(), ["· Helm: closed", "  · Merge the branch?", "      No longer open"].join("\n"));
			// A fresh render of an old card (a restart) shows the same.
			assert.equal(render(), draw());
			// An emptied list still shows nothing.
			assert.equal(render({ ...card, items: [], added: [] }), "");
		} finally {
			setNeedsLookup(undefined);
		}
	});

	it("keeps the records from needsYou.history and each digest.changed in the ui picture", () => {
		const base = fromStatus(
			initialSnapshot(),
			status([agent("helm", "Helm", digest("h", ["Merge?"]))]),
			undefined,
			NOW,
			6,
			[record("old", "dropped")],
		);
		assert.equal(base.needsHistory?.length, 1);
		const next = applyEvent(base, {
			type: "digest.changed",
			seq: base.baseSeq + 1,
			time: "2025-01-01T12:05:00Z",
			agentId: "helm",
			digest: digest("h"),
			needsYouChanged: true,
			resolved: [record("n0", "resolved")],
		}).snapshot;
		assert.deepEqual(
			next.needsHistory?.map((r) => r.itemId),
			["old", "n0"],
		);
		// A resync without the method (an older helmd) keeps what was known.
		assert.equal(fromStatus(next, status(next.agents), undefined, NOW).needsHistory?.length, 2);
	});
});
