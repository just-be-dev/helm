/**
 * Video transcripts (DESIGN.md "Artifacts", Video): the manifest's `transcript` (or a WebVTT/SRT
 * sidecar) is checked and kept with the version; comments on transcript text and transcript edits
 * are checked against it and reach the agent as quoted, timed change requests.
 */

import assert from "node:assert/strict";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { artifactCommentsMessage } from "../../src/daemon/supervisor/messages.ts";
import {
	checkTranscript,
	parseCues,
	readManifest,
	readTranscriptFile,
	type VideoTools,
} from "../../src/daemon/supervisor/video.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import { type ArtifactVersion, ErrorCode, type HelmError, type VideoTranscriptMark } from "../../src/protocol/index.ts";
import { checkSegments } from "../../src/store/artifacts.ts";
import { jpeg } from "../fixtures/images.ts";
import { tempHome, waitFor } from "../helpers.ts";
import { boot, type Harness } from "./harness.ts";

const code = (error: unknown): number => (error as HelmError).code;

const SCENES = [
	{ id: "opening", name: "Title", start: 0, end: 7.95 },
	{ id: "prompt", name: "The prompt", start: 7.95, end: 18.41 },
];

const TRANSCRIPT = [
	{ start: 8.2, end: 11, text: "Say we're onboarding new hires. We ask:", kind: "voiceover" },
	{ start: 0.3, end: 3.1, text: "Agents are great at open-ended work.", kind: "voiceover" },
	{ start: 0.5, end: 7, text: "AUTOMATION STUDIO", kind: "on-screen", scene: "opening" },
];

const VTT = `WEBVTT

1
00:00:00.300 --> 00:00:03.100
<v Narrator>Agents are great at open-ended work.</v>

2
00:00:08.200 --> 00:00:11.000 align:start
Say we're onboarding
new hires. We ask:

NOTE a note, skipped

00:12.000 --> 00:13.500
<i>Tom &amp; Jerry</i>
`;

const SRT = `1
00:00:00,300 --> 00:00:03,100
Agents are great at open-ended work.

2
00:00:08,200 --> 00:00:11,000
Say we're onboarding new hires.
`;

