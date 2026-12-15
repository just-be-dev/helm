// Renders the app's sound effects (app/assets/sounds/*.wav) from corte's Foley, the same synths and
// gains the Helm demo video used, so the app sounds like the film.
//
//   CORTE_VIDEO=/path/to/node_modules/corte-video node scripts/render-sounds.ts
//
// corte-video (0.2.0) is not a dependency of Helm: point CORTE_VIDEO at any install of it (default:
// resolve "corte-video/kit": 0.2.0 moved Foley there). Each Foley sound carries its synth
// (`source.render(age, noise)`); this renders it the way corte's mixer does (48 kHz, seeded noise, tanh), scales it by the demo's gain,
// trims the silent tail and writes 16-bit mono WAV.
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const corte = process.env.CORTE_VIDEO ?? "corte-video";
const { Foley } = await import(corte.startsWith("/") ? join(corte, "kit.js") : `${corte}/kit`);

const RATE = 48_000;
const out = join(dirname(fileURLToPath(import.meta.url)), "..", "app", "assets", "sounds");

// name, sound, gain as in helm-demo/Film.ts and Dispatch.ts
const sounds: ReadonlyArray<[string, unknown, number]> = [
	["click", Foley.click(), 0.5],
	["pop", Foley.pop(), 0.3],
	["whoosh", Foley.whoosh({ length: "0.7 seconds" }), 0.15],
	["chime", Foley.chime(), 0.3],
	// A failed run: the same chime, a minor chord a fourth lower.
	["chime-low", Foley.chime({ notes: [55, 58, 62, 67] }), 0.25],
	// Variants for Settings › Sound › Customize (not in the film).
	["click-soft", Foley.click({ rate: 0.75 }), 0.35],
	["click-high", Foley.click({ rate: 1.6 }), 0.4],
	["snip", Foley.snip({ rate: 1.4 }), 0.3],
	["pop-high", Foley.pop({ rate: 1.5 }), 0.3],
	["pop-low", Foley.pop({ rate: 0.7 }), 0.3],
	["tap", Foley.impact({ rate: 1.8 }), 0.35],
	["chime-two", Foley.chime({ notes: [76, 84] }), 0.3],
	["bell", Foley.kaching({ rate: 1.4, strikes: 1 }), 0.25],
];

interface Synth {
	readonly length: unknown;
	readonly source: { readonly render: (age: number, noise: () => number) => number; readonly seed?: number };
}

const seconds = (length: unknown): number => {
	const d = length as { value?: { _tag: string; millis?: number; nanos?: bigint } };
	if (d.value?._tag === "Millis") return (d.value.millis ?? 0) / 1000;
	if (d.value?._tag === "Nanos") return Number(d.value.nanos ?? 0n) / 1e9;
	if (typeof length === "string") return Number.parseFloat(length);
	throw new Error(`unknown duration ${JSON.stringify(length)}`);
};

const render = (sound: Synth, gain: number): Float32Array => {
	let state = (sound.source.seed ?? 1) >>> 0;
	const noise = () => {
		state = (Math.imul(state, 1664525) + 0x3c6ef35f) >>> 0;
		return state / 0x80000000 - 1;
	};
	const pcm = new Float32Array(Math.round(seconds(sound.length) * RATE));
	for (let i = 0; i < pcm.length; i++) pcm[i] = Math.tanh(sound.source.render(i / RATE, noise)) * gain;
	// Trim the tail below -60 dB, with a 10 ms fade so the cut doesn't click.
	let end = pcm.length;
	while (end > 0 && Math.abs(pcm[end - 1] ?? 0) < 0.001) end--;
	const trimmed = pcm.slice(0, Math.min(pcm.length, end + 1));
	const fade = Math.min(trimmed.length, RATE / 100);
	for (let i = 0; i < fade; i++) trimmed[trimmed.length - 1 - i]! *= i / fade;
	return trimmed;
};

const wav = (pcm: Float32Array): Buffer => {
	const data = Buffer.alloc(pcm.length * 2);
	for (let i = 0; i < pcm.length; i++)
		data.writeInt16LE(Math.round(Math.max(-1, Math.min(1, pcm[i] ?? 0)) * 32767), i * 2);
	const head = Buffer.alloc(44);
	head.write("RIFF", 0);
	head.writeUInt32LE(36 + data.length, 4);
	head.write("WAVEfmt ", 8);
	head.writeUInt32LE(16, 16);
	head.writeUInt16LE(1, 20);
	head.writeUInt16LE(1, 22);
	head.writeUInt32LE(RATE, 24);
	head.writeUInt32LE(RATE * 2, 28);
	head.writeUInt16LE(2, 32);
	head.writeUInt16LE(16, 34);
	head.write("data", 36);
	head.writeUInt32LE(data.length, 40);
	return Buffer.concat([head, data]);
};

for (const [name, sound, gain] of sounds) {
	const pcm = render(sound as Synth, gain);
	writeFileSync(join(out, `${name}.wav`), wav(pcm));
	console.log(`${name}.wav ${(pcm.length / RATE).toFixed(2)} s`);
}
