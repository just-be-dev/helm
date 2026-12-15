/**
 * `helm secrets [status] | list [provider] [--scope s] | test <ref>`: the secret providers on this
 * machine. Values never leave helmd: `test` reports only whether a reference resolves and its length.
 */

import { HelmError } from "../protocol/errors.ts";
import type { SecretsListResult, SecretsStatusResult } from "../protocol/secrets.ts";
import { CliError, type CliIO, printJson } from "./io.ts";
import { withClient } from "./machines.ts";

export const SECRETS_USAGE = "helm secrets [status] | list [provider] [--scope s] | test <ref> [--json]";

export function formatSecretsStatus(r: SecretsStatusResult): string {
	if (r.providers.length === 0) return "No secret providers.";
	return r.providers
		.map(
			(p) =>
				`${p.id}: ${p.ready ? "ready" : `not ready (${p.reason ?? "unknown"})`}${p.account ? ` [${p.account}]` : ""}${p.message ? `: ${p.message}` : ""}`,
		)
		.join("\n");
}

export function formatSecretsList(r: SecretsListResult): string {
	if (r.secrets.length === 0) return "No secrets found.";
	return r.secrets.map((s) => `${s.ref}  ${s.name}`).join("\n");
}

export async function secretsCommand(
	io: CliIO,
	action: string | undefined,
	args: string[],
	opts: { json: boolean; scope?: string | undefined },
): Promise<number> {
	if (opts.scope !== undefined && action !== "list") throw new CliError(`--scope is for helm secrets list`);
	switch (action) {
		case undefined:
		case "status": {
			if (args.length > 0) throw new CliError(`usage: ${SECRETS_USAGE}`);
			const result = await withClient(io, (c) => c.request("secrets.status", {}));
			if (opts.json) printJson(io, result);
			else io.stdout(`${formatSecretsStatus(result)}\n`);
			return 0;
		}
		case "list": {
			if (args.length > 1) throw new CliError(`usage: ${SECRETS_USAGE}`);
			const result = await withClient(io, (c) =>
				c.request("secrets.list", {
					...(args[0] ? { provider: args[0] } : {}),
					...(opts.scope !== undefined ? { scope: opts.scope } : {}),
				}),
			);
			if (opts.json) printJson(io, result);
			else io.stdout(`${formatSecretsList(result)}\n`);
			return 0;
		}
		case "test": {
			const [ref, ...extra] = args;
			if (!ref || extra.length > 0) throw new CliError(`usage: ${SECRETS_USAGE}`);
			try {
				const result = await withClient(io, (c) => c.request("secrets.resolve", { ref }));
				if (opts.json) printJson(io, result);
				else io.stdout(`${ref}: resolves (${result.length} characters, via ${result.provider})\n`);
				return 0;
			} catch (error) {
				if (!(error instanceof HelmError)) throw error;
				const data = (error.data ?? {}) as { provider?: string; reason?: string };
				if (opts.json) printJson(io, { ref, ok: false, ...data, message: error.message });
				else io.stderr(`${ref}: does not resolve${data.reason ? ` (${data.reason})` : ""}: ${error.message}\n`);
				return 1;
			}
		}
		default:
			throw new CliError(`usage: ${SECRETS_USAGE}`);
	}
}
