/**
 * `~/.helm/machine.json`: this machine's identity (see `src/protocol/machine.ts`). helmd creates it
 * on first start; afterwards it is only read, so the id survives restarts and hostname changes.
 */

import { hostname as osHostname } from "node:os";
import { decodeJsonOrThrow } from "../protocol/schema.ts";
import { Machine } from "../protocol/machine.ts";
import { readJson, writeJsonAtomic } from "./fs.ts";

/** Lowercase ASCII slug of a hostname: `Justin's MacBook.local` → `justins-macbook`. */
export function machineSlug(hostname: string): string {
	const slug = hostname
		.replace(/\.local$/i, "")
		.toLowerCase()
		.replace(/['’]/g, "")
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 40)
		.replace(/-+$/, "");
	return slug.length > 0 ? slug : "machine";
}

/** `base`, or `base-2`, `base-3`… the first one not in `taken`. */
export function uniqueMachineId(base: string, taken: Iterable<string> = []): string {
	const used = new Set(taken);
	if (!used.has(base)) return base;
	for (let n = 2; ; n++) if (!used.has(`${base}-${n}`)) return `${base}-${n}`;
}

export function readMachine(path: string): Machine | undefined {
	const raw = readJson<unknown>(path);
	return raw === undefined ? undefined : decodeJsonOrThrow(Machine, raw, path);
}

export interface EnsureMachineOptions {
	hostname?: string;
	platform?: string;
	now?: () => Date;
	/** Ids other machines already use (from the state repo, later); the new id avoids them. */
	taken?: Iterable<string>;
}

/** The machine in `path`, creating it when missing. An existing file is never rewritten. */
export function ensureMachine(path: string, options: EnsureMachineOptions = {}): Machine {
	const existing = readMachine(path);
	if (existing) return existing;
	const host = options.hostname ?? osHostname();
	const machine: Machine = {
		id: uniqueMachineId(machineSlug(host), options.taken),
		name: host.replace(/\.local$/i, "") || "machine",
		platform: options.platform ?? process.platform,
		createdAt: (options.now?.() ?? new Date()).toISOString(),
	};
	writeJsonAtomic(path, machine);
	return machine;
}

/** Change the display name; the id stays. */
export function renameMachine(path: string, name: string): Machine {
	const machine = ensureMachine(path);
	const renamed = { ...machine, name };
	writeJsonAtomic(path, renamed);
	return renamed;
}
