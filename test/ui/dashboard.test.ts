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
import { type DashboardActions, HelmDashboard } from "../../src/extension/ui/dashboard.ts";
import { fromStatus, initialSnapshot, type UiSnapshot, withConnection } from "../../src/extension/ui/state.ts";
import type { ThreadReadResult } from "../../src/protocol/methods.ts";
import { designCaptains, status, thread } from "./fixtures.ts";

const NOW = Date.parse("2025-01-01T12:05:00Z");
const DOWN = "\x1b[B";
const ESC = "\x1b";
const ENTER = "\r";

function setup(snapshot?: UiSnapshot) {
	const threads = [
		thread("board-captain", "board", "captain", "idle"),
		thread("board-1", "board", "e2e flake", "running", { lastReply: "Found the race." }),
		thread("board-9", "board", "docs", "idle"),
		thread("warp-captain", "warp", "captain", "running"),
	];
	let snap = snapshot ?? fromStatus(initialSnapshot(), status(designCaptains()), threads, NOW);
	const listeners = new Set<() => void>();
	const calls: string[] = [];
	let closedWith: string | undefined | null = null;
	let renders = 0;
	const actions: DashboardActions = {
		snapshot: () => snap,
		onChange: (l) => {
			listeners.add(l);
			return () => listeners.delete(l);
		},
		refreshThreads: async () => snap.threads,
		readThread: async (threadId): Promise<ThreadReadResult> => {
			calls.push(`read:${threadId}`);
			const t = snap.threads?.find((x) => x.id === threadId);
			if (!t) throw new Error(`thread ${threadId} not found`);
			return {
				thread: t,
				transcript: { items: [{ entryId: "1", timestamp: "", role: "assistant", text: `tail of ${threadId}` }] },
			};
		},
		send: async (row, text) => {
			calls.push(`send:${row.threadId}:${text}`);
			return `sent to ${row.threadId} (queued)`;
		},
		stop: async (id) => {
			calls.push(`stop:${id}`);
			return `${id} is stopped`;
		},
		archive: async (id) => {
			calls.push(`archive:${id}`);
			snap = { ...snap, threads: snap.threads?.filter((t) => t.id !== id) };
			for (const l of listeners) l();
			return `archived ${id}`;
		},
		printThread: (id) => calls.push(`print:${id}`),
	};
	// SAFETY: the dashboard only uses terminal.rows and requestRender on the TUI.
	const tui = { terminal: { rows: 40, columns: 100 }, requestRender: () => renders++ } as unknown as TUI;
	// SAFETY: the dashboard only calls fg, bg and bold on the theme.
	const theme = {
		fg: (_c: string, t: string) => t,
		bg: (_c: string, t: string) => t,
		bold: (t: string) => t,
	} as unknown as Theme;
	const dash = new HelmDashboard(
		tui,
		theme,
		new KeybindingsManager(TUI_KEYBINDINGS),
		actions,
		(r) => {
			closedWith = r;
		},
		{ pollMs: 60_000, now: () => NOW },
	);
	const screen = (width = 100) => dash.render(width).map((l) => stripTerminalSequences(l));
	const settle = () => new Promise((r) => setTimeout(r, 10));
	return {
		dash,
		calls,
		screen,
		settle,
		closed: () => closedWith,
		renders: () => renders,
		setSnap: (s: UiSnapshot) => (snap = s),
	};
}

describe("dashboard component", () => {
	it("lists captains and crew, shows the selected thread's tail, and fits the width", async () => {
		const { dash, screen, settle } = setup();
		await settle();
		const out = screen();
		assert.match(out[0]!, /Helm {2}1 needs you · 5 running · 3 captains.* live/);
		assert.ok(out.some((l) => /▶ ⚑ Board @board +needs you: merge #41\?/.test(l)));
		assert.ok(out.some((l) => /● board-1 +e2e flake +running +Found the race\./.test(l)));
		assert.ok(out.some((l) => /tail of board-captain/.test(l)));
		for (const width of [100, 60, 40, 24]) {
			for (const l of dash.render(width)) assert.ok(visibleWidth(l) <= width, `${visibleWidth(l)} > ${width}`);
		}
		dash.dispose();
	});

	it("messages, stops and archives the selected thread with confirmation", async () => {
		const { dash, calls, screen, settle } = setup();
		await settle();
		dash.handleInput(DOWN); // board-1
		await settle();
		assert.ok(screen().some((l) => /tail of board-1/.test(l)));

		dash.handleInput("m");
		for (const ch of "check firefox") dash.handleInput(ch);
		assert.ok(screen().some((l) => /message board-1 › check firefox/.test(l)));
		dash.handleInput(ENTER);
		await settle();
		assert.ok(calls.includes("send:board-1:check firefox"));
		assert.ok(screen().some((l) => /sent to board-1 \(queued\)/.test(l)));

		dash.handleInput("s");
		assert.ok(screen().some((l) => /Stop the current turn of board-1\? y \/ n/.test(l)));
		dash.handleInput("n");
		assert.ok(!calls.includes("stop:board-1"));
		dash.handleInput("s");
		dash.handleInput("y");
		await settle();
		assert.ok(calls.includes("stop:board-1"));

		dash.handleInput(DOWN); // board-9
		dash.handleInput("a");
		dash.handleInput("y");
		await settle();
		assert.ok(calls.includes("archive:board-9"));
		// The archived row is gone and the selection stays in place (on the next row).
		assert.ok(!screen().some((l) => /○ board-9/.test(l)));
		assert.ok(
			screen().some((l) => /▶ ● Warp agent/.test(l)),
			screen().join("\n"),
		);
		dash.dispose();
	});

	it("refuses to archive a captain from here, prints a thread with t, closes with escape", async () => {
		const first = setup();
		await first.settle();
		first.dash.handleInput("a");
		assert.ok(first.screen().some((l) => /archive a captain with \/captain archive/.test(l)));
		first.dash.handleInput("t");
		assert.ok(first.calls.includes("print:board-captain"));
		assert.equal(first.closed(), "board-captain");

		const second = setup();
		second.dash.handleInput(ESC);
		assert.equal(second.closed(), undefined);
	});

	it("shows a stale picture when helmd is gone, and an empty state", async () => {
		const base = fromStatus(initialSnapshot(), status(designCaptains()), [], NOW - 120_000);
		const stale = setup(withConnection(base, "reconnecting"));
		assert.match(stale.screen()[0]!, /reconnecting · as of 2m ago/);
		assert.doesNotMatch(stale.screen()[0]!, / live /);
		const empty = setup(initialSnapshot());
		assert.ok(empty.screen().some((l) => /Not connected to helmd yet\./.test(l)));
		stale.dash.dispose();
		empty.dash.dispose();
	});
});
