/**
 * Helm's Cloudflare infrastructure: the OAuth client Helm's Cloudflare login uses (Authorization
 * Code + PKCE, a public client without a secret), so the Dispatch classifier can call Workers AI
 * with the user's Cloudflare login instead of an account ID and API key.
 *
 * Deploy: `mise run infra:deploy` (see docs/guide.md, "Cloudflare OAuth client"). Prints the
 * client ID. State lives in infra/.alchemy/ (gitignored: it records the account ID).
 */

import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import { OAuthClient } from "./src/OAuthClient.ts";
import { providers } from "./src/Providers.ts";

/**
 * TODO(cloudflare-login): the exact loopback redirect URL is settled by the Cloudflare login work
 * in Helm. Cloudflare matches redirect URIs exactly, so the port and path must be the ones the
 * login listens on. Override without editing: HELM_OAUTH_REDIRECT_URIS (comma-separated).
 */
const REDIRECT_URIS = ["http://127.0.0.1:8976/oauth/callback"];

/**
 * TODO(cloudflare-login): the minimal scopes are settled by the Cloudflare login work. These are
 * placeholders for running Workers AI models (`ai.read`, `ai.write`) and finding the user's
 * account (`account-settings.read`). Scope IDs: `GET /client/v4/oauth/scopes`. Override without
 * editing: HELM_OAUTH_SCOPES (comma-separated).
 */
const SCOPES = ["account-settings.read", "ai.read", "ai.write"];

const list = (value: string | undefined, fallback: string[]) => {
	const items = value
		?.split(",")
		.map((s) => s.trim())
		.filter(Boolean);
	return items && items.length > 0 ? items : fallback;
};

export default Alchemy.Stack(
	"helm",
	{ providers: providers(), state: Alchemy.localState() },
	Effect.gen(function* () {
		const client = yield* OAuthClient("HelmOAuthClient", {
			clientName: "Helm",
			redirectUris: list(process.env.HELM_OAUTH_REDIRECT_URIS, REDIRECT_URIS),
			scopes: list(process.env.HELM_OAUTH_SCOPES, SCOPES),
			// TODO(cloudflare-login): add "refresh_token" if the login keeps a session longer than
			// one access token (Cloudflare then also grants the `offline_access` scope).
			grantTypes: ["authorization_code"],
			clientUri: "https://github.com/just-be-dev/helm",
		});
		return { clientId: client.clientId };
	}),
);
