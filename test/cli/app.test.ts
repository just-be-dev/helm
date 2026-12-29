import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { appCandidates } from "../../src/cli/app.ts";

describe("helm app", () => {
	it("looks for Helm.app in ~/Applications then /Applications on macOS, and the checkout's build elsewhere", () => {
		const mac = appCandidates({ HOME: "/Users/you" }, "darwin");
		assert.deepEqual(mac.bundle, ["/Users/you/Applications/Helm.app", "/Applications/Helm.app"]);
		assert.equal(mac.binary, undefined);
		const linux = appCandidates({ HOME: "/home/you" }, "linux");
		assert.deepEqual(linux.bundle, []);
		assert.match(linux.binary ?? "", /\/blood\/out\/Helm$/);
	});
});
