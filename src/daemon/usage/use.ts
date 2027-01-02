/**
 * Which subscription logins Helm is using: an agent, a thread or Orchestrator made a call on one in the
 * last `USE_MS`. The ledger's rows are per hour, so `look` runs after each scan and sees which counts
 * grew. After a start nothing is in use until the first new call.
 */

import { loginKey, onLogin } from "./extra.ts";
import type { OwnedRow } from "./ledger.ts";
import type { SubscriptionLogin } from "./limits.ts";
import type { SummaryLookup } from "./summary.ts";

export const USE_MS = 15 * 60_000;

export class LoginUse {
	private readonly lookup: SummaryLookup;
	private readonly now: () => number;
	private readonly seen = new Map<string, { calls: number; usedAt?: number }>();

	constructor(lookup: SummaryLookup, now: () => number) {
		this.lookup = lookup;
		this.now = now;
	}

	look(logins: SubscriptionLogin[], rows: Iterable<OwnedRow>): void {
		const all = [...rows];
		for (const login of logins) {
			const users = [login, ...(login.sharedWith ?? [])];
			let calls = 0;
			for (const row of all) if (users.some((l) => onLogin(row, l, this.lookup))) calls += row.calls;
			const last = this.seen.get(loginKey(login));
			if (!last) this.seen.set(loginKey(login), { calls });
			else if (calls !== last.calls) this.seen.set(loginKey(login), { calls, usedAt: this.now() });
		}
	}

	busy(login: SubscriptionLogin): boolean {
		const at = this.seen.get(loginKey(login))?.usedAt;
		return at !== undefined && this.now() - at < USE_MS;
	}
}
