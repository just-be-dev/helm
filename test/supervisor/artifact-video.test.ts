/**
 * Video artifacts (DESIGN.md "Artifacts", Video): publish copies the mp4 into the Drive with a
 * size cap, probes it with ffprobe (or publishes without facts when there is none), makes a
 * poster with ffmpeg, keeps a valid scene manifest; comments on a video carry time, frame,
 * region, range, scene and a snapshot, and Send delivers the snapshots as images.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { videoClock, videoPlace } from "../../src/daemon/supervisor/messages.ts";
import {
	DEFAULT_VIDEO_TOOLS,
	makePoster,
	parseProbe,
	parseRate,
	probeVideo,
	type VideoTools,
} from "../../src/daemon/supervisor/video.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import { ErrorCode, type HelmError } from "../../src/protocol/index.ts";
import { jpeg, png } from "../fixtures/images.ts";
import { tempHome, waitFor } from "../helpers.ts";
import { boot, type Harness } from "./harness.ts";

const code = (error: unknown): number => (error as HelmError).code;

/** Enough of an mp4 for helmd's header check: a `ftyp` box first. */
function fakeMp4(size = 64): Buffer {
	const b = Buffer.alloc(size);
	b.writeUInt32BE(24, 0);
	b.write("ftypisom", 4, "latin1");
	return b;
}

const PROBE = JSON.stringify({
	streams: [
		{ codec_type: "audio", codec_name: "aac" },
		{ codec_type: "video", codec_name: "h264", width: 1920, height: 1080, avg_frame_rate: "30/1" },
	],
	format: { duration: "42.500000" },
});

describe("video artifact helpers", () => {
	it("parses ffprobe output and frame rates", () => {
		assert.deepEqual(parseProbe(PROBE), { durationSeconds: 42.5, fps: 30, width: 1920, height: 1080, codec: "h264" });
		assert.equal(parseRate("30000/1001"), 29.97);
		assert.equal(parseRate("0/0"), undefined);
	});

	it("writes a comment's place", () => {
		assert.equal(videoClock(12.43), "0:12.4");
		assert.equal(videoClock(3723.5), "1:02:03.5");
		const version = {
			video: { scenes: [{ id: "intro", name: "Intro", start: 0, end: 20, source: { file: "Film.ts", line: 140 } }] },
		} as Parameters<typeof videoPlace>[1];
		assert.equal(
			videoPlace({ t: 12.4, frame: 372, scene: "intro", region: { x: 0.4, y: 0.1, w: 0.2, h: 0.15 } }, version),
			"at 0:12.4 (frame 372, scene intro, Film.ts:140), region 40%,10% 20%x15%",
		);
		assert.equal(
			videoPlace({ t: 3, frame: 90, point: { x: 0.25, y: 0.5 } }, version),
			"at 0:03.0 (frame 90), point 25%,50%",
		);
		assert.equal(
			videoPlace({ t: 20, frame: 600, range: { start: 20, end: 24.5 } }),
			"from 0:20.0 to 0:24.5 (frame 600)",
		);
	});
});

describe("video artifact helpers with the real ffmpeg", () => {
	const has = (cmd: string) => spawnSync(cmd, ["-version"]).status === 0;
	it("probes a rendered mp4 and makes its poster", { skip: !(has("ffmpeg") && has("ffprobe")) }, async () => {
		const { home, cleanup } = tempHome("helm-ffmpeg-");
		try {
			const mp4 = join(home, "t.mp4");
			const r = spawnSync("ffmpeg", [
				"-v",
				"error",
				"-f",
				"lavfi",
				"-i",
				"testsrc=size=64x48:rate=25:duration=1",
				"-pix_fmt",
				"yuv420p",
				"-c:v",
				"libx264",
				mp4,
			]);
			if (r.status !== 0) return; // no libx264 in this ffmpeg
			const { info, warning } = await probeVideo(DEFAULT_VIDEO_TOOLS, mp4);
			assert.equal(warning, undefined);
			assert.equal(info.codec, "h264");
			assert.equal(info.fps, 25);
			assert.equal(info.width, 64);
			assert.ok(Math.abs((info.durationSeconds ?? 0) - 1) < 0.1);
			const out = join(home, "p.jpg");
			assert.equal(await makePoster(DEFAULT_VIDEO_TOOLS, mp4, out, 0.5), true);
		} finally {
			cleanup();
		}
	});
});

