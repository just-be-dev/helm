/**
 * Load `config.json` with defaults. A missing file is fine; a malformed one yields defaults
 * plus a warning (helmd must still start).
 */

import { type HelmConfig, resolveConfig } from "../protocol/config.ts";
import { readText } from "./fs.ts";

export interface LoadedConfig {
	config: HelmConfig;
	path: string;
	warnings: string[];
}

export function loadConfig(path: string): LoadedConfig {
	let parsed: unknown;
	const warnings: string[] = [];
	const text = readText(path);
	if (text !== undefined && text.trim().length > 0) {
		try {
			parsed = JSON.parse(text);
		} catch (error) {
			warnings.push(`config.json: not valid JSON (${(error as Error).message}); using defaults`);
		}
	}
	const resolved = resolveConfig(parsed);
	return { config: resolved.config, path, warnings: [...warnings, ...resolved.warnings] };
}
