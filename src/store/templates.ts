/**
 * Drive template files. The Markdown lives in `src/extension/captain/templates/` (owned by
 * WP5); the store only fills in `{{placeholders}}` and writes the files when a Drive is created.
 */

import { readFileSync } from "node:fs";
import { formatModelRef } from "../protocol/config.ts";
import type { Captain } from "../protocol/model.ts";

export const DRIVE_TEMPLATE_FILES = ["AGENTS.md", "THREADS.md", "NOTES.md"] as const;
export type DriveTemplateFile = (typeof DRIVE_TEMPLATE_FILES)[number];

const TEMPLATE_DIR = new URL("../extension/captain/templates/", import.meta.url);

const FALLBACK: Record<DriveTemplateFile, string> = {
	"AGENTS.md": "# {{name}}: captain rules\n\nPurpose: {{purpose}}\n",
	"THREADS.md": "# Crew rules for {{name}}\n",
	"NOTES.md": "# {{name}}: notes\n",
};

export function templateVariables(captain: Captain): Record<string, string> {
	return {
		name: captain.name,
		id: captain.id,
		purpose: captain.purpose,
		projectDir: captain.projectDir ?? "",
		captainModel: formatModelRef(captain.model),
		codingModel: formatModelRef(captain.crewModels.coding),
		simpleModel: formatModelRef(captain.crewModels.simple),
		trivialModel: formatModelRef(captain.crewModels.trivial),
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

export function renderDriveTemplates(captain: Captain): Record<DriveTemplateFile, string> {
	const vars = templateVariables(captain);
	return {
		"AGENTS.md": fillTemplate(readDriveTemplate("AGENTS.md"), vars),
		"THREADS.md": fillTemplate(readDriveTemplate("THREADS.md"), vars),
		"NOTES.md": fillTemplate(readDriveTemplate("NOTES.md"), vars),
	};
}
