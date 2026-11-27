/**
 * Choosing a new captain's charter in the bridge (`src/protocol/charters.ts`): an explicit choice
 * first; else, when more than one charter has a description, one classifier call (the router's
 * classifier, `RouteClassifier.choose`) picks among the descriptions from the captain's name,
 * purpose and first message; else the default. The bridge passes the result to `captain.create`
 * (`charter`, `charterChoice`), and helmd records it on the captain.
 *
 * Failure is a supported state: no classifier, a timeout, or an unsure answer all mean the default
 * charter, with the reason recorded.
 */

import type { ClassifierContext, JsonObject } from "@earendil-works/pi-ai";
import type { HelmClient } from "../../client/index.ts";
import { type CharterChoiceBy, type CharterListResult, decideCharter, pickCharter } from "../../protocol/charters.ts";
import type { RouteClassifier } from "./classifier.ts";

export const CHARTER_QUESTION_ID = "charter";

export interface NewCaptainSketch {
	name: string;
	purpose?: string;
	firstMessage?: string;
}

function excerpt(text: string, max: number): string {
	const flat = text.replace(/\s+/gu, " ").trim();
	return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

/** The classifier request: the new captain as state, one `choice` question over charter ids. Pure. */
export function buildCharterContext(
	captain: NewCaptainSketch,
	candidates: ReadonlyArray<{ id: string; name: string; description: string }>,
): ClassifierContext {
	const state: JsonObject = { captain_name: excerpt(captain.name, 100) };
	if (captain.purpose) state.purpose = excerpt(captain.purpose, 800);
	if (captain.firstMessage) state.first_message = excerpt(captain.firstMessage, 1500);
	state.charters = candidates.map((c) => ({ label: c.id, name: c.name, description: excerpt(c.description, 400) }));
	const criteria: Record<string, string> = {};
	for (const c of candidates) criteria[c.id] = `Charter ${c.name}: ${excerpt(c.description, 300)}`;
	return {
		state,
		questions: {
			[CHARTER_QUESTION_ID]: {
				type: "choice",
				instructions:
					"A new captain (a long-lived agent that owns one area of work) is being created. Which charter (whose account and credentials it runs on) fits it? Judge from its name, purpose and first message against each charter's description.",
				criteria,
			},
		},
	};
}

export interface CharterPick {
	charter?: string;
	charterChoice?: { by: CharterChoiceBy; reason: string };
}

/**
 * The `captain.create` fields for a new captain's charter. `explicit` is a charter id or name the
 * user gave. Throws when `explicit` names no charter. Returns `{}` when helmd cannot list charters
 * (an older helmd): helmd then applies its default.
 */
export async function chooseCharter(
	client: Pick<HelmClient, "request">,
	classifier: RouteClassifier | undefined,
	captain: NewCaptainSketch,
	explicit?: string,
	timeoutMs = 8000,
): Promise<CharterPick> {
	let list: CharterListResult;
	try {
		list = await client.request("charter.list", {});
	} catch (error) {
		if (explicit) throw error;
		return {};
	}
	const decision = decideCharter(list, explicit);
	if (decision.kind === "explicit")
		return { charter: decision.charterId, charterChoice: { by: "user", reason: "chosen by the user" } };
	if (decision.kind === "default") {
		if (list.charters.length <= 1) return {};
		return { charter: decision.charterId, charterChoice: { by: "default", reason: decision.reason } };
	}
	let probabilities: Record<string, number> | undefined;
	let why: string | undefined;
	if (!classifier?.choose) why = "no classifier";
	else {
		const answer = await classifier
			.choose(buildCharterContext(captain, decision.candidates), CHARTER_QUESTION_ID, AbortSignal.timeout(timeoutMs))
			.catch(() => undefined);
		probabilities = answer?.probabilities;
		if (!answer) why = classifier.lastError ?? "no classifier answer";
	}
	const pick = pickCharter(probabilities, decision.candidates, list.defaultId, why);
	return { charter: pick.charterId, charterChoice: { by: pick.by, reason: pick.reason } };
}
