/**
 * Artifacts and the output-file index (DESIGN.md "Artifacts"): storage, versioning, limits.
 */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
	ARTIFACT_HTML_CSP,
	ARTIFACT_LIMITS,
	artifactLink,
	ErrorCode,
	type HelmError,
	parseArtifactLink,
} from "../../src/protocol/index.ts";
import {
	addOutput,
	allocateArtifactId,
	legacyReports,
	listArtifacts,
	publishArtifact,
	readArtifact,
	readArtifactText,
	readOutputs,
	withArtifactCsp,
	withFileState,
} from "../../src/store/artifacts.ts";
import { type CaptainPaths, captainPaths, helmPaths } from "../../src/store/paths.ts";
import { png } from "../fixtures/images.ts";
import { tempHome, testEnv } from "../helpers.ts";

const code = (error: unknown): number => (error as HelmError).code;

describe("artifacts: links", () => {
	it("round-trips helm://artifact links, with and without a version", () => {
		assert.equal(artifactLink("board", "design"), "helm://artifact/board/design");
		assert.deepEqual(parseArtifactLink("helm://artifact/board/design"), { captainId: "board", id: "design" });
		assert.deepEqual(parseArtifactLink(artifactLink("board", "design", 3)), {
			captainId: "board",
			id: "design",
			version: 3,
		});
	});

	it("refuses other links and malformed ids", () => {
		assert.equal(parseArtifactLink("https://example.org"), undefined);
		assert.equal(parseArtifactLink("helm://artifact/board"), undefined);
		assert.equal(parseArtifactLink("helm://artifact/board/../etc"), undefined);
		assert.equal(parseArtifactLink("helm://artifact/board/Design"), undefined);
	});
});

describe("artifacts: storage", () => {
	let cp: CaptainPaths;
	let cleanup: () => void;
	beforeEach(() => {
		const t = tempHome("helm-artifacts-");
		cleanup = t.cleanup;
		cp = captainPaths(helmPaths(t.home, testEnv(t.home)), "board");
	});
	afterEach(() => cleanup());

	it("publishes a markdown artifact as version 1 with an id from the title", () => {
		const now = new Date("2025-01-02T03:04:05.000Z");
		const p = publishArtifact(
			cp,
			{ captainId: "board", threadId: "board-1", title: "Design notes", kind: "markdown", text: "# Hi\n" },
			now,
		);
		assert.equal(p.artifact.id, "design-notes");
		assert.equal(p.artifact.version, 1);
		assert.equal(p.artifact.createdAt, now.toISOString());
		assert.equal(p.version.file, "v1.md");
		assert.equal(p.version.mimeType, "text/markdown");
		assert.equal(p.path, join(cp.artifacts, "design-notes", "v1.md"));
		assert.equal(readFileSync(p.path, "utf8"), "# Hi\n");
		assert.deepEqual(readArtifact(cp, "design-notes"), p.artifact);
	});

	it("republishing the same id adds a version and keeps the earlier ones", () => {
		const t1 = new Date("2025-01-01T00:00:00.000Z");
		const t2 = new Date("2025-01-02T00:00:00.000Z");
		const first = publishArtifact(
			cp,
			{ captainId: "board", threadId: "board-1", title: "Plan", kind: "markdown", text: "one" },
			t1,
		);
		const second = publishArtifact(
			cp,
			{
				captainId: "board",
				threadId: "board-2",
				id: first.artifact.id,
				title: "Plan v2",
				kind: "mermaid",
				text: "graph TD; A-->B",
				note: "a diagram now",
			},
			t2,
		);
		assert.equal(second.artifact.version, 2);
		assert.equal(second.artifact.threadId, "board-1", "the first publisher stays the owner");
		assert.equal(second.artifact.title, "Plan v2");
		assert.equal(second.artifact.kind, "mermaid");
		assert.equal(second.artifact.createdAt, t1.toISOString());
		assert.equal(second.artifact.updatedAt, t2.toISOString());
		assert.deepEqual(
			second.artifact.versions.map((v) => [v.version, v.file, v.threadId, v.note]),
			[
				[1, "v1.md", "board-1", undefined],
				[2, "v2.mmd", "board-2", "a diagram now"],
			],
		);
		const [v1] = second.artifact.versions;
		assert.ok(v1);
		assert.equal(readArtifactText(cp, second.artifact, v1), "one");
	});

	it("a new artifact with a taken title gets a numbered id", () => {
		publishArtifact(cp, { captainId: "board", threadId: "t", title: "Plan", kind: "markdown", text: "a" });
		assert.equal(allocateArtifactId(cp, "Plan"), "plan-2");
		const p = publishArtifact(cp, { captainId: "board", threadId: "t", title: "Plan", kind: "markdown", text: "b" });
		assert.equal(p.artifact.id, "plan-2");
		assert.deepEqual(
			listArtifacts(cp)
				.map((a) => a.id)
				.sort(),
			["plan", "plan-2"],
		);
	});

	it("stores images by their sniffed type and refuses non-images", () => {
		const p = publishArtifact(cp, {
			captainId: "board",
			threadId: "t",
			title: "Shot",
			kind: "image",
			bytes: png(4, 3),
		});
		assert.equal(p.version.file, "v1.png");
		assert.equal(p.version.mimeType, "image/png");
		assert.throws(
			() =>
				publishArtifact(cp, {
					captainId: "board",
					threadId: "t",
					title: "Bad",
					kind: "image",
					bytes: Buffer.from("<svg/>"),
				}),
			(e) => code(e) === ErrorCode.InvalidParams,
		);
	});

	it("puts the CSP first in HTML, after a doctype", () => {
		const p = publishArtifact(cp, {
			captainId: "board",
			threadId: "t",
			title: "Page",
			kind: "html",
			text: "<!DOCTYPE html>\n<html><body>hi</body></html>",
		});
		const html = readFileSync(p.path, "utf8");
		assert.match(html, /^<!DOCTYPE html>\n<meta http-equiv="Content-Security-Policy"/);
		assert.ok(html.includes(ARTIFACT_HTML_CSP));
		assert.match(withArtifactCsp("<p>x</p>"), /^<meta http-equiv="Content-Security-Policy"[^\n]*\n<p>x<\/p>$/);
	});

	it("validates kind, id, svg body and sizes", () => {
		const base = { captainId: "board", threadId: "t", title: "X" } as const;
		const invalid = (e: unknown) => code(e) === ErrorCode.InvalidParams;
		assert.throws(() => publishArtifact(cp, { ...base, kind: "pdf" as never, text: "x" }), invalid);
		assert.throws(() => publishArtifact(cp, { ...base, kind: "markdown", id: "../up", text: "x" }), invalid);
		assert.throws(() => publishArtifact(cp, { ...base, kind: "markdown", text: "  " }), invalid);
		assert.throws(() => publishArtifact(cp, { ...base, kind: "svg", text: "<div/>" }), invalid);
		assert.throws(
			() => publishArtifact(cp, { ...base, kind: "markdown", text: "x".repeat(ARTIFACT_LIMITS.maxTextBytes + 1) }),
			(e) => code(e) === ErrorCode.LimitReached,
		);
		assert.equal(existsSync(cp.artifacts), false, "nothing was written");
	});

	it("an artifact of another captain cannot get a version", () => {
		publishArtifact(cp, { captainId: "other", threadId: "t", id: "shared", title: "X", kind: "markdown", text: "a" });
		assert.throws(
			() =>
				publishArtifact(cp, {
					captainId: "board",
					threadId: "t",
					id: "shared",
					title: "X",
					kind: "markdown",
					text: "b",
				}),
			(e) => code(e) === ErrorCode.InvalidParams,
		);
	});
});

