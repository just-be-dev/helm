/** `helm doctor`'s video lines: Bun, FFmpeg, the corte pin and the speech model, and `--fix`. */

import assert from "node:assert/strict";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { CliIO } from "../../src/cli/io.ts";
import { fixVideo, videoChecks } from "../../src/cli/video.ts";
import type { VideoEnsureCorteResult } from "../../src/protocol/video.ts";
import { tempHome, testEnv } from "../helpers.ts";

describe("doctor video checks", () => {
	let home: string;
	let cleanup: () => void;
	let io: CliIO & { err: string[] };
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-doctor-video-"));
		const bin = join(home, "bin");
		mkdirSync(bin);
		const err: string[] = [];
		io = {
			env: { ...testEnv(home), PATH: bin, CORTE_CACHE: join(home, "cache") },
			stdout: () => {},
			stderr: (t) => err.push(t),
			readStdin: async () => "",
			err,
		};
	});
	afterEach(() => cleanup());

	it("warns, with the fix, when nothing is installed", async () => {
		const checks = await videoChecks(io);
		const by = Object.fromEntries(checks.map((c) => [c.name, c]));
		assert.equal(by.bun?.level, "warn");
		assert.match(by.bun?.detail ?? "", /brew install/);
		assert.equal(by.ffmpeg?.level, "warn");
		assert.match(by.ffmpeg?.detail ?? "", /brew install ffmpeg/);
		assert.equal(by.corte?.level, "warn");
		assert.match(by.corte?.detail ?? "", /helm doctor --fix/);
		assert.equal(by["speech model"]?.level, "warn");
	});

	it("is happy with Bun and FFmpeg on PATH and the model in corte's cache", async () => {
		const bin = join(home, "bin");
		writeFileSync(join(bin, "bun"), "#!/bin/sh\necho 1.4.5\n");
		writeFileSync(join(bin, "ffmpeg"), "#!/bin/sh\necho ffmpeg version 8.0\n");
		chmodSync(join(bin, "bun"), 0o755);
		chmodSync(join(bin, "ffmpeg"), 0o755);
		mkdirSync(join(home, "cache", "models", "kokoro-1939ad2"), { recursive: true });
		const by = Object.fromEntries((await videoChecks(io)).map((c) => [c.name, c]));
		assert.equal(by.bun?.level, "ok");
		assert.equal(by.ffmpeg?.detail, "ffmpeg version 8.0");
		assert.equal(by["speech model"]?.level, "ok");
	});

	it("--fix waits while helmd installs and reports failures", async () => {
		const base: VideoEnsureCorteResult = {
			dir: "d",
			version: "0.2.0",
			nodeModules: "n",
			skills: "s",
			ready: false,
			installed: false,
		};
		const fake = (answers: VideoEnsureCorteResult[]) => {
			const state = { calls: 0, closed: false };
			return {
				state,
				connect: async () => ({
					ensure: async () => answers[state.calls++] ?? base,
					close: async () => {
						state.closed = true;
					},
				}),
			};
		};
		const installing = fake([
			{ ...base, installing: true },
			{ ...base, installing: true },
			{ ...base, ready: true, installed: true },
		]);
		const ok = await fixVideo(io, { connect: installing.connect });
		assert.deepEqual(ok, { name: "fix corte", level: "ok", detail: "installed corte-video 0.2.0" });
		assert.equal(installing.state.calls, 3);
		assert.ok(installing.state.closed);
		assert.match(io.err.join(""), /Installing corte/);

		const ready = await fixVideo(io, { connect: fake([{ ...base, ready: true }]).connect });
		assert.equal(ready.detail, "corte was ready already");
		const failed = await fixVideo(io, { connect: fake([{ ...base, problems: ["no network"] }]).connect });
		assert.deepEqual([failed.level, failed.detail], ["fail", "no network"]);
		const down = await fixVideo(io, {
			connect: async () => {
				throw new Error("no socket");
			},
		});
		assert.match(down.detail, /helmd is not reachable: no socket/);
	});
});
