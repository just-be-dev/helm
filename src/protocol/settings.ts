/**
 * Settings the Helm app edits through helmd: the provider credentials the Orchestrator router's
 * classifier needs (`settings.get`, `settings.setCredentials`).
 *
 * Storage (helmd's `src/daemon/settings/`): Pi's own `auth.json` (`$PI_CODING_AGENT_DIR`, default
 * `~/.pi/agent`), as API-key credentials with an `env` object, the format `/login` writes. Pi reads
 * it in every Pi process, Orchestrator started from a terminal included, and re-reads it when the
 * file changes, so no restart is needed. Stored values win over environment variables (Pi's own
 * precedence); the Cloudflare account and gateway ids fall back to the environment per field.
 *
 * Secret values never leave helmd: results say only whether each field is stored and whether
 * helmd's environment sets the variable. Non-secret ids (account, gateway) are echoed back.
 */

import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import { ModelRef, ThreadModelChoice, ThreadModelPolicy, ThreadThinking, ThreadThinkingPatch } from "./model.ts";
import { MutableStruct } from "./schema.ts";

/**
 * One event's sound in the app (`app.soundMap`): `sound` is "none" (silent), a built-in name
 * ("click", "pop", …), `system:<name>` (`/System/Library/Sounds/<name>.aiff`) or `user:<file>`
 * (an imported sound); missing or unknown, the event's default. `volume` trims it (1 = as is,
 * 0..2). `enabled` false mutes the event and keeps its sound; missing, the event's default (every
 * event is on but "panel").
 */
export const SoundChoice = MutableStruct({
	sound: Schema.optionalKey(Schema.String),
	volume: Schema.optionalKey(Schema.Finite),
	enabled: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "SoundChoice" });
export interface SoundChoice extends Schema.Schema.Type<typeof SoundChoice> {}

/** A sound the user imported into `~/.helm/sounds/`. */
export const UserSound = MutableStruct({
	/** `user:<file>`, what `SoundChoice.sound` names. */
	id: Schema.String,
	name: Schema.String,
	/** The file, absolute, for the app to play. */
	path: Schema.String,
}).annotate({ identifier: "UserSound" });
export interface UserSound extends Schema.Schema.Type<typeof UserSound> {}

/** One editable credential. `env` is the environment variable Pi (or Helm) reads otherwise. */
export const CREDENTIAL_FIELDS = {
	cloudflareApiKey: { label: "Cloudflare API key", env: "CLOUDFLARE_API_KEY", secret: true },
	cloudflareAccountId: { label: "Cloudflare account ID", env: "CLOUDFLARE_ACCOUNT_ID", secret: false },
	cloudflareGatewayId: { label: "AI Gateway ID", env: "CLOUDFLARE_GATEWAY_ID", secret: false },
	cloudflareGatewayToken: { label: "AI Gateway token", env: "CLOUDFLARE_GATEWAY_TOKEN", secret: true },
} as const;

export const CredentialField = Schema.Literals(
	Object.keys(CREDENTIAL_FIELDS) as Array<keyof typeof CREDENTIAL_FIELDS>,
).annotate({ identifier: "CredentialField" });
export type CredentialField = typeof CredentialField.Type;

export const CREDENTIAL_FIELD_NAMES = Object.keys(CREDENTIAL_FIELDS) as CredentialField[];

export function isCredentialField(value: unknown): value is CredentialField {
	return typeof value === "string" && Object.hasOwn(CREDENTIAL_FIELDS, value);
}

export const CredentialStatus = MutableStruct({
	field: CredentialField,
	label: Schema.String,
	/** The environment variable that also supplies it. */
	env: Schema.String,
	secret: Schema.Boolean,
	/** Stored in Pi's auth.json (by Settings, `/login`, or `pi auth login`). */
	stored: Schema.Boolean,
	/** The stored value, for non-secret fields only (account and gateway ids). Never for secrets. */
	value: Schema.optionalKey(Schema.String),
	/** helmd's own environment sets `env` (Orchestrator the app hosts inherits it). */
	environment: Schema.Boolean,
	/** Set when the stored credential is not an API key Settings may edit, e.g. "oauth". No current field uses it. */
	storedKind: Schema.optionalKey(Schema.Literal("oauth")),
}).annotate({ identifier: "CredentialStatus" });
export interface CredentialStatus extends Schema.Schema.Type<typeof CredentialStatus> {}

