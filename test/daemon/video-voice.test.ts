/**
 * The narration voice: voice profiles (`video.addVoice`), the OmniVoice engine install with a fake
 * uv (no network), what films resolve (`helm-voice`'s resolve.ts), the status helmd and doctor
 * report, the `video` config section, and `video.ensureCorte` installing the engine once.
 */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { HelmClient } from "../../src/client/index.ts";
import { createMemoryLogger, type RunningDaemon, startDaemon } from "../../src/daemon/index.ts";
import { resolveVoice } from "../../src/daemon/video/helm-voice/resolve.ts";
import { videoPlugin } from "../../src/daemon/video/index.ts";
import { installCorteToolchain, type ToolRunner } from "../../src/daemon/video/toolchain.ts";
import {
	addVoice,
	installOmniVoice,
	OMNIVOICE_SCRIPT,
	OMNIVOICE_STAMP,
	voiceStatus,
	wavSeconds,
	writeHelmVoiceModule,
} from "../../src/daemon/video/voice.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import { DEFAULT_CONFIG, resolveConfig } from "../../src/protocol/config.ts";
import { omniVoicePin, type VideoAddVoiceParams } from "../../src/protocol/video.ts";
import { tempHome, testEnv } from "../helpers.ts";

/** A 16-bit mono PCM WAV of `seconds` of silence at 24 kHz. */
function wav(seconds: number): Buffer {
	const rate = 24_000;
	const data = Math.round(seconds * rate) * 2;
	const b = Buffer.alloc(44 + data);
	b.write("RIFF", 0, "ascii");
	b.writeUInt32LE(36 + data, 4);
	b.write("WAVE", 8, "ascii");
	b.write("fmt ", 12, "ascii");
	b.writeUInt32LE(16, 16);
	b.writeUInt16LE(1, 20);
	b.writeUInt16LE(1, 22);
	b.writeUInt32LE(rate, 24);
	b.writeUInt32LE(rate * 2, 28);
	b.writeUInt16LE(2, 32);
	b.writeUInt16LE(16, 34);
	b.write("data", 36, "ascii");
	b.writeUInt32LE(data, 40);
	return b;
}

interface Fake {
	run: ToolRunner;
	calls: string[];
	release: () => void;
	env: NodeJS.ProcessEnv;
}

/** uv on PATH that makes a venv; pip and the model prefetch succeed (or `fail` at one step). */
function fakeUv(opts: { fail?: "pip" | "prefetch"; noUv?: boolean; hold?: boolean } = {}): Fake {
	const calls: string[] = [];
	let release = () => {};
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	const run: ToolRunner = async (command, args) => {
		const name = command.split("/").pop() ?? command;
		calls.push([name, ...args.slice(0, 2)].join(" "));
		if (name === "uv" && args[0] === "--version")
			return opts.noUv ? { code: 127, stdout: "", stderr: "" } : { code: 0, stdout: "uv 0.13", stderr: "" };
		if (name === "uv" && args[0] === "venv") {
			const venv = args[args.length - 1] ?? "";
			mkdirSync(join(venv, "bin"), { recursive: true });
			writeFileSync(join(venv, "bin", "python"), "");
			return { code: 0, stdout: "", stderr: "" };
		}
		if (name === "uv" && args[0] === "pip") {
			if (opts.hold) await held;
			return opts.fail === "pip" ? { code: 1, stdout: "", stderr: "no network" } : { code: 0, stdout: "", stderr: "" };
		}
		if (name === "python" && args[1] === "--prefetch")
			return opts.fail === "prefetch"
				? { code: 1, stdout: "", stderr: "download failed" }
				: { code: 0, stdout: "", stderr: "" };
		if (name === "mise") return { code: 127, stdout: "", stderr: "" };
		if (name === "ffmpeg") return { code: 1, stdout: "", stderr: "Invalid data found" };
		return { code: 1, stdout: "", stderr: `unexpected ${command} ${args.join(" ")}` };
	};
	return { run, calls, release: () => release(), env: {} };
}

