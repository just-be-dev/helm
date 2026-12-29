/**
 * `helm profile list|new|edit|rm|login|default`: profiles, whose credentials an agent uses (see
 * `src/protocol/profiles.ts`). helmd keeps them; this only asks it.
 *
 * API keys are never taken on the command line (they would land in shell history and `ps`):
 * `--api-key <provider>` reads the key from stdin. `login` runs Pi's own `pi auth login` in this
 * terminal with the profile's agent directory, so Pi does the OAuth flow and stores (and later
 * refreshes) the subscription tokens in the profile's auth.json.
 */

import type { HelmClient } from "../client/index.ts";
import { findProfile, type ProfileInfo } from "../protocol/profiles.ts";
import { loadConfig } from "../store/config.ts";
import { runInteractive } from "./dispatch.ts";
import { CliError, type CliIO, cliPaths, connectCli, printJson } from "./io.ts";
import { findPi, PiNotFoundError, piEnv } from "./pi.ts";

export const PROFILE_USAGE = `usage:
  helm profile list
  helm profile new <name> [--description "…"] [--id id] [--default]
  helm profile edit <profile> [--name n] [--description "…"|""] [--api-key provider] [--clear provider]
  helm profile rm <profile>
  helm profile login <profile> [provider]     (default: a Claude account)
  helm profile default <profile>
  helm profile policy <profile> [--allow machine,… | --local-only | --any]   (no option: show it)`;

export interface ProfileOptions {
	json: boolean;
	name?: string | undefined;
	description?: string | undefined;
	id?: string | undefined;
	makeDefault?: boolean | undefined;
	apiKey?: string | undefined;
	clear?: string | undefined;
	allow?: string | undefined;
	localOnly?: boolean | undefined;
	any?: boolean | undefined;
}

/** A profile's machine policy in one line. */
export function describePolicy(c: ProfileInfo): string {
	const p = c.machinePolicy;
	if (!p || p.mode === "any") return "any machine";
	if (p.mode === "local-only") return `only ${p.machines?.join(", ") ?? "its machine"} (local-only)`;
	return `only ${p.machines?.join(", ") ?? "(none)"}`;
}

async function withClient<T>(io: CliIO, fn: (client: HelmClient) => Promise<T>): Promise<T> {
	const client = await connectCli(io);
	try {
		return await fn(client);
	} finally {
		await client.close();
	}
}

/** The credentials of a profile in one line, without values. */
export function describeProfileCredentials(c: ProfileInfo, now = Date.now()): string {
	if (c.credentials.length === 0) return "no credentials";
	return c.credentials
		.map((k) => {
			if (k.kind === "api_key") return `${k.provider} key`;
			if (k.kind === "oauth") {
				const expired = k.expiresAt && Date.parse(k.expiresAt) < now ? ", token expired (Pi refreshes it)" : "";
				return `${k.provider} login${expired}`;
			}
			return `${k.provider} (other)`;
		})
		.join(", ");
}

/** What the profile's Claude models run on. */
export function describeClaude(c: ProfileInfo): string {
	switch (c.claude) {
		case "account":
			return "Claude account, through pi-sub-anthropic";
		case "api_key":
			return "API key (anthropic)";
		case "old_account":
			return `Claude account, the old way; sign in again: helm profile login ${c.id}`;
		default:
			return "no login";
	}
}

export function formatProfile(c: ProfileInfo): string {
	const flags = [c.default ? "default" : "", c.builtin ? "Pi's own login" : ""].filter(Boolean).join(", ");
	return [
		`${c.name} (${c.id})${flags ? ` [${flags}]` : ""}`,
		`  description: ${c.description ?? "(none)"}`,
		`  credentials: ${describeProfileCredentials(c)}`,
		`  claude:      ${describeClaude(c)}`,
		`  agents:    ${c.agents.length ? c.agents.join(", ") : "(none)"}`,
		`  agent dir:   ${c.agentDir}`,
		`  machines:    ${describePolicy(c)}`,
	].join("\n");
}

/** A profile by id or name, or a CliError naming the ones there are. */
export async function resolveProfile(client: HelmClient, ref: string): Promise<ProfileInfo> {
	const { profiles } = await client.request("profile.list", {});
	const found = findProfile(profiles, ref);
	if (!found) throw new CliError(`no profile "${ref}" (profiles: ${profiles.map((c) => c.id).join(", ")})`);
	return found;
}

async function readKey(io: CliIO, provider: string): Promise<string> {
	if (process.stdin.isTTY) io.stderr(`Paste the ${provider} API key, press Enter, then Ctrl-D:\n`);
	const key = (await io.readStdin()).trim().split(/\r?\n/u)[0]?.trim() ?? "";
	if (!key) throw new CliError(`no key on stdin (e.g. pbpaste | helm profile edit <profile> --api-key ${provider})`);
	return key;
}

