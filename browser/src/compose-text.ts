/**
 * The side panel composer's text operations, without the DOM (so `test/browser/compose-text.test.ts`
 * runs them in Node): inserting a chosen `@` mention, and the history of sent messages that ↑/↓ walk
 * through, as in Dispatch's terminal editor.
 */

/**
 * Replace the `@query` that ends at `cursor` with `@handle ` (Dispatch's `applyCompletion`: no extra
 * space when whitespace follows). Undefined when the text before the cursor is not `@query`.
 */
export function applyMention(
	text: string,
	cursor: number,
	query: string,
	handle: string,
): { text: string; cursor: number } | undefined {
	const start = cursor - query.length - 1;
	if (start < 0 || text.slice(start, cursor) !== `@${query}`) return undefined;
	const before = text.slice(0, start);
	const after = text.slice(cursor);
	const space = /^\s/u.test(after) ? "" : " ";
	return { text: `${before}@${handle}${space}${after}`, cursor: before.length + handle.length + 2 };
}

/** A slash command (`/captain list`): it goes to Dispatch as typed, without the `[browser]` block. */
export function isSlashCommand(text: string): boolean {
	return /^\/[\p{L}\p{N}_-]/u.test(text.trimStart());
}

/** Sent messages, newest last; ↑ on the first line walks back, ↓ on the last line forward. */
export class InputHistory {
	private entries: string[];
	private readonly max: number;
	/** The entry shown (index into `entries`), or undefined while editing a fresh draft. */
	private index: number | undefined;
	/** The draft from before the walk, restored when ↓ walks past the newest entry. */
	private draft = "";

	constructor(entries: readonly string[] = [], max = 100) {
		this.entries = entries.slice(-max);
		this.max = max;
	}

	get all(): readonly string[] {
		return this.entries;
	}

	/** Remember a sent message (not a repeat of the last one) and stop walking. */
	record(text: string): void {
		const t = text.trim();
		this.index = undefined;
		this.draft = "";
		if (!t || this.entries.at(-1) === t) return;
		this.entries.push(t);
		if (this.entries.length > this.max) this.entries = this.entries.slice(-this.max);
	}

	/** The user edited the text: the walk is over. */
	edited(): void {
		this.index = undefined;
	}

	/** ↑: the previous entry, or undefined when there is none (the key then moves the cursor). */
	up(current: string): string | undefined {
		if (this.entries.length === 0) return undefined;
		if (this.index === undefined) {
			this.draft = current;
			this.index = this.entries.length;
		}
		if (this.index === 0) return undefined;
		this.index--;
		return this.entries[this.index];
	}

	/** ↓: the next entry, the draft after the newest, or undefined when not walking. */
	down(): string | undefined {
		if (this.index === undefined) return undefined;
		this.index++;
		if (this.index >= this.entries.length) {
			this.index = undefined;
			return this.draft;
		}
		return this.entries[this.index];
	}

	get walking(): boolean {
		return this.index !== undefined;
	}
}
