/**
 * Guides: validating an author thread's submission against the real diff, and the flat
 * fallback helmd serves when there is none. Neither calls a model.
 *
 * Validation rules (all errors are collected, so the thread can fix them in one retry):
 * - the submission has the `ReviewGuideSubmission` shape;
 * - every hunk id resolves to a hunk of the skeleton, and none appears twice (across groups and
 *   mechanical groups); group ids are unique;
 * - limits (`REVIEW_LIMITS`, or the longer `REVIEW_FILE_LIMITS` for a guide file): at most 8
 *   groups, 1–14 hunks per group. Text over its length limit is cut with a warning, not refused
 *   (the overview gets a visible note), so a long overview never costs a retry;
 * - promote-only: the classifier's tags win. A mechanical hunk may go into a group (promoted),
 *   but a hunk the classifier did not tag may not go into `mechanical`;
 * - a mechanical group's `sample` lists only its own hunks.
 * An unknown hunk id names the nearest real ids; hunks no group places are listed with the
 * errors, so one retry can fix everything. Then helmd completes it: omitted mechanical hunks are grouped by kind, omitted other hunks go to
 * an "Unassigned" group at the end (exempt from the limits), and empty samples are filled.
 */

import { dirname } from "node:path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import {
	type MechanicalKind,
	REVIEW_LIMITS,
	REVIEW_VERSION,
	type ReviewGroup,
	type ReviewGuide,
	ReviewGuideSubmission,
	type ReviewHunk,
	type ReviewLineNote,
	type ReviewMechanicalGroup,
	type ReviewSkeleton,
	UNASSIGNED_GROUP_ID,
} from "../../protocol/review.ts";
import { skeletonHunks } from "./skeleton.ts";

export type ReviewLimits = { readonly [K in keyof typeof REVIEW_LIMITS]: number };

export interface GuideOptions {
	threadId: string;
	now?: () => Date;
	/** Text limits; default `REVIEW_LIMITS` (`REVIEW_FILE_LIMITS` for a guide from a file). */
	limits?: ReviewLimits;
	/** The longer limits a guide file would allow, named in truncation warnings. */
	fileLimits?: ReviewLimits;
}

export type GuideValidation =
	| { ok: true; guide: ReviewGuide; warnings: string[] }
	| { ok: false; errors: string[]; warnings: string[] };

const SAMPLE_DEFAULT = 3;

const KIND_LABEL: Record<MechanicalKind, string> = {
	generated: "generated files",
	lockfile: "lockfiles",
	snapshot: "test snapshots",
	rename: "pure renames",
	whitespace: "whitespace-only changes",
	docs: "documentation and comments",
	repeated: "the same edit repeated",
};

