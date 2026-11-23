/**
 * When a schedule runs next. Pure functions over local time (the helmd machine's zone).
 *
 * A schedule never catches up: after a run (or after helmd was down through several due times)
 * the next run is the first due time strictly after *now*, so a missed backlog fires once.
 */

import { invalidParams } from "../../protocol/errors.ts";
import type { ScheduleSpec, Weekday } from "../../protocol/model.ts";

const WEEKDAYS: readonly Weekday[] = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const MINUTE = 60_000;

/** Shortest interval a schedule may have: each fire is a paid captain turn. */
export const MIN_INTERVAL_MINUTES = 10;

/** Throws InvalidParams when the spec is malformed; returns a clean copy. */
export function validateSpec(spec: unknown): ScheduleSpec {
	if (!spec || typeof spec !== "object") throw invalidParams("spec is required");
	const s = spec as Record<string, unknown>;
	switch (s.kind) {
		case "interval": {
			const every = s.everyMinutes;
			if (typeof every !== "number" || !Number.isFinite(every) || every < MIN_INTERVAL_MINUTES) {
				throw invalidParams(
					`everyMinutes must be at least ${MIN_INTERVAL_MINUTES} (each run costs a captain turn); for something sooner, use a one-off \`at\` schedule`,
				);
			}
			const out: ScheduleSpec = { kind: "interval", everyMinutes: every };
			if (s.startAt !== undefined) {
				if (typeof s.startAt !== "string" || Number.isNaN(Date.parse(s.startAt))) {
					throw invalidParams("startAt must be an ISO 8601 time");
				}
				out.startAt = new Date(s.startAt).toISOString();
			}
			return out;
		}
		case "daily": {
			if (typeof s.time !== "string" || !parseTime(s.time)) throw invalidParams('daily spec needs time "HH:MM"');
			const out: ScheduleSpec = { kind: "daily", time: s.time };
			if (s.days !== undefined) {
				if (!Array.isArray(s.days) || s.days.length === 0 || !s.days.every((d) => WEEKDAYS.includes(d as Weekday))) {
					throw invalidParams(`days must be a non-empty list of ${WEEKDAYS.join(", ")}`);
				}
				out.days = [...new Set(s.days as Weekday[])];
			}
			return out;
		}
		case "once": {
			if (typeof s.at !== "string" || Number.isNaN(Date.parse(s.at)))
				throw invalidParams("once spec needs at (ISO 8601)");
			return { kind: "once", at: new Date(s.at).toISOString() };
		}
		default:
			throw invalidParams('spec.kind must be "interval", "daily", or "once"');
	}
}

function parseTime(time: string): { h: number; m: number } | undefined {
	const match = /^(\d{1,2}):(\d{2})$/.exec(time);
	if (!match) return undefined;
	const h = Number(match[1]);
	const m = Number(match[2]);
	if (h > 23 || m > 59) return undefined;
	return { h, m };
}

/**
 * The first due time strictly after `after`, or undefined when there is none (a `once` that is
 * past). `anchor` is where an interval without `startAt` counts from (the schedule's creation).
 */
export function nextDue(spec: ScheduleSpec, after: Date, anchor: Date): Date | undefined {
	switch (spec.kind) {
		case "interval": {
			const period = spec.everyMinutes * MINUTE;
			const start = spec.startAt ? Date.parse(spec.startAt) : anchor.getTime() + period;
			if (start > after.getTime()) return new Date(start);
			const k = Math.floor((after.getTime() - start) / period) + 1;
			return new Date(start + k * period);
		}
		case "daily": {
			const t = parseTime(spec.time);
			if (!t) return undefined;
			for (let day = 0; day <= 8; day++) {
				const candidate = new Date(after.getFullYear(), after.getMonth(), after.getDate() + day, t.h, t.m, 0, 0);
				if (candidate.getTime() <= after.getTime()) continue;
				const weekday = WEEKDAYS[candidate.getDay()] as Weekday;
				if (spec.days && !spec.days.includes(weekday)) continue;
				return candidate;
			}
			return undefined;
		}
		case "once": {
			const at = new Date(spec.at);
			return at.getTime() > after.getTime() ? at : undefined;
		}
	}
}

/** nextRunAt for a new or edited schedule: a `once` in the past is due right away (fires once). */
export function initialNextRun(spec: ScheduleSpec, now: Date, anchor: Date): Date | undefined {
	if (spec.kind === "once") return new Date(spec.at);
	return nextDue(spec, now, anchor);
}
