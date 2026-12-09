/**
 * What the extension entry hands each role module. One HelmExtension per Pi process: Orchestrator
 * and UI modules share its client (one socket, one `hello`).
 */

import { connectHelm, type HelmClient } from "../client/index.ts";
import type { HelmEnv } from "../protocol/env.ts";
import type { ExtensionRole } from "../protocol/model.ts";
import { helmVersion } from "../protocol/version.ts";
import { type HelmPaths, helmPaths, resolveHelmHome } from "../store/paths.ts";

export interface HelmExtension {
	readonly role: ExtensionRole;
	readonly env: HelmEnv;
	readonly paths: HelmPaths;
	/**
	 * The shared helmd client, connected on first use (never during the extension factory: Pi may
	 * load extensions without starting a session). Orchestrator starts helmd if needed; agent and
	 * thread children connect to the helmd that started them.
	 */
	client(): Promise<HelmClient>;
	/** Register cleanup for `session_shutdown` (the entry closes the client after these run). */
	onShutdown(cleanup: () => void | Promise<void>): void;
}

export function createHelmExtension(role: ExtensionRole, env: HelmEnv): HelmExtension & { dispose(): Promise<void> } {
	const home = env.home ?? resolveHelmHome();
	const paths = helmPaths(home);
	let clientPromise: Promise<HelmClient> | undefined;
	const cleanups: Array<() => void | Promise<void>> = [];
	return {
		role,
		env,
		paths,
		client() {
			clientPromise ??= connectHelm({
				role,
				home,
				client: { name: `helm-extension:${role}`, version: helmVersion() },
			}).catch((error: unknown) => {
				clientPromise = undefined; // let the next call retry
				throw error;
			});
			return clientPromise;
		},
		onShutdown(cleanup) {
			cleanups.push(cleanup);
		},
		async dispose() {
			for (const cleanup of cleanups.splice(0).reverse()) {
				try {
					await cleanup();
				} catch {
					// keep shutting down
				}
			}
			const pending = clientPromise;
			clientPromise = undefined;
			if (pending) await pending.then((c) => c.close()).catch(() => undefined);
		},
	};
}
