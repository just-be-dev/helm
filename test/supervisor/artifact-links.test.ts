/**
 * Relative links in markdown artifacts (DESIGN.md "Artifacts"): the base recorded at publish,
 * the resolver's rules (relative only, inside the root, must exist), and `artifact.resolveLink`
 * over the socket, for new and legacy versions.
 */

import assert from "node:assert/strict";
import { mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { linkBaseFor, resolveArtifactLink } from "../../src/daemon/supervisor/artifact-links.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import { type ArtifactLinkBase, ErrorCode, type HelmError } from "../../src/protocol/index.ts";
import { tempHome, waitFor } from "../helpers.ts";
import { boot, type Harness } from "./harness.ts";

const code = (error: unknown): number => (error as HelmError).code;

/** A worktree-like tree: docs/design/{doc.md, mockup.html, shots/a.png}, README.md, node_modules. */
function tree(root: string): void {
	mkdirSync(join(root, "docs/design/shots"), { recursive: true });
	mkdirSync(join(root, "node_modules/pkg"), { recursive: true });
	writeFileSync(join(root, "docs/design/doc.md"), "[m](mockup.html)");
	writeFileSync(join(root, "docs/design/mockup.html"), "<p>");
	writeFileSync(join(root, "docs/design/shots/a.png"), "png");
	writeFileSync(join(root, "README.md"), "# r");
	writeFileSync(join(root, "node_modules/pkg/only-here.js"), "");
}

describe("artifact links: the resolver", () => {
	let home: string;
	let cleanup: () => void;
	let root: string;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-links-"));
		mkdirSync(join(home, "wt"));
		root = realpathSync(join(home, "wt"));
	});
	afterEach(() => cleanup());

	const fileBase = (): ArtifactLinkBase => ({ dir: join(root, "docs/design"), root, from: "file" });
	const rejects = (base: ArtifactLinkBase, href: string, want: number) =>
		assert.throws(
			() => resolveArtifactLink(base, href),
			(e) => code(e) === want,
			href,
		);

	beforeEach(() => tree(root));

	it("resolves plain, ./, subdirectory, percent-escaped and fragment links", () => {
		const b = fileBase();
		const mockup = join(root, "docs/design/mockup.html");
		assert.deepEqual(resolveArtifactLink(b, "mockup.html"), { path: mockup, kind: "file" });
		assert.deepEqual(resolveArtifactLink(b, "./mockup.html#hero"), { path: mockup, kind: "file" });
		assert.deepEqual(resolveArtifactLink(b, "shots/a.png?x=1"), {
			path: join(root, "docs/design/shots/a.png"),
			kind: "file",
		});
		assert.deepEqual(resolveArtifactLink(b, "shots/"), { path: join(root, "docs/design/shots"), kind: "dir" });
		writeFileSync(join(root, "docs/design/two words.md"), "");
		assert.equal(resolveArtifactLink(b, "two%20words.md").path, join(root, "docs/design/two words.md"));
		// `..` inside the root is fine.
		assert.equal(resolveArtifactLink(b, "../../README.md").path, join(root, "README.md"));
	});

	it("refuses schemes, absolute paths and escapes, and reports what is missing", () => {
		const b = fileBase();
		for (const href of ["file:///etc/passwd", "https://x.dev", "javascript:alert(1)", "/etc/passwd", "~/x", "", "#top"])
			rejects(b, href, ErrorCode.InvalidParams);
		rejects(b, "../../../outside.txt", ErrorCode.Forbidden);
		rejects(b, "..%2F..%2F..%2Fx", ErrorCode.Forbidden);
		symlinkSync("/etc", join(root, "docs/design/etc"));
		rejects(b, "etc/hosts", ErrorCode.Forbidden);
		rejects(b, "nope.html", ErrorCode.NotFound);
		// A file base is exact: nothing is searched for.
		rejects({ ...b, dir: root }, "mockup.html", ErrorCode.NotFound);
		assert.throws(
			() => resolveArtifactLink({ ...b, root: join(root, "gone"), dir: join(root, "gone") }, "a.md"),
			(e) => code(e) === ErrorCode.NotFound && /worktree removed/.test((e as Error).message),
		);
	});

	it("a cwd base also finds a unique match a few levels down, never in node_modules", () => {
		const b: ArtifactLinkBase = { dir: root, root, from: "cwd" };
		assert.equal(resolveArtifactLink(b, "README.md").path, join(root, "README.md"), "the cwd first");
		assert.equal(resolveArtifactLink(b, "mockup.html").path, join(root, "docs/design/mockup.html"));
		assert.deepEqual(resolveArtifactLink(b, "shots/"), { path: join(root, "docs/design/shots"), kind: "dir" });
		rejects(b, "only-here.js", ErrorCode.NotFound);
		writeFileSync(join(root, "docs/mockup.html"), "");
		rejects(b, "mockup.html", ErrorCode.InvalidParams);
	});

	it("records the file's directory, or the cwd, inside the worktree as root", () => {
		const thread = { cwd: join(root, "docs"), worktree: { path: root, branch: "b", baseBranch: "main", repo: "/r" } };
		assert.deepEqual(linkBaseFor(thread, join(root, "docs/design/doc.md")), {
			dir: join(root, "docs/design"),
			root,
			from: "file",
		});
		assert.deepEqual(linkBaseFor(thread), { dir: join(root, "docs"), root, from: "cwd" });
		assert.deepEqual(linkBaseFor(thread, "/tmp/x/doc.md"), { dir: "/tmp/x", root: "/tmp/x", from: "file" });
	});
});

