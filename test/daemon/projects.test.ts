import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { normalizeRemote, resolveProject } from "../../src/daemon/projects.ts";
import { loadLocalConfig, setLocalProjectPath } from "../../src/store/config.ts";
import { tempHome } from "../helpers.ts";

test("normalizeRemote: ssh, https, .git forms agree", () => {
	const table: [string, string | undefined][] = [
		["git@github.com:just-be/helm.git", "github.com/just-be/helm"],
		["git@github.com:just-be/helm", "github.com/just-be/helm"],
		["https://github.com/just-be/helm.git", "github.com/just-be/helm"],
		["https://github.com/just-be/helm/", "github.com/just-be/helm"],
		["https://user:tok@GitHub.com/just-be/helm", "github.com/just-be/helm"],
		["ssh://git@github.com:22/just-be/helm.git", "github.com/just-be/helm"],
		["git://gitlab.example.org/group/sub/repo.git", "gitlab.example.org/group/sub/repo"],
		["/Users/me/Code/helm", undefined],
		["file:///tmp/repo", undefined],
		["", undefined],
	];
	for (const [input, want] of table) assert.equal(normalizeRemote(input), want, input);
});

function gitRepo(dir: string, remote?: string): void {
	mkdirSync(dir, { recursive: true });
	execFileSync("git", ["init", "-q", dir]);
	if (remote) execFileSync("git", ["-C", dir, "remote", "add", "origin", remote]);
}

test("resolveProject: map lookup, projectDir fallback, missing, no remote", (t) => {
	const { home, cleanup } = tempHome();
	t.after(cleanup);
	const mapped = join(home, "mapped");
	gitRepo(mapped, "git@github.com:a/b.git");
	// Map wins even when projectDir is another machine's path.
	const viaMap = resolveProject({
		projectDir: "/elsewhere/b",
		remote: "https://github.com/a/b",
		projects: { "github.com/a/b": mapped },
	});
	assert.deepEqual(viaMap, { status: "ok", dir: mapped, remote: "github.com/a/b", source: "map" });
	// No map: the stored projectDir when it is a checkout of the remote.
	assert.equal(resolveProject({ projectDir: mapped }).status, "ok");
	// Remote known, nothing here.
	const missing = resolveProject({ projectDir: "/elsewhere/b", remote: "github.com/a/b", projectsRoot: home });
	assert.equal(missing.status, "missing");
	if (missing.status === "missing") {
		assert.equal(missing.suggestedDir, join(home, "b"));
		assert.equal(missing.cloneUrl, "https://github.com/a/b.git");
		assert.match(missing.message, /config\.local\.json/);
	}
	// A checkout without a remote.
	const local = join(home, "local");
	gitRepo(local);
	const noRemote = resolveProject({ projectDir: local });
	assert.equal(noRemote.status, "no-remote");
	assert.match(noRemote.status === "no-remote" ? noRemote.message : "", /no git remote/);
	assert.deepEqual(resolveProject({}), { status: "none" });
});

test("setLocalProjectPath keeps other keys and round-trips", (t) => {
	const { home, cleanup } = tempHome();
	t.after(cleanup);
	const path = join(home, "config.local.json");
	writeFileSync(path, JSON.stringify({ secrets: { providers: { env: {} } } }));
	setLocalProjectPath(path, "github.com/a/b", "~/Code/b");
	const loaded = loadLocalConfig(path);
	assert.deepEqual(loaded.warnings, []);
	assert.deepEqual(loaded.config.projects, { "github.com/a/b": "~/Code/b" });
	assert.ok(loaded.config.secrets?.providers?.env);
	setLocalProjectPath(path, "github.com/a/b", undefined);
	assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).projects, {});
});
