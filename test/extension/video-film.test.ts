/**
 * Corte films: the timeline adapter (on a recorded `corte timeline --json` of Helm's starter),
 * source-line matching, and `artifact_publish` with `film` against a fake corte and a fake helmd.
 */

import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { HelmClient } from "../../src/client/index.ts";
import { artifactPublish } from "../../src/extension/agent/artifact-tool.ts";
import {
	type CorteTimeline,
	isCorteTimeline,
	lineSources,
	type SourceFile,
	sceneId,
	shotSource,
	sourceFiles,
	speakerName,
	timelineToManifest,
} from "../../src/extension/agent/video/corte.ts";
import { ensureCorte, linkToolchain, STARTER_DIR } from "../../src/extension/agent/video/film.ts";
import type { VideoEnsureCorteResult } from "../../src/protocol/video.ts";
import { tempHome } from "../helpers.ts";

const FIXTURE = new URL("../fixtures/corte/starter-timeline.json", import.meta.url);
const timeline = JSON.parse(readFileSync(FIXTURE, "utf8")) as CorteTimeline;

describe("corte adapter", () => {
	it("turns the starter's timeline into scenes and a transcript with source lines", () => {
		assert.ok(isCorteTimeline(timeline));
		const manifest = timelineToManifest(timeline, sourceFiles(STARTER_DIR));
		const film = readFileSync(join(STARTER_DIR, "Film.ts"), "utf8").split("\n");
		const lineOf = (needle: string) => film.findIndex((l) => l.includes(needle)) + 1;
		assert.deepEqual(manifest.scenes, [
			{
				id: "opening",
				name: "Opening",
				start: 0,
				end: 4.231,
				source: { file: "Film.ts", line: lineOf('key: "Opening"') },
			},
			{
				id: "point",
				name: "Point",
				start: 4.231,
				end: 9.471,
				source: { file: "Film.ts", line: lineOf('fade("Point")') },
			},
			{
				id: "close",
				name: "Close",
				start: 9.471,
				end: 12.903,
				source: { file: "Film.ts", line: lineOf('fade("Close")') },
			},
		]);
		assert.deepEqual(
			manifest.transcript?.map((s) => [s.scene, s.speaker, s.kind, s.start]),
			[
				["opening", "Narrator", "voiceover", 0.6],
				["point", "Narrator", "voiceover", 4.531],
				["point", "Narrator", "voiceover", 6.517],
				["close", "Narrator", "voiceover", 9.771],
			],
		);
		assert.equal(manifest.transcript?.[2]?.text, "The shot lasts as long as its lines.");
	});

	it("finds each line by its literal text, in film order, and none for a computed line", () => {
		const files: SourceFile[] = [
			{
				file: "Film.ts",
				text: [
					'say("Hello.");', // 1
					"say('It\\'s here.');", // 2
					"say(`Hello.`);", // 3
					// biome-ignore lint/suspicious/noTemplateCurlyInString: source text with a template literal.
					"say(`Count ${n}.`);", // 4
				].join("\n"),
			},
			{ file: "parts/more.ts", text: 'narrator.say("Bye.")' },
		];
		assert.deepEqual(lineSources(["Hello.", "It's here.", "Hello.", "Hello.", "Count 3.", "Bye.", ""], files), [
			{ file: "Film.ts", line: 1 },
			{ file: "Film.ts", line: 2 },
			{ file: "Film.ts", line: 3 },
			{ file: "Film.ts", line: 3 }, // a third repeat keeps the last hit
			undefined,
			{ file: "parts/more.ts", line: 1 },
			undefined,
		]);
	});

	it("finds a shot by its key or, keyless, by its view; slugs keys; names speakers", () => {
		const files: SourceFile[] = [
			{ file: "Film.ts", text: 'yield* Film.shot(Title, open, { key: "Intro" });\nyield* Film.shot(Browser, demo);' },
		];
		assert.deepEqual(shotSource("Intro", "Title", files), { file: "Film.ts", line: 1 });
		assert.deepEqual(shotSource("Browser", "Browser", files), { file: "Film.ts", line: 2 });
		assert.equal(shotSource("Missing", "Title", files), undefined);
		assert.equal(sceneId("BrowserDemo 2"), "browser-demo-2");
		assert.equal(sceneId("…"), "shot");
		assert.equal(speakerName("demo/Narrator"), "Narrator");
		assert.equal(speakerName(undefined), undefined);
	});

	it("keeps scene ids unique and drops empty lines", () => {
		const m = timelineToManifest({
			video: { width: 10, height: 10, fps: 30, durationInFrames: 60 },
			shots: [
				{ key: "A", startSeconds: 0, endSeconds: 1 },
				{ key: "a", startSeconds: 1, endSeconds: 2 },
			],
			sounds: [{ role: "dialogue", text: " ", startSeconds: 0.1, endSeconds: 0.5 }],
		});
		assert.deepEqual(
			m.scenes.map((s) => s.id),
			["a", "a-2"],
		);
		assert.equal(m.transcript, undefined);
	});
});

