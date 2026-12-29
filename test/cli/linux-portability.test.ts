/** Linux portability (P0-1): every macOS-only branch has a Linux answer, with the platform stubbed. */

import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { browserDirs } from "../../src/browser/host-files.ts";
import { appBuildHint, appCandidates } from "../../src/cli/app.ts";
import { browserOpener, openInBrowser } from "../../src/cli/cloudflare.ts";
import { defaultAppInstalled } from "../../src/daemon/live-reload/index.ts";
import { platformCloner } from "../../src/daemon/supervisor/worktree-seed.ts";
import { tempHome } from "../helpers.ts";

describe("Linux portability", () => {
	it("opens URLs with xdg-open only when there is a display", async () => {
		const url = "https://example.com";
		assert.deepEqual(browserOpener(url, "darwin", {}), ["open", [url]]);
		assert.deepEqual(browserOpener(url, "linux", { DISPLAY: ":0" }), ["xdg-open", [url]]);
		assert.deepEqual(browserOpener(url, "linux", { WAYLAND_DISPLAY: "wayland-0" }), ["xdg-open", [url]]);
		assert.equal(browserOpener(url, "linux", {}), undefined);
		// Headless: no spawn, so the caller prints the URL.
		assert.equal(await openInBrowser(url, "linux", {}), false);
	});

	it("has no Helm.app bundle outside macOS and says how to build the binary", () => {
		assert.deepEqual(appCandidates({ HOME: "/home/you" }, "linux").bundle, []);
		assert.match(appBuildHint("linux"), /app:build/);
		assert.match(appBuildHint("linux"), /use the CLI/);
		assert.doesNotMatch(appBuildHint("linux"), /Applications/);
		assert.match(appBuildHint("darwin"), /app:install/);
	});

	it("live reload never rebuilds the app on Linux, even with a Helm.app-shaped dir", () => {
		const { home, cleanup } = tempHome();
		mkdirSync(join(home, "Applications", "Helm.app"), { recursive: true });
		assert.equal(defaultAppInstalled("linux", home), false);
		assert.equal(defaultAppInstalled("darwin", home), true);
		cleanup();
	});

	it("seeds worktrees with cp --reflink on Linux and nothing elsewhere", () => {
		assert.equal(platformCloner("linux")?.name, "reflink");
		assert.equal(platformCloner("win32"), undefined);
		assert.equal(platformCloner("freebsd"), undefined);
	});

	it("installs the native-messaging host under ~/.config on Linux", () => {
		const dirs = browserDirs("/home/you", "linux");
		assert.ok(dirs.length > 0);
		for (const d of dirs) assert.ok(d.dir.startsWith("/home/you/.config/"), d.dir);
		assert.equal(dirs.find((d) => d.always)?.browser, "Google Chrome");
	});
});
