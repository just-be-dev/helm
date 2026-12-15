/**
 * Load `config.json` with defaults. A missing file is fine; a malformed one yields defaults
 * plus a warning (helmd must still start).
 */

import { type HelmConfig, resolveConfig } from "../protocol/config.ts";
import type { ProviderMap } from "../protocol/provider-map.ts";
import { decodeJson } from "../protocol/schema.ts";
import { LocalConfig } from "../protocol/secrets.ts";
import { readText, writeJsonAtomic } from "./fs.ts";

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

/**
 * Map a project (normalized git remote) to a local path in `config.local.json`, keeping every
 * other key. Only helmd calls this. `path` undefined removes the mapping.
 */
export function setLocalProjectPath(path: string, remote: string, dir: string | undefined): LocalConfig {
	const text = readText(path);
	let raw: Record<string, unknown> = {};
	if (text?.trim()) {
		const parsed: unknown = JSON.parse(text);
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) raw = parsed as Record<string, unknown>;
	}
	const projects = { ...((raw.projects as Record<string, string> | undefined) ?? {}) };
	if (dir === undefined) delete projects[remote];
	else projects[remote] = dir;
	const next = { ...raw, projects };
	writeJsonAtomic(path, next);
	return next as LocalConfig;
}

/**
 * Map (or with `to` undefined, unmap) a model provider in `config.local.json`, keeping every other
 * key. Written by `helm config providers` (a machine-local user setting, like editing the file).
 */
export function setLocalProvider(path: string, from: string, to: string | undefined): LocalConfig {
	const text = readText(path);
	let raw: Record<string, unknown> = {};
	if (text?.trim()) {
		const parsed: unknown = JSON.parse(text);
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) raw = parsed as Record<string, unknown>;
	}
	const providers = { ...((raw.providers as Record<string, string> | undefined) ?? {}) };
	if (to === undefined || to === from) delete providers[from];
	else providers[from] = to;
	const next: Record<string, unknown> = { ...raw, providers };
	if (Object.keys(providers).length === 0) delete next.providers;
	writeJsonAtomic(path, next);
	return next as LocalConfig;
}

/** This machine's provider map from `config.local.json` (empty when unset or unreadable). */
export function loadProviderMap(path: string): ProviderMap {
	const { config } = loadLocalConfig(path);
	const map: ProviderMap = {};
	if (config.providers) map.providers = config.providers;
	if (config.modelIds) map.modelIds = config.modelIds;
	return map;
}

/** The cached `pi --list-models` ("provider/id"), or `undefined` when there is none. */
export function readPiModelsCache(path: string): string[] | undefined {
	const text = readText(path);
	if (!text) return undefined;
	try {
		const parsed = JSON.parse(text) as { models?: unknown };
		return Array.isArray(parsed.models) ? parsed.models.filter((m): m is string => typeof m === "string") : undefined;
	} catch {
		return undefined;
	}
}

export function writePiModelsCache(path: string, models: string[], at: string): void {
	writeJsonAtomic(path, { at, models });
}
