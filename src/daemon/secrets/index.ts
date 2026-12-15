/**
 * The secrets plugin: builds a `SecretsRegistry` from `config.local.json` and serves
 * `secrets.status`, `secrets.list` and `secrets.resolve`. Values never cross the socket:
 * `secrets.resolve` answers whether a reference resolves and the value's length. Other plugins
 * (profile secret materialization, P0-7) get the registry with `secretsRegistryOf(ctx)`.
 */

import { homedir } from "node:os";
import { invalidParams } from "../../protocol/errors.ts";
import { loadLocalConfig } from "../../store/config.ts";
import type { DaemonContext, DaemonPlugin } from "../context.ts";
import type { SecretsProviderFactory } from "./provider.ts";
import { SecretsRegistry } from "./registry.ts";

export { parseSecretRef, type SecretRef, tryParseSecretRef } from "./ref.ts";
export { classifyOpError, type OpRunner, opProvider } from "./op.ts";
export type { SecretsProvider, SecretsProviderFactory } from "./provider.ts";
export { redactDeep, redactText, REDACTED } from "./redact.ts";
export { SecretsRegistry } from "./registry.ts";

export interface SecretsPluginOptions {
	/** The environment `env://` reads (default `process.env`). */
	env?: NodeJS.ProcessEnv;
	/** What `~` expands to in `file://` references (default the user's home). */
	homeDir?: string;
	factories?: Record<string, SecretsProviderFactory>;
}

const registries = new WeakMap<DaemonContext, SecretsRegistry>();

/** The running daemon's registry (undefined when the secrets plugin is not loaded). */
export function secretsRegistryOf(ctx: DaemonContext): SecretsRegistry | undefined {
	return registries.get(ctx);
}

export function secretsPlugin(options: SecretsPluginOptions = {}): DaemonPlugin {
	return (ctx) => {
		const log = ctx.log.child("secrets");
		const loaded = loadLocalConfig(ctx.paths.configLocal);
		for (const warning of loaded.warnings) log.warn(warning);
		const registry = new SecretsRegistry({
			config: loaded.config.secrets,
			deps: { env: options.env ?? process.env, homeDir: options.homeDir ?? homedir() },
			factories: options.factories,
		});
		registries.set(ctx, registry);
		log.info(`providers: ${registry.ids().join(", ")}`);

		ctx.handlers.register("secrets.status", async () => ({ providers: await registry.status() }));
		ctx.handlers.register("secrets.list", async (params) => {
			const p = params ?? {};
			const listOptions: { provider?: string; scope?: string } = {};
			if (p.provider !== undefined) listOptions.provider = p.provider;
			if (p.scope !== undefined) listOptions.scope = p.scope;
			return { secrets: await registry.list(listOptions) };
		});
		ctx.handlers.register("secrets.resolve", async (params) => {
			if (!params || typeof params.ref !== "string") throw invalidParams("secrets.resolve needs a ref");
			const { provider, value } = await registry.resolve(params.ref);
			return { ref: params.ref, provider, ok: true, length: value.length };
		});

		return () => {
			registries.delete(ctx);
			registry.dispose();
		};
	};
}

export const defaultSecretsPlugin: DaemonPlugin = secretsPlugin();
