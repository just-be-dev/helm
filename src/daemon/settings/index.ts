/**
 * helmd plugin: Settings (`settings.get`, `settings.setCredentials`), the classifier credentials
 * the Helm app edits. They live in Pi's auth.json (see `pi-auth.ts` for the mapping and why).
 * Secret values are never logged, never put in an error, and never returned.
 */

import { isAbsolute } from "node:path";
import { invalidParams } from "../../protocol/errors.ts";
import type { CredentialField, SettingsGetResult } from "../../protocol/settings.ts";
import { readJson, writeJsonAtomic } from "../../store/fs.ts";
import type { DaemonPlugin } from "../context.ts";
import { effectiveProjectsRoot, expandHome } from "../projects.ts";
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
			projectsRoot: ctx.config().projects.root,
			projectsRootEffective: effectiveProjectsRoot(ctx.config().projects.root) ?? "",
			avatars: ctx.config().app.avatars,
			notificationsOff: [...ctx.config().app.notificationsOff],
		});
		ctx.handlers.register("settings.setApp", (params) => {
			const avatars = params.avatars;
			if (avatars !== undefined && avatars !== "dithered" && avatars !== "letters") {
				throw invalidParams('avatars must be "dithered" or "letters"');
			}
			// Only `app` changes; the rest of the user's config.json stays as written.
			const file = readJson<Record<string, unknown>>(ctx.paths.config) ?? {};
			const app = file.app && typeof file.app === "object" ? { ...(file.app as object) } : {};
			const off = params.notificationsOff;
			if (off !== undefined && !(Array.isArray(off) && off.every((k) => typeof k === "string"))) {
				throw invalidParams("notificationsOff must be a list of strings");
			}
			const next: Record<string, unknown> = { ...app };
			if (avatars) next.avatars = avatars;
			if (off !== undefined) next.notificationsOff = off;
			writeJsonAtomic(ctx.paths.config, { ...file, app: next });
			ctx.reloadConfig();
			ctx.log.info(`settings: app set (avatars ${avatars ?? "unchanged"})`);
			ctx.publish({ type: "settings.changed", fields: [] });
			return describe(readPiAuth(authPath()));
		});
		ctx.handlers.register("settings.get", () => describe(readPiAuth(authPath())));
		ctx.handlers.register("settings.setProjectsRoot", (params) => {
			const raw = typeof params.root === "string" ? params.root.trim() : undefined;
			if (raw === undefined) throw invalidParams("root must be a string");
			if (raw && !isAbsolute(expandHome(raw))) throw invalidParams("root must be an absolute path (or start with ~/)");
			// Only `projects.root` changes; the rest of the user's config.json stays as written.
			const file = readJson<Record<string, unknown>>(ctx.paths.config) ?? {};
			const projects = file.projects && typeof file.projects === "object" ? { ...(file.projects as object) } : {};
			const next: Record<string, unknown> = { ...projects };
			if (raw) next.root = raw;
			else delete next.root;
			writeJsonAtomic(ctx.paths.config, { ...file, projects: next });
			ctx.reloadConfig();
			ctx.log.info(`settings: projects.root ${raw ? `set to ${raw}` : "cleared"}`);
			return describe(readPiAuth(authPath()));
		});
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
