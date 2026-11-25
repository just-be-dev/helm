/**
 * Turns a stream of checkout observations into settled changes (pure; the plugin polls).
 *
 * `base` is the commit the running code came from (HEAD when helmd started, then each applied
 * change). A change is reported once HEAD is on the followed branch, points at a commit other
 * than `base`, no git operation is in progress, and all of that held for `settleMs` without the
 * commit moving again. So a merge, a commit, a pull or a fast-forward is picked up once; a burst
 * of commits (a rebase, several merges in a row) becomes one change; a conflicted merge is waited
 * out; and while the checkout is on another branch nothing happens (switching back to the
 * followed branch is a change, since the working tree moved).
 */

import type { CheckoutState } from "./git.ts";

export interface Change {
	from: string;
	to: string;
}

export interface DetectorOptions {
	branch: () => string;
	settleMs: () => number;
}

/** Why the detector holds back right now (for logs), or undefined when nothing is pending. */
export type Holding = "other-branch" | "operation" | "settling" | undefined;

export class ChangeDetector {
	private readonly options: DetectorOptions;
	private baseCommit: string | undefined;
	private candidate: { commit: string; since: number } | undefined;
	holding: Holding;

	constructor(options: DetectorOptions, base?: string) {
		this.options = options;
		this.baseCommit = base;
	}

	get base(): string | undefined {
		return this.baseCommit;
	}

	/** Feed one observation; returns a change when one settled. */
	observe(state: CheckoutState, now: number): Change | undefined {
		if (state.error || !state.commit) {
			this.candidate = undefined;
			this.holding = undefined;
			return undefined;
		}
		if (this.baseCommit === undefined) {
			this.baseCommit = state.commit;
			return undefined;
		}
		if (state.commit === this.baseCommit) {
			this.candidate = undefined;
			this.holding = undefined;
			return undefined;
		}
		if (state.branch !== this.options.branch()) {
			this.candidate = undefined;
			this.holding = "other-branch";
			return undefined;
		}
		if (state.operation) {
			this.candidate = undefined;
			this.holding = "operation";
			return undefined;
		}
		if (this.candidate?.commit !== state.commit) {
			this.candidate = { commit: state.commit, since: now };
		}
		if (now - this.candidate.since < this.options.settleMs()) {
			this.holding = "settling";
			return undefined;
		}
		const change = { from: this.baseCommit, to: state.commit };
		this.baseCommit = state.commit;
		this.candidate = undefined;
		this.holding = undefined;
		return change;
	}
}