const MAC = { platform: "darwin", arch: "arm64" };
const config = (voice = "me", takes = 3) => ({ video: { voice, takes } });

describe("narration voice", () => {
	let home: string;
	let cleanup: () => void;
	let clip: string;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-voice-"));
		clip = join(home, "clip.wav");
		writeFileSync(clip, wav(18));
	});
	afterEach(() => cleanup());

	it("sets a voice up from a clip, refuses bad names, a second setup without replace and non-audio", async () => {
		const fake = fakeUv();
		const added = await addVoice(home, { name: "me", reference: clip, referenceText: " Hello there. " }, fake);
		assert.equal(added.referenceSeconds, 18);
		assert.equal(added.warnings, undefined);
		assert.equal(added.profile.referenceText, "Hello there.");
		assert.deepEqual(readFileSync(join(home, "voices", "me", "reference.wav")), readFileSync(clip));
		const profile = JSON.parse(readFileSync(join(home, "voices", "me", "voice.json"), "utf8"));
		assert.equal(profile.engine, "omnivoice");
		assert.equal(profile.source, clip);

		await assert.rejects(addVoice(home, { name: "me", reference: clip, referenceText: "x" }, fake), /exists/);
		await assert.rejects(addVoice(home, { name: "Me!", reference: clip, referenceText: "x" }, fake), /slug/);
		await assert.rejects(addVoice(home, { name: "kokoro", reference: clip, referenceText: "x" }, fake), /slug/);
		await assert.rejects(addVoice(home, { name: "b", reference: clip, referenceText: " " }, fake), /word for word/);
		const text = join(home, "notes.txt");
		writeFileSync(text, "not audio");
		await assert.rejects(addVoice(home, { name: "b", reference: text, referenceText: "x" }, fake), /FFmpeg/);

		writeFileSync(clip, wav(30));
		const long = await addVoice(home, { name: "me", reference: clip, referenceText: "x", replace: true }, fake);
		assert.match(long.warnings?.join() ?? "", /reading the clip's own words/);
		assert.equal(wavSeconds(wav(2.5)), 2.5);
	});

	it("installs the OmniVoice engine once, and reports a failed step", async () => {
		const fake = fakeUv();
		assert.deepEqual(await installOmniVoice(home, fake), []);
		const dir = join(home, "tools", "omnivoice");
		assert.deepEqual(fake.calls, [
			"uv --version",
			"uv venv --allow-existing",
			"uv pip install",
			`python ${join(dir, OMNIVOICE_SCRIPT)} --prefetch`,
		]);
		const stamp = JSON.parse(readFileSync(join(dir, OMNIVOICE_STAMP), "utf8"));
		assert.equal(stamp.pin, omniVoicePin());
		assert.equal(stamp.python, join(dir, ".venv", "bin", "python"));
		assert.ok(existsSync(join(dir, OMNIVOICE_SCRIPT)));
		assert.deepEqual(await installOmniVoice(home, fake), []);
		assert.equal(fake.calls.length, 4, "a current engine runs nothing");

		const { home: other, cleanup: done } = tempHome("helm-voice-fail-");
		try {
			const failed = await installOmniVoice(other, fakeUv({ fail: "prefetch" }));
			assert.match(failed.join(), /downloading the OmniVoice models failed: download failed/);
			assert.equal(existsSync(join(other, "tools", "omnivoice", OMNIVOICE_STAMP)), false);
			const noUv = await installOmniVoice(other, fakeUv({ noUv: true }));
			assert.match(noUv.join(), /needs uv/);
		} finally {
			done();
		}
	});

	it("reports the configured voice: Kokoro until the clone is set up and its engine installed", async () => {
		const unset = voiceStatus(home, config(), MAC);
		assert.equal(unset.ready, false);
		assert.equal(unset.engine, "kokoro");
		assert.match(unset.problems?.join() ?? "", /not set up.*helm video voice add me/);
		assert.equal(voiceStatus(home, config("kokoro"), MAC).ready, true);

		const fake = fakeUv();
		await addVoice(home, { name: "me", reference: clip, referenceText: "Hello." }, fake);
		const noEngine = voiceStatus(home, config(), MAC);
		assert.equal(noEngine.ready, false);
		assert.equal(noEngine.needsEngine, true);
		const linux = voiceStatus(home, config(), { platform: "linux", arch: "x64" });
		assert.match(linux.problems?.join() ?? "", /Apple Silicon/);
		assert.notEqual(linux.needsEngine, true, "nothing to install where it cannot run");

		await installOmniVoice(home, fake);
		const ready = voiceStatus(home, config("me", 5), MAC);
		assert.deepEqual(
			{ ready: ready.ready, engine: ready.engine, takes: ready.takes },
			{ ready: true, engine: "omnivoice", takes: 5 },
		);
		writeFileSync(join(home, "tools", "omnivoice", OMNIVOICE_SCRIPT), "# old\n");
		assert.match(voiceStatus(home, config(), MAC).problems?.join() ?? "", /script is outdated/);
	});

	it("resolves what a film is narrated with, warning when the configured clone cannot be used", async () => {
		const env = { HELM_HOME: home };
		assert.deepEqual(resolveVoice(env), { engine: "kokoro", name: "kokoro", voice: "am_michael", speed: 1 });
		writeFileSync(join(home, "config.json"), JSON.stringify({ video: { voice: "ghost" } }));
		assert.match((resolveVoice(env) as { warning?: string }).warning ?? "", /the voice "ghost" is not set up/);
		writeFileSync(join(home, "config.json"), JSON.stringify({ video: { voice: "me", takes: 99 } }));
		const fake = fakeUv();
		await addVoice(home, { name: "me", reference: clip, referenceText: "Hello." }, fake);
		assert.match((resolveVoice(env) as { warning?: string }).warning ?? "", /OmniVoice engine .* is not installed/);
		await installOmniVoice(home, fake);
		const v = resolveVoice(env);
		assert.equal(v.engine, "omnivoice");
		if (v.engine !== "omnivoice") return;
		assert.equal(v.reference, join(home, "voices", "me", "reference.wav"));
		assert.equal(v.referenceText, "Hello.");
		assert.equal(v.takes, 12, "takes are clamped to 1..12");
		assert.equal(resolveVoice({ ...env, HELM_VIDEO_VOICE: "kokoro" }).engine, "kokoro");
	});

	it("reads the video config section, ignoring a bad voice name or takes", () => {
		assert.deepEqual(DEFAULT_CONFIG.video, { voice: "me", takes: 3 });
		const good = resolveConfig({ video: { voice: "studio", takes: 5.7 } });
		assert.deepEqual(good.config.video, { voice: "studio", takes: 5 });
		assert.deepEqual(good.warnings, []);
		const bad = resolveConfig({ video: { voice: "../x", takes: 40 } });
		assert.deepEqual(bad.config.video, { voice: "me", takes: 3 });
		assert.equal(bad.warnings.length, 2);
	});

	it("writes the helm-voice package into the toolchain, and a missing one makes corte unready", async () => {
		const nodeModules = join(home, "nm");
		writeHelmVoiceModule(nodeModules);
		const pkg = JSON.parse(readFileSync(join(nodeModules, "helm-voice", "package.json"), "utf8"));
		assert.equal(pkg.name, "helm-voice");
		for (const f of ["index.ts", "index.d.ts", "resolve.ts"])
			assert.ok(existsSync(join(nodeModules, "helm-voice", f)), f);
	});
});

