/** Tab → captain matching: deployments, crew worktrees, project dirs, monorepo parents. */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	deploymentScore,
	isLocalHost,
	isWithin,
	localPort,
	type MatchCaptain,
	matchTab,
} from "../../src/browser/match.ts";
import { parseLsofFields } from "../../src/browser/ports.ts";

const captains: MatchCaptain[] = [
	{
		id: "site",
		name: "Site",
		projectDir: "/u/code/mono/apps/site",
		deployments: [{ url: "https://site.dev", label: "prod" }],
	},
	{ id: "mono", name: "Mono", projectDir: "/u/code/mono" },
	{ id: "docs", name: "Docs", deployments: [{ url: "https://user.github.io/docs/" }] },
	{
		id: "blog",
		name: "Blog",
		deployments: [{ url: "https://user.github.io/blog" }, { url: "https://user.github.io" }],
	},
	{ id: "none", name: "None" },
];

describe("helpers", () => {
	it("recognizes local hosts and ports", () => {
		assert.ok(isLocalHost("localhost"));
		assert.ok(isLocalHost("127.0.0.1"));
		assert.ok(isLocalHost("[::1]"));
		assert.ok(isLocalHost("app.localhost"));
		assert.ok(!isLocalHost("example.com"));
		assert.equal(localPort("http://localhost:5173/x"), 5173);
		assert.equal(localPort("http://localhost/"), 80);
		assert.equal(localPort("https://example.com:8443/"), undefined);
		assert.equal(localPort("chrome://extensions"), undefined);
	});

	it("scores deployments by origin and path prefix", () => {
		assert.equal(deploymentScore("https://other.dev/", "https://site.dev"), undefined);
		assert.equal(deploymentScore("https://user.github.io/blogx", "https://user.github.io/blog"), undefined);
		const root = deploymentScore("https://user.github.io/blog/post", "https://user.github.io");
		const blog = deploymentScore("https://user.github.io/blog/post", "https://user.github.io/blog");
		assert.ok(root !== undefined && blog !== undefined && blog > root);
	});

	it("isWithin compares whole path segments", () => {
		assert.ok(isWithin("/a/b/c", "/a/b"));
		assert.ok(isWithin("/a/b", "/a/b/"));
		assert.ok(!isWithin("/a/bc", "/a/b"));
		assert.ok(!isWithin("/a", "/a/b"));
	});

	it("parses lsof -F output", () => {
		assert.deepEqual(parseLsofFields("p4242\ncnode\nf12\nn*:5173\n"), [{ p: "4242", c: "node", f: "12", n: "*:5173" }]);
		assert.deepEqual(parseLsofFields(""), []);
	});
});

describe("matchTab", () => {
	it("matches a deployment, www and subpaths included", () => {
		const r = matchTab({ url: "https://www.site.dev/pricing", captains });
		assert.equal(r.captainId, "site");
		assert.equal(r.reason, "deployment");
		assert.equal(r.detail, "prod: https://site.dev");
		assert.equal(r.local, false);
	});

	it("keeps path-scoped deployments on one origin apart", () => {
		assert.equal(matchTab({ url: "https://user.github.io/docs/intro", captains }).captainId, "docs");
		assert.equal(matchTab({ url: "https://user.github.io/blog/1", captains }).captainId, "blog");
		assert.equal(matchTab({ url: "https://user.github.io/", captains }).captainId, "blog");
	});

	it("matches a dev server by its directory: deepest project dir wins over the monorepo", () => {
		const r = matchTab({
			url: "http://localhost:3000/",
			captains,
			server: { port: 3000, cwd: "/u/code/mono/apps/site/web" },
			homeDir: "/u",
		});
		assert.equal(r.captainId, "site");
		assert.equal(r.reason, "projectDir");
		assert.equal(r.detail, "dev server on :3000 in ~/code/mono/apps/site/web");
		assert.deepEqual(
			r.candidates.map((c) => c.captainId),
			["site", "mono"],
		);
		assert.equal(r.localPort, 3000);
	});

	it("a dev server at a monorepo root above the project matches as projectParent", () => {
		const r = matchTab({
			url: "http://127.0.0.1:8080/",
			captains: captains.filter((c) => c.id !== "mono"),
			server: { port: 8080, cwd: "/u/code/mono" },
		});
		assert.equal(r.captainId, "site");
		assert.equal(r.reason, "projectParent");
	});

	it("a dev server in a crew worktree belongs to that captain", () => {
		const r = matchTab({
			url: "http://localhost:5173/",
			captains,
			server: { port: 5173, cwd: "/h/worktrees/docs/fix-nav" },
			worktreesDir: "/h/worktrees",
		});
		assert.equal(r.captainId, "docs");
		assert.equal(r.reason, "worktree");
	});

	it("matches file:// pages inside a project dir", () => {
		const r = matchTab({ url: "file:///u/code/mono/apps/site/index.html", captains });
		assert.equal(r.captainId, "site");
	});

	it("reports no match, and a local page with no server found", () => {
		const r = matchTab({ url: "https://example.com/", captains });
		assert.equal(r.captainId, undefined);
		assert.deepEqual(r.candidates, []);
		const local = matchTab({ url: "http://localhost:9999/", captains });
		assert.equal(local.captainId, undefined);
		assert.equal(local.local, true);
		assert.equal(local.localPort, 9999);
	});
});
