import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { needsYouContent, ThreadEmitter } from "../../src/extension/dispatch/emit.ts";

describe("ThreadEmitter.needsYou", () => {
	it("posts no transcript message when the list empties", () => {
		const sent: unknown[] = [];
		const entries: unknown[] = [];
		// SAFETY: only sendMessage and appendEntry are used, and the fakes record their calls.
		const sink = { sendMessage: (m: unknown) => sent.push(m), appendEntry: (...a: unknown[]) => entries.push(a) };
		const emitter = new ThreadEmitter(sink as unknown as ConstructorParameters<typeof ThreadEmitter>[0]);
		emitter.needsYou({ captainId: "board", captainName: "Board", items: [], added: [], seq: 1 });
		assert.equal(sent.length, 0);
		assert.ok(!/nothing needs you/i.test(JSON.stringify(sent)));
		assert.equal(entries.length, 1, "only a silent entry");
	});

	it("still describes a non-empty list", () => {
		const text = needsYouContent({
			captainId: "board",
			captainName: "Board",
			items: [{ id: "a", text: "merge?" }],
			added: ["a"],
			seq: 2,
		});
		assert.match(text, /Board needs you/);
	});
});
