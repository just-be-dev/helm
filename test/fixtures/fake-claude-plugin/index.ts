/** A stand-in for `pi-sub-anthropic`: its provider and login, with made-up values and no network. */
export default function (pi: any): void {
	pi.registerProvider("pi-sub-anthropic", {
		name: "Fake Claude account",
		baseUrl: "http://127.0.0.1:9",
		api: "anthropic-messages",
		apiKey: "$PI_SUB_ANTHROPIC_API_KEY",
		oauth: {
			name: "Fake",
			login: async (callbacks: any) => {
				callbacks.onAuth({ url: "https://example.invalid/sign-in" });
				if (process.env.FAKE_LOGIN === "fail") throw new Error("made-up refusal");
				if (process.env.FAKE_LOGIN === "ask") await callbacks.onPrompt({ message: "Paste the code" });
				return { access: "sk-ant-oat-made-up", refresh: "made-up", expires: 4102444800000, email: "a@example.com" };
			},
			// With FAKE_TOKEN_SERVER set: a renewal there, failing in the words of the real plugin.
			refreshToken: async (credentials: any) => {
				const server = process.env.FAKE_TOKEN_SERVER;
				if (!server) return credentials;
				const body = JSON.stringify({ refresh_token: credentials.refresh, pid: process.pid });
				const response = await fetch(`${server}/claude`, { method: "POST", body });
				const text = await response.text();
				if (!response.ok) throw new Error(`HTTP ${response.status}: ${text}`);
				const data = JSON.parse(text);
				const expires = Date.now() + data.expires_in * 1000;
				return { ...credentials, access: data.access_token, refresh: data.refresh_token, expires };
			},
			getApiKey: (credentials: any) => credentials.access,
		},
		models: ["claude-haiku-5-5", "claude-sonnet-5-5"].map((id) => ({
			id,
			name: id,
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 1000000,
			maxTokens: 64000,
		})),
	});
}
