import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatComputerStatus } from "../../src/cli/computer.ts";
import { CUA_DRIVER_INSTALL_COMMAND, CUA_DRIVER_VERSION } from "../../src/protocol/index.ts";

const base = {
	pending: [],
	enabledFor: [],
	pinnedVersion: CUA_DRIVER_VERSION,
	installCommand: CUA_DRIVER_INSTALL_COMMAND,
};

describe("helm computer status", () => {
	it("prints the pinned install when cua-driver is missing", () => {
		const out = formatComputerStatus({ ...base, driver: { installed: false, ready: false, problem: "not installed" } });
		assert.match(out, /cua-driver: not installed \(Helm is tested with 0\.82\.1\)/);
		assert.match(out, /CUA_DRIVER_RS_VERSION=0\.82\.1/);
		assert.match(out, /Screen: free/);
		assert.match(out, /Enabled for: no agent/);
	});

	it("prints the grant for a missing permission, and who holds the screen", () => {
		const out = formatComputerStatus({
			...base,
			enabledFor: ["board"],
			driver: {
				installed: true,
				path: "/u/.local/bin/cua-driver",
				version: "0.82.1",
				accessibility: true,
				screenRecording: false,
				ready: false,
				problem: "Screen Recording is not granted",
			},
			lease: {
				threadId: "board-3",
				agentId: "board",
				threadName: "Attach video",
				grantedAt: "2026-01-01T10:00:00Z",
				expiresAt: "2026-01-01T10:15:00Z",
			},
		});
		assert.match(out, /Accessibility: granted, Screen Recording: missing/);
		assert.match(out, /\/u\/\.local\/bin\/cua-driver permissions grant/);
		assert.match(out, /Screen: Attach video \(board-3\) until \d{1,2}:\d\d [AP]M/);
		assert.match(out, /Enabled for: board/);
	});
});
