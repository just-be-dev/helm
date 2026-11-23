/**
 * Helm's version, read from package.json at runtime (works from src/ and from dist/).
 */

import { readFileSync } from "node:fs";

let cached: string | undefined;

export function helmVersion(): string {
	if (cached) return cached;
	try {
		const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as {
			version?: string;
		};
		cached = pkg.version ?? "0.0.0";
	} catch {
		cached = "0.0.0";
	}
	return cached;
}
