/**
 * The `helm-video` skill (`src/extension/skills/helm-video/`): Helm adds its skills directory to
 * Pi's skill paths (`resources_discover`), so agents and threads make videos as corte films.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { HELM_SKILLS_DIR } from "./film.ts";

export function registerHelmSkills(pi: ExtensionAPI): void {
	pi.on("resources_discover", () => ({ skillPaths: [HELM_SKILLS_DIR] }));
}
