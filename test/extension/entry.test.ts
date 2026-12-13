import assert from "node:assert/strict";
import { after, afterEach, describe, it } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import helm from "../../src/extension/index.ts";

/** Records calls on a minimal ExtensionAPI stand-in and keeps `on` handlers. */
function fakePi(): { pi: ExtensionAPI; calls: string[]; emit: (event: string) => Promise<void> } {
	const calls: string[] = [];
	const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
	const handler: ProxyHandler<object> = {
		get(_target, prop) {
			return (...args: unknown[]) => {
				calls.push(`${String(prop)}:${typeof args[0] === "string" ? args[0] : ""}`);
				if (prop === "on" && typeof args[0] === "string" && typeof args[1] === "function") {
					const list = handlers.get(args[0]) ?? [];
					list.push(args[1] as (...a: unknown[]) => unknown);
					handlers.set(args[0], list);
				}
			};
		},
	};
	return {
		// SAFETY: the entry only calls methods on the API; the proxy records any method call.
		pi: new Proxy({}, handler) as ExtensionAPI,
		calls,
		emit: async (event) => {
			for (const h of handlers.get(event) ?? []) await h({}, {});
		},
	};
}

describe("extension entry", () => {
	const saved = process.env.HELM_ROLE;
	// Without a token the MCP module keeps Pi's built-in MCP (and reads no Pi settings), even when
	// the tests run inside a Helm thread.
	const savedToken = process.env.HELM_TOKEN;
	delete process.env.HELM_TOKEN;
	afterEach(() => {
		if (saved === undefined) delete process.env.HELM_ROLE;
		else process.env.HELM_ROLE = saved;
	});
	after(() => {
		if (savedToken !== undefined) process.env.HELM_TOKEN = savedToken;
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

	it("wires each role, ignores a second copy in the same process, and re-registers after shutdown", async () => {
		for (const role of ["dispatch", "agent", "thread"]) {
			process.env.HELM_ROLE = role;
			const first = fakePi();
			await helm(first.pi);
			// Role modules register their own tools, commands, and handlers first; the entry's shutdown hook comes last.
			assert.equal(first.calls.at(-1), "on:session_shutdown", role);
			assert.equal(first.calls.filter((c) => c === "on:session_shutdown").length, 1, role);

			const second = fakePi();
			await helm(second.pi);
			assert.deepEqual(second.calls, [], `${role}: second load is a no-op`);

			await first.emit("session_shutdown"); // like /reload
			const third = fakePi();
			await helm(third.pi);
			assert.deepEqual(third.calls, first.calls, `${role}: registers again after shutdown`);
			await third.emit("session_shutdown");
		}
	});
});