describe("video transcript helpers", () => {
	it("checks a transcript: sorted, scenes filled in by time, bad ones refused", () => {
		const t = checkTranscript(TRANSCRIPT, SCENES);
		assert.equal(t.warning, undefined);
		assert.deepEqual(
			t.segments?.map((s) => [s.start, s.scene, s.kind]),
			[
				[0.3, "opening", "voiceover"],
				[0.5, "opening", "on-screen"],
				[8.2, "prompt", "voiceover"],
			],
		);
		assert.deepEqual(checkTranscript([{ start: 1, end: 2, text: " hi " }]).segments, [
			{ start: 1, end: 2, text: "hi" },
		]);
		for (const [bad, why] of [
			[{}, /expected a list/],
			[[{ start: 2, end: 1, text: "x" }], /start and end/],
			[[{ start: 0, end: 1, text: "  " }], /text must be/],
			[[{ start: 0, end: 1, text: "x", kind: "song" }], /kind must be one of voiceover, caption, on-screen/],
			[[{ start: 0, end: 1, text: "x", scene: "nope" }], /scene is not a scene/],
			[[{ start: 0, end: 1, text: "x".repeat(2001) }], /longer than 2000/],
		] as const)
			assert.match(checkTranscript(bad, SCENES).warning ?? "", why, JSON.stringify(bad).slice(0, 80));
	});

	it("reads WebVTT and SRT cues: voices are voiceover, tags and notes dropped", () => {
		assert.deepEqual(parseCues(VTT), [
			{ start: 0.3, end: 3.1, text: "Agents are great at open-ended work.", kind: "voiceover", speaker: "Narrator" },
			{ start: 8.2, end: 11, text: "Say we're onboarding new hires. We ask:", kind: "caption" },
			{ start: 12, end: 13.5, text: "Tom & Jerry", kind: "caption" },
		]);
		assert.deepEqual(
			parseCues(SRT).map((c) => [c.start, c.end, c.text]),
			[
				[0.3, 3.1, "Agents are great at open-ended work."],
				[8.2, 11, "Say we're onboarding new hires."],
			],
		);
		assert.deepEqual(parseCues("not subtitles"), []);
	});

	it("the store keeps only a sane transcript", () => {
		assert.deepEqual(
			checkSegments(
				[
					{ start: 5, end: 6, text: "b" },
					{ start: 1, end: 2, text: "a", scene: "opening" },
				],
				SCENES,
			).map((s) => s.text),
			["a", "b"],
		);
		assert.throws(() => checkSegments([{ start: 1, end: 0, text: "a" }], SCENES), /start and end/);
		assert.throws(() => checkSegments([{ start: 1, end: 2, text: "a", scene: "x" }], SCENES), /not a scene/);
	});

	it("reads manifests with and without a transcript; a bad transcript keeps the scenes", () => {
		const { home, cleanup } = tempHome("helm-transcript-");
		try {
			const path = join(home, "m.json");
			writeFileSync(path, JSON.stringify({ scenes: SCENES }));
			assert.deepEqual(readManifest(path), { scenes: SCENES });
			writeFileSync(path, JSON.stringify({ scenes: SCENES, transcript: TRANSCRIPT }));
			const m = readManifest(path);
			assert.equal(m.transcript?.length, 3);
			assert.equal(m.transcriptWarning, undefined);
			writeFileSync(path, JSON.stringify({ scenes: SCENES, transcript: [{ start: 0, text: "x" }] }));
			const bad = readManifest(path);
			assert.equal(bad.scenes?.length, 2);
			assert.equal(bad.transcript, undefined);
			assert.match(bad.transcriptWarning ?? "", /transcript ignored: transcript\[0\]: start and end/);
			const vtt = join(home, "t.vtt");
			writeFileSync(vtt, VTT);
			assert.deepEqual(
				readTranscriptFile(vtt, SCENES).segments?.map((s) => s.scene),
				["opening", "prompt", "prompt"],
			);
			writeFileSync(vtt, "WEBVTT\n");
			assert.match(readTranscriptFile(vtt).warning ?? "", /no WebVTT or SRT cues/);
		} finally {
			cleanup();
		}
	});

	it("writes transcript comments and edits as timed, quoted change requests", () => {
		const version = {
			version: 1,
			video: {
				scenes: [{ ...SCENES[1], source: { file: "Film.ts", line: 383 } }],
				transcript: checkTranscript(TRANSCRIPT, SCENES).segments,
			},
		} as unknown as ArtifactVersion; // SAFETY: only `version` and `video` are read.
		const artifact = {
			id: "demo",
			title: "Demo",
			version: 1,
			agentId: "board",
			kind: "video" as const,
			versions: [version],
		};
		const mark = (transcript: VideoTranscriptMark) => ({
			t: 8.2,
			frame: 246,
			range: { start: 8.2, end: 11 },
			scene: "prompt",
			transcript,
		});
		const text = artifactCommentsMessage({
			artifact,
			comments: [
				{ version: 1, text: "Slower here.", video: mark({ segment: 2, quote: "onboarding new hires" }) },
				{
					version: 1,
					text: "",
					video: mark({
						segment: 2,
						quote: "Say we're onboarding new hires. We ask:",
						edit: "Say we're onboarding a new engineer. We ask:",
					}),
				},
				{ version: 1, text: "Keep it short.", video: mark({ segment: 2, quote: "We ask:", edit: "" }) },
			],
		});
		assert.match(
			text,
			/1\. On v1, voiceover from 0:08\.2 to 0:11\.0 \(scene prompt, Film\.ts:383, segment 3\), on "onboarding new hires":\n\n {3}Slower here\./,
		);
		assert.match(
			text,
			/2\. Transcript edit on v1: change the voiceover from 0:08\.2 to 0:11\.0 \(scene prompt, Film\.ts:383, segment 3\) from "Say we're onboarding new hires\. We ask:" to "Say we're onboarding a new engineer\. We ask:"\.\n\n3\./,
		);
		assert.match(text, /3\. Transcript edit on v1: .* to nothing \(remove it\)\.\n\n {3}Keep it short\./);
		assert.match(
			text,
			/A transcript edit gives the exact new words for that line: change the narration \(re-voice it\)/,
		);
	});
});

