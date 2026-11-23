/**
 * Digest normalization and Markdown rendering (per captain and global). Pure functions; the
 * store writes the results.
 */

import { randomUUID } from "node:crypto";
import {
	type CaptainDigest,
	DIGEST_DONE_MAX,
	DIGEST_HEADLINE_MAX,
	type Digest,
	type DigestInput,
	type DigestItem,
	type DigestItemInput,
} from "../protocol/model.ts";

export function emptyDigest(now = new Date().toISOString()): Digest {
	return { headline: "", needsYou: [], inProgress: [], done: [], updatedAt: now };
}

export function newDigestItemId(): string {
	return randomUUID().slice(0, 8);
}

function normalizeItems(items: DigestItemInput[] | undefined): DigestItem[] {
	return (items ?? [])
		.filter((item) => typeof item.text === "string" && item.text.trim().length > 0)
		.map((item) => {
			const out: DigestItem = {
				id: item.id && item.id.length > 0 ? item.id : newDigestItemId(),
				text: item.text.trim(),
			};
			if (item.threadId) out.threadId = item.threadId;
			if (item.link) out.link = item.link;
			return out;
		});
}

/** Apply the digest rules: one-line headline of at most 100 chars, ids assigned, last 10 done. */
export function normalizeDigest(input: DigestInput, now = new Date().toISOString()): Digest {
	let headline = (input.headline ?? "").replace(/\s+/g, " ").trim();
	if (headline.length > DIGEST_HEADLINE_MAX) headline = `${headline.slice(0, DIGEST_HEADLINE_MAX - 1)}…`;
	return {
		headline,
		needsYou: normalizeItems(input.needsYou),
		inProgress: normalizeItems(input.inProgress),
		done: normalizeItems(input.done).slice(-DIGEST_DONE_MAX),
		updatedAt: now,
	};
}

/** Whether the needs-you lists differ (by id and text). */
export function needsYouChanged(a: Digest, b: Digest): boolean {
	if (a.needsYou.length !== b.needsYou.length) return true;
	return a.needsYou.some((item, i) => item.id !== b.needsYou[i]?.id || item.text !== b.needsYou[i]?.text);
}

function renderItem(item: DigestItem): string {
	const refs = [item.threadId ? `\`${item.threadId}\`` : "", item.link ? `<${item.link}>` : ""].filter(Boolean);
	return `- ${item.text}${refs.length ? ` (${refs.join(", ")})` : ""}`;
}

function renderSection(title: string, items: DigestItem[]): string[] {
	if (items.length === 0) return [];
	return [`## ${title}`, "", ...items.map(renderItem), ""];
}

/** `captains/<slug>/drive/DIGEST.md`. */
export function renderCaptainDigest(name: string, digest: Digest): string {
	const lines = [`# ${name}`, "", digest.headline || "_No headline yet._", ""];
	lines.push(...renderSection("Needs you", digest.needsYou));
	lines.push(...renderSection("In progress", digest.inProgress));
	lines.push(...renderSection("Done", digest.done));
	lines.push(`_Updated ${digest.updatedAt}_`, "");
	return lines.join("\n");
}

/** Sort for the roll-up: captains with needs-you items first, then running, then by name. */
export function sortCaptainDigests(entries: CaptainDigest[]): CaptainDigest[] {
	return [...entries].sort((a, b) => {
		const needs = Number(b.digest.needsYou.length > 0) - Number(a.digest.needsYou.length > 0);
		if (needs !== 0) return needs;
		const running = Number(b.running > 0) - Number(a.running > 0);
		if (running !== 0) return running;
		return a.name.localeCompare(b.name);
	});
}

/** `~/.helm/DIGEST.md`: one block per captain, needs-you first. No model call. */
export function renderGlobalDigest(entries: CaptainDigest[], now = new Date().toISOString()): string {
	const sorted = sortCaptainDigests(entries);
	const running = sorted.reduce((n, e) => n + e.running, 0);
	const needs = sorted.reduce((n, e) => n + e.digest.needsYou.length, 0);
	const lines = [
		"# Helm digest",
		"",
		`${sorted.length} captain${sorted.length === 1 ? "" : "s"} · ${running} running · ${needs} need${needs === 1 ? "s" : ""} you`,
		"",
	];
	for (const entry of sorted) {
		const counts = [
			entry.running > 0 ? `${entry.running} running` : "",
			entry.needsInput > 0 ? `${entry.needsInput} waiting on input` : "",
		].filter(Boolean);
		lines.push(`## ${entry.name}${entry.alias ? ` (@${entry.alias})` : ""}`, "");
		lines.push(`${entry.digest.headline || "_No headline yet._"}${counts.length ? ` — ${counts.join(", ")}` : ""}`);
		if (entry.digest.needsYou.length > 0) {
			lines.push("", "Needs you:", ...entry.digest.needsYou.map(renderItem));
		}
		lines.push("");
	}
	lines.push(`_Updated ${now}_`, "");
	return lines.join("\n");
}