/**
 * A classifier candidate (`router.classifiers`) as far as helmd can tell from stored credentials
 * and its own environment. Only a Pi process can say whether Pi knows the model and whether a call
 * works: `/helm-doctor --live` in Orchestrator.
 */
export const ClassifierCandidateStatus = MutableStruct({
	/** "provider/id" as configured. */
	model: Schema.String,
	provider: Schema.optionalKey(Schema.String),
	/**
	 * `ready`: the provider's credentials are present. `no-credentials`: some are missing (see
	 * `missing`). `unchecked`: a provider Settings does not manage. `invalid`: not "provider/id".
	 */
	status: Schema.Literals(["ready", "no-credentials", "unchecked", "invalid"]),
	/** Labels of the missing fields, for `no-credentials`. */
	missing: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
	/** Where the credential comes from, for `ready`. `oauth`: the `helm cloudflare login` (Workers AI). */
	source: Schema.optionalKey(Schema.Literals(["settings", "environment", "login", "oauth"])),
}).annotate({ identifier: "ClassifierCandidateStatus" });
export interface ClassifierCandidateStatus extends Schema.Schema.Type<typeof ClassifierCandidateStatus> {}

/**
 * One side call's model (Settings → Helper models): `question` answers the app's UI questions
 * (Ask mode), `activity` writes the activity summaries. Credentials are judged from the profile
 * `main` (Pi's own auth.json, models.json, `<PROVIDER>_API_KEY`); an agent's own profile may differ.
 */
export const SideModelStatus = MutableStruct({
	setting: Schema.Literals(["question", "activity"]),
	/** "provider/id" in effect ("" when `off`). */
	model: Schema.String,
	/** The default for this setting. */
	defaultModel: Schema.String,
	/** Thinking level, for `question`. */
	thinking: Schema.optionalKey(Schema.String),
	provider: Schema.optionalKey(Schema.String),
	/** `off`: the activity summaries are switched off. Otherwise as `ClassifierCandidateStatus.status`. */
	status: Schema.Literals(["ready", "no-credentials", "unchecked", "invalid", "off"]),
	/** What is missing, for `no-credentials`. */
	missing: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
	source: Schema.optionalKey(Schema.Literals(["login", "environment", "models.json"])),
}).annotate({ identifier: "SideModelStatus" });
export interface SideModelStatus extends Schema.Schema.Type<typeof SideModelStatus> {}

/**
 * The thread model settings in config.json. `models` is copied into a new agent; `thinking` and
 * `allowed` apply to every agent without its own.
 */
export const ThreadDefaults = MutableStruct({
	/** `models.thread`. */
	models: ThreadModelPolicy,
	/** `models.threadThinking`, every kind. */
	thinking: ThreadThinking,
	/** `models.threadAllowed`. */
	allowed: Schema.mutable(Schema.Array(ThreadModelChoice)),
	/** Whether config.json sets `models.threadAllowed` (else `allowed` is Helm's built-in list). */
	allowedSet: Schema.Boolean,
}).annotate({ identifier: "ThreadDefaults" });
export interface ThreadDefaults extends Schema.Schema.Type<typeof ThreadDefaults> {}

export const SettingsGetParams = MutableStruct({}).annotate({ identifier: "SettingsGetParams" });
export type SettingsGetParams = typeof SettingsGetParams.Type;

