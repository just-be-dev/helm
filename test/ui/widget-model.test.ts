import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { fromStatus, initialSnapshot, type UiSnapshot, withConnection } from "../../src/extension/ui/state.ts";
import { buildWidgetModel, footerStatus, formatWidget } from "../../src/extension/ui/widget-model.ts";
import { captain, designCaptains, digest, manyCaptains, status } from "./fixtures.ts";

const NOW = Date.parse("2025-01-01T12:00:00Z");

function snap(captains = designCaptains(), extra: Partial<UiSnapshot> = {}): UiSnapshot {
	return { ...fromStatus(initialSnapshot(), status(captains), undefined, NOW), ...extra };
}

function lines(s: UiSnapshot, width = 100, maxLines?: number): string[] {
	const opts = maxLines === undefined ? { nowMs: NOW } : { nowMs: NOW, maxLines };
	return formatWidget(buildWidgetModel(s, opts), width);
}

describe("digest widget", () => {
	it("matches the DESIGN.md example: header with counts, needs-you first, then running, then idle", () => {
		const out = lines(snap());
		assert.equal(out.length, 4);
		assert.match(out[0]!, /^helm {2}1 needs you · 5 running · 3 captains · \/needs or alt\+n to answer$/);
		assert.match(out[1]!, /^⚑ Board {7}merge #41\? +2 running$/);
		assert.match(out[2]!, /^● Warp agent {2}Codemode behind a flag; tests green +3 running$/);
		assert.match(out[3]!, /^○ Gatekeeper {2}Design doc done +idle$/);
	});

	it("marks answered items until the captain resolves them, and counts only unanswered ones as needing you", () => {
		const d = digest("Board work", ["merge #41?", "approve the e2e retry policy"]);
		d.needsYou[0]!.answer = { option: "Merge", answeredAt: "2025-01-01T11:59:00Z", messageId: "a1" };
		const out = lines(snap([captain("board", "Board", d, 2)]));
		assert.match(out[0]!, /^helm {2}1 needs you · 2 running · 1 answered · 1 captain · \/needs or alt\+n to answer$/);
		// The open item comes first; the answered one follows with a ✓.
		assert.match(out[1]!, /^⚑ Board +approve the e2e retry policy +\+1 more · 2 running$/);
		assert.match(out[2]!, /^✓ +merge #41\? +answered$/);
		d.needsYou[1]!.answer = { text: "yes", answeredAt: "2025-01-01T11:59:30Z", messageId: "a2" };
		const all = lines(snap([captain("board", "Board", d, 2)]));
		assert.match(all[0]!, /^helm {2}2 running · 2 answered · 1 captain$/, "nothing waits on the user");
		assert.match(all[1]!, /^✓ Board +merge #41\? +answered · \+1 more · 2 running$/);
		assert.equal(footerStatus(snap([captain("board", "Board", d, 2)])), "helm ● 2 running");
	});

	it("stays one header and one hint line with zero captains", () => {
		const out = lines(snap([]));
		assert.deepEqual(out, ["helm  no captains yet", "  Say what you are working on, or /captain new"]);
	});

	it("shows a single captain on one line", () => {
		const out = lines(snap([captain("warp", "Warp agent", digest("Codemode behind a flag"), 1)]));
		assert.equal(out.length, 2);
		assert.match(out[1]!, /^● Warp agent {2}Codemode behind a flag +1 running$/);
	});

	it("fits fifteen captains in widgetLines, needs-you first, with a summary of what is left out", () => {
		const out = lines(snap(manyCaptains()), 100, 6);
		assert.equal(out.length, 6);
		assert.match(out[0]!, /4 need you · 11 running · 1 waiting · 15 captains/);
		// Every captain with a needs-you item gets a line, before anything else.
		assert.match(out[1]!, /^⚑ Board .*merge #41\?.*\+1 more/);
		assert.match(out[2]!, /^⚑ Data pipeline .*grant S3 write access/);
		assert.match(out[3]!, /^⚑ Search relevance .*pick ranking model A or B/);
		// A failing captain outranks the running ones.
		assert.match(out[4]!, /^✗ Perf budget .*captain error/);
		assert.match(out[5]!, /^… \+5 busy · \+6 idle {2}\/helm for all$/);
	});

	it("shows extra needs-you items under their captain when there is room", () => {
		const out = lines(snap(manyCaptains()), 100, 20);
		const board = out.findIndex((l) => l.startsWith("⚑ Board"));
		assert.match(out[board + 1]!, /^⚑ +approve the e2e retry policy$/);
		assert.equal(out.length, 17); // header + 15 captains + 1 extra item
	});

	it("folds idle captains into one line when only they do not fit", () => {
		const caps = [
			captain("a", "Alpha", digest("busy"), 1),
			captain("b", "Bravo", digest("quiet")),
			captain("c", "Charlie", digest("quiet")),
			captain("d", "Delta", digest("quiet")),
		];
		const out = lines(snap(caps), 100, 3);
		assert.equal(out.length, 3);
		assert.match(out[1]!, /^● Alpha/);
		assert.match(out[2]!, /^○ 3 idle +Bravo, Charlie, Delta$/);
	});

	it("never exceeds the width, down to very narrow terminals", () => {
		for (const caps of [[], designCaptains(), manyCaptains()]) {
			for (const width of [120, 80, 60, 40, 30, 20, 12, 5]) {
				for (const l of lines(snap(caps), width)) {
					assert.ok(visibleWidth(l) <= width, `${visibleWidth(l)} > ${width}: ${JSON.stringify(l)}`);
				}
			}
		}
	});

	it("keeps what matters at narrow widths: needs-you count in the header, the needs item text", () => {
		const out = lines(snap(), 40);
		assert.match(out[0]!, /^helm {2}1 needs you · 5 running$/);
		assert.match(out[1]!, /^⚑ Board +merge #41\? +2 run$/);
		const tiny = lines(snap(), 24);
		assert.match(tiny[0]!, /^helm {2}1 needs you$/);
		assert.match(tiny[1]!, /merge #41\?/);
	});

	it("marks a stale picture and keeps it readable", () => {
		const stale = withConnection(snap(), "reconnecting");
		const later = NOW + 3 * 60_000;
		const out = formatWidget(buildWidgetModel(stale, { nowMs: later }), 100);
		assert.match(out[0]!, /^helm {2}reconnecting · as of 3m ago · 1 needs you · 5 running/);
		assert.equal(out.length, 4, "rows are still shown");
		// Narrow: staleness is kept over the counts.
		const narrow = formatWidget(buildWidgetModel(stale, { nowMs: later }), 36);
		assert.match(narrow[0]!, /reconnecting · as of 3m ago/);
	});

	it("says helmd was stopped on purpose instead of reconnecting", () => {
		const stopped = { ...withConnection(snap(), "reconnecting"), stoppedOnPurpose: true };
		const out = formatWidget(buildWidgetModel(stopped, { nowMs: NOW }), 100);
		assert.match(out[0]!, /^helm {2}helmd stopped · as of just now · helm daemon start/);
		assert.match(footerStatus(stopped), /^helm stopped/);
		const never = { ...withConnection(initialSnapshot(), "offline"), stoppedOnPurpose: true };
		assert.match(formatWidget(buildWidgetModel(never, { nowMs: NOW }), 100)[0]!, /helmd stopped/);
	});

	it("says offline or connecting when there was never a picture", () => {
		const fresh = initialSnapshot();
		assert.deepEqual(lines(fresh), ["helm  connecting…"]);
		const offline = withConnection(fresh, "offline", "ENOENT");
		assert.deepEqual(lines(offline), ["helm  offline · helmd not reachable, retrying"]);
	});

	it("sanitizes model text: newlines, control characters, ANSI", () => {
		const caps = [captain("x", "X\nray", digest("line one\nline two \x1b[31mred\x1b[0m"), 1)];
		const out = lines(snap(caps));
		assert.equal(out.length, 2);
		assert.ok(!out[1]!.includes("\x1b"));
		assert.match(out[1]!, /^● X ray {2}line one line two/);
	});

	it("shows interrupted captains as trouble and empty headlines as such", () => {
		const caps = [captain("i", "Intake", digest(""), 0, 0, "interrupted"), captain("q", "Quiet", digest(""))];
		const out = lines(snap(caps));
		assert.match(out[1]!, /^✗ Intake {2}no headline yet +captain interrupted$/);
		assert.match(out[2]!, /^○ Quiet {3}no headline yet +idle$/);
	});

	it("says a captain waits for the network, calmly, instead of interrupted", () => {
		const c = captain("i", "Intake", digest(""), 0, 0, "interrupted");
		c.captainWaitingForNetwork = true;
		const out = lines(snap([c]));
		assert.match(out[1]!, /^‖ Intake {2}no headline yet +waiting for network$/);
		assert.doesNotMatch(out.join("\n"), /captain interrupted/);
	});

	it("respects widgetLines from config, including 1 (header only)", () => {
		assert.equal(lines(snap(manyCaptains()), 100, 1).length, 1);
		const s = { ...snap(manyCaptains()), widgetLines: 3 };
		assert.equal(formatWidget(buildWidgetModel(s, { nowMs: NOW }), 100).length, 3);
	});
});

describe("footer status", () => {
	it("is short and says what needs the user first", () => {
		assert.equal(footerStatus(snap()), "helm ⚑ 1 needs you · ● 5 running");
		assert.equal(footerStatus(snap([])), "helm no captains");
		assert.equal(footerStatus(snap([captain("q", "Quiet", digest("x"))])), "helm all idle");
		assert.equal(footerStatus(initialSnapshot()), "helm connecting…");
		assert.equal(footerStatus(withConnection(initialSnapshot(), "offline")), "helm offline");
		assert.equal(
			footerStatus(withConnection(snap(), "reconnecting")),
			"helm reconnecting · ⚑ 1 needs you · ● 5 running",
		);
	});
});
