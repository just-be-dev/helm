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
 * The loopback URL Helm's Cloudflare login listens on. Cloudflare matches redirect URIs exactly:
 * `localhost`, not `127.0.0.1`. Override without editing: HELM_OAUTH_REDIRECT_URIS (comma-separated).
 */
const REDIRECT_URIS = ["http://localhost:8971/oauth/callback"];

/**
 * Scopes of Helm's Cloudflare login: find the user's account (`account-settings.read`), run Workers
 * AI models (`ai.read`, and `ai.write` in case running a model needs write access), and get a
 * refresh token (`offline_access`). Scope IDs: `GET /client/v4/oauth/scopes`. Override without
 * editing: HELM_OAUTH_SCOPES (comma-separated).
 */
const SCOPES = ["account-settings.read", "ai.read", "ai.write", "offline_access"];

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
			grantTypes: ["authorization_code", "refresh_token"],
			clientUri: "https://github.com/just-be-dev/helm",
		});
		return { clientId: client.clientId };
	}),
);