export const SettingsGetResult = MutableStruct({
	credentials: Schema.mutable(Schema.Array(CredentialStatus)),
	classifiers: Schema.mutable(Schema.Array(ClassifierCandidateStatus)),
	/** The side-call models (`models.question`, `models.activity`) and whether they can be called. */
	sideModels: Schema.optionalKey(Schema.mutable(Schema.Array(SideModelStatus))),
	/** The thread model settings agents start from or inherit. */
	threadDefaults: Schema.optionalKey(ThreadDefaults),
	/** Pi's auth.json that holds the stored credentials. */
	authFile: Schema.String,
	/** `projects.root` as configured ("" when unset). */
	projectsRoot: Schema.optionalKey(Schema.String),
	/** The root in effect: the configured one, else `~/Code` when it exists, else "". */
	projectsRootEffective: Schema.optionalKey(Schema.String),
	/** The app's avatar style, `app.avatars` ("pixel" or "letters"; "dithered" is drawn as "pixel"). */
	avatars: Schema.optionalKey(Schema.String),
	/** `app.agentSort`: the sidebar's agent order, "recent" (default) or "name". */
	agentSort: Schema.optionalKey(Schema.String),
	/** `app.notificationsOff`: the desktop notifications the app does not post (kinds, or "all"). */
	notificationsOff: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
	/** `app.sounds`: the app's sound effects, "on" (default) or "off". */
	sounds: Schema.optionalKey(Schema.String),
	/** `app.soundVolume`: "low", "medium" (default) or "high". */
	soundVolume: Schema.optionalKey(Schema.String),
	/** `app.soundMap`: per-event sound choices; an event not in it plays its default. */
	soundMap: Schema.optionalKey(Schema.Record(Schema.String, Schema.mutableKey(SoundChoice))),
	/** The sounds the user imported (`~/.helm/sounds/`), by name. */
	userSounds: Schema.optionalKey(Schema.mutable(Schema.Array(UserSound))),
	/** `settings.importSound`: the id of the sound just imported (`user:<file>`). */
	imported: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "SettingsGetResult" });
export interface SettingsGetResult extends Schema.Schema.Type<typeof SettingsGetResult> {}

export const SettingsSetProjectsRootParams = MutableStruct({
	/** The new `projects.root` (`~` allowed, absolute after expansion); "" removes the setting. */
	root: Schema.String,
}).annotate({ identifier: "SettingsSetProjectsRootParams" });
export interface SettingsSetProjectsRootParams extends Schema.Schema.Type<typeof SettingsSetProjectsRootParams> {}

export const SettingsSetAppParams = MutableStruct({
	/** `app.avatars`: "pixel" or "letters" ("dithered" is drawn as "pixel"). */
	avatars: Schema.optionalKey(Schema.String),
	/** `app.agentSort`: "recent" or "name". */
	agentSort: Schema.optionalKey(Schema.String),
	/** `app.notificationsOff`: replaces the list. */
	notificationsOff: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
	/** `app.sounds`: sound effects "on" or "off". */
	sounds: Schema.optionalKey(Schema.String),
	/** `app.soundVolume`: "low", "medium" or "high". */
	soundVolume: Schema.optionalKey(Schema.String),
	/** `app.soundMap`, replaced whole: per-event sound choices by event key. `{}` resets every event to its default. */
	soundMap: Schema.optionalKey(Schema.Record(Schema.String, Schema.mutableKey(SoundChoice))),
}).annotate({ identifier: "SettingsSetAppParams" });
export interface SettingsSetAppParams extends Schema.Schema.Type<typeof SettingsSetAppParams> {}

export const SettingsSetModelsParams = MutableStruct({
	/** `models.question`, "provider/id"; "" restores the default. */
	question: Schema.optionalKey(Schema.String),
	/** `models.questionThinking`: off, minimal, low, medium, high, xhigh or max. */
	questionThinking: Schema.optionalKey(Schema.String),
	/** `models.activity`, "provider/id"; "" switches the summaries off. */
	activity: Schema.optionalKey(Schema.String),
	/** `models.thread`: the kind models a new agent starts with. */
	threadModels: Schema.optionalKey(MutableStruct(Struct.map(ThreadModelPolicy.fields, Schema.optionalKey))),
	/** `models.threadThinking`; `null` for a kind restores Helm's default. */
	threadThinking: Schema.optionalKey(ThreadThinkingPatch),
	/** Replace `models.threadAllowed`; `null` restores Helm's built-in list. */
	threadAllowed: Schema.optionalKey(Schema.NullOr(Schema.mutable(Schema.Array(ThreadModelChoice)))),
	/** Add (or replace, by model) entries of `models.threadAllowed`. */
	threadAllowedAdd: Schema.optionalKey(Schema.mutable(Schema.Array(ThreadModelChoice))),
	/** Remove these models from `models.threadAllowed`. */
	threadAllowedRemove: Schema.optionalKey(Schema.mutable(Schema.Array(ModelRef))),
}).annotate({ identifier: "SettingsSetModelsParams" });
export interface SettingsSetModelsParams extends Schema.Schema.Type<typeof SettingsSetModelsParams> {}

