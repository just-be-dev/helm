/**
 * Settings the Helm app edits through helmd: the provider credentials the Dispatch router's
 * classifier needs (`settings.get`, `settings.setCredentials`).
 *
 * Storage (helmd's `src/daemon/settings/`): Pi's own `auth.json` (`$PI_CODING_AGENT_DIR`, default
 * `~/.pi/agent`), as API-key credentials with an `env` object, the format `/login` writes. Pi reads
 * it in every Pi process, Dispatch started from a terminal included, and re-reads it when the
 * file changes, so no restart is needed. Stored values win over environment variables (Pi's own
 * precedence); the Cloudflare account and gateway ids fall back to the environment per field.
 *
 * Secret values never leave helmd: results say only whether each field is stored and whether
 * helmd's environment sets the variable. Non-secret ids (account, gateway) are echoed back.
 */

/** One editable credential. `env` is the environment variable Pi (or Helm) reads otherwise. */
export const CREDENTIAL_FIELDS = {
	cloudflareApiKey: { label: "Cloudflare API key", env: "CLOUDFLARE_API_KEY", secret: true },
	cloudflareAccountId: { label: "Cloudflare account ID", env: "CLOUDFLARE_ACCOUNT_ID", secret: false },
	cloudflareGatewayId: { label: "AI Gateway ID", env: "CLOUDFLARE_GATEWAY_ID", secret: false },
	cloudflareGatewayToken: { label: "AI Gateway token", env: "CLOUDFLARE_GATEWAY_TOKEN", secret: true },
	openrouterApiKey: { label: "OpenRouter API key", env: "OPENROUTER_API_KEY", secret: true },
	typesafeApiKey: { label: "TypeSafe API key", env: "TYPESAFE_API_KEY", secret: true },
} as const;

export type CredentialField = keyof typeof CREDENTIAL_FIELDS;

export const CREDENTIAL_FIELD_NAMES = Object.keys(CREDENTIAL_FIELDS) as CredentialField[];

export function isCredentialField(value: unknown): value is CredentialField {
	return typeof value === "string" && Object.hasOwn(CREDENTIAL_FIELDS, value);
}

export interface CredentialStatus {
	field: CredentialField;
	label: string;
	/** The environment variable that also supplies it. */
	env: string;
	secret: boolean;
	/** Stored in Pi's auth.json (by Settings, `/login`, or `pi auth login`). */
	stored: boolean;
	/** The stored value, for non-secret fields only (account and gateway ids). Never for secrets. */
	value?: string;
	/** helmd's own environment sets `env` (Dispatch the app hosts inherits it). */
	environment: boolean;
	/** Set when the stored credential is not an API key Settings may edit, e.g. "oauth" (`/login openrouter`). */
	storedKind?: "oauth";
}

/**
 * A classifier candidate (`router.classifiers`) as far as helmd can tell from stored credentials
 * and its own environment. Only a Pi process can say whether Pi knows the model and whether a call
 * works: `/helm-doctor --live` in Dispatch.
 */
export interface ClassifierCandidateStatus {
	/** "provider/id" as configured. */
	model: string;
	provider?: string;
	/**
	 * `ready`: the provider's credentials are present. `no-credentials`: some are missing (see
	 * `missing`). `unchecked`: a provider Settings does not manage. `invalid`: not "provider/id".
	 */
	status: "ready" | "no-credentials" | "unchecked" | "invalid";
	/** Labels of the missing fields, for `no-credentials`. */
	missing?: string[];
	/** Where the credential comes from, for `ready`. `oauth`: the `helm cloudflare login` (Workers AI). */
	source?: "settings" | "environment" | "login" | "oauth";
}

export type SettingsGetParams = Record<string, never>;

export interface SettingsGetResult {
	credentials: CredentialStatus[];
	classifiers: ClassifierCandidateStatus[];
	/** Pi's auth.json that holds the stored credentials. */
	authFile: string;
	/** `projects.root` as configured ("" when unset). */
	projectsRoot?: string;
	/** The root in effect: the configured one, else `~/Code` when it exists, else "". */
	projectsRootEffective?: string;
}

export interface SettingsSetProjectsRootParams {
	/** The new `projects.root` (`~` allowed, absolute after expansion); "" removes the setting. */
	root: string;
}

export interface SettingsSetCredentialsParams {
	/** Fields to store, by name. Values are trimmed; an empty value is an error (use `clear`). */
	set?: Partial<Record<CredentialField, string>>;
	/** Fields to remove. Clearing the gateway id removes the gateway token too. */
	clear?: CredentialField[];
}

export interface SettingsSetCredentialsResult extends SettingsGetResult {
	/** Fields whose stored state changed. */
	changed: CredentialField[];
}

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
