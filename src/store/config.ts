/**
 * Load `config.json` with defaults. A missing file is fine; a malformed one yields defaults
 * plus a warning (helmd must still start).
 */

import { type HelmConfig, resolveConfig } from "../protocol/config.ts";
import { decodeJson } from "../protocol/schema.ts";
import { LocalConfig } from "../protocol/secrets.ts";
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

export interface LoadedLocalConfig {
	config: LocalConfig;
	path: string;
	warnings: string[];
}

/**
 * Load `config.local.json` (machine-specific: secret providers). Missing means `{}`; a malformed
 * file yields `{}` plus a warning.
 */
export function loadLocalConfig(path: string): LoadedLocalConfig {
	const text = readText(path);
	if (text === undefined || text.trim().length === 0) return { config: {}, path, warnings: [] };
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (error) {
		return { config: {}, path, warnings: [`config.local.json: not valid JSON (${(error as Error).message}); ignored`] };
	}
	const decoded = decodeJson(LocalConfig, parsed);
	if (!decoded.ok) return { config: {}, path, warnings: [`config.local.json: ${decoded.error}; ignored`] };
	return { config: decoded.value, path, warnings: [] };
}