describe("supervisor: video transcripts", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness | undefined;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-transcript-"));
	});
	afterEach(async () => {
		await h?.close();
		h = undefined;
		cleanup();
	});

	function fakeMp4(): Buffer {
		const b = Buffer.alloc(64);
		b.writeUInt32BE(24, 0);
		b.write("ftypisom", 4, "latin1");
		return b;
	}

	async function setup() {
		const poster = join(home, "poster-src.jpg");
		writeFileSync(poster, jpeg(16, 9));
		const ffmpeg = join(home, "fake-ffmpeg");
		writeFileSync(ffmpeg, `#!/bin/sh\nfor last; do :; done\ncp '${poster}' "$last"\n`);
		chmodSync(ffmpeg, 0o755);
		const videoTools: VideoTools = { ffprobe: null, ffmpeg };
		const world = new FakePiWorld();
		h = await boot(home, { world, plugin: { videoTools } });
		await h.client.request("agent.create", { name: "Board", purpose: "p" });
		await waitFor(() => h?.supervisor.thread("board-agent").state === "idle");
		const { thread } = await h.client.request("thread.start", { agentId: "board", name: "Film", task: "film" });
		await waitFor(() => h?.supervisor.thread(thread.id).state === "idle");
		const mp4 = join(home, "film.mp4");
		writeFileSync(mp4, fakeMp4());
		return { h, world, mp4, workThread: await h.child("thread", thread.id) };
	}

	it("keeps the manifest's transcript, or a WebVTT file's; old videos have none", async () => {
		const { workThread, mp4 } = await setup();
		const manifest = join(home, "scenes.json");
		writeFileSync(manifest, JSON.stringify({ scenes: SCENES, transcript: TRANSCRIPT }));
		const r = await workThread.request("artifact.publish", { title: "Demo", kind: "video", path: mp4, manifest });
		assert.deepEqual(
			r.version.video?.transcript?.map((s) => s.start),
			[0.3, 0.5, 8.2],
		);
		const kept = JSON.parse(readFileSync(join(home, "agents/board/drive/artifacts/demo/v1.scenes.json"), "utf8"));
		assert.equal(kept.transcript.length, 3);

		const vtt = join(home, "narration.vtt");
		writeFileSync(vtt, VTT);
		writeFileSync(manifest, JSON.stringify({ scenes: SCENES }));
		const r2 = await workThread.request("artifact.publish", {
			id: "demo",
			title: "Demo",
			kind: "video",
			path: mp4,
			manifest,
			transcript: vtt,
		});
		assert.doesNotMatch(r2.warnings?.join(" ") ?? "", /transcript/);
		assert.deepEqual(r2.version.video?.transcript?.[0], {
			start: 0.3,
			end: 3.1,
			text: "Agents are great at open-ended work.",
			kind: "voiceover",
			scene: "opening",
			speaker: "Narrator",
		});

		// A transcript alone (no manifest) still makes the manifest file; none at all: no transcript.
		const r3 = await workThread.request("artifact.publish", {
			id: "demo",
			title: "Demo",
			kind: "video",
			path: mp4,
			transcript: vtt,
		});
		assert.equal(r3.version.video?.manifest, "v3.scenes.json");
		assert.equal(r3.version.video?.transcript?.length, 3);
		const r4 = await workThread.request("artifact.publish", { id: "demo", title: "Demo", kind: "video", path: mp4 });
		assert.equal(r4.version.video?.transcript, undefined);
		assert.equal(r4.version.video?.manifest, undefined);
		await assert.rejects(
			workThread.request("artifact.publish", { title: "X", kind: "markdown", body: "hi", transcript: vtt }),
			(e) => code(e) === ErrorCode.InvalidParams,
		);
	});

	it("checks transcript comments and edits, and sends them as change requests", async () => {
		const { h, world, workThread, mp4 } = await setup();
		const manifest = join(home, "scenes.json");
		writeFileSync(manifest, JSON.stringify({ scenes: SCENES, transcript: TRANSCRIPT }));
		await workThread.request("artifact.publish", { title: "Demo", kind: "video", path: mp4, manifest });
		const base = { agentId: "board", id: "demo" };
		const mark = (transcript: VideoTranscriptMark) => ({
			t: 8.2,
			frame: 246,
			range: { start: 8.2, end: 11 },
			scene: "prompt",
			transcript,
		});
		const c1 = await h.client.request("artifact.saveComment", {
			...base,
			comment: { id: "c1", version: 1, text: "Slower.", video: mark({ segment: 2, quote: "onboarding new hires" }) },
		});
		assert.deepEqual(c1.comment.video?.transcript, { segment: 2, quote: "onboarding new hires" });
		const edit = (text: string) =>
			h.client.request("artifact.saveComment", {
				...base,
				comment: {
					id: "c2",
					version: 1,
					text: "",
					video: mark({ segment: 2, quote: TRANSCRIPT[0]?.text ?? "", edit: text }),
				},
			});
		const e1 = await edit("Say we're onboarding Ada. We ask:");
		assert.equal(e1.comment.text, "");
		// Editing the draft again replaces the new text.
		const e2 = await edit("Say we're onboarding a new engineer. We ask:");
		assert.equal(e2.comment.video?.transcript?.edit, "Say we're onboarding a new engineer. We ask:");
		for (const bad of [
			{ segment: 9, quote: "x" },
			{ segment: 2, quote: "not said" },
			{ segment: 2, last: 1, quote: "We ask:" },
			{ segment: 0, last: 2, quote: "work.", edit: "x" },
			{ segment: 2, quote: TRANSCRIPT[0]?.text ?? "", edit: TRANSCRIPT[0]?.text },
		] as VideoTranscriptMark[])
			await assert.rejects(
				h.client.request("artifact.saveComment", {
					...base,
					comment: { id: "bad", version: 1, text: "x", video: mark(bad) },
				}),
				(e) => code(e) === ErrorCode.InvalidParams,
				JSON.stringify(bad),
			);
		// A comment still needs text; a question cannot be an edit.
		await assert.rejects(
			h.client.request("artifact.saveComment", {
				...base,
				comment: { id: "bad", version: 1, text: "", video: mark({ segment: 2, quote: "We ask:" }) },
			}),
			(e) => code(e) === ErrorCode.InvalidParams,
		);
		await assert.rejects(
			h.client.request("artifact.saveComment", {
				...base,
				comment: {
					id: "bad",
					version: 1,
					text: "?",
					kind: "question",
					video: mark({ segment: 2, quote: "We ask:", edit: "x" }),
				},
			}),
			(e) => code(e) === ErrorCode.InvalidParams,
		);

		await h.client.request("artifact.sendComments", base);
		const got = await waitFor(() =>
			world.children.flatMap((c) => c.received).find((m) => m.text.startsWith("[helm] The user left 2 comments")),
		);
		assert.match(
			got.text,
			/1\. On v1, voiceover from 0:08\.2 to 0:11\.0 \(scene prompt, segment 3\), on "onboarding new hires":\n\n {3}Slower\./,
		);
		assert.match(
			got.text,
			/2\. Transcript edit on v1: change the voiceover from 0:08\.2 to 0:11\.0 \(scene prompt, segment 3\) from "Say we're onboarding new hires\. We ask:" to "Say we're onboarding a new engineer\. We ask:"\./,
		);
		assert.match(got.text, /re-voice it/);
	});
});
