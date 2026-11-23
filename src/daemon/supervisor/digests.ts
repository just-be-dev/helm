/**
 * Digests: `digest.set`, `digest.needsYou`, `digest.get`, the `digest.changed` event, and the
 * global `~/.helm/DIGEST.md`, which is re-rendered (debounced) whenever a digest, a captain, or
 * a thread state changes, because its counts come from thread states.
 */

import { invalidParams, notFound } from "../../protocol/errors.ts";
import type { HelmEvent } from "../../protocol/events.ts";
import type { DigestGetResult } from "../../protocol/methods.ts";
import type { Digest, DigestInput, DigestItemInput } from "../../protocol/model.ts";
import { needsYouChanged, newDigestItemId, renderGlobalDigest } from "../../store/digest.ts";
import type { DaemonContext } from "../context.ts";

const GLOBAL_DEBOUNCE_MS = 100;
const ROLLUP_EVENTS = new Set<HelmEvent["type"]>([
	"thread.state",
	"thread.created",
	"thread.archived",
	"digest.changed",
	"captain.changed",
]);

function checkItem(item: unknown, where: string): DigestItemInput {
	if (!item || typeof item !== "object") throw invalidParams(`${where} must be an object`);
	const i = item as Record<string, unknown>;
	if (typeof i.text !== "string" || i.text.trim().length === 0) throw invalidParams(`${where}.text is required`);
	for (const key of ["id", "threadId", "link"] as const) {
		if (i[key] !== undefined && typeof i[key] !== "string") throw invalidParams(`${where}.${key} must be a string`);
	}
	// SAFETY: text is a non-empty string and id, threadId, link are strings or absent (checked above).
	return i as unknown as DigestItemInput;
}

export function validateDigestInput(input: unknown): DigestInput {
	if (!input || typeof input !== "object") throw invalidParams("digest is required");
	const d = input as Record<string, unknown>;
	if (typeof d.headline !== "string") throw invalidParams("digest.headline must be a string");
	const out: DigestInput = { headline: d.headline };
	for (const key of ["needsYou", "inProgress", "done"] as const) {
		const list = d[key];
		if (list === undefined) continue;
		if (!Array.isArray(list)) throw invalidParams(`digest.${key} must be an array`);
		out[key] = list.map((item, i) => checkItem(item, `digest.${key}[${i}]`));
	}
	return out;
}

export class Digests {
	private readonly ctx: DaemonContext;
	private timer: NodeJS.Timeout | undefined;
	private readonly off: () => void;

	constructor(ctx: DaemonContext) {
		this.ctx = ctx;
		this.off = ctx.onEvent((event) => {
			if (ROLLUP_EVENTS.has(event.type)) this.scheduleGlobal();
		});
	}

	/** Replace a captain's digest and publish `digest.changed`. */
	set(captainId: string, input: DigestInput | Digest): Digest {
		const before = this.ctx.store.getDigest(captainId);
		const digest = this.ctx.store.setDigest(captainId, input);
		this.ctx.publish({
			type: "digest.changed",
			captainId,
			digest,
			needsYouChanged: needsYouChanged(before, digest),
		});
		return digest;
	}

	/** Add or resolve one needs-you item. A resolved item moves to `done` unless `drop`. */
	needsYou(
		captainId: string,
		change: { add?: DigestItemInput; resolve?: string; drop?: boolean },
	): { digest: Digest; itemId?: string } {
		if (!change.add && !change.resolve) throw invalidParams("pass add or resolve");
		const current = this.ctx.store.getDigest(captainId);
		const next: Digest = {
			...current,
			needsYou: [...current.needsYou],
			done: [...current.done],
		};
		let itemId: string | undefined;
		if (change.resolve) {
			const index = next.needsYou.findIndex((item) => item.id === change.resolve);
			if (index === -1) throw notFound(`needs-you item ${change.resolve}`);
			const [item] = next.needsYou.splice(index, 1);
			if (item && !change.drop) next.done.push(item);
		}
		if (change.add) {
			const add = checkItem(change.add, "add");
			itemId = add.id && add.id.length > 0 ? add.id : newDigestItemId();
			next.needsYou = next.needsYou.filter((item) => item.id !== itemId);
			next.needsYou.push({ ...add, id: itemId, text: add.text.trim() });
		}
		const digest = this.set(captainId, next);
		return itemId ? { digest, itemId } : { digest };
	}

	get(captainId: string | undefined): DigestGetResult {
		const store = this.ctx.store;
		if (captainId) {
			const captain = store.getCaptain(captainId);
			if (!captain) throw notFound(`captain ${captainId}`);
			return { captains: [store.captainDigest(captain)], markdown: store.readCaptainDigestMarkdown(captainId) };
		}
		const captains = store.captainDigests();
		return { captains, markdown: renderGlobalDigest(captains) };
	}

	scheduleGlobal(): void {
		if (this.timer) return;
		this.timer = setTimeout(() => {
			this.timer = undefined;
			this.writeGlobal();
		}, GLOBAL_DEBOUNCE_MS);
		this.timer.unref();
	}

	writeGlobal(): void {
		try {
			this.ctx.store.writeGlobalDigest();
		} catch (error) {
			this.ctx.log.error("could not write the global digest", error);
		}
	}

	dispose(): void {
		this.off();
		if (this.timer) clearTimeout(this.timer);
		this.timer = undefined;
		this.writeGlobal();
	}
}
