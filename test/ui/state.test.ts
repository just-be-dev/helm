import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { applyEvent, fromStatus, initialSnapshot, totals, type UiSnapshot } from "../../src/extension/ui/state.ts";
import type { HelmEvent } from "../../src/protocol/events.ts";
import { designCaptains, digest, status, thread } from "./fixtures.ts";

const NOW = Date.parse("2025-01-01T12:00:00Z");
const TIME = "2025-01-01T12:01:00.000Z";

function base(): UiSnapshot {
	const threads = [
		thread("board-captain", "board", "captain", "idle"),
		thread("board-1", "board", "e2e flake", "running"),
		thread("board-2", "board", "restyle", "running"),
		thread("warp-captain", "warp", "captain", "running"),
	];
	return fromStatus(initialSnapshot(), status(designCaptains(), 10), threads, NOW, 4);
}

function ev<T extends HelmEvent["type"]>(type: T, seq: number, fields: Record<string, unknown>): HelmEvent {
	// SAFETY: test events carry the fields their type needs; the reducer reads them defensively anyway.
	return { type, seq, time: TIME, ...fields } as unknown as HelmEvent;
}

describe("ui state reducer", () => {
	it("takes the picture from status, drops archived captains, and reads widgetLines", () => {
		const s = base();
		assert.equal(s.connection, "live");
		assert.equal(s.baseSeq, 10);
		assert.equal(s.widgetLines, 4);
		assert.equal(s.captains.length, 3);
		assert.deepEqual(totals(s), {
			captains: 3,
			running: 5,
			needsYou: 1,
			answered: 0,
			captainsNeedingYou: 1,
			waiting: 0,
			queued: 0,
		});
	});

	it("ignores events already in the picture", () => {
		const s = base();
		const r = applyEvent(
			s,
			ev("digest.changed", 10, { captainId: "board", digest: digest("old"), needsYouChanged: false }),
		);
		assert.equal(r.snapshot, s);
		assert.equal(r.changed, false);
	});

	it("moves running and waiting counts by the thread.state delta", () => {
		let s = base();
		s = applyEvent(
			s,
			ev("thread.state", 11, {
				captainId: "board",
				threadId: "board-1",
				state: "needs_input",
				prev: "running",
				needs: "which env?",
			}),
		).snapshot;
		const board = s.captains.find((c) => c.captainId === "board")!;
		assert.equal(board.running, 1);
		assert.equal(board.needsInput, 1);
		assert.equal(s.threads?.find((t) => t.id === "board-1")?.needs, "which env?");
		s = applyEvent(
			s,
			ev("thread.state", 12, { captainId: "board", threadId: "board-1", state: "running", prev: "needs_input" }),
		).snapshot;
		const after = s.captains.find((c) => c.captainId === "board")!;
		assert.equal(after.running, 2);
		assert.equal(after.needsInput, 0);
		assert.equal(s.threads?.find((t) => t.id === "board-1")?.needs, undefined);
		assert.equal(s.lastSeq, 12);
	});

	it("tracks the captain's own thread state", () => {
		const s = applyEvent(
			base(),
			ev("thread.state", 11, {
				captainId: "board",
				threadId: "board-captain",
				state: "error",
				prev: "idle",
				error: "boom",
			}),
		).snapshot;
		assert.equal(s.captains.find((c) => c.captainId === "board")?.captainThreadState, "error");
	});

	it("tracks a captain waiting for the network, and clears it when the captain runs again", () => {
		const waiting = applyEvent(
			base(),
			ev("thread.state", 11, {
				captainId: "board",
				threadId: "board-captain",
				state: "interrupted",
				prev: "running",
				networkWait: "waiting",
			}),
		).snapshot;
		assert.equal(waiting.captains.find((c) => c.captainId === "board")?.captainWaitingForNetwork, true);
		const resumed = applyEvent(
			waiting,
			ev("thread.state", 12, {
				captainId: "board",
				threadId: "board-captain",
				state: "running",
				prev: "interrupted",
				networkWait: "resumed",
			}),
		).snapshot;
		assert.equal(resumed.captains.find((c) => c.captainId === "board")?.captainWaitingForNetwork, undefined);
	});

	it("never lets a count go negative", () => {
		const s = applyEvent(
			base(),
			ev("thread.state", 11, { captainId: "gatekeeper", threadId: "gatekeeper-3", state: "idle", prev: "running" }),
		).snapshot;
		assert.equal(s.captains.find((c) => c.captainId === "gatekeeper")?.running, 0);
	});

	it("replaces a digest and asks for nothing more", () => {
		const r = applyEvent(
			base(),
			ev("digest.changed", 11, {
				captainId: "warp",
				digest: digest("New headline", ["decide X"]),
				needsYouChanged: true,
			}),
		);
		assert.equal(r.resync, false);
		assert.equal(r.changed, true);
		assert.equal(totals(r.snapshot).needsYou, 2);
	});

	it("asks for a resync on an event for a captain it has not seen, without failing", () => {
		const r = applyEvent(
			base(),
			ev("digest.changed", 11, { captainId: "newcomer", digest: digest("hi"), needsYouChanged: false }),
		);
		assert.equal(r.resync, true);
		assert.equal(r.snapshot.captains.length, 3);
		const t = applyEvent(
			base(),
			ev("thread.state", 11, { captainId: "newcomer", threadId: "newcomer-1", state: "running", prev: "idle" }),
		);
		assert.equal(t.resync, true);
	});

	it("resyncs on captain lifecycle changes and daemon restarts, applies renames directly", () => {
		const renamed = { id: "warp", name: "Warp", alias: "w" };
		const r = applyEvent(base(), ev("captain.changed", 11, { captainId: "warp", change: "updated", captain: renamed }));
		assert.equal(r.resync, false);
		const warp = r.snapshot.captains.find((c) => c.captainId === "warp")!;
		assert.equal(warp.name, "Warp");
		assert.equal(warp.alias, "w");
		const archived = applyEvent(
			base(),
			ev("captain.changed", 11, { captainId: "warp", change: "archived", captain: renamed }),
		);
		assert.equal(archived.resync, true);
		assert.equal(
			archived.snapshot.captains.some((c) => c.captainId === "warp"),
			false,
		);
		assert.equal(
			applyEvent(base(), ev("captain.changed", 11, { captainId: "new", change: "created", captain: {} })).resync,
			true,
		);
		assert.equal(applyEvent(base(), ev("daemon.started", 11, { pid: 2, version: "x", interrupted: [] })).resync, true);
	});

	it("keeps the thread list current: created, reply, archived", () => {
		let s = base();
		s = applyEvent(
			s,
			ev("thread.created", 11, {
				captainId: "board",
				threadId: "board-3",
				thread: thread("board-3", "board", "docs", "idle"),
			}),
		).snapshot;
		assert.ok(s.threads?.some((t) => t.id === "board-3"));
		s = applyEvent(
			s,
			ev("thread.reply", 12, {
				captainId: "board",
				threadId: "board-3",
				role: "crew",
				text: "done",
				aborted: false,
				usage: {},
			}),
		).snapshot;
		assert.equal(s.threads?.find((t) => t.id === "board-3")?.lastReply, "done");
		const r = applyEvent(s, ev("thread.archived", 13, { captainId: "board", threadId: "board-3", thread: {} }));
		assert.equal(
			r.snapshot.threads?.some((t) => t.id === "board-3"),
			false,
		);
		assert.equal(r.resync, true);
	});

	it("survives unknown event types and malformed events", () => {
		const r = applyEvent(base(), ev("future.thing" as HelmEvent["type"], 11, {}));
		assert.equal(r.resync, true);
		// SAFETY: deliberately malformed input.
		const m = applyEvent(base(), {} as unknown as HelmEvent);
		assert.equal(m.resync, true);
	});
});
