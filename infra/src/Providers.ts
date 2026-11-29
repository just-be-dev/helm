import { CloudflareApiLive } from "@alchemy.run/cloudflare";
import * as Provider from "alchemy/Provider";
import * as Layer from "effect/Layer";
import { OAuthClient, OAuthClientProvider } from "./OAuthClient.ts";

export class Providers extends Provider.ProviderCollection<Providers>()("Helm") {}

/**
 * Helm's providers, over Alchemy's Cloudflare API foundation: credentials from the Alchemy
 * profile (`alchemy profile edit --add Cloudflare`), or `CLOUDFLARE_ACCOUNT_ID` +
 * `CLOUDFLARE_API_TOKEN` when `CI=true`.
 */
export const providers = () =>
	Layer.effect(Providers, Provider.collection([OAuthClient])).pipe(
		Layer.provide(OAuthClientProvider()),
		Layer.provideMerge(CloudflareApiLive()),
		Layer.orDie,
	);
