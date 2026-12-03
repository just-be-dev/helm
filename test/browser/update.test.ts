/** Auto-update: build ids, the extension's self-reload decision, host file sync, helmd's rebuilds. */

import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { checkForUpdate, type ToPanel, type UpdateDeps, updatedNoteText } from "../../browser/src/update.ts";
import { BUILD_INFO_FILE, buildInputs, distStaleness, hashInputs } from "../../src/browser/build-id.ts";
import { hostManifestPath, syncHostFiles, wrapperPath, writeHostFiles } from "../../src/browser/host-files.ts";
import { browserSyncPlugin } from "../../src/daemon/browser-sync/index.ts";
import { createMemoryLogger, type RunningDaemon, startDaemon } from "../../src/daemon/index.ts";
import { tempHome, testEnv, waitFor } from "../helpers.ts";

function deps(over: Partial<UpdateDeps> & { onDisk?: string; panels?: number }) {
	const calls = { reloads: 0, notified: [] as ToPanel[], marked: [] as unknown[] };
	const d: UpdateDeps = {
		running: "aaa",
		readDiskBuildId: async () => over.onDisk,
		panelsOpen: () => over.panels ?? 0,
		notifyPanels: (m) => calls.notified.push(m),
		markUpdated: async (note) => {
			calls.marked.push(note);
		},
		reload: () => {
			calls.reloads++;
		},
		now: () => new Date("2026-01-01T00:00:00Z"),
		...over,
	};
	return { d, calls };
}

describe("extension self-update", () => {
	it("reloads when the build on disk differs from the running one", async () => {
		const { d, calls } = deps({ onDisk: "bbb" });
		assert.equal(await checkForUpdate(d), "reloaded");
		assert.equal(calls.reloads, 1);
		assert.deepEqual(calls.marked, [{ from: "aaa", to: "bbb", at: "2026-01-01T00:00:00.000Z" }]);
	});

	it("does nothing when current or when the id cannot be read", async () => {
		for (const onDisk of ["aaa", undefined]) {
			const { d, calls } = deps({ onDisk });
			assert.equal(await checkForUpdate(d), onDisk ? "current" : "unknown");
			assert.equal(calls.reloads, 0);
		}
		const { d, calls } = deps({ readDiskBuildId: () => Promise.reject(new Error("404")) });
		assert.equal(await checkForUpdate(d), "unknown");
		assert.equal(calls.reloads, 0);
	});

	it("waits for an open side panel unless forced", async () => {
		const { d, calls } = deps({ onDisk: "bbb", panels: 1 });
		assert.equal(await checkForUpdate(d), "deferred");
		assert.equal(calls.reloads, 0);
		assert.deepEqual(calls.notified, [{ type: "update-ready", running: "aaa", onDisk: "bbb" }]);
		assert.equal(await checkForUpdate(d, { force: true }), "reloaded");
		assert.equal(calls.reloads, 1);
	});

	it("shows the updated note for an hour", () => {
		const note = { from: "aaa", to: "bbb", at: "2026-01-01T00:00:00Z" };
		assert.match(updatedNoteText(note, new Date("2026-01-01T00:10:00Z")) ?? "", /aaa → bbb/);
		assert.equal(updatedNoteText(note, new Date("2026-01-01T02:00:00Z")), undefined);
	});
});

/** A fake checkout: the inputs a build lists, and a dist built from them. */
function fakeCheckout(root: string): { dist: string; write: (rel: string, text: string) => void; build: () => void } {
	const write = (rel: string, text: string) => {
		mkdirSync(join(root, rel, ".."), { recursive: true });
		writeFileSync(join(root, rel), text);
	};
	write("browser/manifest.json", '{"version":"0.1.0"}');
	write("browser/src/sidepanel.ts", "one");
	write("browser/static/sidepanel.html", "<html>");
	const dist = join(root, "browser", "dist");
	const build = () => {
		const inputs = buildInputs(root, ["browser/src/sidepanel.ts"]);
		mkdirSync(dist, { recursive: true });
		writeFileSync(join(dist, "manifest.json"), "{}");
		const info = { buildId: hashInputs(root, inputs), version: "0.1.0", builtAt: "", inputs };
		writeFileSync(join(dist, BUILD_INFO_FILE), JSON.stringify(info));
	};
	return { dist, write, build };
}