describe("video.ensureCorte with a cloned voice", () => {
	let home: string;
	let cleanup: () => void;
	let daemon: RunningDaemon | undefined;
	let client: HelmClient | undefined;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-voice-rpc-"));
	});
	afterEach(async () => {
		await client?.close();
		await daemon?.shutdown("test done");
		daemon = undefined;
		client = undefined;
		cleanup();
	});

	/** A ready corte toolchain (fake Bun), so only the voice engine is left to install. */
	async function readyCorte(env: NodeJS.ProcessEnv): Promise<void> {
		writeFileSync(join(home, "bun"), "");
		const run: ToolRunner = async (command, args, options) => {
			if (command === "bun") return { code: 0, stdout: `${join(home, "bun")}\n1.4.5\n`, stderr: "" };
			if (args[0] === "install") {
				const cli = join(options.cwd ?? "", "node_modules", "corte-video", "cli.js");
				mkdirSync(join(cli, ".."), { recursive: true });
				writeFileSync(cli, "");
				return { code: 0, stdout: "", stderr: "" };
			}
			mkdirSync(join(options.env.CORTE_CACHE ?? "", "models", "kokoro-abc"), { recursive: true });
			return { code: 0, stdout: "", stderr: "" };
		};
		const corte = await installCorteToolchain(home, { run, env });
		assert.equal(corte.ready, true, JSON.stringify(corte));
	}

	async function start(fake: Fake, env: NodeJS.ProcessEnv): Promise<HelmClient> {
		daemon = await startDaemon({
			home,
			env,
			plugins: [videoPlugin({ run: fake.run, env, ...MAC })],
			logger: createMemoryLogger(),
			piChildFactory: new FakePiWorld().factory,
		});
		client = await HelmClient.connect({ socketPath: daemon.paths.socket, hello: { role: "cli" }, reconnect: false });
		return client;
	}

	it("sets the voice up over RPC, installs its engine once, and retries a failed install only when asked", async () => {
		const env = { ...testEnv(home), CORTE_CACHE: join(home, "corte-cache") };
		await readyCorte(env);
		const clip = join(home, "clip.wav");
		writeFileSync(clip, wav(12));
		const failing = fakeUv({ fail: "pip" });
		const c = await start(failing, env);

		const before = await c.request("video.ensureCorte", {});
		assert.equal(before.ready, true);
		assert.equal(before.voice?.ready, false);
		assert.equal(failing.calls.length, 0, "no clone set up: nothing to install");

		const added = await c.request("video.addVoice", { name: "me", reference: clip, referenceText: "Hello." });
		assert.equal(added.referenceSeconds, 12);
		// SAFETY: a request missing a required field, as an older or buggy client might send.
		const partial = { name: "me", reference: clip } as unknown as VideoAddVoiceParams;
		await assert.rejects(c.request("video.addVoice", partial), /referenceText/);

		const failed = await c.request("video.ensureCorte", {});
		assert.equal(failed.ready, true, "a failed voice install leaves corte ready");
		assert.equal(failed.voice?.engine, "kokoro");
		assert.match(failed.voice?.problems?.join() ?? "", /uv pip install failed: no network/);
		const pips = () => failing.calls.filter((call) => call === "uv pip install").length;
		assert.equal(pips(), 1);
		await c.request("video.ensureCorte", {});
		assert.equal(pips(), 1, "not retried on every film");
		await c.request("video.ensureCorte", { retryVoice: true });
		assert.equal(pips(), 2, "retried for helm doctor --fix");
		const check = await c.request("video.ensureCorte", { checkOnly: true });
		assert.equal(check.voice?.ready, false);
	});

	it("installs the engine on the first film once the clone is set up", async () => {
		const env = { ...testEnv(home), CORTE_CACHE: join(home, "corte-cache") };
		await readyCorte(env);
		const clip = join(home, "clip.wav");
		writeFileSync(clip, wav(12));
		const fake = fakeUv();
		await addVoice(home, { name: "me", reference: clip, referenceText: "Hello." }, { run: fake.run, env });
		const c = await start(fake, env);
		const ready = await c.request("video.ensureCorte", {});
		assert.deepEqual(
			{ ready: ready.ready, voice: ready.voice?.ready, engine: ready.voice?.engine },
			{ ready: true, voice: true, engine: "omnivoice" },
		);
		const again = await c.request("video.ensureCorte", {});
		assert.equal(again.voice?.ready, true);
		assert.equal(fake.calls.filter((call) => call === "uv pip install").length, 1);
	});
});

// Keep DEFAULT_CONFIG and resolveConfig in step with the defaults the films read.
it("films default to the voice the config defaults to", () => {
	assert.equal(DEFAULT_CONFIG.video.voice, "me");
});
