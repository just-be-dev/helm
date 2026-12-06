/** `helm review <thread>`: a thread's guided review as text (`review.get`), for checking a guide without the app. */

import type { ReviewGetResult, ReviewHunk } from "../protocol/review.ts";
import { type CliIO, connectCli, printJson } from "./io.ts";

const short = (sha: string): string => sha.slice(0, 7);

function hunkLine(hunk: ReviewHunk | undefined, id: string, note?: string): string {
	if (!hunk) return `    - ${id} (not in the diff at this head)`;
	const where = hunk.header ? ` ${hunk.header.replace(/^(@@[^@]*@@).*$/, "$1")}` : "";
	const tag = hunk.mechanical ? ` [${hunk.mechanical}]` : "";
	const out = `    - ${id}${where} +${hunk.added} -${hunk.removed}${tag}`;
	return note ? `${out}\n        ${note}` : out;
}

/** The review as plain text: header, overview, groups in order, mechanical summary, checks, state. */
export function formatReview(r: ReviewGetResult): string {
	const { guide, skeleton, state } = r;
	const hunks = new Map<string, ReviewHunk>();
	for (const file of skeleton.files) for (const h of file.hunks) hunks.set(h.id, h);
	const t = skeleton.totals;
	const lines: string[] = [
		`${guide.title}`,
		`${r.threadId} · ${r.branch} against ${r.baseRef} · ${short(r.base)}..${short(r.head)} · ${skeleton.commits} commit${skeleton.commits === 1 ? "" : "s"}`,
		`${t.files} files, ${t.hunks} hunks (+${t.added} -${t.removed}), ${t.mechanical} mechanical · ${r.link}`,
	];
	if (guide.source === "flat") lines.push("No author guide: grouped by directory.");
	if (r.stale)
		lines.push(`Stale: the guide is for ${short(r.stale.guideHead)}, the branch is now at ${short(r.stale.head)}.`);
	if (guide.overview.trim())
		lines.push(
			"",
			"Overview",
			...guide.overview
				.trim()
				.split("\n")
				.map((l) => `  ${l}`),
		);
	const reviewed = new Set(state.reviewedGroups);
	guide.groups.forEach((g, i) => {
		const mark = reviewed.has(g.id) ? "✓ " : "";
		lines.push("", `${i + 1}. ${mark}${g.title} [${g.risk} risk, ${g.attention}] (${g.id})`);
		if (g.summary) lines.push(`   ${g.summary}`);
		if (g.why) lines.push(...g.why.split("\n").map((l) => `   ${l}`));
		for (const ref of g.hunks) lines.push(hunkLine(hunks.get(ref.id), ref.id, ref.note));
	});
	if (guide.mechanical.length > 0) {
		lines.push("", "Mechanical (skim)");
		for (const m of guide.mechanical) {
			lines.push(`  - ${m.reason} [${m.kind}] (${m.id}): ${m.hunks.length} hunk${m.hunks.length === 1 ? "" : "s"}`);
			for (const id of m.sample) lines.push(`    sample: ${id}`);
		}
	}
	if (guide.checks.length > 0) lines.push("", "Checks", ...guide.checks.map((c) => `  - ${c}`));
	const drafts = state.comments.filter((c) => !c.sentAt).length;
	const sent = state.comments.length - drafts;
	const progress = `${reviewed.size} of ${guide.groups.length} groups reviewed`;
	const comments = state.comments.length > 0 ? `, ${drafts} draft and ${sent} sent comments` : "";
	const verdict = state.verdict
		? `, ${state.verdict.kind === "approved" ? "approved" : "changes requested"}${state.verdict.overrode ? " (anyway)" : ""}`
		: "";
	lines.push("", `State: ${progress}${comments}${verdict}`);
	return `${lines.join("\n")}\n`;
}

export async function reviewCommand(io: CliIO, threadId: string, opts: { json: boolean }): Promise<number> {
	const client = await connectCli(io);
	try {
		const result = await client.request("review.get", { threadId });
		if (opts.json) printJson(io, result);
		else io.stdout(formatReview(result));
		return 0;
	} finally {
		await client.close();
	}
}
