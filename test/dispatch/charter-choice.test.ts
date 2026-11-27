/**
 * Dispatch choosing a new captain's charter: explicit first, the classifier among described
 * charters, the default otherwise; and `PiRegistryClassifier.choose` with a fake registry.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ClassifierApi, ClassifierModel, ClassifierResult } from "@earendil-works/pi-ai";
import {
	buildCharterContext,
	CHARTER_QUESTION_ID,
	chooseCharter,
} from "../../src/extension/dispatch/charter-choice.ts";
import {
	type ChoiceResult,
	PiRegistryClassifier,
	type RouteClassifier,
} from "../../src/extension/dispatch/classifier.ts";
import type { CharterInfo, CharterListResult } from "../../src/protocol/charters.ts";

function charter(id: string, description?: string): CharterInfo {
	return {
		id,
		name: id[0]!.toUpperCase() + id.slice(1),
		...(description ? { description } : {}),
		createdAt: "",
		updatedAt: "",
		default: id === "main",
		builtin: id === "main",
		agentDir: `/x/${id}`,
		credentials: [],
		captains: [],
	};
}

function client(list: CharterListResult | Error) {
	return {
		request: (async (method: string) => {
			assert.equal(method, "charter.list");
			if (list instanceof Error) throw list;
			return list;
		}) as never,
	};
}

/** A classifier whose `choose` answers from a script and records what it was asked. */
function fakeClassifier(answer: ChoiceResult | undefined, lastError?: string) {
	const asked: Array<{ questionId: string; state: unknown; labels: string[] }> = [];
	const c: RouteClassifier = {
		label: "fake",
		lastError,
		classify: async () => undefined,
		choose: async (context, questionId) => {
			const q = context.questions[questionId];
			asked.push({ questionId, state: context.state, labels: q?.type === "choice" ? Object.keys(q.criteria) : [] });
			return answer;
		},
	};
	return { classifier: c, asked };
}

const described: CharterListResult = {
	charters: [charter("main"), charter("personal", "my own side projects"), charter("work", "Acme, the day job")],
	defaultId: "main",
};

describe("charter choice in Dispatch", () => {
	it("asks the classifier among described charters with the captain's name, purpose and first message", async () => {
		const { classifier, asked } = fakeClassifier({
			probabilities: { personal: 0.9, work: 0.1 },
			label: "clef",
			model: "m",
		});
		const pick = await chooseCharter(client(described), classifier, {
			name: "Cantrip",
			purpose: "a toy spell engine",
			firstMessage: "set up the repo",
		});
		assert.deepEqual(pick, {
			charter: "personal",
			charterChoice: { by: "classifier", reason: "classifier: Personal 0.90" },
		});
		assert.equal(asked[0]?.questionId, CHARTER_QUESTION_ID);
		assert.deepEqual(asked[0]?.labels, ["personal", "work"]);
		assert.deepEqual(asked[0]?.state, {
			captain_name: "Cantrip",
			purpose: "a toy spell engine",
			first_message: "set up the repo",
			charters: [
				{ label: "personal", name: "Personal", description: "my own side projects" },
				{ label: "work", name: "Work", description: "Acme, the day job" },
			],
		});
	});

	it("an explicit charter skips the classifier; an unknown one throws", async () => {
		const { classifier, asked } = fakeClassifier(undefined);
		assert.deepEqual(await chooseCharter(client(described), classifier, { name: "X" }, "Work"), {
			charter: "work",
			charterChoice: { by: "user", reason: "chosen by the user" },
		});
		await assert.rejects(chooseCharter(client(described), classifier, { name: "X" }, "nope"), /no charter "nope"/u);
		assert.equal(asked.length, 0);
	});

	it("falls back to the default when the classifier is missing, fails, or is unsure", async () => {
		const failing = fakeClassifier(undefined, "no classifier available: clef (no credentials)");
		assert.deepEqual(await chooseCharter(client(described), failing.classifier, { name: "X" }), {
			charter: "main",
			charterChoice: { by: "default", reason: "the default charter (no classifier available: clef (no credentials))" },
		});
		const none = await chooseCharter(client(described), undefined, { name: "X" });
		assert.equal(none.charterChoice?.reason, "the default charter (no classifier)");
		const unsure = fakeClassifier({ probabilities: { personal: 0.45, work: 0.4 }, label: "clef", model: "m" });
		assert.equal((await chooseCharter(client(described), unsure.classifier, { name: "X" })).charter, "main");
	});

	it("without described charters: the default, recorded; with only main or an older helmd: nothing", async () => {
		const { classifier, asked } = fakeClassifier(undefined);
		const plain = { charters: [charter("main"), charter("personal")], defaultId: "personal" };
		assert.deepEqual(await chooseCharter(client(plain), classifier, { name: "X" }), {
			charter: "personal",
			charterChoice: {
				by: "default",
				reason: "the default charter (fewer than two charters have a description to choose by)",
			},
		});
		assert.deepEqual(
			await chooseCharter(client({ charters: [charter("main")], defaultId: "main" }), classifier, { name: "X" }),
			{},
		);
		assert.deepEqual(await chooseCharter(client(new Error("method not found")), classifier, { name: "X" }), {});
		assert.equal(asked.length, 0);
	});

	it("PiRegistryClassifier.choose sends the charter question and parses its answer", async () => {
		const model = {
			type: "classifier",
			id: "@cf/cloudflare/clef-flash",
			provider: "cloudflare-workers-ai",
			baseUrl: "https://example.invalid",
		} as ClassifierModel<ClassifierApi>;
		const calls: unknown[] = [];
		const classifier = new PiRegistryClassifier({
			registry: {
				findOfType: () => model,
				getAvailableOfType: async () => [model],
				classify: async (_m, context) => {
					calls.push(context);
					return {
						api: "cloudflare-workers-ai-system-one",
						provider: "cloudflare-workers-ai",
						model: model.id,
						answers: {
							[CHARTER_QUESTION_ID]: {
								type: "choice",
								choice: "work",
								probabilities: { work: 0.7, personal: 0.3 },
								confidence: 0.7,
							},
						},
						stopReason: "stop",
						timestamp: 0,
					} as ClassifierResult;
				},
			},
			candidates: ["cloudflare-workers-ai/@cf/cloudflare/clef-flash"],
			timeoutMs: 1000,
			env: {},
		});
		const context = buildCharterContext({ name: "Billing" }, [
			{ id: "personal", name: "Personal", description: "mine" },
			{ id: "work", name: "Work", description: "Acme" },
		]);
		const answer = await classifier.choose(context, CHARTER_QUESTION_ID, new AbortController().signal);
		assert.deepEqual(answer, {
			probabilities: { work: 0.7, personal: 0.3 },
			label: "clef",
			model: "cloudflare-workers-ai/@cf/cloudflare/clef-flash",
		});
		assert.equal(calls.length, 1);
	});
});
