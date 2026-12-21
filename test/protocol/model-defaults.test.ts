/**
 * The default models (src/protocol/config.ts `DEFAULT_CONFIG.models`): Claude Opus 5.6 for agents
 * and coding threads, Sonnet 5.6 for simple threads, Orchestrator and UI questions, with list prices
 * in the default thread allowlist for a Pi whose registry does not know them yet.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_CONFIG, resolveConfig } from "../../src/protocol/config.ts";
import type { ModelRef } from "../../src/protocol/model.ts";
import { closestModel, mapModelRef } from "../../src/protocol/provider-map.ts";
import {
	effectiveThreadModels,
	findThreadModel,
	formatThreadModelLine,
	parseThreadModelChoice,
	type ThreadModelChoice,
} from "../../src/protocol/thread-models.ts";
import { threadChoicesWithPrices } from "../../src/extension/agent/prompt.ts";

const ref = (s: string): ModelRef => {
	const [provider, id] = s.split("/") as [string, string];
	return { provider, id };
};
const OPUS = ref("anthropic/claude-opus-5-6");
const SONNET = ref("anthropic/claude-sonnet-5-6");

describe("default models", () => {
	it("are Opus 5.6 for agents and coding threads, Sonnet 5.6 for simple threads, Orchestrator and questions", () => {
		const { config } = resolveConfig(undefined);
		assert.equal(config.models.agent, "anthropic/claude-opus-5-6");
		assert.equal(config.models.thread.coding, "anthropic/claude-opus-5-6");
		assert.equal(config.models.thread.simple, "anthropic/claude-sonnet-5-6");
		assert.equal(config.models.dispatch, "anthropic/claude-sonnet-5-6");
		assert.equal(config.models.question, "anthropic/claude-sonnet-5-6");
		// No Haiku 5.6 yet: trivial threads, activity and compaction stay on Haiku 5.5.
		assert.equal(config.models.thread.trivial, "anthropic/claude-haiku-5-5");
		assert.equal(config.models.activity, "anthropic/claude-haiku-5-5");
	});

	it("allow the kind models, each a valid entry, the 5.6 ones with Anthropic's list prices", () => {
		const allowed = DEFAULT_CONFIG.models.threadAllowed.map((entry) => {
			const parsed = parseThreadModelChoice(entry);
			assert.notEqual(typeof parsed, "string", `invalid default entry: ${String(parsed)}`);
			return parsed as ThreadModelChoice;
		});
		for (const kind of ["coding", "simple", "trivial"] as const) {
			assert.ok(findThreadModel(allowed, ref(DEFAULT_CONFIG.models.thread[kind])), `${kind} model is in the list`);
		}
		assert.deepEqual(findThreadModel(allowed, OPUS)?.price, { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 });
		assert.deepEqual(findThreadModel(allowed, SONNET)?.price, {
			input: 2,
			output: 10,
			cacheRead: 0.1,
			cacheWrite: 2.5,
		});
	});

	it("show the config price when Pi's registry does not know the model, the registry's when it does", () => {
		const global = DEFAULT_CONFIG.models.threadAllowed.map((e) => parseThreadModelChoice(e) as ThreadModelChoice);
		const threadModels = {
			coding: ref(DEFAULT_CONFIG.models.thread.coding),
			simple: ref(DEFAULT_CONFIG.models.thread.simple),
			trivial: ref(DEFAULT_CONFIG.models.thread.trivial),
		};
		const list = effectiveThreadModels({ threadModels }, global);

		// Pi 1.10.0 without a models.json entry: no registry price for the 5.6 models.
		const unknown = threadChoicesWithPrices(list, () => undefined);
		const opus = findThreadModel(unknown, OPUS);
		assert.deepEqual(opus?.kinds, ["coding"]);
		assert.match(
			formatThreadModelLine(opus as NonNullable<typeof opus>),
			/default for coding; .*\$4 in \/ \$20 out \/ \$0\.2 cache read \/ \$5 cache write per MTok/,
		);
		assert.equal(findThreadModel(unknown, SONNET)?.price?.output, 10);

		// A registry that knows it (a models.json entry or a newer Pi) wins.
		const known = threadChoicesWithPrices(list, (m) =>
			m.id === "claude-opus-5-6" ? { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 } : undefined,
		);
		assert.equal(findThreadModel(known, OPUS)?.price?.input, 5);
	});

	it("map to the newest model of the family on a provider without 5.6, and to 5.6 once it lists it", () => {
		const map = { providers: { anthropic: "pi-sub-anthropic" } };
		const old = ["pi-sub-anthropic/claude-opus-5-5", "pi-sub-anthropic/claude-sonnet-5-5"];
		assert.equal(closestModel("pi-sub-anthropic", "claude-opus-5-6", old), "claude-opus-5-5");
		assert.match(mapModelRef(SONNET, map, old).substitution ?? "", /pi-sub-anthropic has no claude-sonnet-5-6/);
		const both = [...old, "pi-sub-anthropic/claude-opus-5-6", "pi-sub-anthropic/claude-sonnet-5-6"];
		assert.equal(closestModel("pi-sub-anthropic", "claude-opus-5", both), "claude-opus-5-6");
		assert.deepEqual(mapModelRef(SONNET, map, both), {
			ref: { provider: "pi-sub-anthropic", id: "claude-sonnet-5-6" },
		});
	});
});