function plural(n: number, word: string): string {
	return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/** Mechanical groups for `ids` (in skeleton order), one per kind, ids `auto-<kind>`. */
export function mechanicalGroupsByKind(skeleton: ReviewSkeleton, ids: Set<string>): ReviewMechanicalGroup[] {
	const byKind = new Map<MechanicalKind, ReviewHunk[]>();
	for (const file of skeleton.files) {
		for (const hunk of file.hunks) {
			if (!ids.has(hunk.id) || !hunk.mechanical) continue;
			const list = byKind.get(hunk.mechanical) ?? [];
			list.push(hunk);
			byKind.set(hunk.mechanical, list);
		}
	}
	return [...byKind].map(([kind, hunks]) => {
		const files = new Set(hunks.map((h) => h.path)).size;
		return {
			id: `auto-${kind}`,
			reason: `${plural(files, "file")}, ${plural(hunks.length, "hunk")}: ${KIND_LABEL[kind]}`,
			kind,
			hunks: hunks.map((h) => h.id),
			sample: pickSample(hunks.map((h) => h.id)),
		};
	});
}

/** Up to three hunks spread over the list. */
function pickSample(ids: string[]): string[] {
	if (ids.length <= SAMPLE_DEFAULT) return [...ids];
	const step = ids.length / SAMPLE_DEFAULT;
	return Array.from({ length: SAMPLE_DEFAULT }, (_, i) => ids[Math.floor(i * step)] ?? "");
}

function unassignedGroup(hunks: ReviewHunk[]): ReviewGroup {
	return {
		id: UNASSIGNED_GROUP_ID,
		title: "Unassigned",
		summary: `${plural(hunks.length, "hunk")} the guide does not place.`,
		attention: "judgment",
		risk: "medium",
		why: "The author's guide left these hunks out, so nobody has explained them.",
		hunks: hunks.map((h) => ({ id: h.id })),
	};
}

/** Check an author thread's submission against `skeleton` and complete it into a guide. */
export function validateGuide(skeleton: ReviewSkeleton, submission: unknown, options: GuideOptions): GuideValidation {
	const decoded = Schema.decodeUnknownResult(ReviewGuideSubmission)(submission, { errors: "all" });
	if (Result.isFailure(decoded)) {
		return { ok: false, errors: [`not a review guide: ${decoded.failure.message}`], warnings: [] };
	}
	// SAFETY: the schema is transformation-free, so the decoded value is the submission's shape; the
	// clone lets the length limits cut text without touching the caller's object.
	const sub = structuredClone(submission) as ReviewGuideSubmission;
	const limits = options.limits ?? REVIEW_LIMITS;
	const hunks = skeletonHunks(skeleton);
	const errors: string[] = [];
	const warnings: string[] = [];
	const placed = new Map<string, string>(); // hunk id → where
	const groupIds = new Set<string>();

	/** `text` cut to `max` characters, with a warning (the overview also gets a visible note). */
	const fit = (where: string, text: string, max: number, longer?: number): string => {
		if (text.length <= max) return text;
		const note = where === "overview" ? `\n\n_[Cut by Helm: ${text.length} characters, the limit is ${max}.]_` : "…";
		const more = longer !== undefined && longer > max ? ` (a guide file allows ${longer})` : "";
		warnings.push(`${where}: ${text.length} characters, cut to the limit of ${max}${more}`);
		// A cut inside a fenced block (a mermaid diagram, code) closes it, so the note stays text.
		const cutTo = (n: number): string => text.slice(0, Math.max(0, n)).trimEnd();
		// So does a cut inside a `:::gallery` block (its images up to the cut stay).
		const closing = (s: string): string => {
			const fences = s.match(/^\s*(```|~~~)/gm) ?? [];
			if (fences.length % 2 === 1) return `\n${(fences.at(-1) ?? "").trim()}`;
			const opens = (s.match(/^ {0,3}:::\s*gallery\b/gm) ?? []).length;
			const closes = (s.match(/^ {0,3}:::\s*$/gm) ?? []).length;
			return opens > closes ? "\n:::" : "";
		};
		const cut = cutTo(max - note.length);
		const close = closing(cut);
		if (close === "") return cut + note;
		let kept = cutTo(max - note.length - close.length);
		// A gallery's image line cut short is dropped whole.
		if (close === "\n:::" && !kept.endsWith(")")) kept = kept.slice(0, Math.max(0, kept.lastIndexOf("\n")));
		return kept + close + note;
	};
	const fileMax = (key: keyof ReviewLimits): number | undefined => options.fileLimits?.[key];
	const empty = (where: string, text: string): void => {
		if (text.trim() === "") errors.push(`${where}: must not be empty`);
	};
	const checkGroupId = (where: string, id: string): void => {
		if (id.trim() === "") errors.push(`${where}.id: must not be empty`);
		else if (id === UNASSIGNED_GROUP_ID || id.startsWith("auto-")) {
			errors.push(`${where}.id: "${id}" is reserved for helmd's own groups`);
		} else if (groupIds.has(id)) errors.push(`${where}.id: "${id}" is used by another group`);
		groupIds.add(id);
	};
	const place = (where: string, id: string): ReviewHunk | undefined => {
		const hunk = hunks.get(id);
		if (!hunk) {
			errors.push(`${where}: unknown hunk id "${id}"${suggest(skeleton, id)}`);
			return undefined;
		}
		const before = placed.get(id);
		if (before !== undefined) {
			errors.push(`${where}: hunk "${id}" is already in ${before}`);
			return undefined;
		}
		placed.set(id, where);
		return hunk;
	};

	empty("title", sub.title);
	sub.title = fit("title", sub.title, limits.title);
	sub.overview = fit("overview", sub.overview, limits.overview, fileMax("overview"));
	if (sub.groups.length > limits.groups) {
		errors.push(`groups: ${sub.groups.length} groups, at most ${limits.groups}`);
	}
	sub.groups.forEach((group, g) => {
		const at = `groups[${g}]`;
		checkGroupId(at, group.id);
		empty(`${at}.title`, group.title);
		group.title = fit(`${at}.title`, group.title, limits.title);
		group.summary = fit(`${at}.summary`, group.summary, limits.summary, fileMax("summary"));
		group.why = fit(`${at}.why`, group.why, limits.why, fileMax("why"));
		if (group.hunks.length === 0) errors.push(`${at}.hunks: a group needs at least one hunk`);
		if (group.hunks.length > limits.hunksPerGroup) {
			errors.push(
				`${at}.hunks: ${group.hunks.length} hunks, at most ${limits.hunksPerGroup}; split the group or leave mechanical hunks out`,
			);
		}
		group.hunks.forEach((ref, h) => {
			const hunk = place(`${at}.hunks[${h}] (group "${group.id}")`, ref.id);
			if (ref.note !== undefined) ref.note = fit(`${at}.hunks[${h}].note`, ref.note, limits.note, fileMax("note"));
			if (ref.notes !== undefined) {
				const kept = checkLineNotes(`${at}.hunks[${h}].notes`, ref.notes, hunk, warnings).map((n, i) => ({
					...n,
					text: fit(`${at}.hunks[${h}].notes[${i}]`, n.text, limits.note, fileMax("note")),
				}));
				if (kept.length > 0) ref.notes = kept;
				else delete ref.notes;
			}
		});
	});

	const mechanical = (sub.mechanical ?? []).map((group, m) => {
		const at = `mechanical[${m}]`;
		checkGroupId(at, group.id);
		empty(`${at}.reason`, group.reason);
		group.reason = fit(`${at}.reason`, group.reason, limits.reason);
		if (group.hunks.length === 0) errors.push(`${at}.hunks: a group needs at least one hunk`);
		group.hunks.forEach((id, h) => {
			const hunk = place(`${at}.hunks[${h}] (mechanical "${group.id}")`, id);
			if (hunk && !hunk.mechanical) {
				errors.push(
					`${at}.hunks[${h}]: hunk "${id}" is not mechanical (the classifier did not tag it); put it in a group`,
				);
			}
		});
		const own = new Set(group.hunks);
		group.sample.forEach((id, s) => {
			if (!own.has(id)) errors.push(`${at}.sample[${s}]: "${id}" is not one of this group's hunks`);
		});
		if (group.sample.length > limits.sample) {
			errors.push(`${at}.sample: ${group.sample.length} hunks, at most ${limits.sample}`);
		}
		return group.sample.length > 0 ? group : { ...group, sample: pickSample(group.hunks) };
	});

	const checks = (sub.checks ?? []).map((check, c) => fit(`checks[${c}]`, check, limits.check));
	if (checks.length > limits.checks) errors.push(`checks: ${checks.length} items, at most ${limits.checks}`);

	if (errors.length > 0) {
		const left = [...hunks.values()].filter((h) => !placed.has(h.id) && !h.mechanical);
		if (left.length > 0) {
			const shown = left.slice(0, UNPLACED_SHOWN).map((h) => h.id);
			warnings.push(
				`${plural(left.length, "hunk")} not in any group (they would go to "Unassigned"): ${shown.join(", ")}${left.length > shown.length ? ", …" : ""}`,
			);
		}
		return { ok: false, errors, warnings };
	}

	const omittedMechanical = new Set<string>();
	const unassigned: ReviewHunk[] = [];
	for (const [id, hunk] of hunks) {
		if (placed.has(id)) continue;
		if (hunk.mechanical) omittedMechanical.add(id);
		else unassigned.push(hunk);
	}
	const groups = [...sub.groups];
	if (unassigned.length > 0) {
		groups.push(unassignedGroup(unassigned));
		warnings.push(
			`${plural(unassigned.length, "hunk")} not in any group went to "Unassigned": ${unassigned
				.slice(0, 5)
				.map((h) => h.id)
				.join(", ")}${unassigned.length > 5 ? ", …" : ""}`,
		);
	}
	const guide: ReviewGuide = {
		version: REVIEW_VERSION,
		threadId: options.threadId,
		base: skeleton.base,
		head: skeleton.head,
		source: "author",
		title: sub.title,
		overview: sub.overview,
		groups,
		mechanical: [...mechanical, ...mechanicalGroupsByKind(skeleton, omittedMechanical)],
		checks,
		createdAt: (options.now?.() ?? new Date()).toISOString(),
	};
	return { ok: true, guide, warnings };
}

/**
 * The line notes that stand on a new-side line of `hunk`; the others are dropped with a warning
 * naming the hunk's lines (a note can only be drawn under a line the diff shows).
 */
function checkLineNotes(
	where: string,
	notes: ReviewLineNote[],
	hunk: ReviewHunk | undefined,
	warnings: string[],
): ReviewLineNote[] {
	if (!hunk) return notes;
	const first = hunk.newStart;
	const last = hunk.newStart + hunk.newLines - 1;
	return notes.filter((n, i) => {
		if (n.text.trim() === "") {
			warnings.push(`${where}[${i}]: empty note on line ${n.line}, dropped`);
			return false;
		}
		if (Number.isInteger(n.line) && hunk.newLines > 0 && n.line >= first && n.line <= last) return true;
		const lines = hunk.newLines > 0 ? `its new-side lines are ${first}–${last}` : "it has no new-side lines";
		warnings.push(`${where}[${i}]: line ${n.line} is not in hunk ${hunk.id} (${lines}); the note was dropped`);
		return false;
	});
}

/** Unplaced hunks a refusal lists by id. */
const UNPLACED_SHOWN = 20;
/** Nearest ids a hint names. */
const NEAREST = 3;

/** A hint for an unknown id: the nearest real hunk ids (in its file when the path matches one). */
function suggest(skeleton: ReviewSkeleton, id: string): string {
	const hash = id.lastIndexOf("#");
	const path = hash < 0 ? id : id.slice(0, hash);
	const file = skeleton.files.find((f) => f.path === path);
	const pool = file ? file.hunks.map((h) => h.id) : skeleton.files.flatMap((f) => f.hunks.map((h) => h.id));
	const nearest = pool
		.map((candidate) => ({ candidate, d: editDistance(id, candidate) }))
		.sort((a, b) => a.d - b.d)
		.slice(0, NEAREST)
		.map((x) => x.candidate);
	if (nearest.length === 0) return " (the diff has no hunks)";
	const where = file ? `nearest in ${path}` : "no such file in the diff; nearest";
	return ` (${where}: ${nearest.join(", ")})`;
}

/** Levenshtein distance (ids are short, the diff's hunks at most a few thousand). */
export function editDistance(a: string, b: string): number {
	let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
	for (let i = 1; i <= a.length; i++) {
		const row = [i];
		for (let j = 1; j <= b.length; j++) {
			const cost = a[i - 1] === b[j - 1] ? 0 : 1;
			row.push(Math.min((prev[j] ?? 0) + 1, (row[j - 1] ?? 0) + 1, (prev[j - 1] ?? 0) + cost));
		}
		prev = row;
	}
	return prev[b.length] ?? 0;
}

/**
 * The fallback guide: non-mechanical hunks grouped by directory (in path order), mechanical ones
 * collapsed by kind. Used when the author never submitted a guide, or it failed validation twice.
 */
export function buildFlatGuide(skeleton: ReviewSkeleton, options: GuideOptions): ReviewGuide {
	const byDir = new Map<string, ReviewHunk[]>();
	const mechanicalIds = new Set<string>();
	for (const file of skeleton.files) {
		for (const hunk of file.hunks) {
			if (hunk.mechanical) {
				mechanicalIds.add(hunk.id);
				continue;
			}
			const dir = dirname(file.path);
			const list = byDir.get(dir) ?? [];
			list.push(hunk);
			byDir.set(dir, list);
		}
	}
	const dirs = [...byDir.keys()].sort((a, b) => (a === "." ? -1 : b === "." ? 1 : a.localeCompare(b)));
	const groups: ReviewGroup[] = dirs.map((dir, i) => {
		const list = byDir.get(dir) ?? [];
		const files = new Set(list.map((h) => h.path)).size;
		const added = list.reduce((n, h) => n + h.added, 0);
		const removed = list.reduce((n, h) => n + h.removed, 0);
		return {
			id: `d${i + 1}`,
			title: dir === "." ? "(top level)" : `${dir}/`,
			summary: `${plural(files, "file")}, ${plural(list.length, "hunk")}, +${added} \u2212${removed}`,
			attention: "judgment",
			risk: "medium",
			why: "No author guide: grouped by directory, risk not assessed.",
			hunks: list.map((h) => ({ id: h.id })),
		};
	});
	const t = skeleton.totals;
	const range = `${skeleton.base.slice(0, 7)}..${skeleton.head.slice(0, 7)}`;
	return {
		version: REVIEW_VERSION,
		threadId: options.threadId,
		base: skeleton.base,
		head: skeleton.head,
		source: "flat",
		title: `${skeleton.branch} against ${skeleton.baseRef}`,
		overview:
			`No author guide. ${plural(t.files, "file")} changed (+${t.added} \u2212${t.removed}) in ` +
			`${plural(skeleton.commits, "commit")} (\`${range}\`), grouped by directory; ` +
			`${plural(t.mechanical, "mechanical hunk")} collapsed below.`,
		groups,
		mechanical: mechanicalGroupsByKind(skeleton, mechanicalIds),
		checks: [],
		createdAt: (options.now?.() ?? new Date()).toISOString(),
	};
}