export const SettingsImportSoundParams = MutableStruct({
	/** An audio file (wav, aiff, caf, mp3, m4a) on this machine, absolute. */
	path: Schema.String,
	/** Its name in the pickers; default the file's name without its extension. */
	name: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "SettingsImportSoundParams" });
export interface SettingsImportSoundParams extends Schema.Schema.Type<typeof SettingsImportSoundParams> {}

export const SettingsRenameSoundParams = MutableStruct({
	/** `user:<file>`, from `userSounds`. */
	id: Schema.String,
	name: Schema.String,
}).annotate({ identifier: "SettingsRenameSoundParams" });
export interface SettingsRenameSoundParams extends Schema.Schema.Type<typeof SettingsRenameSoundParams> {}

export const SettingsDeleteSoundParams = MutableStruct({
	/** `user:<file>`, from `userSounds`. Events that played it go back to their default. */
	id: Schema.String,
}).annotate({ identifier: "SettingsDeleteSoundParams" });
export interface SettingsDeleteSoundParams extends Schema.Schema.Type<typeof SettingsDeleteSoundParams> {}

export const SettingsSetCredentialsParams = MutableStruct({
	/** Fields to store, by name. Values are trimmed; an empty value is an error (use `clear`). */
	set: Schema.optionalKey(Schema.Record(CredentialField, Schema.mutableKey(Schema.optionalKey(Schema.String)))),
	/** Fields to remove. Clearing the gateway id removes the gateway token too. */
	clear: Schema.optionalKey(Schema.mutable(Schema.Array(CredentialField))),
}).annotate({ identifier: "SettingsSetCredentialsParams" });
export interface SettingsSetCredentialsParams extends Schema.Schema.Type<typeof SettingsSetCredentialsParams> {}

export const SettingsSetCredentialsResult = MutableStruct({
	...SettingsGetResult.fields,
	/** Fields whose stored state changed. */
	changed: Schema.mutable(Schema.Array(CredentialField)),
}).annotate({ identifier: "SettingsSetCredentialsResult" });
export interface SettingsSetCredentialsResult extends Schema.Schema.Type<typeof SettingsSetCredentialsResult> {}

/** Longest accepted credential value. */
export const MAX_CREDENTIAL_LENGTH = 4096;

/**
 * Why a value cannot be stored for a field, or undefined when it can. Pure.
 *
 * A key starting with `!` is a command to Pi (it runs it to get the key), so it is refused here:
 * the app is not a place to enter shell commands. Control characters and whitespace inside are
 * refused (a pasted key with a newline is a mistake). Ids are letters, digits, `-` and `_`.
 */
export function credentialValueProblem(field: CredentialField, value: string): string | undefined {
	const label = CREDENTIAL_FIELDS[field].label;
	if (value.length === 0) return `${label} is empty (clear it instead)`;
	if (value.length > MAX_CREDENTIAL_LENGTH) return `${label} is longer than ${MAX_CREDENTIAL_LENGTH} characters`;
	if (value.startsWith("!")) return `${label} may not start with "!" (Pi would run it as a command)`;
	// biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters is the point
	if (/[\s\u0000-\u001f\u007f]/u.test(value))
		return `${label} may not contain spaces, line breaks or control characters`;
	if ((field === "cloudflareAccountId" || field === "cloudflareGatewayId") && !/^[A-Za-z0-9_-]{1,128}$/u.test(value))
		return `${label} may only contain letters, digits, "-" and "_"`;
	return undefined;
}
