import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import {
	formatClock,
	formatHhmm,
	formatLocalDateTime,
	formatLocalTime,
	formatTimeForAgent,
} from "../../src/protocol/time.ts";

describe("times of day", () => {
	const zone = process.env.TZ;
	after(() => {
		if (zone === undefined) delete process.env.TZ;
		else process.env.TZ = zone;
	});

	it("are local and on a 12-hour clock", () => {
		process.env.TZ = "America/New_York"; // UTC-5 in December
		assert.equal(formatClock("2026-12-29T05:00:00.000Z"), "12:00 AM");
		assert.equal(formatClock("2026-12-29T17:00:00.000Z"), "12:00 PM");
		assert.equal(formatClock("2026-12-29T14:05:00.000Z"), "9:05 AM");
		assert.equal(formatClock("2026-12-29T22:04:00.000Z"), "5:04 PM");
		assert.equal(formatLocalDateTime("2027-01-01T04:59:00.000Z"), "2026-12-31 11:59 PM");
		assert.equal(formatLocalTime("2026-12-29T04:59:00.000Z"), "Dec 28 11:59 PM");
		assert.equal(formatTimeForAgent("2026-12-29T22:04:00.000Z"), "Dec 29 5:04 PM local (2026-12-29T22:04:00.000Z)");
		process.env.TZ = "Asia/Kolkata"; // UTC+5:30
		assert.equal(formatClock("2026-12-29T18:30:00.000Z"), "12:00 AM");
	});

	it("keep what is not a time", () => {
		assert.equal(formatClock(undefined), "");
		assert.equal(formatClock("nope"), "");
		assert.equal(formatLocalTime("nope"), "nope");
		assert.equal(formatTimeForAgent("nope"), "nope");
		assert.equal(formatLocalDateTime(""), "?");
		assert.equal(formatHhmm("soon"), "soon");
	});

	it("read a schedule's 24-hour time", () => {
		assert.deepEqual(["00:00", "09:30", "12:00", "23:59"].map(formatHhmm), [
			"12:00 AM",
			"9:30 AM",
			"12:00 PM",
			"11:59 PM",
		]);
	});
});