describe("artifact links: artifact.resolveLink", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness | undefined;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-links-"));
	});
	afterEach(async () => {
		await h?.close();
		h = undefined;
		cleanup();
	});

	it("resolves from the recorded base, and from the thread's cwd for a legacy version", async () => {
		mkdirSync(join(home, "wt"));
		const root = realpathSync(join(home, "wt"));
		tree(root);
		h = await boot(home, { world: new FakePiWorld() });
		await h.client.request("agent.create", { name: "Board", purpose: "p" });
		await waitFor(() => h?.supervisor.thread("board-agent").state === "idle");
		const { thread } = await h.client.request("thread.start", {
			agentId: "board",
			name: "Doc",
			task: "write",
			cwd: root,
			worktree: false,
		});
		await waitFor(() => h?.supervisor.thread(thread.id).state === "idle");
		const t = await h.child("thread", thread.id);
		const byPath = await t.request("artifact.publish", {
			title: "Design",
			kind: "markdown",
			path: join(root, "docs/design/doc.md"),
		});
		assert.deepEqual(byPath.version.linkBase, { dir: join(root, "docs/design"), root, from: "file" });
		const mockup = join(root, "docs/design/mockup.html");
		const client = h.client;
		const resolve = (href: string, version?: number) =>
			client.request("artifact.resolveLink", { agentId: "board", id: "design", href, ...(version ? { version } : {}) });
		assert.deepEqual(await resolve("mockup.html"), { path: mockup, kind: "file" });
		await assert.rejects(resolve("../../../x"), (e) => code(e) === ErrorCode.Forbidden);
		await assert.rejects(resolve("missing.html"), (e) => code(e) === ErrorCode.NotFound);

		// A body: the cwd, then a search below it.
		const byBody = await t.request("artifact.publish", {
			id: "design",
			title: "Design",
			kind: "markdown",
			body: "[m](mockup.html)",
		});
		assert.equal(byBody.version.linkBase?.from, "cwd");
		assert.deepEqual(await resolve("mockup.html"), { path: mockup, kind: "file" });

		// Legacy: no linkBase on the version.
		const json = join(home, "agents/board/drive/artifacts/design/artifact.json");
		const record = JSON.parse(readFileSync(json, "utf8"));
		for (const v of record.versions) delete v.linkBase;
		writeFileSync(json, JSON.stringify(record));
		assert.deepEqual(await resolve("mockup.html", 1), { path: mockup, kind: "file" });
		assert.deepEqual(await resolve("shots"), { path: join(root, "docs/design/shots"), kind: "dir" });

		// The user's views only.
		await assert.rejects(
			t.request("artifact.resolveLink", { agentId: "board", id: "design", href: "mockup.html" }),
			(e) => code(e) === ErrorCode.Forbidden || code(e) === ErrorCode.MethodNotFound,
		);
	});
});
