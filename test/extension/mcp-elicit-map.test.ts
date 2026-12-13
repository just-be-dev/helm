import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	cancelResult,
	type ElicitRequest,
	elicitationItem,
	elicitationResult,
} from "../../src/extension/mcp-elicit/map.ts";

const form = (properties: Record<string, unknown>, required?: string[]): ElicitRequest => ({
	server: "hub",
	mode: "form",
	message: "Pick",
	requestedSchema: { type: "object", properties, ...(required ? { required } : {}) },
});

describe("mcp-elicit map", () => {
	it("url mode: Open approval (openLink) and Decline", () => {
		const req: ElicitRequest = { server: "hub", mode: "url", message: "Approve x?", url: "https://h/a" };
		const item = elicitationItem(req);
		assert.equal(item.text, "hub: Approve x?");
		assert.equal(item.link, "https://h/a");
		assert.deepEqual(
			item.options.map((o) => [o.label, !!o.recommended, !!o.openLink]),
			[
				["Open approval", true, true],
				["Decline", false, false],
			],
		);
		assert.equal(item.allowText, false);
		assert.deepEqual(elicitationResult(req, { option: "Open approval" }), { ok: true, result: { action: "accept" } });
		assert.deepEqual(elicitationResult(req, { option: "decline" }), { ok: true, result: { action: "decline" } });
		assert.equal(elicitationResult(req, { text: "hm" }).ok, false);
	});

	it("enum / oneOf: options labelled by title", () => {
		const one = form({
			c: {
				type: "string",
				oneOf: [
					{ const: "r", title: "Red" },
					{ const: "g", title: "Green" },
				],
				default: "g",
			},
		});
		const item = elicitationItem(one);
		assert.deepEqual(
			item.options.map((o) => [o.label, o.description, !!o.recommended]),
			[
				["Red", "r", false],
				["Green", "g", true],
				["Decline", "Refuse this request.", false],
			],
		);
		assert.deepEqual(elicitationResult(one, { option: "red" }), {
			ok: true,
			result: { action: "accept", content: { c: "r" } },
		});
		const en = form({ c: { type: "string", enum: ["a", "b"] } });
		assert.deepEqual(elicitationResult(en, { option: "b" }), {
			ok: true,
			result: { action: "accept", content: { c: "b" } },
		});
		assert.equal(elicitationResult(en, { option: "z" }).ok, false);
	});

	it("boolean: Yes/No, default recommended", () => {
		const req = form({ ok: { type: "boolean", default: false } });
		const item = elicitationItem(req);
		assert.deepEqual(
			item.options.map((o) => [o.label, !!o.recommended]),
			[
				["Yes", false],
				["No", true],
				["Decline", false],
			],
		);
		assert.deepEqual(elicitationResult(req, { option: "Yes" }), {
			ok: true,
			result: { action: "accept", content: { ok: true } },
		});
		assert.deepEqual(elicitationResult(req, { option: "No" }), {
			ok: true,
			result: { action: "accept", content: { ok: false } },
		});
	});

	it("string: free text with hints, validated", () => {
		const req = form({ e: { type: "string", format: "email", maxLength: 40 } }, ["e"]);
		const item = elicitationItem(req);
		assert.equal(item.allowText, true);
		assert.match(item.context ?? "", /format email/);
		assert.deepEqual(elicitationResult(req, { text: "a@b.co" }), {
			ok: true,
			result: { action: "accept", content: { e: "a@b.co" } },
		});
		const bad = elicitationResult(req, { text: "nope" });
		assert.equal(bad.ok, false);
		assert.equal(elicitationResult(req, { text: "" }).ok, false);
	});

	it("number / integer: parsed, re-asked on a bad value", () => {
		const req = form({ n: { type: "integer", minimum: 1, maximum: 5 } });
		assert.equal(elicitationItem(req).allowText, true);
		assert.deepEqual(elicitationResult(req, { text: " 3 " }), {
			ok: true,
			result: { action: "accept", content: { n: 3 } },
		});
		assert.equal(elicitationResult(req, { text: "2.5" }).ok, false);
		assert.equal(elicitationResult(req, { text: "9" }).ok, false);
		assert.equal(elicitationResult(req, { text: "x" }).ok, false);
		const num = form({ n: { type: "number" } });
		assert.deepEqual(elicitationResult(num, { text: "2.5" }), {
			ok: true,
			result: { action: "accept", content: { n: 2.5 } },
		});
	});

	it("several fields: one JSON answer validated against requestedSchema", () => {
		const req = form({ a: { type: "string" }, b: { type: "boolean" }, c: { type: "string", enum: ["x", "y"] } }, ["a"]);
		const item = elicitationItem(req);
		assert.equal(item.allowText, true);
		assert.match(item.context ?? "", /JSON object/);
		assert.match(item.context ?? "", /"a" \(required\)/);
		assert.deepEqual(elicitationResult(req, { text: '{"a":"hi","b":true,"c":"y"}' }), {
			ok: true,
			result: { action: "accept", content: { a: "hi", b: true, c: "y" } },
		});
		assert.equal(elicitationResult(req, { text: '{"b":true}' }).ok, false); // missing required
		assert.equal(elicitationResult(req, { text: '{"a":"hi","c":"z"}' }).ok, false);
		assert.equal(elicitationResult(req, { text: '{"a":"hi","q":1}' }).ok, false);
		assert.equal(elicitationResult(req, { text: "nope" }).ok, false);
	});

	it("any: Decline → decline, expiry/abort → cancel", () => {
		const req = form({ a: { type: "string" }, b: { type: "number" } });
		assert.ok(elicitationItem(req).options.some((o) => o.label === "Decline"));
		assert.deepEqual(elicitationResult(req, { option: "Decline" }), { ok: true, result: { action: "decline" } });
		assert.deepEqual(cancelResult(), { action: "cancel" });
	});
});
