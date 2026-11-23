/**
 * Helm extension, captain module (WP5).
 *
 * - Captain tools (crew_*, digest_set, needs_you, schedule, captain_list, captain_digest), each a
 *   thin call to helmd (`tools.ts`).
 * - The system prompt addition (`prompt.ts`): added in `before_agent_start` as Pi prompt
 *   sections, rebuilt on every run from helmd's view of the captain and the Drive's AGENTS.md.
 * - After Pi compacts the conversation, the next run starts with the captain's NOTES.md.
 *
 * Nothing here opens a socket during registration: the client connects on first use.
 */

import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readText } from "../../store/fs.ts";
import type { HelmExtension } from "../context.ts";
import {
	buildCaptainPrompt,
	buildCaptainRulesSection,
	buildNotesReminder,
	CAPTAIN_RULES_SECTION,
	CAPTAIN_SECTION,
} from "./prompt.ts";
import { loadSelf } from "./self.ts";
import { captainTools } from "./tools.ts";

export const NOTES_REMINDER_TYPE = "helm-captain-notes";

export function register(pi: ExtensionAPI, helm: HelmExtension): void {
	const captainId = async (): Promise<string> => {
		if (helm.env.captainId) return helm.env.captainId;
		const self = (await helm.client()).hello.self;
		if (!self) throw new Error("this process is not a Helm captain (no HELM_CAPTAIN_ID and no hello self)");
		return self.captain.id;
	};

	for (const tool of captainTools({ client: () => helm.client(), captainId })) pi.registerTool(tool);

	let compacted = false;
	pi.on("session_compact", () => {
		compacted = true;
	});

	pi.on("before_agent_start", async (event) => {
		const self = await loadSelf(helm);
		const sections = event.systemPromptOptions.sections;
		if (!self) {
			sections[CAPTAIN_SECTION] =
				"You are a captain in Helm, but Helm's daemon could not be reached to say which one. Avoid project work, tell the user Helm is unavailable, and try again later.";
			return undefined;
		}
		sections[CAPTAIN_SECTION] = buildCaptainPrompt({ captain: self.captain, drivePath: self.drivePath });

		// The Drive's AGENTS.md, unless Pi already loaded it as a context file (captain cwd = Drive).
		const agentsPath = join(self.drivePath, "AGENTS.md");
		const alreadyLoaded = event.systemPromptOptions.contextFiles.some((file) => file.path === agentsPath);
		const agentsMd = alreadyLoaded ? undefined : readText(agentsPath);
		if (agentsMd?.trim()) sections[CAPTAIN_RULES_SECTION] = buildCaptainRulesSection(agentsMd, agentsPath);
		else delete sections[CAPTAIN_RULES_SECTION];

		if (!compacted) return undefined;
		compacted = false;
		const notesPath = join(self.drivePath, "NOTES.md");
		return {
			message: {
				customType: NOTES_REMINDER_TYPE,
				content: buildNotesReminder(readText(notesPath), notesPath),
				display: false,
			},
		};
	});
}
