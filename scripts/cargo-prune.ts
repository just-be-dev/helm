// `mise run app:prune [-- --dry-run] [target-dir…]`: delete stale build output from Cargo target
// dirs (default: this checkout's $CARGO_TARGET_DIR, plus the old shared ~/.cache/helm/cargo-target
// when it exists). Only build output under the target dir is touched, never sources.
//
// What stays: every artifact the current app/Cargo.lock builds. For each profile present (debug,
// release, clippy/debug) it runs the matching no-op cargo command with --message-format=json
// (building what is missing), collects the 16-hex unit hashes of every artifact cargo reports
// (fresh or not), and deletes deps/, build/ and .fingerprint/ entries carrying any other hash:
// old crate versions, old feature sets, and other checkouts' copies of Helm's own crates.
// incremental/ keeps the newest session dir per crate. Leftover .rcgu.o objects and rmeta temp
// dirs of interrupted builds (often most of the size) go too.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const appDir = resolve(import.meta.dirname, "..", "app");
const given = args.filter((a) => !a.startsWith("--"));
const targets = given.length
	? given
	: [process.env.CARGO_TARGET_DIR ?? join(appDir, "target"), join(homedir(), ".cache/helm/cargo-target")];
const HASH = /-([0-9a-f]{16})(?=\.|$)/;

function hashesFrom(targetDir: string, cargoArgs: string[]): Set<string> | undefined {
	const r = spawnSync("cargo", [...cargoArgs, "--message-format=json", "--target-dir", targetDir], {
		cwd: appDir,
		encoding: "utf8",
		maxBuffer: 512 * 1024 * 1024,
		stdio: ["ignore", "pipe", "inherit"],
	});
	if (r.status !== 0) {
		console.error(`cargo ${cargoArgs.join(" ")} failed (exit ${r.status}); not pruning ${targetDir}`);
		return undefined;
	}
	const keep = new Set<string>();
	for (const line of r.stdout.split("\n")) {
		if (!line.startsWith("{")) continue;
		const m = JSON.parse(line) as { filenames?: string[]; executable?: string | null; out_dir?: string };
		for (const p of [...(m.filenames ?? []), m.executable ?? "", m.out_dir ?? ""]) {
			for (const part of p.split("/")) {
				const h = HASH.exec(part);
				if (h?.[1]) keep.add(h[1]);
			}
		}
	}
	return keep;
}

function sizeOf(p: string): number {
	const s = statSync(p, { throwIfNoEntry: false });
	if (!s) return 0;
	if (!s.isDirectory()) return s.size;
	let n = 0;
	for (const e of readdirSync(p)) n += sizeOf(join(p, e));
	return n;
}

let freed = 0;
let removed = 0;
function remove(p: string): void {
	freed += sizeOf(p);
	removed++;
	if (!dryRun) rmSync(p, { recursive: true, force: true });
}

function prune(profileDir: string, keep: Set<string>): void {
	for (const sub of ["deps", "build", ".fingerprint"]) {
		const dir = join(profileDir, sub);
		if (!existsSync(dir)) continue;
		const hourAgo = Date.now() - 3600_000;
		for (const e of readdirSync(dir)) {
			const h = HASH.exec(e);
			if (h?.[1] && !keep.has(h[1])) remove(join(dir, e));
			// Leftovers of interrupted rustc runs: codegen-unit objects (.rcgu.o) and rmetaXXXX temp
			// dirs that a finished build deletes. An hour old, no running build still writes them.
			else if (/\.rcgu\.o$|^rmeta[A-Za-z0-9]{6}$/.test(e) && statSync(join(dir, e)).mtimeMs < hourAgo)
				remove(join(dir, e));
		}
	}
	const inc = join(profileDir, "incremental");
	if (!existsSync(inc)) return;
	const newest = new Map<string, { name: string; mtime: number }>();
	for (const e of readdirSync(inc)) {
		const crate = e.replace(/-[^-]+$/, "");
		const mtime = statSync(join(inc, e)).mtimeMs;
		const cur = newest.get(crate);
		if (!cur || mtime > cur.mtime) {
			if (cur) remove(join(inc, cur.name));
			newest.set(crate, { name: e, mtime });
		} else remove(join(inc, e));
	}
}

const profiles: Array<[string, string[][]]> = [
	[
		"debug",
		[
			["test", "--workspace", "--no-run"],
			["build", "--workspace"],
		],
	],
	["release", [["build", "--release"]]],
	["clippy/debug", [["clippy", "--workspace", "--all-targets"]]],
];
for (const target of targets) {
	if (!existsSync(target)) continue;
	for (const [profile, commands] of profiles) {
		const dir = join(target, profile);
		if (!existsSync(dir)) continue;
		const keep = new Set<string>();
		let ok = true;
		for (const c of commands) {
			const td = profile.startsWith("clippy") ? join(target, "clippy") : target;
			const hs = hashesFrom(td, c);
			if (!hs) ok = false;
			else for (const h of hs) keep.add(h);
		}
		if (ok && keep.size > 0) prune(dir, keep);
	}
}
console.log(`${dryRun ? "would remove" : "removed"} ${removed} entries, ${(freed / 1e9).toFixed(1)} GB`);