export async function profileCommand(
	io: CliIO,
	action: string | undefined,
	args: string[],
	opts: ProfileOptions,
): Promise<number> {
	const out = (profile: ProfileInfo, note?: string): number => {
		if (opts.json) printJson(io, { profile });
		else io.stdout(`${formatProfile(profile)}\n${note ? `${note}\n` : ""}`);
		return 0;
	};
	const ref = args[0];
	const need = (n: number): void => {
		if (args.length < n || args.length > n + (action === "login" ? 1 : 0)) throw new CliError(PROFILE_USAGE);
	};
	switch (action) {
		case undefined:
		case "list": {
			if (args.length > 0) throw new CliError(PROFILE_USAGE);
			const result = await withClient(io, (c) => c.request("profile.list", {}));
			if (opts.json) printJson(io, result);
			else io.stdout(`${result.profiles.map(formatProfile).join("\n\n")}\n`);
			return 0;
		}
		case "new": {
			const name = args.join(" ").trim();
			if (!name) throw new CliError(PROFILE_USAGE);
			const { profile } = await withClient(io, (c) =>
				c.request("profile.create", {
					name,
					...(opts.id ? { id: opts.id } : {}),
					...(opts.description ? { description: opts.description } : {}),
					...(opts.makeDefault ? { makeDefault: true } : {}),
				}),
			);
			return out(
				profile,
				`Next: helm profile login ${profile.id} (a subscription), or helm profile edit ${profile.id} --api-key <provider> (a key on stdin).`,
			);
		}
		case "edit": {
			need(1);
			const result = await withClient(io, async (c) => {
				const profile = await resolveProfile(c, ref!);
				let latest = profile;
				const patch: { name?: string; description?: string | null } = {};
				if (opts.name !== undefined) patch.name = opts.name;
				if (opts.description !== undefined) patch.description = opts.description === "" ? null : opts.description;
				if (Object.keys(patch).length > 0)
					latest = (await c.request("profile.update", { profileId: profile.id, patch })).profile;
				const set: Record<string, string> = {};
				if (opts.apiKey !== undefined) set[opts.apiKey] = await readKey(io, opts.apiKey);
				const clear = opts.clear !== undefined ? [opts.clear] : [];
				if (Object.keys(set).length > 0 || clear.length > 0)
					latest = (await c.request("profile.setCredentials", { profileId: profile.id, set, clear })).profile;
				if (latest === profile)
					throw new CliError("nothing to change; give --name, --description, --api-key or --clear");
				return latest;
			});
			return out(result);
		}
		case "rm": {
			need(1);
			const id = await withClient(io, async (c) => {
				const profile = await resolveProfile(c, ref!);
				await c.request("profile.delete", { profileId: profile.id });
				return profile.id;
			});
			if (opts.json) printJson(io, { deleted: true, profileId: id });
			else io.stdout(`Removed profile ${id} and its credentials.\n`);
			return 0;
		}
		case "default": {
			need(1);
			const { profile } = await withClient(io, async (c) =>
				c.request("profile.setDefault", { profileId: (await resolveProfile(c, ref!)).id }),
			);
			return out(profile, "New agents get this profile when no other is chosen; existing agents keep theirs.");
		}
		case "policy": {
			need(1);
			const given = [opts.allow !== undefined, opts.localOnly === true, opts.any === true].filter(Boolean).length;
			if (given > 1) throw new CliError("give one of --allow, --local-only, --any");
			const profile = await withClient(io, async (c) => {
				const found = await resolveProfile(c, ref!);
				if (given === 0) return found;
				let machinePolicy: ProfileInfo["machinePolicy"] | null = null;
				if (opts.localOnly) machinePolicy = { mode: "local-only" };
				else if (opts.allow !== undefined) {
					const machines = opts.allow
						.split(",")
						.map((m) => m.trim())
						.filter(Boolean);
					if (machines.length === 0) throw new CliError("--allow needs at least one machine id (helm machines)");
					machinePolicy = { mode: "allow", machines };
				}
				return (await c.request("profile.update", { profileId: found.id, patch: { machinePolicy } })).profile;
			});
			if (opts.json) printJson(io, { profile });
			else io.stdout(`${profile.id} runs on: ${describePolicy(profile)}\n`);
			return 0;
		}
		case "login":
			need(1);
			return profileLogin(io, ref!, args[1]);
		default:
			throw new CliError(PROFILE_USAGE);
	}
}

async function profileLogin(io: CliIO, ref: string, provider: string | undefined): Promise<number> {
	const paths = cliPaths(io);
	let pi: string;
	try {
		pi = findPi(io.env, loadConfig(paths.config).config.pi.command).path;
	} catch (error) {
		if (error instanceof PiNotFoundError) throw new CliError(error.message);
		throw error;
	}
	const login = await withClient(io, async (c) =>
		c.request("profile.login", { profileId: (await resolveProfile(c, ref)).id, ...(provider ? { provider } : {}) }),
	);
	io.stderr(
		`helm: logging the ${login.profile.name} profile into ${login.provider} (Pi stores the login in ${login.profile.agentDir}/auth.json)\n`,
	);
	const code = await runInteractive({
		command: pi,
		args: login.args,
		cwd: process.cwd(),
		env: piEnv(io.env, login.env),
	});
	if (code !== 0) return code;
	const after = await withClient(io, (c) => resolveProfile(c, login.profile.id));
	io.stdout(`${formatProfile(after)}\nRunning threads of its agents pick the login up on their next run.\n`);
	return 0;
}
