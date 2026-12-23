/** Side calls: a model without credentials falls back once, warns once, and the error names the setting. */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { missingCredentialsProvider, SideModelFallback, sideCallErrorText } from "../../src/daemon/side-models.ts";

const NO_KEY = "pi prompt: No API key found for pi-sub-anthropic.";

describe("side models", () => {
	it("recognizes Pi's missing-credentials error", () => {
		assert.equal(missingCredentialsProvider(NO_KEY), "pi-sub-anthropic");
		assert.equal(missingCredentialsProvider("rate limited"), undefined);
		assert.match(sideCallErrorText("models.question", "pi-sub-anthropic/x", NO_KEY), /Settings → Helper models/);
		assert.equal(sideCallErrorText("models.question", "m/x", "rate limited"), "rate limited");
	});

	it("falls back to the other model and warns once; the failing model is not retried at once", async () => {
		let t = 0;
		const warnings: string[] = [];
		const f = new SideModelFallback({ warn: (m) => warnings.push(m), now: () => t });
		const tried: string[] = [];
		const attempt = async (m: string): Promise<string> => {
			tried.push(m);
			if (m.startsWith("pi-sub")) throw new Error(NO_KEY);
			return `ok ${m}`;
		};
		assert.equal(
			await f.run("models.question", "main", "pi-sub-anthropic/a", ["anthropic/b"], attempt),
			"ok anthropic/b",
		);
		assert.equal(
			await f.run("models.question", "main", "pi-sub-anthropic/a", ["anthropic/b"], attempt),
			"ok anthropic/b",
		);
		assert.deepEqual(tried, ["pi-sub-anthropic/a", "anthropic/b", "anthropic/b"]);
		assert.equal(warnings.length, 1);
		assert.match(warnings[0] ?? "", /Helper models/);
		t += 10 * 60_000; // credentials may have been added since
		await f.run("models.question", "main", "pi-sub-anthropic/a", ["anthropic/b"], attempt);
		assert.equal(tried[3], "pi-sub-anthropic/a");
		assert.equal(warnings.length, 1);
	});

	it("without a fallback, or when the fallback fails too, the error says which setting to change", async () => {
		const f = new SideModelFallback({ warn: () => undefined });
		const fail = async (): Promise<string> => {
			throw new Error(NO_KEY);
		};
		await assert.rejects(f.run("models.activity", "main", "pi-sub-anthropic/a", [], fail), /Helper models/);
		await assert.rejects(
			f.run("models.activity", "main", "pi-sub-anthropic/a", ["pi-sub-anthropic/a"], fail),
			/Helper models/,
		);
		await assert.rejects(f.run("models.activity", "main", "x/a", ["y/b"], fail), /Helper models/);
		await assert.rejects(
			f.run("models.activity", "main", "x/a", ["y/b"], async () => {
				throw new Error("boom");
			}),
			/^Error: boom$/,
		);
	});

	it("skips the models the profile has no login for without a call, down to the last fallback", async () => {
		const warnings: string[] = [];
		const f = new SideModelFallback({ warn: (m) => warnings.push(m) });
		const tried: string[] = [];
		const attempt = async (m: string): Promise<string> => {
			tried.push(m);
			return m;
		};
		const own = (m: string): boolean => m.startsWith("anthropic/");
		const models = ["pi-sub-anthropic/b", undefined, "anthropic/c"];
		assert.equal(await f.run("models.activity", "warp", "pi-sub-anthropic/a", models, attempt, own), "anthropic/c");
		assert.deepEqual(tried, ["anthropic/c"]);
		assert.match(warnings.join(), /no credentials in profile warp; using "anthropic\/c"/);
		// No login for any of them: an error, not a call.
		await assert.rejects(
			f.run("compaction.model", "warp", "pi-sub-anthropic/a", ["x/b"], attempt, own),
			/no login for pi-sub-anthropic: pick another model in Helm's config.json/,
		);
		assert.equal(tried.length, 1);
	});
});