describe("supervisor: video artifacts", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness | undefined;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-video-"));
	});
	afterEach(async () => {
		await h?.close();
		h = undefined;
		cleanup();
	});

	/** Fake ffprobe (prints PROBE) and ffmpeg (writes a JPEG to its last argument). */
	function fakeTools(): VideoTools {
		const probe = join(home, "fake-ffprobe");
		writeFileSync(probe, `#!/bin/sh\ncat <<'EOF'\n${PROBE}\nEOF\n`);
		const poster = join(home, "poster-src.jpg");
		writeFileSync(poster, jpeg(16, 9));
		const ffmpeg = join(home, "fake-ffmpeg");
		writeFileSync(ffmpeg, `#!/bin/sh\nfor last; do :; done\ncp '${poster}' "$last"\n`);
		chmodSync(probe, 0o755);
		chmodSync(ffmpeg, 0o755);
		return { ffprobe: probe, ffmpeg };
	}

	async function setup(videoTools: VideoTools, config?: Record<string, unknown>) {
		const world = new FakePiWorld();
		h = await boot(home, { world, plugin: { videoTools }, ...(config ? { config } : {}) });
		await h.client.request("agent.create", { name: "Board", purpose: "p" });
		await waitFor(() => h?.supervisor.thread("board-agent").state === "idle");
		const { thread } = await h.client.request("thread.start", { agentId: "board", name: "Film", task: "film" });
		await waitFor(() => h?.supervisor.thread(thread.id).state === "idle");
		return { h, world, threadId: thread.id, workThread: await h.child("thread", thread.id) };
	}

	it("copies the mp4, probes it, makes a poster and keeps the scene manifest", async () => {
		const { workThread } = await setup(fakeTools());
		const mp4 = join(home, "film.mp4");
		writeFileSync(mp4, fakeMp4(4096));
		const manifest = join(home, "scenes.json");
		writeFileSync(
			manifest,
			JSON.stringify({
				scenes: [
					{ id: "intro", name: "Intro", start: 0, end: 12, source: { file: "Film.ts", line: 10 } },
					{ id: "pricing", name: "Pricing", start: 12, end: 42.5 },
				],
			}),
		);
		const r = await workThread.request("artifact.publish", { title: "Demo", kind: "video", path: mp4, manifest });
		assert.equal(r.warnings, undefined);
		assert.equal(r.version.file, "v1.mp4");
		assert.equal(r.version.mimeType, "video/mp4");
		assert.equal(r.version.bytes, 4096);
		const v = r.version.video;
		assert.equal(v?.durationSeconds, 42.5);
		assert.equal(v?.fps, 30);
		assert.equal(v?.codec, "h264");
		assert.equal(v?.poster, "v1.poster.jpg");
		assert.equal(v?.manifest, "v1.scenes.json");
		assert.deepEqual(
			v?.scenes?.map((s) => s.id),
			["intro", "pricing"],
		);
		const dir = join(home, "agents/board/drive/artifacts/demo");
		assert.deepEqual(readFileSync(join(dir, "v1.mp4")), readFileSync(mp4));
		assert.ok(existsSync(join(dir, "v1.poster.jpg")));
		assert.equal(JSON.parse(readFileSync(join(dir, "v1.scenes.json"), "utf8")).scenes.length, 2);

		const got = await h?.client.request("artifact.get", { agentId: "board", id: "demo" });
		assert.equal(got?.text, undefined, "no text for a video");

		// A bad manifest is ignored with a warning; a given poster is copied.
		writeFileSync(manifest, "{ nope");
		const poster = join(home, "p.png");
		writeFileSync(poster, png(4, 4));
		const r2 = await workThread.request("artifact.publish", {
			id: "demo",
			title: "Demo",
			kind: "video",
			path: mp4,
			manifest,
			poster,
		});
		assert.match(r2.warnings?.join(" ") ?? "", /scene manifest ignored: not JSON/);
		assert.equal(r2.version.video?.poster, "v2.poster.png");
		assert.equal(r2.version.video?.scenes, undefined);

		// The manifest's JSON itself, inline, instead of a file.
		const r3 = await workThread.request("artifact.publish", {
			id: "demo",
			title: "Demo",
			kind: "video",
			path: mp4,
			manifest: ` ${JSON.stringify({
				scenes: [{ id: "only", name: "Only", start: 0, end: 42.5 }],
				transcript: [{ start: 1, end: 2, text: "Hello.", kind: "voiceover" }],
			})}`,
		});
		assert.equal(r3.warnings, undefined);
		assert.deepEqual(
			r3.version.video?.scenes?.map((s) => s.id),
			["only"],
		);
		assert.equal(r3.version.video?.transcript?.[0]?.scene, "only");
		assert.equal(r3.version.video?.manifest, "v3.scenes.json");
		const r4 = await workThread.request("artifact.publish", {
			id: "demo",
			title: "Demo",
			kind: "video",
			path: mp4,
			manifest: "{ nope",
		});
		assert.match(r4.warnings?.join(" ") ?? "", /scene manifest ignored: not JSON/);
	});

	it("publishes without ffprobe or ffmpeg, with warnings", async () => {
		const { workThread } = await setup({ ffprobe: join(home, "no-such-ffprobe"), ffmpeg: null });
		const mp4 = join(home, "film.mp4");
		writeFileSync(mp4, fakeMp4());
		const r = await workThread.request("artifact.publish", { title: "Clip", kind: "video", path: mp4 });
		assert.deepEqual(r.version.video, {});
		const w = r.warnings?.join("\n") ?? "";
		assert.match(w, /ffprobe is not installed/);
		assert.match(w, /no poster/);
		assert.ok(existsSync(join(home, "agents/board/drive/artifacts/clip/v1.mp4")));
	});

	it("refuses a video over the cap, a non-mp4, and video options on other kinds", async () => {
		const { workThread } = await setup({ ffprobe: null, ffmpeg: null }, { artifacts: { maxVideoBytes: 1000 } });
		const big = join(home, "big.mp4");
		writeFileSync(big, fakeMp4(2000));
		await assert.rejects(
			workThread.request("artifact.publish", { title: "Big", kind: "video", path: big }),
			(e) => code(e) === ErrorCode.LimitReached && /2000 bytes.*at most 1000.*artifacts\.maxVideoBytes/.test(String(e)),
		);
		assert.ok(!existsSync(join(home, "agents/board/drive/artifacts/big")), "nothing written");
		const notMp4 = join(home, "x.mp4");
		writeFileSync(notMp4, Buffer.alloc(100));
		await assert.rejects(
			workThread.request("artifact.publish", { title: "X", kind: "video", path: notMp4 }),
			(e) => code(e) === ErrorCode.InvalidParams,
		);
		await assert.rejects(
			workThread.request("artifact.publish", { title: "X", kind: "video", body: "hi" }),
			(e) => code(e) === ErrorCode.InvalidParams,
		);
		await assert.rejects(
			workThread.request("artifact.publish", { title: "X", kind: "markdown", body: "hi", manifest: big }),
			(e) => code(e) === ErrorCode.InvalidParams,
		);
	});

	it("video comments carry time, frame, region, range, scene and snapshot; Send attaches the snapshots", async () => {
		const { h, world, workThread } = await setup(fakeTools());
		const mp4 = join(home, "film.mp4");
		writeFileSync(mp4, fakeMp4());
		const manifest = join(home, "scenes.json");
		writeFileSync(
			manifest,
			JSON.stringify({
				scenes: [{ id: "intro", name: "Intro", start: 0, end: 20, source: { file: "Film.ts", line: 140 } }],
			}),
		);
		await workThread.request("artifact.publish", { title: "Demo", kind: "video", path: mp4, manifest });
		const base = { agentId: "board", id: "demo" };
		const snapshot = { mimeType: "image/png", data: png(32, 18).toString("base64"), name: "frame.png" };
		const c1 = await h.client.request("artifact.saveComment", {
			...base,
			comment: {
				id: "c1",
				version: 1,
				text: "make the logo bigger",
				video: { t: 12.4, frame: 372, scene: "intro", region: { x: 0.4, y: 0.1, w: 0.2, h: 0.15 }, snapshot },
			},
		});
		assert.equal(c1.comment.video?.snapshot?.mimeType, "image/png");
		assert.equal(c1.comment.video?.snapshot?.width, 32);
		await h.client.request("artifact.saveComment", {
			...base,
			comment: {
				id: "c2",
				version: 1,
				text: "hold longer",
				video: { t: 20, frame: 600, range: { start: 20, end: 24.5 } },
			},
		});
		const pinned = await h.client.request("artifact.saveComment", {
			...base,
			comment: { id: "c3", version: 1, text: "this dot", video: { t: 3, frame: 90, point: { x: 0.25, y: 0.5 } } },
		});
		assert.deepEqual(pinned.comment.video?.point, { x: 0.25, y: 0.5 });
		await h.client.request("artifact.deleteComment", { ...base, commentId: "c3" });
		for (const bad of [
			{ t: -1, frame: 0 },
			{ t: 1, frame: 1.5 },
			{ t: 1, frame: 1, region: { x: 0.9, y: 0, w: 0.5, h: 0.1 } },
			{ t: 1, frame: 1, range: { start: 5, end: 2 } },
			{ t: 1, frame: 1, point: { x: 1.5, y: 0 } },
			{ t: 1, frame: 1, scene: "nope" },
		])
			await assert.rejects(
				h.client.request("artifact.saveComment", {
					...base,
					comment: { id: "bad", version: 1, text: "x", video: bad },
				}),
				(e) => code(e) === ErrorCode.InvalidParams,
				JSON.stringify(bad),
			);

		await h.client.request("artifact.sendComments", base);
		const got = await waitFor(() =>
			world.children.flatMap((c) => c.received).find((m) => m.text.startsWith("[helm] The user left 2 comments")),
		);
		assert.match(
			got.text,
			/1\. On v1, at 0:12\.4 \(frame 372, scene intro, Film\.ts:140\), region 40%,10% 20%x15% \(snapshot attached\):\n\n {3}make the logo bigger/,
		);
		assert.match(got.text, /2\. On v1, from 0:20\.0 to 0:24\.5 \(frame 600\):\n\n {3}hold longer/);
		assert.match(got.text, /re-render it and publish the new version/);
		assert.equal(got.images?.length, 1, "the snapshot goes along as an image");
		assert.equal(got.images?.[0]?.mimeType, "image/png");
	});
});
