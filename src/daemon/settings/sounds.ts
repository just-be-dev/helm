/**
 * The user's own sounds for the Helm app (`settings.importSound`, `renameSound`, `deleteSound`):
 * audio files copied into `~/.helm/sounds/`. On macOS `afconvert` turns any format it reads
 * (wav, aiff, caf, mp3, m4a) into 16-bit WAV; a 16-bit PCM WAV is then trimmed of leading and
 * trailing silence, cut to {@link MAX_SECONDS} and peak-normalized to the built-in sounds' level.
 * Without `afconvert` (Linux) a file is copied as it is, and a 16-bit WAV still gets the same pass.
 *
 * A sound's id is `user:<file name>`; its name in the pickers is the file name without the extension.
 */

import { execFile } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { invalidParams, notFound } from "../../protocol/errors.ts";
import type { UserSound } from "../../protocol/settings.ts";
import { writeFileAtomic } from "../../store/fs.ts";

export const SOUND_EXTENSIONS = [".wav", ".aiff", ".aif", ".caf", ".mp3", ".m4a"] as const;
/** Imported sounds are cut to this length: they are cues, not songs. */
export const MAX_SECONDS = 6;
/** Peak level after normalizing: about the built-in sounds' (they are at 0.3–0.5 full scale). */
const PEAK = 0.5;
const MAX_BYTES = 50 * 1024 * 1024;
const AFCONVERT = "/usr/bin/afconvert";

const isAudio = (file: string): boolean =>
	(SOUND_EXTENSIONS as readonly string[]).includes(extname(file).toLowerCase()) && !file.startsWith(".");

/** The imported sounds, by name. */
export function listUserSounds(dir: string): UserSound[] {
	let files: string[];
	try {
		files = readdirSync(dir);
	} catch {
		return [];
	}
	return files
		.filter(isAudio)
		.sort((a, b) => a.localeCompare(b))
		.map((file) => ({ id: `user:${file}`, name: basename(file, extname(file)), path: join(dir, file) }));
}

/** A name safe as a file name: no path separators or control characters, not hidden, at most 60 characters. */
export function soundFileName(name: string): string {
	const clean = name
		.replace(/[/\\:\p{Cc}]/gu, "-")
		.replace(/\s+/g, " ")
		.trim()
		.replace(/^\.+/, "")
		.slice(0, 60)
		.trim();
	if (!clean) throw invalidParams("a sound needs a name");
	return clean;
}

/** `user:<file>` → the file in `dir`; throws when it is not one of the imported sounds. */
function fileOf(dir: string, id: string): string {
	const file = id.startsWith("user:") ? id.slice(5) : "";
	if (!file || file !== basename(file) || !isAudio(file) || !existsSync(join(dir, file))) {
		throw notFound(`imported sound ${JSON.stringify(id)}`);
	}
	return file;
}

