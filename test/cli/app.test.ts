import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { appCandidates } from "../../src/cli/app.ts";

describe("helm app", () => {
	it("looks for Helm.app in ~/Applications then /Applications on macOS, and the checkout's build", () => {
		const mac = appCandidates({ HOME: "/Users/you" }, "darwin");
		assert.deepEqual(mac.bundle, ["/Users/you/Applications/Helm.app", "/Applications/Helm.app"]);
		assert.match(mac.binary, /\/blood\/out\/helm$/);
		const linux = appCandidates({ HOME: "/home/you" }, "linux");
		assert.deepEqual(linux.bundle, []);
		assert.match(linux.binary, /app\/target\/release\/helm-app$/);
	});
});
