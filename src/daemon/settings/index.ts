/**
 * helmd plugin: Settings (`settings.get`, `settings.setCredentials`), the classifier credentials
 * the Helm app edits. They live in Pi's auth.json (see `pi-auth.ts` for the mapping and why).
 * Secret values are never logged, never put in an error, and never returned.
 */

import type { CredentialField, SettingsGetResult } from "../../protocol/settings.ts";
import type { DaemonPlugin } from "../context.ts";
import {
	applyChange,
	classifierStatuses,
	credentialStatuses,
	type LockOptions,
	type PiAuthData,
	piAuthPath,
	readPiAuth,
	updatePiAuth,
	validateChange,
} from "./pi-auth.ts";

export {
	applyChange,
	classifierStatuses,
	credentialStatuses,
	piAgentDir,
	piAuthPath,
	readValues,
	updatePiAuth,
	validateChange,
} from "./pi-auth.ts";

export interface SettingsPluginOptions {
	/** Environment for `PI_CODING_AGENT_DIR` and the "set via environment" flags. Default `process.env`. */
	env?: NodeJS.ProcessEnv;
	/** auth.json to use. Default `$PI_CODING_AGENT_DIR/auth.json`, else `~/.pi/agent/auth.json`. */
	authPath?: string;
	lock?: LockOptions;
}

export function settingsPlugin(options: SettingsPluginOptions = {}): DaemonPlugin {
	return (ctx) => {
		const env = options.env ?? process.env;
		const authPath = (): string => options.authPath ?? piAuthPath(env);
		const describe = (data: PiAuthData): SettingsGetResult => ({
			credentials: credentialStatuses(data, env),
			classifiers: classifierStatuses(ctx.config().router.classifiers, data, env),
			authFile: authPath(),
		});
		ctx.handlers.register("settings.get", () => describe(readPiAuth(authPath())));
		ctx.handlers.register("settings.setCredentials", async (params) => {
			const change = validateChange(params);
			const path = authPath();
			const { data, changed } = await updatePiAuth(
				path,
				(current) => {
					const next = applyChange(current, change);
					return next.changed.length > 0
						? { data: next.data, result: next }
						: { result: { data: current, changed: [] as CredentialField[] } };
				},
				options.lock,
			);
			if (changed.length > 0) {
				// Field names only: values never reach the log or the event stream.
				ctx.log.info(`settings: stored classifier credentials changed (${changed.join(", ")}) in ${path}`);
				ctx.publish({ type: "settings.changed", fields: changed });
			}
			return { ...describe(data), changed };
		});
		return undefined;
	};
}

export const defaultSettingsPlugin: DaemonPlugin = settingsPlugin();
