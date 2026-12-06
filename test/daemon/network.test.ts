/**
 * helmd's connectivity monitor (src/daemon/network.ts) with an injected probe: no polling while
 * online, backoff while offline, transitions, and hosts from failing calls. Time is a ManualClock,
 * so the backoff runs exactly as far as the test advances it, whatever the machine's load.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ManualClock } from "../../src/daemon/clock.ts";
import { NetworkMonitor } from "../../src/daemon/network.ts";
import type { NetworkStatus } from "../../src/protocol/network.ts";
import { advanceUntil } from "../helpers.ts";

/** A probe whose answer the test flips; counts calls and records the hosts it was given. */
function fakeProbe(): {
	up: boolean;
	calls: number;
	hosts: string[][];
	probe: (hosts: readonly string[]) => Promise<void>;
} {
	const p = {
		up: true,
		calls: 0,
		hosts: [] as string[][],
		probe: async (hosts: readonly string[]) => {
			p.calls++;
			p.hosts.push([...hosts]);
			if (!p.up) throw new Error("getaddrinfo ENOTFOUND api.anthropic.com");
		},
	};
	return p;
}

describe("NetworkMonitor", () => {
	it("does not probe while online until a call reports a failure", async () => {
		const p = fakeProbe();
		const clock = new ManualClock();
		const m = new NetworkMonitor({ probe: p.probe, backoffMs: [10], clock });
		try {
			await clock.advance(40);
			assert.equal(p.calls, 0);
			assert.equal(m.online, true);
			// A blip: the check finds the network up, nothing changes.
			const status = await m.report("socket hang up");
			assert.equal(status.state, "online");
			assert.equal(p.calls, 1);
			await clock.advance(40);
			assert.equal(p.calls, 1, "no polling after a successful check");
		} finally {
			m.dispose();
		}
	});

	it("goes offline, checks with backoff, and comes back online once", async () => {
		const p = fakeProbe();
		const clock = new ManualClock();
		const changes: NetworkStatus[] = [];
		const m = new NetworkMonitor({
			probe: p.probe,
			backoffMs: [10, 20],
			clock,
			onChange: (s) => changes.push(s),
		});
		try {
			p.up = false;
			const status = await m.report("getaddrinfo ENOTFOUND api.anthropic.com");
			assert.equal(status.state, "offline");
			assert.match(status.error ?? "", /ENOTFOUND/);
			assert.ok(status.nextCheckAt, "says when it checks again");
			assert.equal(changes.length, 1);
			// More reports while offline join the backoff instead of probing at once.
			const before = p.calls;
			await m.report("getaddrinfo ENOTFOUND api.anthropic.com");
			await m.report("connect ECONNREFUSED");
			assert.equal(p.calls, before);
			await advanceUntil(clock, () => p.calls >= 3, 10);
			assert.equal(m.online, false);
			assert.equal(changes.length, 1, "no event per failed check");

			p.up = true;
			const online = m.whenOnline();
			await advanceUntil(clock, () => m.online, 10);
			await online;
			assert.equal(changes.length, 2);
			assert.equal(changes[1]?.state, "online");
			const calls = p.calls;
			await clock.advance(60);
			assert.equal(p.calls, calls, "stops checking once online");
		} finally {
			m.dispose();
		}
	});

	it("probes the hosts failing calls named, and forgets them once online", async () => {
		const p = fakeProbe();
		const clock = new ManualClock();
		const m = new NetworkMonitor({ probe: p.probe, backoffMs: [10], clock });
		try {
			p.up = false;
			await m.report("getaddrinfo ENOTFOUND api.openai.com");
			assert.deepEqual(p.hosts[0], ["api.openai.com"]);
			p.up = true;
			await advanceUntil(clock, () => m.online, 10);
			await clock.advance(0); // the check that found it online has finished
			await m.report("socket hang up");
			assert.deepEqual(p.hosts.at(-1), []);
		} finally {
			m.dispose();
		}
	});

	it("noteSuccess: a call that got through ends the offline state", async () => {
		const p = fakeProbe();
		const clock = new ManualClock();
		const m = new NetworkMonitor({ probe: p.probe, backoffMs: [60_000], clock });
		try {
			p.up = false;
			await m.report("fetch failed");
			assert.equal(m.online, false);
			m.noteSuccess();
			assert.equal(m.online, true);
			assert.equal(m.status().error, undefined);
		} finally {
			m.dispose();
		}
	});
});
