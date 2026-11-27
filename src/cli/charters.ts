/**
 * `helm charter list|new|edit|rm|login|default`: charters, whose credentials a captain uses (see
 * `src/protocol/charters.ts`). helmd keeps them; this only asks it.
 *
 * API keys are never taken on the command line (they would land in shell history and `ps`):
 * `--api-key <provider>` reads the key from stdin. `login` runs Pi's own `pi auth login` in this
 * terminal with the charter's agent directory, so Pi does the OAuth flow and stores (and later
 * refreshes) the subscription tokens in the charter's auth.json.
 */

import type { HelmClient } from "../client/index.ts";
import { type CharterInfo, findCharter } from "../protocol/charters.ts";
import { loadConfig } from "../store/config.ts";
import { runInteractive } from "./dispatch.ts";
import { CliError, type CliIO, cliPaths, connectCli, printJson } from "./io.ts";
import { findPi, PiNotFoundError, piEnv } from "./pi.ts";

export const CHARTER_USAGE = `usage:
  helm charter list
  helm charter new <name> [--description "…"] [--id id] [--default]
  helm charter edit <charter> [--name n] [--description "…"|""] [--api-key provider] [--clear provider]
  helm charter rm <charter>
  helm charter login <charter> [provider]     (default provider: anthropic)
  helm charter default <charter>`;

export interface CharterOptions {
	json: boolean;
	name?: string | undefined;
	description?: string | undefined;
	id?: string | undefined;
	makeDefault?: boolean | undefined;
	apiKey?: string | undefined;
	clear?: string | undefined;
}

async function withClient<T>(io: CliIO, fn: (client: HelmClient) => Promise<T>): Promise<T> {
	const client = await connectCli(io);
	try {
		return await fn(client);
	} finally {
		await client.close();
	}
}

/** The credentials of a charter in one line, without values. */
export function describeCharterCredentials(c: CharterInfo, now = Date.now()): string {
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

export function formatCharter(c: CharterInfo): string {
	const flags = [c.default ? "default" : "", c.builtin ? "Pi's own login" : ""].filter(Boolean).join(", ");
	return [
		`${c.name} (${c.id})${flags ? ` [${flags}]` : ""}`,
		`  description: ${c.description ?? "(none)"}`,
		`  credentials: ${describeCharterCredentials(c)}`,
		`  captains:    ${c.captains.length ? c.captains.join(", ") : "(none)"}`,
		`  agent dir:   ${c.agentDir}`,
	].join("\n");
}

async function resolve(client: HelmClient, ref: string): Promise<CharterInfo> {
	const { charters } = await client.request("charter.list", {});
	const found = findCharter(charters, ref);
	if (!found) throw new CliError(`no charter "${ref}" (charters: ${charters.map((c) => c.id).join(", ")})`);
	return found;
}

async function readKey(io: CliIO, provider: string): Promise<string> {
	if (process.stdin.isTTY) io.stderr(`Paste the ${provider} API key, press Enter, then Ctrl-D:\n`);
	const key = (await io.readStdin()).trim().split(/\r?\n/u)[0]?.trim() ?? "";
	if (!key) throw new CliError(`no key on stdin (e.g. pbpaste | helm charter edit <charter> --api-key ${provider})`);
	return key;
}

export async function charterCommand(
	io: CliIO,
	action: string | undefined,
	args: string[],
	opts: CharterOptions,
): Promise<number> {
	const out = (charter: CharterInfo, note?: string): number => {
		if (opts.json) printJson(io, { charter });
		else io.stdout(`${formatCharter(charter)}\n${note ? `${note}\n` : ""}`);
		return 0;
	};
	const ref = args[0];
	const need = (n: number): void => {
		if (args.length < n || args.length > n + (action === "login" ? 1 : 0)) throw new CliError(CHARTER_USAGE);
	};
	switch (action) {
		case undefined:
		case "list": {
			if (args.length > 0) throw new CliError(CHARTER_USAGE);
			const result = await withClient(io, (c) => c.request("charter.list", {}));
			if (opts.json) printJson(io, result);
			else io.stdout(`${result.charters.map(formatCharter).join("\n\n")}\n`);
			return 0;
		}
		case "new": {
			const name = args.join(" ").trim();
			if (!name) throw new CliError(CHARTER_USAGE);
			const { charter } = await withClient(io, (c) =>
				c.request("charter.create", {
					name,
					...(opts.id ? { id: opts.id } : {}),
					...(opts.description ? { description: opts.description } : {}),
					...(opts.makeDefault ? { makeDefault: true } : {}),
				}),
			);
			return out(
				charter,
				`Next: helm charter login ${charter.id} (a subscription), or helm charter edit ${charter.id} --api-key <provider> (a key on stdin).`,
			);
		}
		case "edit": {
			need(1);
			const result = await withClient(io, async (c) => {
				const charter = await resolve(c, ref!);
				let latest = charter;
				const patch: { name?: string; description?: string | null } = {};
				if (opts.name !== undefined) patch.name = opts.name;
				if (opts.description !== undefined) patch.description = opts.description === "" ? null : opts.description;
				if (Object.keys(patch).length > 0)
					latest = (await c.request("charter.update", { charterId: charter.id, patch })).charter;
				const set: Record<string, string> = {};
				if (opts.apiKey !== undefined) set[opts.apiKey] = await readKey(io, opts.apiKey);
				const clear = opts.clear !== undefined ? [opts.clear] : [];
				if (Object.keys(set).length > 0 || clear.length > 0)
					latest = (await c.request("charter.setCredentials", { charterId: charter.id, set, clear })).charter;
				if (latest === charter)
					throw new CliError("nothing to change; give --name, --description, --api-key or --clear");
				return latest;
			});
			return out(result);
		}
		case "rm": {
			need(1);
			const id = await withClient(io, async (c) => {
				const charter = await resolve(c, ref!);
				await c.request("charter.delete", { charterId: charter.id });
				return charter.id;
			});
			if (opts.json) printJson(io, { deleted: true, charterId: id });
			else io.stdout(`Removed charter ${id} and its credentials.\n`);
			return 0;
		}
		case "default": {
			need(1);
			const { charter } = await withClient(io, async (c) =>
				c.request("charter.setDefault", { charterId: (await resolve(c, ref!)).id }),
			);
			return out(charter, "New captains get this charter when no other is chosen; existing captains keep theirs.");
		}
		case "login":
			need(1);
			return charterLogin(io, ref!, args[1]);
		default:
			throw new CliError(CHARTER_USAGE);
	}
}

async function charterLogin(io: CliIO, ref: string, provider: string | undefined): Promise<number> {
	const paths = cliPaths(io);
	let pi: string;
	try {
		pi = findPi(io.env, loadConfig(paths.config).config.pi.command).path;
	} catch (error) {
		if (error instanceof PiNotFoundError) throw new CliError(error.message);
		throw error;
	}
	const login = await withClient(io, async (c) =>
		c.request("charter.login", { charterId: (await resolve(c, ref)).id, ...(provider ? { provider } : {}) }),
	);
	io.stderr(
		`helm: logging the ${login.charter.name} charter into ${login.provider} (Pi stores the login in ${login.charter.agentDir}/auth.json)\n`,
	);
	const code = await runInteractive({
		command: pi,
		args: login.args,
		cwd: process.cwd(),
		env: piEnv(io.env, login.env),
	});
	if (code !== 0) return code;
	const after = await withClient(io, (c) => resolve(c, login.charter.id));
	io.stdout(`${formatCharter(after)}\nRunning threads of its captains pick the login up on their next run.\n`);
	return 0;
}
