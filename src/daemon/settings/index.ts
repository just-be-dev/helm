/**
 * helmd plugin: Settings (`settings.get`, `settings.setCredentials`), the classifier credentials
 * the Helm app edits. They live in Pi's auth.json (see `pi-auth.ts` for the mapping and why).
 * Secret values are never logged, never put in an error, and never returned.
 */

import { isAbsolute, join } from "node:path";
import {
	cleanSoundMap,
	DEFAULT_CONFIG,
	formatModelRef,
	parseModelRef,
	threadModelPolicy,
} from "../../protocol/config.ts";
import { invalidParams } from "../../protocol/errors.ts";
import { THINKING_LEVELS, THREAD_KINDS } from "../../protocol/model.ts";
import type { CredentialField, SettingsGetResult, SideModelStatus, ThreadDefaults } from "../../protocol/settings.ts";
import { readJson, writeJsonAtomic } from "../../store/fs.ts";
import type { DaemonPlugin } from "../context.ts";
import { effectiveProjectsRoot, expandHome } from "../projects.ts";
import { mergeThreadAllowed, mergeThreadModels, mergeThreadThinking } from "../thread-settings.ts";
import {
	applyChange,
	classifierStatuses,
	credentialStatuses,
	type LockOptions,
	type PiAuthData,
	piAgentDir,
	piAuthPath,
	readPiAuth,
	sideModelStatus,
	updatePiAuth,
	validateChange,
} from "./pi-auth.ts";
import { deleteSound, importSound, listUserSounds, renameSound } from "./sounds.ts";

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

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function settingsPlugin(options: SettingsPluginOptions = {}): DaemonPlugin {
	return (ctx) => {
		const env = options.env ?? process.env;
		const authPath = (): string => options.authPath ?? piAuthPath(env);
		const sideModels = (data: PiAuthData): SideModelStatus[] => {
			const { models } = ctx.config();
			const modelsJson = readJson<Record<string, unknown>>(join(piAgentDir(env), "models.json"));
			const d = DEFAULT_CONFIG.models;
			return [
				sideModelStatus("question", models.question, d.question, models.questionThinking, data, env, modelsJson),
				sideModelStatus("activity", models.activity, d.activity, undefined, data, env, modelsJson),
			];
		};
		const threadDefaults = (): ThreadDefaults => {
			const config = ctx.config();
			const file = readJson<{ models?: { threadAllowed?: unknown } }>(ctx.paths.config);
			return {
				models: threadModelPolicy(config),
				thinking: { ...config.models.threadThinking },
				allowed: config.models.threadAllowed,
				allowedSet: Array.isArray(file?.models?.threadAllowed),
			};
		};
		const describe = (data: PiAuthData): SettingsGetResult => ({
			sideModels: sideModels(data),
			threadDefaults: threadDefaults(),
			credentials: credentialStatuses(data, env),
			classifiers: classifierStatuses(ctx.config().router.classifiers, data, env),
			authFile: authPath(),
			projectsRoot: ctx.config().projects.root,
			projectsRootEffective: effectiveProjectsRoot(ctx.config().projects.root) ?? "",
			avatars: ctx.config().app.avatars,
			agentSort: ctx.config().app.agentSort,
			notificationsOff: [...ctx.config().app.notificationsOff],
			sounds: ctx.config().app.sounds ? "on" : "off",
			soundVolume: ctx.config().app.soundVolume,
			soundMap: ctx.config().app.soundMap,
			userSounds: listUserSounds(soundsDir()),
		});
		const soundsDir = (): string => join(ctx.paths.home, "sounds");
		/** Change `app` in config.json; the rest of the user's config.json stays as written. */
		const updateApp = (change: (app: Record<string, unknown>) => void, what: string): void => {
			const file = readJson<Record<string, unknown>>(ctx.paths.config) ?? {};
			const next: Record<string, unknown> = file.app && typeof file.app === "object" ? { ...(file.app as object) } : {};
			change(next);
			writeJsonAtomic(ctx.paths.config, { ...file, app: next });
			ctx.reloadConfig();
			ctx.log.info(`settings: ${what}`);
			ctx.publish({ type: "settings.changed", fields: [] });
		};
		/** Point the events that played `from` at `to`, or back at their default when `to` is undefined. */
		const remapSound = (from: string, to: string | undefined) => (app: Record<string, unknown>) => {
			const map = cleanSoundMap(
				app.soundMap && typeof app.soundMap === "object" ? (app.soundMap as Record<string, unknown>) : {},
			);
			for (const [event, choice] of Object.entries(map)) {
				if (choice.sound !== from) continue;
				if (to) choice.sound = to;
				else delete choice.sound;
				if (Object.keys(choice).length === 0) delete map[event];
			}
			app.soundMap = map;
		};
		ctx.handlers.register("settings.importSound", async (params) => {
			if (typeof params.path !== "string" || !isAbsolute(params.path)) throw invalidParams("path must be absolute");
			const sound = await importSound(soundsDir(), params.path, params.name);
			ctx.log.info(`settings: imported sound ${sound.id} from ${params.path}`);
			ctx.publish({ type: "settings.changed", fields: [] });
			return { ...describe(readPiAuth(authPath())), imported: sound.id };
		});
		ctx.handlers.register("settings.renameSound", (params) => {
			const sound = renameSound(soundsDir(), params.id, params.name);
			if (sound.id !== params.id)
				updateApp(remapSound(params.id, sound.id), `renamed sound ${params.id} to ${sound.id}`);
			return describe(readPiAuth(authPath()));
		});
		ctx.handlers.register("settings.deleteSound", (params) => {
			deleteSound(soundsDir(), params.id);
			updateApp(remapSound(params.id, undefined), `deleted sound ${params.id}`);
			return describe(readPiAuth(authPath()));
		});
		ctx.handlers.register("settings.setApp", (params) => {
			const avatars = params.avatars;
			if (avatars !== undefined && avatars !== "pixel" && avatars !== "dithered" && avatars !== "letters") {
				throw invalidParams('avatars must be "pixel" or "letters"');
			}
			const agentSort = params.agentSort;
			if (agentSort !== undefined && agentSort !== "recent" && agentSort !== "name") {
				throw invalidParams('agentSort must be "recent" or "name"');
			}
			const { sounds, soundVolume } = params;
			if (sounds !== undefined && sounds !== "on" && sounds !== "off")
				throw invalidParams('sounds must be "on" or "off"');
			if (soundVolume !== undefined && !["low", "medium", "high"].includes(soundVolume)) {
				throw invalidParams('soundVolume must be "low", "medium" or "high"');
			}
			const soundMap = params.soundMap === undefined ? undefined : cleanSoundMap(params.soundMap);
			const off = params.notificationsOff;
			if (off !== undefined && !(Array.isArray(off) && off.every((k) => typeof k === "string"))) {
				throw invalidParams("notificationsOff must be a list of strings");
			}
			updateApp(
				(next) => {
					if (avatars) next.avatars = avatars;
					if (agentSort) next.agentSort = agentSort;
					if (off !== undefined) next.notificationsOff = off;
					if (sounds !== undefined) next.sounds = sounds === "on";
					if (soundVolume !== undefined) next.soundVolume = soundVolume;
					if (soundMap !== undefined) {
						if (Object.keys(soundMap).length > 0) next.soundMap = soundMap;
						else delete next.soundMap;
					}
				},
				`app set to ${JSON.stringify(params)}`,
			);
			return describe(readPiAuth(authPath()));
		});
		ctx.handlers.register("settings.setModels", (params) => {
			const { question, questionThinking, activity } = params;
			for (const [name, v] of [
				["question", question],
				["activity", activity],
			] as const) {
				if (v !== undefined && typeof v !== "string") throw invalidParams(`${name} must be a string`);
				if (v && !parseModelRef(v)) throw invalidParams(`${name} must be "provider/id"`);
			}
			if (questionThinking !== undefined && !(THINKING_LEVELS as readonly string[]).includes(questionThinking))
				throw invalidParams(`questionThinking must be one of ${THINKING_LEVELS.join(", ")}`);
			// Checked before anything is written.
			const config = ctx.config();
			const kinds =
				params.threadModels !== undefined
					? mergeThreadModels(threadModelPolicy(config), params.threadModels)
					: undefined;
			const allowed = mergeThreadAllowed(undefined, config.models.threadAllowed, params);
			// Only the settings named in `params` change; the rest stays as written.
			const file = readJson<Record<string, unknown>>(ctx.paths.config) ?? {};
			const models: Record<string, unknown> = isObject(file.models) ? { ...file.models } : {};
			const next: Record<string, unknown> = { ...models };
			if (question !== undefined) {
				if (question) next.question = question;
				else delete next.question;
			}
			if (questionThinking !== undefined) next.questionThinking = questionThinking;
			if (activity !== undefined) next.activity = activity === "" ? null : activity;
			if (kinds) {
				const own: Record<string, unknown> = isObject(models.thread) ? { ...models.thread } : {};
				for (const kind of THREAD_KINDS) if (params.threadModels?.[kind]) own[kind] = formatModelRef(kinds[kind]);
				next.thread = own;
			}
			if (params.threadThinking !== undefined)
				next.threadThinking = mergeThreadThinking(
					isObject(models.threadThinking) ? models.threadThinking : {},
					params.threadThinking,
				);
			if (allowed === null) delete next.threadAllowed;
			else if (allowed) next.threadAllowed = allowed.map((e) => ({ ...e, model: formatModelRef(e.model) }));
			writeJsonAtomic(ctx.paths.config, { ...file, models: next });
			ctx.reloadConfig();
			ctx.log.info(`settings: models set (${JSON.stringify(params)})`);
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
