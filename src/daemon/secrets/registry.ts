/**
 * `SecretsRegistry`: maps a reference scheme to its provider. `env` is always enabled; every other
 * provider is enabled by an entry in `config.local.json` (`secrets.providers.<id>`), which holds
 * its machine-specific settings. Every value it resolves is registered for redaction (`redact.ts`).
 */

import type { ProviderStatus, SecretListing, SecretsLocalConfig } from "../../protocol/secrets.ts";
import {
	envProvider,
	fileProvider,
	type ProviderDeps,
	type SecretsProvider,
	type SecretsProviderFactory,
	secretUnavailable,
} from "./provider.ts";
import { opProvider } from "./op.ts";
import { registerSecretValue } from "./redact.ts";
import { parseSecretRef } from "./ref.ts";

/** Providers this Helm knows how to build. */
export const BUILTIN_PROVIDER_FACTORIES: Readonly<Record<string, SecretsProviderFactory>> = {
	env: (_config, deps) => envProvider(deps),
	file: (config, deps) => fileProvider(config, deps),
	op: (config, deps) => opProvider(config, deps),
};

/** Enabled without a `config.local.json` entry. */
const ALWAYS_ENABLED = ["env"];

export interface SecretsRegistryOptions {
	config?: SecretsLocalConfig;
	deps: ProviderDeps;
	/** Extra or replacement factories (tests, later providers). */
	factories?: Record<string, SecretsProviderFactory>;
}

export class SecretsRegistry {
	private readonly providers = new Map<string, SecretsProvider>();
	/** Configured ids with no factory in this Helm. */
	private readonly unknown: string[] = [];
	private readonly known: ReadonlySet<string>;
	private readonly unregister: (() => void)[] = [];

	constructor(options: SecretsRegistryOptions) {
		const factories = { ...BUILTIN_PROVIDER_FACTORIES, ...options.factories };
		this.known = new Set(Object.keys(factories));
		const configured = options.config?.providers ?? {};
		const ids = new Set([...ALWAYS_ENABLED, ...Object.keys(configured)]);
		for (const id of ids) {
			const factory = factories[id];
			if (!factory) {
				this.unknown.push(id);
				continue;
			}
			this.register(factory(configured[id] ?? {}, options.deps));
		}
	}

	/** Add or replace a provider (keyed by its id). */
	register(provider: SecretsProvider): void {
		this.providers.set(provider.id, provider);
	}

	ids(): string[] {
		return [...this.providers.keys()].sort();
	}

	provider(id: string): SecretsProvider | undefined {
		return this.providers.get(id);
	}

	/** The provider for a reference, or a `SecretUnavailable` error naming what to fix. */
	private providerFor(raw: string): { provider: SecretsProvider; ref: ReturnType<typeof parseSecretRef> } {
		const ref = parseSecretRef(raw);
		const provider = this.providers.get(ref.provider);
		if (provider) return { provider, ref };
		if (this.known.has(ref.provider)) {
			throw secretUnavailable(
				ref.provider,
				"not-configured",
				`secret provider ${ref.provider} is not enabled on this machine (add secrets.providers.${ref.provider} to config.local.json)`,
			);
		}
		throw secretUnavailable(ref.provider, "invalid-ref", `unknown secret provider "${ref.provider}"`);
	}

	/** Resolve a reference. The value is registered for redaction before it is returned. */
	async resolve(raw: string): Promise<{ provider: string; value: string }> {
		const { provider, ref } = this.providerFor(raw);
		const value = await provider.get(ref);
		this.unregister.push(registerSecretValue(value));
		return { provider: provider.id, value };
	}

	async status(): Promise<ProviderStatus[]> {
		const out: ProviderStatus[] = [];
		for (const id of this.ids()) {
			const provider = this.providers.get(id);
			if (!provider) continue;
			try {
				out.push(await provider.status());
			} catch (error) {
				out.push({ id, ready: false, reason: "error", message: (error as Error).message });
			}
		}
		for (const id of this.unknown.sort()) {
			out.push({ id, ready: false, reason: "not-installed", message: `this Helm has no secret provider "${id}"` });
		}
		return out;
	}

	async list(options: { provider?: string; scope?: string } = {}): Promise<SecretListing[]> {
		const ids = options.provider ? [options.provider] : this.ids();
		const out: SecretListing[] = [];
		for (const id of ids) {
			const provider = this.providers.get(id);
			if (!provider) {
				if (options.provider) throw secretUnavailable(id, "not-configured", `secret provider ${id} is not enabled`);
				continue;
			}
			out.push(...(await provider.list(options.scope)));
		}
		return out;
	}

	/** Drop provider caches (handover release). */
	clearCaches(): void {
		for (const provider of this.providers.values()) provider.clearCache?.();
	}

	/** Forget resolved values (stop scrubbing them) and caches. */
	dispose(): void {
		this.clearCaches();
		for (const off of this.unregister.splice(0)) off();
	}
}
