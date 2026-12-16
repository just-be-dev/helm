/**
 * The costume of an agent's procedural avatar (hat, chest item, outfit hue), from its name and
 * purpose by a keyword map: the first role whose keywords the name contains wins, then the first
 * whose keywords the purpose contains, else one picked by a hash of the name. The app draws it
 * (`app/src/avatar/`); a stored `avatar.json` with traits overrides this.
 */
import type { AgentAvatarTraits } from "../protocol/model.ts";

const ROLES: readonly (readonly [keywords: readonly string[], traits: AgentAvatarTraits])[] = [
	[["helm", "captain", "ship", "orchestr"], { hat: "captain", item: "wheel", hue: 215 }],
	[["workspace", "housekeep", "tidy"], { hat: "beanie", item: "wrench", hue: 100 }],
	[["maintain", "dependenc", "upgrade", "bump"], { hat: "hardhat", item: "wrench", hue: 45 }],
	[["bark", "browser", "dog"], { hat: "dogears", item: "none", hue: 25 }],
	[["cad", "3d", "print", "solid"], { hat: "goggles", item: "cube", hue: 170 }],
	[["cantrip", "spell", "magic", "wizard"], { hat: "wizard", item: "star", hue: 270 }],
	[["computer", "disk", "clean"], { hat: "monitor", item: "none", hue: 140 }],
	[["rune", "effect"], { hat: "hood", item: "rune", hue: 300 }],
	[["obsidian", "notes", "vault"], { hat: "hood", item: "gem", hue: 255 }],
	[["malleable", "blob", "playground"], { hat: "blob", item: "none", hue: 330 }],
	[["plato", "language", "research", "paper"], { hat: "laurel", item: "scroll", hue: 50 }],
	[["podcast", "audio", "music", "video", "studio"], { hat: "phones", item: "mic", hue: 350 }],
	[["ratchet", "lint", "test"], { hat: "mohawk", item: "gear", hue: 20 }],
	[["warp", "work", "monorepo", "job"], { hat: "spiky", item: "tie", hue: 190 }],
	[["assistant", "personal", "errand", "mail", "calendar"], { hat: "hair", item: "tie", hue: 30 }],
	[["agent", "ai", "bot", "model"], { hat: "antenna", item: "gear", hue: 200 }],
];

const HATS = ["hair", "captain", "hardhat", "goggles", "wizard", "hood", "phones", "beanie", "antenna", "spiky"];
const ITEMS = ["tie", "gem", "star", "gear", "cube", "rune", "none"];

/** FNV-1a of `s`, for the fallback pick. */
function hash(s: string): number {
	let h = 0x811c9dc5;
	for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;
	return h;
}

/** Whole-word-ish match: `kw` at the start of a word of `text` (so "ai" does not match "maintain"). */
function mentions(text: string, kw: string): boolean {
	return new RegExp(`(^|[^a-z0-9])${kw}`).test(text);
}

export function avatarTraits(name: string, purpose: string): AgentAvatarTraits {
	const n = name.toLowerCase();
	const p = purpose.toLowerCase();
	const role =
		ROLES.find(([kws]) => kws.some((kw) => mentions(n, kw))) ??
		ROLES.find(([kws]) => kws.some((kw) => mentions(p, kw)));
	if (role) return { ...role[1] };
	const h = hash(n);
	return {
		hat: HATS[h % HATS.length] ?? "hair",
		item: ITEMS[(h >>> 8) % ITEMS.length] ?? "none",
		hue: (h >>> 16) % 360,
	};
}
