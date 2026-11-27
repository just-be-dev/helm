/**
 * Helm Pi extension entry point. One package, three roles chosen by HELM_ROLE:
 *
 * - `dispatch`: the user's thread → dispatch (WP3) and ui (WP4) modules
 * - `captain`: a captain child of helmd → captain module (WP5)
 * - `crew`: a crew child of helmd → crew module (WP5)
 * - unset or unknown: registers nothing, so a global install does not change ordinary sessions.
 *
 * Later packages add files under their own module directories; this file should not need edits.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readHelmEnv } from "../protocol/env.ts";
import { register as registerDispatch } from "./dispatch/index.ts";
import { register as registerCaptain } from "./captain/index.ts";
import { createHelmExtension } from "./context.ts";
import { register as registerCrew } from "./crew/index.ts";
import { register as registerUi } from "./ui/index.ts";

export type { HelmExtension } from "./context.ts";

/**
 * Set while one copy of the extension is registered in this process. helmd loads the extension
 * into children with `-e`; if the user also installed Helm as a Pi package, Pi would load it a
 * second time (from another path). The flag makes the second load a no-op. It is cleared on
 * `session_shutdown`, so `/reload` registers again.
 */
const LOADED = Symbol.for("helm.extension.loaded");

export default async function helm(pi: ExtensionAPI): Promise<void> {
	const env = readHelmEnv();
	if (!env.role) return;
	const g = globalThis as { [LOADED]?: boolean };
	if (g[LOADED]) return;
	g[LOADED] = true;
	const helmExt = createHelmExtension(env.role, env);

	switch (env.role) {
		case "dispatch":
			await registerDispatch(pi, helmExt);
			await registerUi(pi, helmExt);
			break;
		case "captain":
			await registerCaptain(pi, helmExt);
			break;
		case "crew":
			await registerCrew(pi, helmExt);
			break;
	}

	pi.on("session_shutdown", async () => {
		g[LOADED] = false;
		await helmExt.dispose();
	});
}
