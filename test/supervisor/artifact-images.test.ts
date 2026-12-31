/**
 * A markdown artifact keeps its local images (DESIGN.md "Artifacts"): copied at publish, resolved
 * after the worktree is gone, within limits; and copied for older versions when helmd starts or the
 * document opens.
 */

import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { HelmClient } from "../../src/client/index.ts";
import { collectImages, ImageKeeper, imageSources } from "../../src/daemon/supervisor/artifact-images.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import { ARTIFACT_LIMITS, type Artifact, ErrorCode, type HelmError } from "../../src/protocol/index.ts";
import { publishArtifact, readArtifact } from "../../src/store/artifacts.ts";
import { agentPaths, helmPaths } from "../../src/store/paths.ts";
import { png } from "../fixtures/images.ts";
import { tempHome, waitFor } from "../helpers.ts";
import { boot, type Harness } from "./harness.ts";

const code = (error: unknown): number => (error as HelmError).code;

describe("document images: the sources in a text", () => {
	it("inline and reference images, each once, none in code", () => {
		const text = [
			'![a](shots/a.png "A") and ![b](<shots/b c.png>) ![again](shots/a.png)',
			"[![linked](l.png)](x.html) ![n [x] y](n(1).png) ![e](e\\(1.png) \\![no](no.png)",
			"![r][Ref One] ![short] ![none][nope] [link](page.html)",
			"`![c](c.png)` ``![c ` ](c.png)``",
			"```md\n![f](f.png)\n```",
			"- item\n\n  ~~~\n  ![f](f.png)\n  ~~~\n  ![in list](list.png)",
			"| ![t](t.png) | an open ` tick |\n\n![after](after.png) `",
			"[ref one]: r.png\n[short]: <s t.png> 'S'",
		].join("\n\n");
		assert.deepEqual(imageSources(text), [
			"shots/a.png",
			"shots/b c.png",
			"l.png",
			"n(1).png",
			"e(1.png",
			"r.png",
			"s t.png",
			"list.png",
			"t.png",
			"after.png",
		]);
	});
});

describe("document images: reading them", () => {
	let home: string;
	let cleanup: () => void;
	let root: string;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-docimg-"));
		mkdirSync(join(home, "wt/doc"), { recursive: true });
		root = realpathSync(join(home, "wt"));
	});
	afterEach(() => cleanup());
	const collect = (text: string) => collectImages(text, { dir: join(root, "doc"), root, from: "file" });

	it("keeps good ones and says why the others are not kept", async () => {
		writeFileSync(join(root, "doc/a.png"), png(4, 4, "a"));
		writeFileSync(join(root, "up.svg"), '<svg viewBox="0 0 1 1"></svg>');
		writeFileSync(join(root, "doc/big.png"), png(4, 4, "b", ARTIFACT_LIMITS.maxImageBytes));
		writeFileSync(join(root, "doc/cut.png"), png(4, 4).subarray(0, 60));
		writeFileSync(join(home, "secret.png"), png(4, 4, "s"));
		symlinkSync(join(home, "secret.png"), join(root, "doc/link.png"));
		mkdirSync(join(root, "doc/dir.png"));
		const got = await collect(
			"![](a.png) ![](./a.png) ![](../up.svg) ![](big.png) ![](cut.png) ![](gone.png) ![](../../secret.png) ![](link.png) ![](dir.png) ![](/etc/x.png) ![](https://x.dev/a.png) ![](helm://artifact/a/b)",
		);
		assert.deepEqual(Object.keys(got.refs), ["a.png", "../up.svg"]);
		assert.equal(got.files.size, 2);
		const why = (src: string) => got.problems.find((p) => p.startsWith(`image not kept: ${src}: `)) ?? "";
		assert.match(why("big.png"), /10\.0 MB; at most 10\.0 MB/);
		assert.match(why("cut.png"), /cut short/);
		assert.match(why("gone.png"), /not found/i);
		assert.match(why("../../secret.png"), /leads outside/);
		assert.match(why("link.png"), /leads outside/);
		assert.match(why("dir.png"), /not a file/);
		assert.match(why("/etc/x.png"), /only relative/);
		assert.equal(got.problems.length, 7);
	});

	it("limits a document's images by number and by bytes together", async () => {
		const n = ARTIFACT_LIMITS.maxDocumentImages + 3;
		for (let i = 0; i < n; i++) writeFileSync(join(root, `doc/${i}.png`), png(1, 1, String(i)));
		const many = await collect(Array.from({ length: n }, (_, i) => `![](${i}.png)`).join("\n"));
		assert.equal(Object.keys(many.refs).length, ARTIFACT_LIMITS.maxDocumentImages);
		assert.deepEqual(many.problems, ["3 images not kept: a document keeps at most 100"]);

		for (let i = 0; i < 6; i++) writeFileSync(join(root, `doc/l${i}.png`), png(1, 1, `l${i}`, 9 * 1024 * 1024));
		const large = await collect(Array.from({ length: 6 }, (_, i) => `![](l${i}.png)`).join("\n"));
		assert.equal(Object.keys(large.refs).length, 5);
		assert.match(large.problems[0] ?? "", /over 50\.0 MB together/);
	});
});

