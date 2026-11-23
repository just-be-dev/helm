import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import helm from "../../src/extension/index.ts";

/** Records calls on a minimal ExtensionAPI stand-in. */
function fakePi(): { pi: ExtensionAPI; calls: string[] } {
	const calls: string[] = [];
	const handler: ProxyHandler<object> = {
		get(_target, prop) {
			return (...args: unknown[]) => {
				calls.push(`${String(prop)}:${typeof args[0] === "string" ? args[0] : ""}`);
			};
		},
	};
	// SAFETY: the entry only calls methods on the API; the proxy records any method call.
	return { pi: new Proxy({}, handler) as ExtensionAPI, calls };
}

describe("extension entry", () => {
	const saved = process.env.HELM_ROLE;
	afterEach(() => {
		if (saved === undefined) delete process.env.HELM_ROLE;
		else process.env.HELM_ROLE = saved;
	});

	it("registers nothing without HELM_ROLE (or with an unknown role)", async () => {
		for (const role of [undefined, "admin"]) {
			if (role === undefined) delete process.env.HELM_ROLE;
			else process.env.HELM_ROLE = role;
			const { pi, calls } = fakePi();
			await helm(pi);
			assert.deepEqual(calls, []);
		}
	});

	it("wires each role and closes the client on session_shutdown", async () => {
		for (const role of ["bridge", "captain", "crew"]) {
			process.env.HELM_ROLE = role;
			const { pi, calls } = fakePi();
			await helm(pi);
			assert.deepEqual(calls, ["on:session_shutdown"], role);
		}
	});
});
