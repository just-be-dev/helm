/**
 * The network error class (src/protocol/network.ts): outages vs real errors.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { hostOfError } from "../../src/daemon/network.ts";
import { isNetworkError, networkErrorLine } from "../../src/protocol/network.ts";

describe("isNetworkError", () => {
	const network = [
		"getaddrinfo ENOTFOUND api.anthropic.com",
		"OAuth refresh failed for pi-sub-anthropic: getaddrinfo ENOTFOUND api.anthropic.com",
		"Error: getaddrinfo EAI_AGAIN api.openai.com",
		"ECONNRESET: The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()",
		"The socket connection was closed unexpectedly.",
		"connect ECONNREFUSED 127.0.0.1:443",
		"connect ETIMEDOUT 160.79.104.10:443",
		"connect ENETUNREACH 2607:6bc0::10:443",
		"TypeError: fetch failed",
		"request to https://api.anthropic.com/v1/messages failed, reason: socket hang up",
		"Unable to connect. Is the computer able to access the url?",
		"UND_ERR_CONNECT_TIMEOUT",
		"Connection error.",
	];
	for (const text of network) {
		it(`network: ${text.slice(0, 60)}`, () => assert.equal(isNetworkError(text), true));
	}

	const real = [
		"401 Unauthorized: invalid x-api-key",
		'400 {"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long"}}',
		"404 model not found: claude-nope",
		"OAuth refresh failed for pi-sub-anthropic: invalid_grant (refresh token expired)",
		"403 Forbidden",
		"Your credit balance is too low to access the Anthropic API",
		"429 rate_limit_error: too many requests",
		"529 overloaded_error",
		"No API key found for anthropic",
		"aborted",
		"",
	];
	for (const text of real) {
		it(`not network: ${text.slice(0, 60) || "(empty)"}`, () => assert.equal(isNetworkError(text), false));
	}

	it("reads codes and causes (fetch hides the reason in `cause`)", () => {
		const cause = Object.assign(new Error("getaddrinfo ENOTFOUND api.anthropic.com"), { code: "ENOTFOUND" });
		const error = new TypeError("fetch failed", { cause });
		assert.equal(isNetworkError(error), true);
		assert.equal(isNetworkError(Object.assign(new Error("boom"), { code: "ECONNRESET" })), true);
		assert.equal(isNetworkError(new Error("boom")), false);
		assert.equal(isNetworkError(undefined), false);
		assert.equal(isNetworkError(null), false);
		assert.match(networkErrorLine(error), /fetch failed getaddrinfo ENOTFOUND api\.anthropic\.com/);
	});

	it("does not match codes inside other words", () => {
		assert.equal(isNetworkError("MYECONNRESETX"), false);
		assert.equal(isNetworkError("EPIPELINE stage failed"), false);
	});

	it("networkErrorLine: one line, capped", () => {
		const line = networkErrorLine(`a\n  b\t${"x".repeat(500)}`, 50);
		assert.equal(line.includes("\n"), false);
		assert.equal(line.length, 50);
		assert.ok(line.endsWith("…"));
	});

	it("hostOfError: the host a DNS failure names", () => {
		assert.equal(hostOfError("getaddrinfo ENOTFOUND api.openai.com"), "api.openai.com");
		assert.equal(hostOfError("OAuth refresh failed: getaddrinfo EAI_AGAIN API.Anthropic.com"), "api.anthropic.com");
		assert.equal(hostOfError("connect ECONNREFUSED 127.0.0.1:443"), undefined);
	});
});
