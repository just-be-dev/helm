/** How Helm writes a time of day for people: local, on a 12-hour clock. Stored and logged times stay ISO 8601. */

/** "5:04 PM", local time; "" when missing or not a time. */
export function formatClock(at: string | number | undefined): string {
	if (at === undefined || at === "") return "";
	const d = new Date(at);
	return Number.isNaN(d.getTime()) ? "" : clockOf(d.getHours(), d.getMinutes());
}

/** "Dec 22 6:44 PM", local time; the text itself when it is not a time. */
export function formatLocalTime(iso: string): string {
	const d = new Date(iso);
	if (Number.isNaN(d.getTime())) return iso;
	return `${d.toLocaleString("en-US", { month: "short" })} ${d.getDate()} ${clockOf(d.getHours(), d.getMinutes())}`;
}

/** "2026-12-22 6:44 PM", local time, for lists that go back over years; "?" when missing or not a time. */
export function formatLocalDateTime(iso: string): string {
	const d = new Date(iso);
	if (!iso || Number.isNaN(d.getTime())) return "?";
	const two = (n: number): string => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${clockOf(d.getHours(), d.getMinutes())}`;
}

/** "Dec 22 6:44 PM local (2026-12-22T23:44:00.000Z)": for agents, who quote the first and compute with the second. */
export function formatTimeForAgent(iso: string): string {
	const local = formatLocalTime(iso);
	return local === iso ? iso : `${local} local (${iso})`;
}

/** "5:04 PM" of "17:04" (a daily schedule's time); anything else as it is. */
export function formatHhmm(hhmm: string): string {
	const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm);
	return m ? clockOf(Number(m[1]), Number(m[2])) : hhmm;
}

function clockOf(hours: number, minutes: number): string {
	return `${hours % 12 || 12}:${String(minutes).padStart(2, "0")} ${hours < 12 ? "AM" : "PM"}`;
}
