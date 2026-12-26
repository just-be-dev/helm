/**
 * What of the Rust app the Blood one (`blood/`) still owes: `blood/ported.json` names, for every
 * Rust file, the git blob it was ported from (or why it needs no port).
 *
 *   mise run blood:drift                 list files that changed since they were ported, and the rest
 *   mise run blood:drift -- --mark F…    record F… as ported at their current content
 */

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

/** A blob hash, or `skip: <reason>` for a file Blood's own packages or a data file replace. */
type Ledger = Record<string, string>;

const root = new URL("../", import.meta.url).pathname;
const ledgerPath = `${root}blood/ported.json`;
const git = (...args: string[]): string => execFileSync("git", args, { cwd: root, encoding: "utf8" });

const ledger = JSON.parse(readFileSync(ledgerPath, "utf8")) as Ledger;
const files = git("ls-files", "app/*.rs", "sidecar/*.rs").trim().split("\n");
const hash = (file: string): string => git("hash-object", file).trim();

const [flag, ...marked] = process.argv.slice(2);
if (flag === "--mark") {
	for (const file of marked) {
		if (!files.includes(file)) throw new Error(`${file} is not a tracked Rust file`);
		ledger[file] = hash(file);
	}
	const sorted = Object.fromEntries(Object.entries(ledger).sort(([a], [b]) => a.localeCompare(b)));
	writeFileSync(ledgerPath, `${JSON.stringify(sorted, null, "\t")}\n`);
} else {
	const lines = (file: string): number => readFileSync(root + file, "utf8").split("\n").length - 1;
	const changed = files.filter((f) => ledger[f] && !ledger[f].startsWith("skip:") && ledger[f] !== hash(f));
	const gone = Object.keys(ledger).filter((f) => !files.includes(f));
	const left = files.filter((f) => !ledger[f]);
	for (const f of changed) console.log(`changed  ${f}  (git diff ${ledger[f]?.slice(0, 10)} $(git hash-object ${f}))`);
	for (const f of gone) console.log(`gone     ${f}`);
	for (const f of left) console.log(`to port  ${f}  ${lines(f)} lines`);
	const total = files.reduce((n, f) => n + lines(f), 0);
	const open = left.reduce((n, f) => n + lines(f), 0);
	console.log(`${total - open} of ${total} lines of Rust ported or replaced; ${changed.length} files changed since`);
	if (changed.length > 0) process.exitCode = 1;
}
