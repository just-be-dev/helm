import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { HelmClient } from "../../src/client/index.ts";
import { defaultSettingsPlugin } from "../../src/daemon/settings/index.ts";
import { tempHome } from "../helpers.ts";
import { boot, type Harness } from "./harness.ts";

describe("captain projectDir is created", () => {
	let tmp: { home: string; cleanup: () => void };
	let home: string;
	let realHome: string | undefined;
	let h: Harness | undefined;
	beforeEach(() => {
		tmp = tempHome();
		home = tmp.home;
		// ~/Code is the default root when it exists: keep the test independent of the real home.
		realHome = process.env.HOME;
		process.env.HOME = home;
	});
	afterEach(async () => {
		await h?.close();
		h = undefined;
		if (realHome === undefined) delete process.env.HOME;
		else process.env.HOME = realHome;
		tmp.cleanup();
	});

	it("creates a missing directory on create and update, and reports it", async () => {
		h = await boot(home);
		const dir = join(home, "a", "b", "shell");
		const created = await h.client.request("captain.create", { name: "Shell", purpose: "p", projectDir: dir });
		assert.equal(created.projectDirCreated, true);
		assert.ok(statSync(dir).isDirectory());
		const again = await h.client.request("captain.update", { captainId: "shell", patch: { projectDir: dir } });
		assert.equal(again.projectDirCreated, undefined);
		const other = join(home, "other");
		const updated = await h.client.request("captain.update", { captainId: "shell", patch: { projectDir: other } });
		assert.equal(updated.projectDirCreated, true);
		assert.ok(existsSync(other));
	});

	it("refuses a relative path with no root, and a path through a file", async () => {
		h = await boot(home);
		await assert.rejects(
			h.client.request("captain.create", { name: "A", purpose: "p", projectDir: "../x/y" }),
			/relative|root/,
		);
		const file = join(home, "file");
		writeFileSync(file, "x");
		await assert.rejects(
			h.client.request("captain.create", { name: "B", purpose: "p", projectDir: join(file, "sub") }),
			/not a directory/,
		);
		assert.equal(existsSync(join(file, "sub")), false);
	});

	it("resolves a bare name under projects.root", async () => {
		const root = join(home, "projects");
		h = await boot(home, { config: { projects: { root } }, plugins: [defaultSettingsPlugin] });
		const r = await h.client.request("captain.create", { name: "Shell", purpose: "p", projectDir: "shell" });
		assert.equal(r.captain.projectDir, join(root, "shell"));
		assert.ok(statSync(join(root, "shell")).isDirectory());
		const s = await h.client.request("settings.get", {});
		assert.equal(s.projectsRoot, root);
	});

	it("settings.setProjectsRoot writes config.json, keeps other keys, and applies at once", async () => {
		const root = join(home, "mine");
		h = await boot(home, { config: { limits: { maxCrewPerCaptain: 3 } }, plugins: [defaultSettingsPlugin] });
		const cli = await HelmClient.connect({
			socketPath: h.daemon.paths.socket,
			hello: { role: "cli", client: { name: "test" } },
			backoff: { initialMs: 20, maxMs: 100 },
		});
		h.clients.push(cli);
		const r = await cli.request("settings.setProjectsRoot", { root });
		assert.equal(r.projectsRoot, root);
		const file = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
		assert.equal(file.projects.root, root);
		assert.equal(file.limits.maxCrewPerCaptain, 3);
		const c = await h.client.request("captain.create", { name: "Shell", purpose: "p", projectDir: "shell" });
		assert.equal(c.captain.projectDir, join(root, "shell"));
		await assert.rejects(cli.request("settings.setProjectsRoot", { root: "rel/x" }), /absolute/);
		const cleared = await cli.request("settings.setProjectsRoot", { root: "" });
		assert.equal(cleared.projectsRoot, "");
	});

	it("defaults the root to ~/Code when it exists", async () => {
		mkdirSync(join(home, "Code"));
		h = await boot(home);
		const r = await h.client.request("captain.create", { name: "Shell", purpose: "p", projectDir: "shell" });
		assert.equal(r.captain.projectDir, join(home, "Code", "shell"));
	});

	it("starting crew in a captain whose directory vanished gives a clear error", async () => {
		h = await boot(home);
		const dir = join(home, "gone");
		mkdirSync(dir);
		await h.client.request("captain.create", { name: "Gone", purpose: "p", projectDir: dir });
		rmSync(dir, { recursive: true });
		await assert.rejects(
			h.client.request("thread.start", { captainId: "gone", name: "T", task: "t" }),
			/no longer exists/,
		);
	});
});
