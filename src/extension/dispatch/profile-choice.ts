/**
 * Choosing a new captain's profile in Dispatch (`src/protocol/profiles.ts`): an explicit choice
 * first; else, when more than one profile has a description, one classifier call (the router's
 * classifier, `RouteClassifier.choose`) picks among the descriptions from the captain's name,
 * purpose and first message; else the default. Dispatch passes the result to `captain.create`
 * (`profile`, `profileChoice`), and helmd records it on the captain.
 *
 * Failure is a supported state: no classifier, a timeout, or an unsure answer all mean the default
 * profile, with the reason recorded.
 */

import type { ClassifierContext, JsonObject } from "@earendil-works/pi-ai";
import type { HelmClient } from "../../client/index.ts";
import { type ProfileChoiceBy, type ProfileListResult, decideProfile, pickProfile } from "../../protocol/profiles.ts";
import type { RouteClassifier } from "./classifier.ts";

export const PROFILE_QUESTION_ID = "profile";

export interface NewCaptainSketch {
	name: string;
	purpose?: string;
	firstMessage?: string;
}

function excerpt(text: string, max: number): string {
	const flat = text.replace(/\s+/gu, " ").trim();
	return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

/** The classifier request: the new captain as state, one `choice` question over profile ids. Pure. */
export function buildProfileContext(
	captain: NewCaptainSketch,
	candidates: ReadonlyArray<{ id: string; name: string; description: string }>,
): ClassifierContext {
	const state: JsonObject = { captain_name: excerpt(captain.name, 100) };
	if (captain.purpose) state.purpose = excerpt(captain.purpose, 800);
	if (captain.firstMessage) state.first_message = excerpt(captain.firstMessage, 1500);
	state.profiles = candidates.map((c) => ({ label: c.id, name: c.name, description: excerpt(c.description, 400) }));
	const criteria: Record<string, string> = {};
	for (const c of candidates) criteria[c.id] = `Profile ${c.name}: ${excerpt(c.description, 300)}`;
	return {
		state,
		questions: {
			[PROFILE_QUESTION_ID]: {
				type: "choice",
				instructions:
					"A new captain (a long-lived agent that owns one area of work) is being created. Which profile (whose account and credentials it runs on) fits it? Judge from its name, purpose and first message against each profile's description.",
				criteria,
			},
		},
	};
}

export interface ProfilePick {
	profile?: string;
	profileChoice?: { by: ProfileChoiceBy; reason: string };
}

/**
 * The `captain.create` fields for a new captain's profile. `explicit` is a profile id or name the
 * user gave. Throws when `explicit` names no profile. Returns `{}` when helmd cannot list profiles
 * (an older helmd): helmd then applies its default.
 */
export async function chooseProfile(
	client: Pick<HelmClient, "request">,
	classifier: RouteClassifier | undefined,
	captain: NewCaptainSketch,
	explicit?: string,
	timeoutMs = 8000,
): Promise<ProfilePick> {
	let list: ProfileListResult;
	try {
		list = await client.request("profile.list", {});
	} catch (error) {
		if (explicit) throw error;
		return {};
	}
	const decision = decideProfile(list, explicit);
	if (decision.kind === "explicit")
		return { profile: decision.profileId, profileChoice: { by: "user", reason: "chosen by the user" } };
	if (decision.kind === "default") {
		if (list.profiles.length <= 1) return {};
		return { profile: decision.profileId, profileChoice: { by: "default", reason: decision.reason } };
	}
	let probabilities: Record<string, number> | undefined;
	let why: string | undefined;
	if (!classifier?.choose) why = "no classifier";
	else {
		const answer = await classifier
			.choose(buildProfileContext(captain, decision.candidates), PROFILE_QUESTION_ID, AbortSignal.timeout(timeoutMs))
			.catch(() => undefined);
		probabilities = answer?.probabilities;
		if (!answer) why = classifier.lastError ?? "no classifier answer";
	}
	const pick = pickProfile(probabilities, decision.candidates, list.defaultId, why);
	return { profile: pick.profileId, profileChoice: { by: pick.by, reason: pick.reason } };
}
