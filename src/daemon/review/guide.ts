/**
 * Guides: validating an author thread's submission against the real diff, and the flat
 * fallback helmd serves when there is none. Neither calls a model.
 *
 * Validation rules (all errors are collected, so the thread can fix them in one retry):
 * - the submission has the `ReviewGuideSubmission` shape;
 * - every hunk id resolves to a hunk of the skeleton, and none appears twice (across groups and
 *   mechanical groups); group ids are unique;
 * - limits (`REVIEW_LIMITS`): at most 8 groups, 1–14 hunks per group, text lengths;
 * - promote-only: the classifier's tags win. A mechanical hunk may go into a group (promoted),
 *   but a hunk the classifier did not tag may not go into `mechanical`;
 * - a mechanical group's `sample` lists only its own hunks.
 * Then helmd completes it: omitted mechanical hunks are grouped by kind, omitted other hunks go to
 * an "Unassigned" group at the end (exempt from the limits), and empty samples are filled.
 */

import { dirname } from "node:path";
import {
	type MechanicalKind,
	REVIEW_LIMITS,
	REVIEW_VERSION,
	type ReviewGroup,
	type ReviewGuide,
	ReviewGuideSubmission,
	type ReviewHunk,
	type ReviewMechanicalGroup,
	type ReviewSkeleton,
	UNASSIGNED_GROUP_ID,
} from "../../protocol/review.ts";
import { decodeJson } from "../../protocol/schema.ts";
import { skeletonHunks } from "./skeleton.ts";

export interface GuideOptions {
	threadId: string;
	now?: () => Date;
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
	const decoded = decodeJson(ReviewGuideSubmission, submission);
	if (!decoded.ok) return { ok: false, errors: [`not a review guide: ${decoded.error}`], warnings: [] };
	const sub = decoded.value;
	const hunks = skeletonHunks(skeleton);
	const errors: string[] = [];
	const warnings: string[] = [];
	const placed = new Map<string, string>(); // hunk id → where
	const groupIds = new Set<string>();

	const tooLong = (where: string, text: string, max: number): void => {
		if (text.length > max) errors.push(`${where}: ${text.length} characters, at most ${max}`);
	};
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
	tooLong("title", sub.title, REVIEW_LIMITS.title);
	tooLong("overview", sub.overview, REVIEW_LIMITS.overview);
	if (sub.groups.length > REVIEW_LIMITS.groups) {
		errors.push(`groups: ${sub.groups.length} groups, at most ${REVIEW_LIMITS.groups}`);
	}
	sub.groups.forEach((group, g) => {
		const at = `groups[${g}]`;
		checkGroupId(at, group.id);
		empty(`${at}.title`, group.title);
		tooLong(`${at}.title`, group.title, REVIEW_LIMITS.title);
		tooLong(`${at}.summary`, group.summary, REVIEW_LIMITS.summary);
		tooLong(`${at}.why`, group.why, REVIEW_LIMITS.why);
		if (group.hunks.length === 0) errors.push(`${at}.hunks: a group needs at least one hunk`);
		if (group.hunks.length > REVIEW_LIMITS.hunksPerGroup) {
			errors.push(
				`${at}.hunks: ${group.hunks.length} hunks, at most ${REVIEW_LIMITS.hunksPerGroup}; split the group or leave mechanical hunks out`,
			);
		}
		group.hunks.forEach((ref, h) => {
			place(`${at}.hunks[${h}] (group "${group.id}")`, ref.id);
			if (ref.note !== undefined) tooLong(`${at}.hunks[${h}].note`, ref.note, REVIEW_LIMITS.note);
		});
	});

	const mechanical = (sub.mechanical ?? []).map((group, m) => {
		const at = `mechanical[${m}]`;
		checkGroupId(at, group.id);
		empty(`${at}.reason`, group.reason);
		tooLong(`${at}.reason`, group.reason, REVIEW_LIMITS.reason);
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
		if (group.sample.length > REVIEW_LIMITS.sample) {
			errors.push(`${at}.sample: ${group.sample.length} hunks, at most ${REVIEW_LIMITS.sample}`);
		}
		return group.sample.length > 0 ? group : { ...group, sample: pickSample(group.hunks) };
	});

	const checks = sub.checks ?? [];
	if (checks.length > REVIEW_LIMITS.checks)
		errors.push(`checks: ${checks.length} items, at most ${REVIEW_LIMITS.checks}`);
	checks.forEach((check, c) => {
		tooLong(`checks[${c}]`, check, REVIEW_LIMITS.check);
	});

	if (errors.length > 0) return { ok: false, errors, warnings };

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

/** A hint for an unknown id: the file's real hunk ids, when the path part matches a file. */
function suggest(skeleton: ReviewSkeleton, id: string): string {
	const hash = id.lastIndexOf("#");
	const path = hash < 0 ? id : id.slice(0, hash);
	const file = skeleton.files.find((f) => f.path === path);
	if (!file) return " (no such file in the diff)";
	const ids = file.hunks.map((h) => h.id);
	return ` (${path} has ${ids.slice(0, 5).join(", ")}${ids.length > 5 ? ", …" : ""})`;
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
