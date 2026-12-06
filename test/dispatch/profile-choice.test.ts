/**
 * Dispatch choosing a new captain's profile: explicit first, the classifier among described
 * profiles, the default otherwise; and `PiRegistryClassifier.choose` with a fake registry.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ClassifierApi, ClassifierModel, ClassifierResult } from "@earendil-works/pi-ai";
import {
	type ChoiceResult,
	PiRegistryClassifier,
	type RouteClassifier,
} from "../../src/extension/dispatch/classifier.ts";
import {
	buildProfileContext,
	chooseProfile,
	PROFILE_QUESTION_ID,
} from "../../src/extension/dispatch/profile-choice.ts";
import type { ProfileInfo, ProfileListResult } from "../../src/protocol/profiles.ts";

function profile(id: string, description?: string): ProfileInfo {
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

function client(list: ProfileListResult | Error) {
	return {
		request: (async (method: string) => {
			assert.equal(method, "profile.list");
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

const described: ProfileListResult = {
	profiles: [profile("main"), profile("personal", "my own side projects"), profile("work", "Acme, the day job")],
	defaultId: "main",
};

describe("profile choice in Dispatch", () => {
	it("asks the classifier among described profiles with the captain's name, purpose and first message", async () => {
		const { classifier, asked } = fakeClassifier({
			probabilities: { personal: 0.9, work: 0.1 },
			label: "clef",
			model: "m",
		});
		const pick = await chooseProfile(client(described), classifier, {
			name: "Cantrip",
			purpose: "a toy spell engine",
			firstMessage: "set up the repo",
		});
		assert.deepEqual(pick, {
			profile: "personal",
			profileChoice: { by: "classifier", reason: "classifier: Personal 0.90" },
		});
		assert.equal(asked[0]?.questionId, PROFILE_QUESTION_ID);
		assert.deepEqual(asked[0]?.labels, ["personal", "work"]);
		assert.deepEqual(asked[0]?.state, {
			captain_name: "Cantrip",
			purpose: "a toy spell engine",
			first_message: "set up the repo",
			profiles: [
				{ label: "personal", name: "Personal", description: "my own side projects" },
				{ label: "work", name: "Work", description: "Acme, the day job" },
			],
		});
	});

	it("an explicit profile skips the classifier; an unknown one throws", async () => {
		const { classifier, asked } = fakeClassifier(undefined);
		assert.deepEqual(await chooseProfile(client(described), classifier, { name: "X" }, "Work"), {
			profile: "work",
			profileChoice: { by: "user", reason: "chosen by the user" },
		});
		await assert.rejects(chooseProfile(client(described), classifier, { name: "X" }, "nope"), /no profile "nope"/u);
		assert.equal(asked.length, 0);
	});

	it("falls back to the default when the classifier is missing, fails, or is unsure", async () => {
		const failing = fakeClassifier(undefined, "no classifier available: clef (no credentials)");
		assert.deepEqual(await chooseProfile(client(described), failing.classifier, { name: "X" }), {
			profile: "main",
			profileChoice: { by: "default", reason: "the default profile (no classifier available: clef (no credentials))" },
		});
		const none = await chooseProfile(client(described), undefined, { name: "X" });
		assert.equal(none.profileChoice?.reason, "the default profile (no classifier)");
		const unsure = fakeClassifier({ probabilities: { personal: 0.45, work: 0.4 }, label: "clef", model: "m" });
		assert.equal((await chooseProfile(client(described), unsure.classifier, { name: "X" })).profile, "main");
	});

	it("without described profiles: the default, recorded; with only main or an older helmd: nothing", async () => {
		const { classifier, asked } = fakeClassifier(undefined);
		const plain = { profiles: [profile("main"), profile("personal")], defaultId: "personal" };
		assert.deepEqual(await chooseProfile(client(plain), classifier, { name: "X" }), {
			profile: "personal",
			profileChoice: {
				by: "default",
				reason: "the default profile (fewer than two profiles have a description to choose by)",
			},
		});
		assert.deepEqual(
			await chooseProfile(client({ profiles: [profile("main")], defaultId: "main" }), classifier, { name: "X" }),
			{},
		);
		assert.deepEqual(await chooseProfile(client(new Error("method not found")), classifier, { name: "X" }), {});
		assert.equal(asked.length, 0);
	});

	it("PiRegistryClassifier.choose sends the profile question and parses its answer", async () => {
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
							[PROFILE_QUESTION_ID]: {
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
		const context = buildProfileContext({ name: "Billing" }, [
			{ id: "personal", name: "Personal", description: "mine" },
			{ id: "work", name: "Work", description: "Acme" },
		]);
		const answer = await classifier.choose(context, PROFILE_QUESTION_ID, new AbortController().signal);
		assert.deepEqual(answer, {
			probabilities: { work: 0.7, personal: 0.3 },
			label: "clef",
			model: "cloudflare-workers-ai/@cf/cloudflare/clef-flash",
		});
		assert.equal(calls.length, 1);
	});
});