/** A file name for `stem` + `ext` that is not taken yet ("Bell", "Bell 2", …). */
function freeName(dir: string, stem: string, ext: string, except?: string): string {
	const taken = new Set(listUserSounds(dir).map((s) => s.name.toLowerCase()));
	if (except) taken.delete(basename(except, extname(except)).toLowerCase());
	let name = stem;
	for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${stem} ${n}`;
	return `${name}${ext}`;
}

const run = (cmd: string, args: string[]): Promise<void> =>
	new Promise((resolve, reject) => {
		execFile(cmd, args, { timeout: 30_000 }, (err, _out, stderr) =>
			err ? reject(new Error(String(stderr || err.message).trim())) : resolve(),
		);
	});

/** Copy `source` into `dir` as a new sound; returns it. */
export async function importSound(dir: string, source: string, name?: string): Promise<UserSound> {
	if (!isAudio(basename(source))) {
		throw invalidParams(`not a sound file: use ${SOUND_EXTENSIONS.join(", ")}`);
	}
	let size: number;
	try {
		size = statSync(source).size;
	} catch {
		throw notFound(`file ${source}`);
	}
	if (size > MAX_BYTES) throw invalidParams("that file is too big for a sound (50 MB at most)");
	mkdirSync(dir, { recursive: true });
	const stem = soundFileName(name ?? basename(source, extname(source)));
	const convert = existsSync(AFCONVERT);
	const file = freeName(dir, stem, convert ? ".wav" : extname(source).toLowerCase());
	const target = join(dir, file);
	const temp = join(dir, `.import-${process.pid}-${Date.now()}${convert ? ".wav" : extname(source)}`);
	try {
		if (convert) {
			await run(AFCONVERT, ["-f", "WAVE", "-d", "LEI16@44100", source, temp]).catch((e: Error) => {
				throw invalidParams(`could not read that sound: ${e.message}`);
			});
		} else {
			copyFileSync(source, temp);
		}
		const tidy = extname(temp) === ".wav" ? tidyWav(readFileSync(temp)) : undefined;
		if (tidy) writeFileAtomic(target, tidy);
		else renameSync(temp, target);
	} finally {
		rmSync(temp, { force: true });
	}
	return { id: `user:${file}`, name: basename(file, extname(file)), path: target };
}

/** Rename an imported sound; returns its new id. */
export function renameSound(dir: string, id: string, name: string): UserSound {
	const file = fileOf(dir, id);
	const next = freeName(dir, soundFileName(name), extname(file), file);
	if (next !== file) renameSync(join(dir, file), join(dir, next));
	return { id: `user:${next}`, name: basename(next, extname(next)), path: join(dir, next) };
}

export function deleteSound(dir: string, id: string): void {
	rmSync(join(dir, fileOf(dir, id)));
}

interface Pcm {
	channels: number;
	rate: number;
	/** Interleaved samples, -1..1. */
	samples: Float32Array;
}

/** A 16-bit PCM WAV's samples, or undefined for any other WAV. */
export function readWav(buf: Buffer): Pcm | undefined {
	if (buf.length < 12 || buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") return;
	let fmt: { format: number; channels: number; rate: number; bits: number } | undefined;
	for (let at = 12; at + 8 <= buf.length; ) {
		const id = buf.toString("ascii", at, at + 4);
		const len = buf.readUInt32LE(at + 4);
		const body = at + 8;
		if (id === "fmt " && len >= 16) {
			fmt = {
				format: buf.readUInt16LE(body),
				channels: buf.readUInt16LE(body + 2),
				rate: buf.readUInt32LE(body + 4),
				bits: buf.readUInt16LE(body + 14),
			};
		} else if (id === "data") {
			if (!fmt || (fmt.format !== 1 && fmt.format !== 0xfffe) || fmt.bits !== 16 || fmt.channels < 1) return;
			const end = Math.min(buf.length, body + len);
			const samples = new Float32Array(Math.floor((end - body) / 2));
			for (let i = 0; i < samples.length; i++) samples[i] = buf.readInt16LE(body + i * 2) / 32768;
			return { channels: fmt.channels, rate: fmt.rate, samples };
		}
		at = body + len + (len % 2);
	}
	return;
}

export function writeWav({ channels, rate, samples }: Pcm): Buffer {
	const data = Buffer.alloc(samples.length * 2);
	for (let i = 0; i < samples.length; i++) {
		data.writeInt16LE(Math.round(Math.max(-1, Math.min(1, samples[i] ?? 0)) * 32767), i * 2);
	}
	const head = Buffer.alloc(44);
	head.write("RIFF", 0);
	head.writeUInt32LE(36 + data.length, 4);
	head.write("WAVEfmt ", 8);
	head.writeUInt32LE(16, 16);
	head.writeUInt16LE(1, 20);
	head.writeUInt16LE(channels, 22);
	head.writeUInt32LE(rate, 24);
	head.writeUInt32LE(rate * channels * 2, 28);
	head.writeUInt16LE(channels * 2, 32);
	head.writeUInt16LE(16, 34);
	head.write("data", 36);
	head.writeUInt32LE(data.length, 40);
	return Buffer.concat([head, data]);
}

/**
 * Trim silence (below -54 dB) at both ends, cut to {@link MAX_SECONDS} with a short fade, and
 * scale the peak to {@link PEAK}. Undefined when `buf` is not a 16-bit PCM WAV, or is silent.
 */
export function tidyWav(buf: Buffer): Buffer | undefined {
	const pcm = readWav(buf);
	if (!pcm) return;
	const { channels, rate, samples } = pcm;
	const frames = Math.floor(samples.length / channels);
	const loud = (f: number) => {
		for (let c = 0; c < channels; c++) if (Math.abs(samples[f * channels + c] ?? 0) >= 0.002) return true;
		return false;
	};
	let start = 0;
	while (start < frames && !loud(start)) start++;
	if (start === frames) return;
	let end = frames;
	while (end > start && !loud(end - 1)) end--;
	const pad = Math.round(rate * 0.005);
	start = Math.max(0, start - pad);
	end = Math.min(frames, end + pad, start + MAX_SECONDS * rate);
	const out = samples.slice(start * channels, end * channels);
	let peak = 0;
	for (const v of out) peak = Math.max(peak, Math.abs(v));
	const gain = peak > 0 ? PEAK / peak : 1;
	const fade = Math.min(end - start, Math.round(rate / 100));
	const n = end - start;
	for (let f = 0; f < n; f++) {
		const env = f >= n - fade ? (n - 1 - f) / fade : 1;
		for (let c = 0; c < channels; c++) out[f * channels + c] = (out[f * channels + c] ?? 0) * gain * env;
	}
	return writeWav({ channels, rate, samples: out });
}
