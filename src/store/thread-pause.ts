/**
 * Whether a thread's record holds a pause (docs/DESIGN.md "Pause"), for the processes that only
 * read Helm state: Helm's extension in a Pi child (`src/extension/pause-gate`) and the fake Pi.
 */

import { readFileSync } from "node:fs";
import { type HelmPaths, threadJsonPath } from "./paths.ts";

/** Reads the thread's record as helmd last wrote it; any failure means not paused. */
export function threadPaused(paths: HelmPaths, agentId: string, threadId: string): boolean {
	try {
		const record = JSON.parse(readFileSync(threadJsonPath(paths, agentId, threadId), "utf8")) as { pause?: unknown };
		return typeof record.pause === "object" && record.pause !== null;
	} catch {
		return false;
	}
}
