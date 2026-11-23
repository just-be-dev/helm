/**
 * Helm Pi extension entry point. One package, three roles chosen by HELM_ROLE:
 *
 * - `bridge`: the user's thread → bridge (WP3) and ui (WP4) modules
 * - `captain`: a captain child of helmd → captain module (WP5)
 * - `crew`: a crew child of helmd → crew module (WP5)
 * - unset or unknown: registers nothing, so a global install does not change ordinary sessions.
 *
 * Later packages add files under their own module directories; this file should not need edits.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readHelmEnv } from "../protocol/env.ts";
import { register as registerBridge } from "./bridge/index.ts";
import { register as registerCaptain } from "./captain/index.ts";
import { createHelmExtension } from "./context.ts";
import { register as registerCrew } from "./crew/index.ts";
import { register as registerUi } from "./ui/index.ts";

export type { HelmExtension } from "./context.ts";

export default async function helm(pi: ExtensionAPI): Promise<void> {
	const env = readHelmEnv();
	if (!env.role) return;
	const helmExt = createHelmExtension(env.role, env);

	switch (env.role) {
		case "bridge":
			await registerBridge(pi, helmExt);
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
		await helmExt.dispose();
	});
}
