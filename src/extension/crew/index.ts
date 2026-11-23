/**
 * Helm extension, crew module (WP5).
 *
 * - On every run (`before_agent_start`), the system prompt gets: who this thread works for and
 *   that its final message is the captain's report (`helm_crew`), its original task
 *   (`crew_task`, so it survives compaction), and the captain's CREW.md (`crew_rules`), re-read
 *   each time. Pi only sends a section again when it changed.
 * - Tools: `report` and `ask_captain` (`tools.ts`).
 *
 * Nothing here opens a socket during registration: the client connects on first use.
 */

import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readText } from "../../store/fs.ts";
import { loadSelf } from "../captain/self.ts";
import type { HelmExtension } from "../context.ts";
import {
	buildCrewPrompt,
	buildCrewRulesSection,
	buildCrewTaskSection,
	CREW_RULES_SECTION,
	CREW_SECTION,
	CREW_TASK_SECTION,
} from "./prompt.ts";
import { crewTools } from "./tools.ts";

export function register(pi: ExtensionAPI, helm: HelmExtension): void {
	const toolContext: Parameters<typeof crewTools>[0] = { client: () => helm.client() };
	if (helm.env.threadId) toolContext.threadId = helm.env.threadId;
	for (const tool of crewTools(toolContext)) pi.registerTool(tool);

	pi.on("before_agent_start", async (event) => {
		const sections = event.systemPromptOptions.sections;
		const self = await loadSelf(helm);
		if (!self) {
			sections[CREW_SECTION] =
				"You are a crew thread in Helm, but Helm's daemon could not be reached to say for whom. Do the task in your messages; your final message of each turn is the report your captain reads.";
			return;
		}
		sections[CREW_SECTION] = buildCrewPrompt(self);
		if (self.thread.task?.trim()) sections[CREW_TASK_SECTION] = buildCrewTaskSection(self.thread.task);
		else delete sections[CREW_TASK_SECTION];

		const crewPath = join(self.drivePath, "CREW.md");
		const crewMd = readText(crewPath);
		if (crewMd?.trim()) sections[CREW_RULES_SECTION] = buildCrewRulesSection(crewMd, crewPath);
		else delete sections[CREW_RULES_SECTION];
	});
}
