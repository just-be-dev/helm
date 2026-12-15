/**
 * `helm update [--check]`: auto-update of a Helm that runs from a git checkout (docs/DESIGN.md
 * "Auto-update"). `--check` fetches and says where the checkout stands without pulling; a bare
 * `helm update` checks and fast-forwards now (live reload then applies the new code).
 */

import type { UpdateStatus } from "../protocol/update.ts";
import { type CliIO, printJson } from "./io.ts";
import { withClient } from "./machines.ts";

export const UPDATE_USAGE = "helm update [--check] [--json]";

/** "3 min ago", "just now", "2 h ago". */
export function ago(iso: string | undefined, now = Date.now()): string {
	if (!iso) return "never";
	const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
	if (s < 60) return "just now";
	if (s < 3600) return `${Math.round(s / 60)} min ago`;
	if (s < 86_400) return `${Math.round(s / 3600)} h ago`;
	return `${Math.round(s / 86_400)} d ago`;
}

export function formatUpdateStatus(status: UpdateStatus, now = Date.now()): string {
	if (status.mode === "release") return `${status.text}\n`;
	const lines = [
		`${status.text}${status.checkedAt ? ` · checked ${ago(status.checkedAt, now)}` : ""}`,
		`auto-update ${status.enabled ? `on, every ${status.intervalMinutes} min` : "off"}; ${status.checkout ?? "?"} follows origin/${status.branch ?? "main"}`,
	];
	if (status.outcome === "error" && status.error) lines.push(status.error);
	return `${lines.join("\n")}\n`;
}

export async function updateCommand(io: CliIO, opts: { check: boolean; json: boolean }): Promise<number> {
	const status = await withClient(io, (c) => c.request("update.run", { pull: !opts.check }));
	if (opts.json) printJson(io, status);
	else io.stdout(formatUpdateStatus(status));
	return status.outcome === "error" ? 1 : 0;
}
