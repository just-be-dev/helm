/**
 * Entry git runs as a merge driver in the state repo (registered by `helm state`, see
 * src/state/merge-drivers.ts): `node merge-driver-main.ts <json|jsonl> %O %A %B %P`.
 */

import { runMergeDriver } from "./merge-drivers.ts";

const [kind, base, ours, theirs, name] = process.argv.slice(2);
if (kind === undefined || base === undefined || ours === undefined || theirs === undefined) {
	process.stderr.write("usage: merge-driver-main <json|jsonl> <base> <ours> <theirs> [path]\n");
	process.exit(2);
}
try {
	process.exitCode = runMergeDriver(kind, base, ours, theirs, name);
} catch (error) {
	process.stderr.write(`helm merge driver: ${name ?? ours}: ${(error as Error).message}\n`);
	process.exitCode = 2;
}