describe("artifact_publish with film", () => {
	let home: string;
	let cleanup: () => void;
	let toolchain: string;
	let corte: VideoEnsureCorteResult;
	let filmPath: string;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-film-"));
		toolchain = join(home, "tools", "corte");
		mkdirSync(join(toolchain, "node_modules"), { recursive: true });
		mkdirSync(join(toolchain, "bin"), { recursive: true });
		// A fake corte: `render` writes the mp4 and a progress line, `timeline --json` prints the fixture.
		const command = join(toolchain, "bin", "corte");
		writeFileSync(
			command,
			`#!/bin/sh
case "$1" in
render) mkdir -p out && printf 'mp4' > out/film.mp4 && echo "Drew 10/10 frames · 100%" >&2 && { [ -z "$FAKE_VOICE" ] || printf '%s' "$FAKE_VOICE" > out/voice.helm.json; } ;;
timeline) cat '${FIXTURE.pathname}' ;;
*) exit 2 ;;
esac
`,
		);
		chmodSync(command, 0o755);
		const fakeBin = join(home, "fake-bin");
		mkdirSync(fakeBin);
		writeFileSync(join(fakeBin, "ffmpeg"), "#!/bin/sh\necho ffmpeg version 8\n");
		chmodSync(join(fakeBin, "ffmpeg"), 0o755);
		filmPath = `${fakeBin}:${process.env.PATH ?? ""}`;
		corte = {
			dir: toolchain,
			version: "0.2.0",
			nodeModules: join(toolchain, "node_modules"),
			skills: join(toolchain, "node_modules", "corte-video", "skills"),
			ready: true,
			installed: false,
			command,
		};
	});
	afterEach(() => cleanup());

	function tool(ensure: () => VideoEnsureCorteResult[], extraEnv: NodeJS.ProcessEnv = {}) {
		const published: unknown[] = [];
		const answers = ensure();
		const client = {
			async request(method: string, params: unknown) {
				if (method === "video.ensureCorte") return answers.shift() ?? corte;
				if (method === "artifact.publish") {
					published.push(params);
					return {
						artifact: { id: "launch", title: "Launch" },
						version: { version: 1 },
						link: "helm://artifact/launch",
					};
				}
				throw new Error(`unexpected ${method}`);
			},
		};
		const t = artifactPublish({
			// SAFETY: the tool calls only `request`, which the fake implements for its two methods.
			client: async () => client as unknown as HelmClient,
			drivePath: async () => join(home, "drive"),
			film: { env: { ...process.env, PATH: filmPath, FAKE_VOICE: "", ...extraEnv } },
		});
		return { t, published };
	}

	// biome-ignore lint/suspicious/noExplicitAny: the tool's execute context is not needed here.
	const run = (t: ReturnType<typeof artifactPublish>, params: any, updates: string[] = []) =>
		// biome-ignore lint/suspicious/noExplicitAny: see above.
		t.execute("call", params, undefined, (u) => updates.push((u.content[0] as any)?.text ?? ""), undefined as any);

	it("sets an empty directory up from the starter, then renders and publishes with a manifest", async () => {
		const { t, published } = tool(() => [{ ...corte, ready: false, installing: true }]);
		const updates: string[] = [];
		const first = await run(t, { kind: "video", title: "Launch", film: "films/launch" }, updates);
		const dir = join(home, "drive", "films", "launch");
		assert.match((first.content[0] as { text: string }).text, /Nothing published/);
		assert.ok(existsSync(join(dir, "Film.ts")));
		assert.equal(readlinkSync(join(dir, "node_modules")), corte.nodeModules);
		assert.equal(published.length, 0);
		assert.match(updates.join("\n"), /installing corte/);

		const second = await run(t, { kind: "video", title: "Launch", film: "films/launch" }, updates);
		assert.match((second.content[0] as { text: string }).text, /took 3 scenes and 4 transcript lines/);
		assert.ok(updates.some((u) => u.includes("Drew 10/10")));
		assert.equal(published.length, 1);
		const request = published[0] as { path: string; manifest: string; kind: string };
		assert.equal(request.path, join(dir, "out", "film.mp4"));
		assert.equal(request.manifest, join(dir, "out", "manifest.helm.json"));
		const manifest = JSON.parse(readFileSync(request.manifest, "utf8"));
		assert.deepEqual(
			manifest.scenes.map((s: { id: string }) => s.id),
			["opening", "point", "close"],
		);
		assert.equal(manifest.transcript[0].source, undefined, "segments carry no source; scenes do");
	});

	it("says what narrated the film: the clone's new lines, or the fallback to Kokoro as a warning", async () => {
		const dir = join(home, "drive", "films", "voice");
		const film = { kind: "video", title: "Voice", film: "films/voice" };
		await run(tool(() => []).t, film);
		assert.match(readFileSync(join(dir, "Film.ts"), "utf8"), /Narrator\.toLayer\(helmVoice\(\)\)/);

		const clone = JSON.stringify({
			voice: "me",
			engine: "omnivoice",
			takes: 3,
			generated: [
				{ text: "a", seconds: 10, similarity: 0.8 },
				{ text: "b", seconds: 6, similarity: 0.7 },
			],
		});
		const said = await run(tool(() => [], { FAKE_VOICE: clone }).t, film);
		const text = (said.content[0] as { text: string }).text;
		assert.match(
			text,
			/cloned voice "me" \(OmniVoice\): 2 new line\(s\) in 16 s \(8\.0 s a line, best of 3 takes, likeness 0\.75\)/,
		);
		assert.doesNotMatch(text, /Warnings/);

		const fallback = JSON.stringify({
			voice: "kokoro",
			engine: "kokoro",
			warning: 'the voice "me" is not set up',
			generated: [],
		});
		const warned = await run(tool(() => [], { FAKE_VOICE: fallback }).t, film);
		assert.match(
			(warned.content[0] as { text: string }).text,
			/Warnings: voice: the voice "me" is not set up; narrated with Kokoro am_michael instead/,
		);

		// A render without the report (a film that names its own voice) says nothing about the voice.
		const plain = await run(tool(() => []).t, film);
		assert.doesNotMatch((plain.content[0] as { text: string }).text, /Narrated/);
	});

	it("refuses film with a path or another kind, and says how to fix an install that failed", async () => {
		const { t } = tool(() => [{ ...corte, ready: false, command: undefined, problems: ["bun install failed"] }]);
		await assert.rejects(run(t, { kind: "video", title: "x", film: "f", path: "a.mp4" }), /give no path/);
		await assert.rejects(run(t, { kind: "image", title: "x", film: "f" }), /film goes with kind video/);
		await assert.rejects(run(t, { kind: "video", title: "x", film: "f" }), /bun install failed.*helm doctor --fix/);
	});

	it("passes an inline manifest through instead of resolving it as a path", async () => {
		const { t, published } = tool(() => []);
		const manifest = '{"scenes":[]}';
		await run(t, { kind: "video", title: "x", path: "/tmp/a.mp4", manifest });
		assert.equal((published[0] as { manifest: string }).manifest, manifest);
	});

	it("relinks a stale node_modules link and leaves a real directory alone", () => {
		const dir = join(home, "film");
		mkdirSync(dir);
		symlinkSync(join(home, "elsewhere"), join(dir, "node_modules"));
		assert.equal(linkToolchain(dir, corte.nodeModules), undefined);
		assert.equal(readlinkSync(join(dir, "node_modules")), corte.nodeModules);
		const own = join(home, "own");
		mkdirSync(join(own, "node_modules"), { recursive: true });
		assert.match(linkToolchain(own, corte.nodeModules) ?? "", /a second corte-video/);
	});

	it("keeps asking helmd while it installs, up to the deadline", async () => {
		let calls = 0;
		const done = await ensureCorte(async () => ({ ...corte, ready: ++calls >= 3, installing: calls < 3 }));
		assert.equal(calls, 3);
		assert.equal(done.ready, true);
		let t = 0;
		const late = await ensureCorte(async () => ({ ...corte, ready: false, installing: true }), {
			timeoutMs: 10,
			now: () => (t += 6),
		});
		assert.equal(late.installing, true);
	});
});
