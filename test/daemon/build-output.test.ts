import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
	BUILD_WARN_BYTES,
	buildOutputCheck,
	findBuildDirs,
	measureBuildOutput,
	pruneBuildOutput,
	pruneRefusal,
	type WorktreeUser,
} from "../../src/daemon/build-output.ts";
import { tempHome } from "../helpers.ts";

const GB = 1024 ** 3;

function file(path: string, text = "x"): void {
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, text);
}

describe("worktree build output", () => {
	let home: string;
	let cleanup: () => void;
	let root: string;
	let wt: string;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-build-"));
		root = join(home, "worktrees");
		wt = join(root, "board", "fix");
		file(join(wt, "app", "Cargo.toml"));
		file(join(wt, "app", "src", "main.rs"));
		file(join(wt, "app", "target", "debug", "big.bin"), "y".repeat(8192));
		file(join(wt, "crates", "x", "target", "CACHEDIR.TAG"));
		file(join(wt, "docs", "target", "page.md")); // a `target` dir Cargo did not make
		file(join(wt, "node_modules", "pkg", "Cargo.toml"));
		file(join(wt, "node_modules", "pkg", "target", "CACHEDIR.TAG"));
		file(join(wt, "a", "b", "c", "target", "CACHEDIR.TAG")); // deeper than the scan
	});
	afterEach(() => cleanup());

	const thread = (over: Partial<WorktreeUser> = {}): WorktreeUser => ({
		id: "board-1",
		state: "archived",
		cwd: wt,
		worktree: { path: wt, repo: join(home, "proj") },
		...over,
	});

	it("finds Cargo target dirs only, a few levels down, skipping node_modules and symlinks", () => {
		const outside = join(home, "outside");
		file(join(outside, "target", "CACHEDIR.TAG"));
		symlinkSync(outside, join(wt, "linked"));
		symlinkSync(join(outside, "target"), join(wt, "app", "target2"));
		assert.deepEqual(findBuildDirs(wt).sort(), [join(wt, "app", "target"), join(wt, "crates", "x", "target")]);
	});

	it("deletes them through the trash and keeps everything else", async () => {
		const r = await pruneBuildOutput(wt, root);
		assert.deepEqual(r.errors, []);
		assert.equal(r.dirs.length, 2);
		assert.ok((r.bytes ?? 0) >= 8192);
		assert.equal(existsSync(join(wt, "app", "target")), false);
		assert.equal(existsSync(join(wt, "crates", "x", "target")), false);
		for (const kept of ["app/Cargo.toml", "app/src/main.rs", "docs/target/page.md", "node_modules/pkg/target"]) {
			assert.ok(existsSync(join(wt, kept)), kept);
		}
		assert.deepEqual(readdirSync(join(root, ".trash")), []);
	});

	it("refuses worktrees that are not the thread's own, outside the root, or still in use", () => {
		const others: WorktreeUser[] = [];
		assert.equal(pruneRefusal(thread(), others, root), undefined);
		assert.match(pruneRefusal(thread({ worktree: undefined }), others, root) ?? "", /no worktree/);
		// A user checkout, and a path that only looks inside the root through a symlink.
		const user = join(home, "proj");
		file(join(user, "target", "CACHEDIR.TAG"));
		assert.match(pruneRefusal(thread({ worktree: { path: user, repo: user } }), others, root) ?? "", /outside/);
		symlinkSync(user, join(root, "board", "sneaky"));
		const sneaky = join(root, "board", "sneaky");
		assert.match(pruneRefusal(thread({ worktree: { path: sneaky, repo: user } }), others, root) ?? "", /outside/);
		assert.match(pruneRefusal(thread({ worktree: { path: root, repo: user } }), others, root) ?? "", /outside/);
		// Another thread that is not archived works in it (its own worktree, or a cwd inside).
		const live = { id: "board-2", state: "idle", cwd: join(wt, "app") };
		assert.match(pruneRefusal(thread(), [live], root) ?? "", /board-2 still uses it/);
		const sharing = { id: "board-3", state: "running", cwd: wt, worktree: { path: wt, repo: user } };
		assert.match(pruneRefusal(thread(), [sharing], root) ?? "", /board-3/);
		assert.equal(pruneRefusal(thread(), [{ ...live, state: "archived" }], root), undefined);
		assert.ok(existsSync(join(user, "target")), "nothing was deleted");
	});

	it("measures the target dirs under the worktrees root", async () => {
		const size = await measureBuildOutput(root);
		assert.equal(size.dirs, 2);
		assert.equal(size.partial, false);
		assert.ok(size.bytes >= 8192);
		assert.ok(size.disk && size.disk.size > 0);
		assert.equal((await measureBuildOutput(join(home, "missing"))).dirs, 0);
	});

	it("warns above 50 GB, or on a nearly full disk", () => {
		const roomy = { free: 500 * GB, size: 1000 * GB };
		assert.equal(buildOutputCheck({ dirs: 3, bytes: 10 * GB, partial: false, disk: roomy }).level, "ok");
		const big = buildOutputCheck({ dirs: 300, bytes: BUILD_WARN_BYTES, partial: true, disk: roomy });
		assert.equal(big.level, "warn");
		assert.match(big.detail, /at least 50\.0 GB in 300 Cargo target dirs/);
		assert.match(big.detail, /helm worktrees --prune-build/);
		const full = { free: 50 * GB, size: 1000 * GB };
		assert.equal(buildOutputCheck({ dirs: 3, bytes: 2 * GB, partial: false, disk: full }).level, "warn");
		assert.equal(buildOutputCheck({ dirs: 1, bytes: 100 * 1024 ** 2, partial: false, disk: full }).level, "ok");
		assert.equal(
			buildOutputCheck({ dirs: 0, bytes: 0, partial: false }).detail,
			"no Cargo target dirs in thread worktrees",
		);
	});
});
