/**
 * artifact.* and output.* over the socket (DESIGN.md "Artifacts"): publishing as thread and
 * agent, scoping, events, the thread report's artifact links, and the output index.
 */

import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { HelmClient } from "../../src/client/index.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import { ErrorCode, type HelmError } from "../../src/protocol/index.ts";
import { png } from "../fixtures/images.ts";
import { tempHome, waitFor } from "../helpers.ts";
import { boot, type Harness, roleOf } from "./harness.ts";

const code = (error: unknown): number => (error as HelmError).code;

describe("supervisor: artifacts and output files", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness | undefined;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-art-"));
	});
	afterEach(async () => {
		await h?.close();
		h = undefined;
		cleanup();
	});

	async function setup(respond?: ConstructorParameters<typeof FakePiWorld>[0]) {
		h = await boot(home, { world: new FakePiWorld(respond) });
		await h.client.request("agent.create", { name: "Board", purpose: "p" });
		await waitFor(() => h?.supervisor.thread("board-agent").state === "idle");
		const { thread } = await h.client.request("thread.start", { agentId: "board", name: "Doc", task: "write" });
		await waitFor(() => h?.supervisor.thread(thread.id).state === "idle");
		return { h, threadId: thread.id };
	}

	it("thread publishes, republishes, and the versions, event and output entry follow", async () => {
		const { h, threadId: workThreadId } = await setup();
		const workThread = await h.child("thread", workThreadId);
		const first = await workThread.request("artifact.publish", { title: "Design", kind: "markdown", body: "# One" });
		assert.equal(first.link, "helm://artifact/board/design");
		assert.equal(first.artifact.threadId, workThreadId);
		const second = await workThread.request("artifact.publish", {
			id: "design",
			title: "Design",
			kind: "markdown",
			body: "# Two",
			note: "rewrote",
		});
		assert.equal(second.version.version, 2);
		const ev = await h.event("artifact.published", (e) => e.version.version === 2);
		assert.equal(ev.agentId, "board");
		assert.equal(ev.threadId, workThreadId);

		const latest = await h.client.request("artifact.get", { agentId: "board", id: "design" });
		assert.equal(latest.text, "# Two");
		const v1 = await h.client.request("artifact.get", { agentId: "board", id: "design", version: 1 });
		assert.equal(v1.text, "# One");
		await assert.rejects(
			h.client.request("artifact.get", { agentId: "board", id: "design", version: 9 }),
			(e) => code(e) === ErrorCode.NotFound,
		);

		const list = await workThread.request("artifact.list", {});
		assert.deepEqual(
			list.artifacts.map((a) => [a.id, a.version]),
			[["design", 2]],
		);
		const outputs = await h.client.request("output.list", { agentId: "board", threadId: workThreadId });
		assert.deepEqual(
			outputs.files.map((f) => [f.kind, f.artifactId, f.version]),
			[["artifact", "design", 2]],
			"one entry per artifact, at its latest version",
		);
	});

	it("a thread run's report links the artifacts it published", async () => {
		let workThread: HelmClient | undefined;
		const { h, threadId: workThreadId } = await setup({
			respond: async ({ text, child }) => {
				if (roleOf(child) !== "thread" || text !== "publish") return "noted";
				await workThread?.request("artifact.publish", { title: "Plan", kind: "mermaid", body: "graph TD; A-->B" });
				await workThread?.request("artifact.publish", {
					id: "plan",
					title: "Plan",
					kind: "mermaid",
					body: "graph TD; A-->C",
				});
				await workThread?.request("thread.report", { title: "Notes", body: "long" });
				return "published";
			},
		});
		workThread = await h.child("thread", workThreadId);
		const before = h.eventsOf("agent.message").filter((e) => e.source === "report").length;
		await h.client.request("thread.send", { threadId: workThreadId, text: "publish" });
		await waitFor(() => h.eventsOf("agent.message").filter((e) => e.source === "report").length > before);
		const report = h.eventsOf("agent.message").filter((e) => e.source === "report")[before];
		assert.match(report?.text ?? "", /Artifacts published: \[Plan\]\(helm:\/\/artifact\/board\/plan\) \(v2\)/);
		assert.doesNotMatch(report?.text ?? "", /\(v1\)/, "a later version replaces the entry");
		assert.match(report?.text ?? "", /Report files: \S+notes\.md/);
		const outputs = await h.client.request("output.list", { agentId: "board" });
		assert.deepEqual(outputs.files.map((f) => f.kind).sort(), ["artifact", "report"]);
		await h.event("output.added", (e) => e.file.kind === "report" && e.threadId === workThreadId);
	});

	it("agents publish as their own thread; images come from a path", async () => {
		const { h } = await setup();
		const agent = await h.child("agent", "board-agent");
		const file = join(home, "shot.png");
		writeFileSync(file, png(8, 6));
		const r = await agent.request("artifact.publish", { title: "Screenshot", kind: "image", path: file });
		assert.equal(r.artifact.threadId, "board-agent");
		assert.equal(r.version.mimeType, "image/png");
		// One the app cannot show never becomes an artifact, and the agent reads why.
		writeFileSync(file, png(8, 6).subarray(0, 80));
		await assert.rejects(
			agent.request("artifact.publish", { title: "Cut", kind: "image", path: file }),
			(e) => code(e) === ErrorCode.InvalidParams && /cannot show this image: it is cut short/.test(String(e)),
		);
		const listed = await agent.request("artifact.list", { agentId: "board" });
		assert.deepEqual(
			listed.artifacts.map((a) => a.title),
			["Screenshot"],
		);
		await assert.rejects(
			agent.request("artifact.publish", { title: "x", kind: "image" }),
			(e) => code(e) === ErrorCode.InvalidParams,
		);
		await assert.rejects(
			agent.request("artifact.publish", { title: "x", kind: "markdown", path: "relative.md" }),
			(e) => code(e) === ErrorCode.InvalidParams,
		);
	});

	it("scopes agents to their own agent and thread", async () => {
		const { h, threadId: workThreadId } = await setup();
		await h.client.request("agent.create", { name: "Other", purpose: "p" });
		const workThread = await h.child("thread", workThreadId);
		const forbidden = (e: unknown) => code(e) === ErrorCode.Forbidden;
		await assert.rejects(workThread.request("artifact.list", { agentId: "other" }), forbidden);
		await assert.rejects(
			workThread.request("artifact.publish", { agentId: "other", title: "x", kind: "markdown", body: "x" }),
			forbidden,
		);
		await assert.rejects(
			workThread.request("artifact.publish", { threadId: "board-agent", title: "x", kind: "markdown", body: "x" }),
			forbidden,
		);
		await assert.rejects(
			workThread.request("output.add", { threadId: "board-agent", path: join(home, "x") }),
			forbidden,
		);
		await assert.rejects(h.client.request("output.list", {}), (e) => code(e) === ErrorCode.InvalidParams);
	});

	it("output.add declares an existing file of the thread", async () => {
		const { h, threadId: workThreadId } = await setup();
		const workThread = await h.child("thread", workThreadId);
		const file = join(home, "out.txt");
		writeFileSync(file, "hello");
		await assert.rejects(
			workThread.request("output.add", { path: join(home, "nope") }),
			(e) => code(e) === ErrorCode.NotFound,
		);
		await assert.rejects(workThread.request("output.add", { path: home }), (e) => code(e) === ErrorCode.InvalidParams);
		const { file: added } = await workThread.request("output.add", { path: file, title: "Output" });
		assert.equal(added.threadId, workThreadId);
		await h.event("output.added", (e) => e.file.path === file);
		const { files } = await h.client.request("output.list", { agentId: "board" });
		assert.deepEqual(
			files.map((f) => [f.path, f.title, f.bytes]),
			[[file, "Output", 5]],
		);
	});

	it("renders an HTML version's preview once, next to the version, and says so", async () => {
		const rendered: string[] = [];
		let fail = false;
		h = await boot(home, {
			world: new FakePiWorld(),
			plugin: {
				htmlPreview: async (htmlPath, pngPath) => {
					rendered.push(htmlPath);
					if (fail) throw new Error("no renderer");
					writeFileSync(pngPath, png(4, 4));
				},
			},
		});
		const harness = h;
		await harness.client.request("agent.create", { name: "Board", purpose: "p" });
		await waitFor(() => harness.supervisor.thread("board-agent").state === "idle");
		const agent = await harness.child("agent", "board-agent");
		const page = await agent.request("artifact.publish", { title: "Dash", kind: "html", body: "<h1>Hi</h1>" });
		const ev = await harness.event("artifact.preview", (e) => e.artifactId === page.artifact.id);
		assert.equal(ev.version, 1);
		assert.match(ev.preview ?? "", /artifacts\/dash\/v1\.preview\.png$/);
		const got = await harness.client.request("artifact.get", { agentId: "board", id: "dash" });
		assert.equal(got.version.preview, ev.preview);
		assert.equal(got.artifact.versions[0]?.preview, ev.preview);
		const { artifacts } = await harness.client.request("artifact.list", { agentId: "board" });
		assert.equal(artifacts[0]?.versions[0]?.preview, ev.preview);
		assert.equal(rendered.length, 1, "rendered once, not again on get or list");
		// Markdown has no preview.
		await agent.request("artifact.publish", { title: "Notes", kind: "markdown", body: "# x" });
		const notes = await harness.client.request("artifact.get", { agentId: "board", id: "notes" });
		assert.equal(notes.version.preview, undefined);
		// A failed render is recorded and not tried again.
		fail = true;
		await agent.request("artifact.publish", { id: "dash", title: "Dash", kind: "html", body: "<h1>Two</h1>" });
		const failed = await harness.event("artifact.preview", (e) => e.version === 2);
		assert.equal(failed.failed, true);
		const v2 = await harness.client.request("artifact.get", { agentId: "board", id: "dash" });
		assert.equal(v2.version.previewFailed, true);
		assert.equal(v2.version.preview, undefined);
		assert.equal(rendered.length, 2);
	});
});
