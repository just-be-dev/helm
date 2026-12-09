/**
 * The app's per-event sounds: `app.soundMap` through `settings.setApp` / `settings.get`, and the
 * user's imported sounds (`settings.importSound`, `renameSound`, `deleteSound`) in `~/.helm/sounds/`.
 */

import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { HelmClient } from "../../src/client/index.ts";
import { defaultSettingsPlugin } from "../../src/daemon/settings/index.ts";
import { readWav, soundFileName, tidyWav, writeWav } from "../../src/daemon/settings/sounds.ts";
import { cleanSoundMap, resolveConfig } from "../../src/protocol/config.ts";
import { tempHome } from "../helpers.ts";
import { boot, type Harness } from "../supervisor/harness.ts";

/** A 0.2 s mono 440 Hz tone at 44.1 kHz with 0.1 s of silence on both ends. */
function toneWav(): Buffer {
	const rate = 44_100;
	const samples = new Float32Array(Math.round(rate * 0.4));
	for (let i = Math.round(rate * 0.1); i < Math.round(rate * 0.3); i++)
		samples[i] = 0.9 * Math.sin((i / rate) * 440 * 2 * Math.PI);
	return writeWav({ channels: 1, rate, samples });
}

describe("settings: sound map in config", () => {
	it("keeps well-formed entries and drops the rest", () => {
		assert.deepEqual(
			cleanSoundMap({
				sent: { sound: "none" },
				reply: { sound: "pop-high", volume: 0.5 },
				panel: { volume: 7, enabled: true },
				needsYou: { enabled: "no" },
				bad: "click",
				run: { sound: "" },
			}),
			{ sent: { sound: "none" }, reply: { sound: "pop-high", volume: 0.5 }, panel: { enabled: true } },
		);
	});

	it("defaults to an empty map and reads one from config.json", () => {
		assert.deepEqual(resolveConfig({}).config.app.soundMap, {});
		const { config, warnings } = resolveConfig({ app: { soundMap: { sent: { sound: "system:Tink" } } } });
		assert.deepEqual(config.app.soundMap, { sent: { sound: "system:Tink" } });
		assert.deepEqual(warnings, []);
	});
});

describe("settings: imported sound files", () => {
	it("names are file-safe", () => {
		assert.equal(soundFileName("  my/bell:\u0007 one  "), "my-bell-- one");
		assert.equal(soundFileName("..hidden"), "hidden");
		assert.throws(() => soundFileName("   "), /needs a name/);
	});

	it("trims silence and normalizes the peak", () => {
		const pcm = readWav(tidyWav(toneWav()) as Buffer);
		assert.ok(pcm);
		const seconds = pcm.samples.length / pcm.rate;
		assert.ok(seconds > 0.19 && seconds < 0.22, `trimmed to ${seconds}s`);
		const peak = pcm.samples.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
		assert.ok(Math.abs(peak - 0.5) < 0.01, `peak ${peak}`);
		assert.equal(tidyWav(writeWav({ channels: 1, rate: 8000, samples: new Float32Array(800) })), undefined);
		assert.equal(tidyWav(Buffer.from("not a wav")), undefined);
	});
});

describe("settings: sounds over the API", () => {
	let tmp: { home: string; cleanup: () => void };
	let h: Harness | undefined;
	let cli: HelmClient;
	beforeEach(async () => {
		tmp = tempHome();
		h = await boot(tmp.home, { plugins: [defaultSettingsPlugin] });
		cli = await HelmClient.connect({
			socketPath: h.daemon.paths.socket,
			hello: { role: "cli", client: { name: "test" } },
			backoff: { initialMs: 20, maxMs: 100 },
		});
		h.clients.push(cli);
	});
	afterEach(async () => {
		await h?.close();
		h = undefined;
		tmp.cleanup();
	});

	it("round-trips the sound map, and {} resets it", async () => {
		const before = await cli.request("settings.get", {});
		assert.deepEqual(before.soundMap, {});
		assert.deepEqual(before.userSounds, []);
		const map = { sent: { sound: "none" }, commandOk: { sound: "chime-two", volume: 0.6 }, panel: { enabled: true } };
		const r = await cli.request("settings.setApp", { soundMap: map });
		assert.deepEqual(r.soundMap, map);
		assert.deepEqual((await cli.request("settings.get", {})).soundMap, map);
		const file = JSON.parse(readFileSync(join(tmp.home, "config.json"), "utf8"));
		assert.deepEqual(file.app.soundMap, map);
		// Other app settings stay.
		await cli.request("settings.setApp", { soundVolume: "high" });
		assert.deepEqual((await cli.request("settings.get", {})).soundMap, map);
		const reset = await cli.request("settings.setApp", { soundMap: {} });
		assert.deepEqual(reset.soundMap, {});
		assert.equal(reset.soundVolume, "high");
		assert.equal(JSON.parse(readFileSync(join(tmp.home, "config.json"), "utf8")).app.soundMap, undefined);
	});

	it("imports, renames and deletes a sound, keeping the map pointed at it", async () => {
		const source = join(tmp.home, "Bell.wav");
		writeFileSync(source, toneWav());
		const r = await cli.request("settings.importSound", { path: source });
		assert.equal(r.imported, "user:Bell.wav");
		assert.deepEqual(
			r.userSounds?.map((s) => [s.id, s.name]),
			[["user:Bell.wav", "Bell"]],
		);
		const path = r.userSounds?.[0]?.path ?? "";
		assert.equal(path, join(tmp.home, "sounds", "Bell.wav"));
		assert.ok(readWav(readFileSync(path)), "stored as a 16-bit WAV");
		// A second import of the same name gets a free one.
		assert.equal((await cli.request("settings.importSound", { path: source })).imported, "user:Bell 2.wav");

		await cli.request("settings.setApp", { soundMap: { reply: { sound: "user:Bell.wav", volume: 0.8 } } });
		const renamed = await cli.request("settings.renameSound", { id: "user:Bell.wav", name: "Ding" });
		assert.deepEqual(
			renamed.userSounds?.map((s) => s.name),
			["Bell 2", "Ding"],
		);
		assert.deepEqual(renamed.soundMap, { reply: { sound: "user:Ding.wav", volume: 0.8 } });

		const deleted = await cli.request("settings.deleteSound", { id: "user:Ding.wav" });
		assert.deepEqual(
			deleted.userSounds?.map((s) => s.name),
			["Bell 2"],
		);
		assert.deepEqual(deleted.soundMap, { reply: { volume: 0.8 } });
		assert.ok(!existsSync(join(tmp.home, "sounds", "Ding.wav")));
	});

	it("refuses what is not a sound", async () => {
		const text = join(tmp.home, "notes.txt");
		writeFileSync(text, "hi");
		await assert.rejects(cli.request("settings.importSound", { path: text }), /not a sound file/);
		await assert.rejects(cli.request("settings.importSound", { path: "rel.wav" }), /absolute/);
		await assert.rejects(cli.request("settings.deleteSound", { id: "user:../config.json" }), /not found/);
		await assert.rejects(cli.request("settings.renameSound", { id: "user:x.wav", name: "y" }), /not found/);
	});
});