describe("artifacts: output files", () => {
	let cp: CaptainPaths;
	let cleanup: () => void;
	beforeEach(() => {
		const t = tempHome("helm-outputs-");
		cleanup = t.cleanup;
		cp = captainPaths(helmPaths(t.home, testEnv(t.home)), "board");
	});
	afterEach(() => cleanup());

	it("keeps one entry per path and per artifact, newest last", () => {
		addOutput(cp, { path: "/a", threadId: "t1", kind: "file", time: "1" });
		addOutput(cp, { path: "/v1", threadId: "t1", kind: "artifact", artifactId: "plan", version: 1, time: "2" });
		addOutput(cp, { path: "/a", threadId: "t1", kind: "file", title: "again", time: "3" });
		addOutput(cp, { path: "/v2", threadId: "t2", kind: "artifact", artifactId: "plan", version: 2, time: "4" });
		assert.deepEqual(
			readOutputs(cp).map((f) => [f.path, f.time]),
			[
				["/a", "3"],
				["/v2", "4"],
			],
		);
	});

	it("drops the oldest entries past the limit", () => {
		mkdirSync(cp.dir, { recursive: true });
		const many = Array.from({ length: ARTIFACT_LIMITS.maxOutputs }, (_, i) => ({
			path: `/f${i}`,
			threadId: "t",
			kind: "file",
			time: String(i),
		}));
		writeFileSync(cp.outputsJson, JSON.stringify(many));
		addOutput(cp, { path: "/new", threadId: "t", kind: "file", time: "x" });
		const list = readOutputs(cp);
		assert.equal(list.length, ARTIFACT_LIMITS.maxOutputs);
		assert.equal(list[0]?.path, "/f1");
		assert.equal(list.at(-1)?.path, "/new");
	});

	it("finds reports written before the index, and marks missing files", () => {
		mkdirSync(cp.reports, { recursive: true });
		const old = join(cp.reports, "2025-x-board-1-findings.md");
		writeFileSync(old, "# Findings\n\nThread: `board-1`  \nTime: 2025-01-01T00:00:00.000Z\n\nbody\n");
		writeFileSync(join(cp.reports, "notes.md"), "no header");
		const found = legacyReports(cp, new Set());
		assert.deepEqual(found, [
			{ path: old, threadId: "board-1", kind: "report", title: "Findings", time: "2025-01-01T00:00:00.000Z" },
		]);
		assert.deepEqual(legacyReports(cp, new Set([old])), []);
		const [present, gone] = withFileState([
			found[0] as never,
			{ path: join(cp.dir, "gone"), threadId: "t", kind: "file", time: "1" },
		]);
		assert.ok((present?.bytes ?? 0) > 0);
		assert.equal(gone?.missing, true);
	});
});