describe("build ids", () => {
	let root: string;
	let cleanup: () => void;
	beforeEach(() => {
		({ home: root, cleanup } = tempHome());
	});
	afterEach(() => cleanup());

	it("are stale when a bundled source, a static file or a new static file changes", () => {
		const c = fakeCheckout(root);
		assert.equal(distStaleness(root, c.dist).stale, true, "no build.json yet");
		c.build();
		assert.equal(distStaleness(root, c.dist).stale, false);
		c.write("browser/src/sidepanel.ts", "two");
		assert.equal(distStaleness(root, c.dist).stale, true);
		c.build();
		c.write("browser/static/extra.css", "x");
		assert.equal(distStaleness(root, c.dist).stale, true);
		c.build();
		assert.equal(distStaleness(root, c.dist).stale, false);
		assert.notEqual(hashInputs(root, ["a"]), hashInputs(root, ["a"], "salt"));
	});
});

describe("native host files", () => {
	let home: string;
	let cleanup: () => void;
	beforeEach(() => {
		({ home, cleanup } = tempHome());
	});
	afterEach(() => cleanup());

	it("are rewritten only when they would differ, keeping the install's Node and environment", () => {
		const helmHome = join(home, "helm");
		assert.equal(syncHostFiles({ helmHome, userHome: home, platform: "darwin" }), undefined, "never installed");
		const first = writeHostFiles({
			helmHome,
			userHome: home,
			node: "/opt/node/bin/node",
			env: { HELM_HOME: helmHome, HELM_SOCKET: "/tmp/it's.sock" },
			platform: "darwin",
		});
		assert.equal(first.written.length, 2);
		assert.deepEqual(syncHostFiles({ helmHome, userHome: home, platform: "darwin" })?.written, []);
		// An old Helm's manifest (another description) and wrapper (another entry) are brought up to date.
		const manifest = hostManifestPath(join(home, "Library", "Application Support", "Google", "Chrome"));
		writeFileSync(manifest, '{"name":"dev.helm.browser","path":"/old"}');
		const wrapper = wrapperPath(helmHome);
		const before = readFileSync(wrapper, "utf8");
		writeFileSync(wrapper, before.replace(/exec "\$NODE" '[^']*'/u, `exec "$NODE" '/old/main.ts'`));
		const synced = syncHostFiles({ helmHome, userHome: home, platform: "darwin" });
		assert.deepEqual(synced?.written.sort(), [manifest, wrapper].sort());
		assert.equal(readFileSync(wrapper, "utf8"), before);
		assert.match(readFileSync(wrapper, "utf8"), /NODE='\/opt\/node\/bin\/node'/u);
		assert.match(readFileSync(wrapper, "utf8"), /HELM_SOCKET='\/tmp\/it'\\''s.sock'/u);
	});
});

describe("helmd rebuilds the extension", () => {
	let home: string;
	let cleanup: () => void;
	let daemon: RunningDaemon | undefined;
	beforeEach(() => {
		({ home, cleanup } = tempHome());
	});
	afterEach(async () => {
		await daemon?.shutdown();
		daemon = undefined;
		cleanup();
	});

	it("once the sources have settled, and not when dist was never built", async () => {
		const root = join(home, "checkout");
		const c = fakeCheckout(root);
		const builds: string[] = [];
		const build = async (r: string, dist: string) => {
			assert.equal(r, root);
			assert.equal(dist, c.dist);
			builds.push(readFileSync(join(root, "browser/src/sidepanel.ts"), "utf8"));
			c.build();
			return { ok: true, tail: "" };
		};
		daemon = await startDaemon({
			home: join(home, "helm"),
			env: testEnv(join(home, "helm")),
			logger: createMemoryLogger(),
			plugins: [browserSyncPlugin({ root, pollMs: 20, build, userHome: home })],
		});
		await new Promise((r) => setTimeout(r, 120));
		assert.deepEqual(builds, [], "no dist yet: the extension is not in use");
		c.build();
		c.write("browser/src/sidepanel.ts", "two");
		await waitFor(() => builds.length === 1);
		assert.deepEqual(builds, ["two"]);
		assert.equal(distStaleness(root, c.dist).stale, false);
		await new Promise((r) => setTimeout(r, 120));
		assert.equal(builds.length, 1, "current again: no more builds");
	});
});
