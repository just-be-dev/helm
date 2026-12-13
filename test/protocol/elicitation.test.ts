import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	DigestItem,
	ElicitationCloseParams,
	ElicitationOpenParams,
	HELM_EVENT_TYPES,
	HELM_METHODS,
	HelmEvent,
	METHOD_ROLES,
} from "../../src/protocol/index.ts";
import { decodeJsonOrThrow } from "../../src/protocol/schema.ts";

describe("elicitation protocol", () => {
	it("lets only agent and thread connections open and close", () => {
		assert.ok(HELM_METHODS.includes("elicitation.open"));
		assert.deepEqual([...METHOD_ROLES["elicitation.open"]].sort(), ["agent", "thread"]);
		assert.deepEqual([...METHOD_ROLES["elicitation.close"]].sort(), ["agent", "thread"]);
	});

	it("decodes open params in both modes", () => {
		const url = decodeJsonOrThrow(
			ElicitationOpenParams,
			{ server: "hub", mode: "url", message: "Approve?", url: "https://x/a", expiresAt: "2026-01-01T00:00:00Z" },
			"open",
		);
		assert.equal(url.url, "https://x/a");
		const form = decodeJsonOrThrow(
			ElicitationOpenParams,
			{ server: "hub", mode: "form", message: "Pick", requestedSchema: { type: "object", properties: {} } },
			"open",
		);
		assert.equal(form.requestedSchema?.type, "object");
		assert.throws(() => decodeJsonOrThrow(ElicitationOpenParams, { server: "hub", mode: "x", message: "m" }, "open"));
		assert.throws(() => decodeJsonOrThrow(ElicitationCloseParams, { itemId: "i", outcome: "nope" }, "close"));
	});

	it("carries the answered event and the item fields", () => {
		assert.ok(HELM_EVENT_TYPES.includes("elicitation.answered"));
		const ev = decodeJsonOrThrow(
			HelmEvent,
			{
				seq: 1,
				time: "2026-01-01T00:00:00Z",
				type: "elicitation.answered",
				agentId: "a",
				threadId: "t",
				itemId: "i",
				action: "accept",
				content: { choice: "yes" },
			},
			"event",
		);
		assert.equal(ev.type, "elicitation.answered");
		const item = decodeJsonOrThrow(
			DigestItem,
			{
				id: "i",
				text: "hub: Approve?",
				link: "https://x/a",
				options: [{ label: "Open approval", openLink: true, recommended: true }, { label: "Decline" }],
				elicitation: { threadId: "t", server: "hub", mode: "url" },
			},
			"item",
		);
		assert.equal(item.options?.[0]?.openLink, true);
		assert.equal(item.elicitation?.mode, "url");
	});
});
