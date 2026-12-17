import { Animation, Captions, Easing, Film, GoogleFonts, Speech, Transition, Video } from "corte-video";
import { Effect, Schema } from "effect";
import { helmVoice } from "helm-voice";

// Helm's starter film: three shots led by the narrator. Each shot lasts as long as its lines, so
// nothing is timed by hand: change a line and everything after it moves. Replace the words, the
// look and the shots with the film's own; keep each shot's `key` once published (Helm names the
// scene after it, and comments stay with their scene).
//
//   corte timeline Film.ts                       how long each line turned out once said
//   corte strip Film.ts --shot Point --frames 0,30,90 --output out/point.png
//   publish: artifact_publish({ kind: "video", title, film: "<this directory>" })

const width = 1920;
const height = 1080;
const fps = 30;

const color = { ground: "#14161C", ink: "#F4F2EE", muted: "#9C9AA6", accent: "#5FB3F5" } as const;
const font = {
	display: GoogleFonts.Inter({ weight: 700 }),
	body: GoogleFonts.Inter({ weight: 500 }),
	mono: GoogleFonts.JetBrains_Mono({ weight: 400 }),
} as const;
const fill = { width: "fill", height: "fill" } as const;

/** A card: a kicker, a title and a line, each rising in after the one before. */
const Card = Video.view({
	name: "Card",
	props: Schema.Struct({ kicker: Schema.String, title: Schema.String, line: Schema.String }),
	reads: { time: Video.Time },
	view: (h) => {
		const rise = (start: number) =>
			Animation.progress(
				h.reads.time,
				{ start: `${start} seconds`, length: "0.7 seconds" },
				{ easing: Easing.easeOut },
			);
		const piece = (start: number) => ({ opacity: rise(start), translate: { x: 0, y: 24 * (1 - rise(start)) } });
		return h.group.style({ fill: color.ground }).children(
			h.rect.geometry(fill).style({ fill: color.ground }),
			h.group
				.geometry({ at: { x: 160, y: 330 }, width: 1600 })
				.column({ gap: 28 })
				.children(
					h.label.style({ fontSize: 34, fill: color.accent, font: font.mono, ...piece(0.1) }).children(h.props.kicker),
					h.label.style({ fontSize: 120, fill: color.ink, font: font.display, ...piece(0.25) }).children(h.props.title),
					h.label
						.geometry({ width: 1400 })
						.style({ fontSize: 48, fill: color.muted, font: font.body, lineHeight: 1.3, ...piece(0.5) })
						.children(h.props.line),
				),
		);
	},
});

// The narrator speaks in the voice the user chose in Helm (`video.voice`: by default their own
// cloned voice, Kokoro am_michael until it is set up). Keep `helmVoice()`; don't name a voice here.
class Narrator extends Speech.Voice<Narrator>()("film/Narrator") {}
const cast = [Narrator.toLayer(helmVoice())] as const;

/** Says a line and waits until it is said. Keep each line a literal string: Helm finds it by its text. */
const say = (text: string) => Narrator.say(text);
const pause = (seconds: number) => Effect.sleep(`${seconds} seconds`);

const opening = Effect.gen(function* () {
	yield* pause(0.6);
	yield* say("This is the opening: say what the film is about.");
	yield* pause(0.6);
	return { kicker: "HELM", title: "The title", line: "One line under the title." };
});

const point = Effect.gen(function* () {
	yield* pause(0.3);
	yield* say("Then make one point per shot.");
	yield* pause(0.25);
	yield* say("The shot lasts as long as its lines.");
	yield* pause(0.6);
	return { kicker: "THE POINT", title: "One idea", line: "What the viewer should take away." };
});

const close = Effect.gen(function* () {
	yield* pause(0.3);
	yield* say("And close on what to remember.");
	yield* pause(1.2);
	return { kicker: "HELM", title: "The close", line: "The one thing to remember." };
});

const fade = (key: string) => ({ key, transition: Transition.fade("0.4 seconds") });

const timeline = () =>
	Effect.gen(function* () {
		yield* Film.shot(Card, opening, { key: "Opening" });
		yield* Film.shot(Card, point, fade("Point"));
		yield* Film.shot(Card, close, fade("Close"));
	});

export const film = Film.make({
	video: { width, height, fps },
	defaultFont: font.body,
	timeline,
	captions: {
		linger: "0.3 seconds",
		view: Captions.box({
			fontSize: 40,
			font: font.body,
			fill: color.ink,
			background: "#000000",
			opacity: 0.72,
			bottom: 92,
			maxWidth: 1500,
			speaker: false,
		}),
	},
});

export default film.pipe(Film.provide([...cast]), Film.entry);
