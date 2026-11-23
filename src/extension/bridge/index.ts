/**
 * Helm extension, bridge module. Owned by WP3: router (address → classifier → escalation), classifier, bridge tools and commands, captain replies in the thread, event catch-up.
 *
 * Stub written by WP1 with the final signature. Called by src/extension/index.ts while Pi runs
 * the extension factory: register tools, commands, and event handlers here, synchronously or
 * async. Do not open sockets, start timers, or spawn processes in this function; do that in
 * `session_start` or on first use (`helm.client()` connects lazily).
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { HelmExtension } from "../context.ts";

export function register(_pi: ExtensionAPI, _helm: HelmExtension): void | Promise<void> {
	// WP3
}
