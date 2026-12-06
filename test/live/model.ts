/**
 * The model every live test uses: `HELM_LIVE_MODEL` ("provider/id"), default
 * `pi-sub-anthropic/claude-haiku-4-5`. Live children run with `--no-extensions`, so a provider
 * that an extension registers (pi-sub-anthropic) is loaded back with `-e`: `HELM_LIVE_PROVIDER_EXT`,
 * else `~/.pi/agent/extensions/<provider>` when that exists. Add `LIVE_PROVIDER_ARGS` after
 * `--no-extensions`.
 */

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const LIVE_MODEL = process.env.HELM_LIVE_MODEL || "pi-sub-anthropic/claude-haiku-4-5";

const slash = LIVE_MODEL.indexOf("/");
if (slash <= 0) throw new Error(`HELM_LIVE_MODEL must be provider/id, got ${LIVE_MODEL}`);

/** The same model as Dispatch's `{ provider, id }`. */
export const LIVE_MODEL_REF = { provider: LIVE_MODEL.slice(0, slash), id: LIVE_MODEL.slice(slash + 1) };

function providerExtension(): string | undefined {
	if (process.env.HELM_LIVE_PROVIDER_EXT) return process.env.HELM_LIVE_PROVIDER_EXT;
	const dir = join(homedir(), ".pi", "agent", "extensions", LIVE_MODEL_REF.provider);
	return existsSync(dir) ? dir : undefined;
}

const ext = providerExtension();

/** `-e <provider extension>` when the provider comes from an extension, else nothing. */
export const LIVE_PROVIDER_ARGS: string[] = ext ? ["-e", ext] : [];
