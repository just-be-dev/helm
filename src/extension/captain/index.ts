/**
 * Helm extension, captain module. Owned by WP5: captain tools (crew_*, digest_set, needs_you, schedule, captain_list, captain_digest), system prompt addition, Drive templates.
 *
 * Stub written by WP1 with the final signature. Called by src/extension/index.ts while Pi runs
 * the extension factory: register tools, commands, and event handlers here, synchronously or
 * async. Do not open sockets, start timers, or spawn processes in this function; do that in
 * `session_start` or on first use (`helm.client()` connects lazily).
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { HelmExtension } from "../context.ts";

export function register(_pi: ExtensionAPI, _helm: HelmExtension): void | Promise<void> {
	// WP5
}
