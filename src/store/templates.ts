/**
 * Drive template files. The Markdown lives in `src/extension/agent/templates/` (owned by
 * WP5); the store only fills in `{{placeholders}}` and writes the files when a Drive is created.
 */

import { readFileSync } from "node:fs";
import { formatModelRef } from "../protocol/config.ts";
import type { Agent } from "../protocol/model.ts";

export const DRIVE_TEMPLATE_FILES = ["AGENTS.md", "THREADS.md", "NOTES.md"] as const;
export type DriveTemplateFile = (typeof DRIVE_TEMPLATE_FILES)[number];

const TEMPLATE_DIR = new URL("../extension/agent/templates/", import.meta.url);

const FALLBACK: Record<DriveTemplateFile, string> = {
	"AGENTS.md": "# {{name}}: agent rules\n\nPurpose: {{purpose}}\n",
	"THREADS.md": "# Thread rules for {{name}}\n",
	"NOTES.md": "# {{name}}: notes\n",
};

/** `projectRemote`: the project's normalized git remote, when known (portable agents). */
export function templateVariables(agent: Agent, projectRemote = ""): Record<string, string> {
	return {
		name: agent.name,
		id: agent.id,
		purpose: agent.purpose,
		projectDir: agent.projectDir ?? "",
		projectRemote,
		agentModel: formatModelRef(agent.model),
		codingModel: formatModelRef(agent.threadModels.coding),
		simpleModel: formatModelRef(agent.threadModels.simple),
		trivialModel: formatModelRef(agent.threadModels.trivial),
	};
}

/** Replace `{{key}}` with values; unknown keys are left as they are. */
export function fillTemplate(template: string, vars: Record<string, string>): string {
	return template.replace(/\{\{(\w+)\}\}/g, (match, key: string) => vars[key] ?? match);
}

export function readDriveTemplate(file: DriveTemplateFile): string {
	try {
		return readFileSync(new URL(file, TEMPLATE_DIR), "utf8");
	} catch {
		return FALLBACK[file];
	}
}

export function renderDriveTemplates(agent: Agent): Record<DriveTemplateFile, string> {
	const vars = templateVariables(agent);
	return {
		"AGENTS.md": fillTemplate(readDriveTemplate("AGENTS.md"), vars),
		"THREADS.md": fillTemplate(readDriveTemplate("THREADS.md"), vars),
		"NOTES.md": fillTemplate(readDriveTemplate("NOTES.md"), vars),
	};
}
