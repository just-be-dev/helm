/**
 * Where things live in the state repo (portable agents design §6). The checkout is `~/.helm` itself;
 * `.gitignore` and `.gitattributes` (src/state/ignore.ts) keep the per-machine files out and name the
 * merge drivers (src/state/merge-drivers.ts); the sparse set each machine checks out follows profile
 * policy (src/state/sparse.ts).
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Machine } from "../protocol/machine.ts";
import { writeJsonAtomic } from "../store/fs.ts";

/** The one branch every machine syncs. */
export const STATE_BRANCH = "main";
export const STATE_REMOTE = "origin";

/** `machines/<id>.json`: this machine's public identity, so others can name it. */
export function machineRecordPath(home: string, machineId: string): string {
	return join(home, "machines", `${machineId}.json`);
}

/** Write `machines/<id>.json` when it is missing or differs. Returns whether it changed. */
export function writeMachineRecord(home: string, machine: Machine): boolean {
	const path = machineRecordPath(home, machine.id);
	const text = `${JSON.stringify(machine, null, 2)}\n`;
	if (existsSync(path) && readFileSync(path, "utf8") === text) return false;
	writeJsonAtomic(path, machine);
	return true;
}