describe("document images: artifacts", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness;
	let wt: string;
	let thread: HelmClient;
	const doc = "![before](before/list.png)\n![after](./after/list.png)";
	const before = png(8, 6, "before");
	const after = png(8, 6, "after");

	const write = () => {
		for (const [side, bytes] of [
			["before", before],
			["after", after],
		] as const) {
			mkdirSync(join(wt, "shots", side), { recursive: true });
			writeFileSync(join(wt, "shots", side, "list.png"), bytes);
		}
		writeFileSync(join(wt, "shots/doc.md"), doc);
	};
	const start = async () => {
		h = await boot(home, { world: new FakePiWorld() });
	};
	const resolve = (href: string, version?: number) =>
		h.client.request("artifact.resolveLink", { agentId: "board", id: "doc", href, ...(version ? { version } : {}) });
	const dir = () => join(home, "agents/board/drive/artifacts/doc");
	const stored = () => JSON.parse(readFileSync(join(dir(), "artifact.json"), "utf8")) as Artifact;
	const publish = () =>
		thread.request("artifact.publish", {
			id: "doc",
			title: "Doc",
			kind: "markdown",
			path: join(wt, "shots/doc.md"),
		});
	/** The artifact as an older helmd left it: no copies. */
	const forget = () => {
		const a = stored();
		for (const v of a.versions) delete (v as { images?: unknown }).images;
		writeFileSync(join(dir(), "artifact.json"), JSON.stringify(a));
		rmSync(join(dir(), "images"), { recursive: true });
	};
	const allKept = () => stored().versions.every((v) => Object.keys(v.images ?? {}).length === 2);

	beforeEach(async () => {
		({ home, cleanup } = tempHome("helm-docimg-"));
		mkdirSync(join(home, "wt"));
		wt = realpathSync(join(home, "wt"));
		write();
		await start();
		await h.client.request("agent.create", { name: "Board", purpose: "p" });
		await waitFor(() => h.supervisor.thread("board-agent").state === "idle");
		const started = await h.client.request("thread.start", {
			agentId: "board",
			name: "Doc",
			task: "write",
			cwd: wt,
			worktree: false,
		});
		await waitFor(() => h.supervisor.thread(started.thread.id).state === "idle");
		thread = await h.child("thread", started.thread.id);
	});
	afterEach(async () => {
		await h.close();
		cleanup();
	});

	it("resolves every image after the source directory is gone, storing an unchanged one once", async () => {
		const first = await publish();
		assert.equal(first.warnings, undefined);
		const changed = png(8, 6, "after 2");
		writeFileSync(join(wt, "shots/after/list.png"), changed);
		await publish();
		assert.equal(readdirSync(join(dir(), "images")).length, 3, "before once, after twice");
		// The copy comes first, also while the source exists.
		assert.deepEqual(readFileSync((await resolve("after/list.png", 1)).path), after);

		rmSync(join(wt, "shots"), { recursive: true });
		assert.deepEqual(readFileSync((await resolve("before/list.png")).path), before);
		assert.deepEqual(readFileSync((await resolve("./after/list.png#x")).path), changed);
		assert.deepEqual(readFileSync((await resolve("after/list.png", 1)).path), after);
		await assert.rejects(resolve("doc.md"), (e) => code(e) === ErrorCode.NotFound);
		await assert.rejects(resolve("../../x.png"), (e) => code(e) === ErrorCode.Forbidden);

		// A copy swapped for a link out of the Drive is refused.
		const name = stored().versions[1]?.images?.["before/list.png"] as string;
		rmSync(join(dir(), "images", name));
		symlinkSync(join(home, "config.json"), join(dir(), "images", name));
		writeFileSync(join(home, "config.json"), "{}");
		await assert.rejects(resolve("before/list.png"), (e) => code(e) === ErrorCode.Forbidden);
	});

	it("publishes with a warning for a missing image", async () => {
		rmSync(join(wt, "shots/after"), { recursive: true });
		const got = await publish();
		assert.equal(got.warnings?.length, 1);
		assert.match(got.warnings?.[0] ?? "", /^image not kept: \.\/after\/list\.png: File not found/);
		assert.deepEqual(Object.keys(got.version.images ?? {}), ["before/list.png"]);
	});

	it("copies an older document's images when helmd starts, once", async () => {
		await publish();
		await publish();
		await h.close();
		forget();
		await start();
		await waitFor(allKept);
		assert.equal(readdirSync(join(dir(), "images")).length, 2);
		await h.close();

		// Again, with nothing new to find: nothing is written.
		const json = statSync(join(dir(), "artifact.json")).mtimeMs;
		rmSync(join(wt, "shots"), { recursive: true });
		await start();
		assert.deepEqual(readFileSync((await resolve("after/list.png", 1)).path), after);
		assert.equal(statSync(join(dir(), "artifact.json")).mtimeMs, json);
	});

	it("moves with the agent's Drive to another machine", async () => {
		await publish();
		// An older document next to its images in the Drive, recorded with this machine's paths.
		const notes = join(home, "agents/board/drive/notes");
		mkdirSync(notes);
		writeFileSync(join(notes, "n.png"), before);
		writeFileSync(join(notes, "n.md"), "![n](n.png)");
		await thread.request("artifact.publish", { id: "n", title: "N", kind: "markdown", path: join(notes, "n.md") });
		await h.close();
		const json = join(home, "agents/board/drive/artifacts/n/artifact.json");
		const old = JSON.parse(readFileSync(json, "utf8")) as Artifact;
		for (const v of old.versions) delete (v as { images?: unknown }).images;
		writeFileSync(json, JSON.stringify(old));
		rmSync(wt, { recursive: true });

		const from = home;
		home = `${from}-2`;
		renameSync(from, home);
		const clean = cleanup;
		cleanup = () => {
			rmSync(home, { recursive: true, force: true });
			clean();
		};
		await start();
		assert.deepEqual(readFileSync((await resolve("before/list.png")).path), before);
		const n = await h.client.request("artifact.resolveLink", { agentId: "board", id: "n", href: "n.png" });
		assert.ok(n.path.startsWith(realpathSync(home)), n.path);
		await waitFor(() => existsSync(join(home, "agents/board/drive/artifacts/n/images")));
	});

	it("copies an older document's images when it is opened", async () => {
		await publish();
		forget();
		await h.client.request("artifact.get", { agentId: "board", id: "doc" });
		await waitFor(allKept);
		rmSync(join(wt, "shots"), { recursive: true });
		assert.deepEqual(readFileSync((await resolve("before/list.png")).path), before);
	});
});

describe("document images: a Drive another machine holds", () => {
	it("is not written", async () => {
		const { home, cleanup } = tempHome("helm-docimg-");
		try {
			writeFileSync(join(home, "a.png"), png(2, 2));
			const cp = agentPaths(helmPaths(home), "ops");
			const base = { dir: home, root: home, from: "file" as const };
			publishArtifact(cp, { agentId: "ops", threadId: "t", title: "Doc", kind: "markdown", text: "![](a.png)" });
			let here = false;
			let asked = 0;
			const log = { info: () => undefined, warn: (m: string) => assert.fail(m) };
			const keeper = new ImageKeeper({
				paths: () => cp,
				actsHere: () => {
					asked++;
					return here;
				},
				baseOf: () => base,
				log,
			});
			keeper.want("ops");
			await waitFor(() => asked > 0);
			assert.equal(existsSync(join(cp.artifacts, "doc/images")), false);
			here = true;
			keeper.want("ops");
			await waitFor(() => readArtifact(cp, "doc")?.versions[0]?.images !== undefined);
		} finally {
			cleanup();
		}
	});
});
