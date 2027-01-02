/** Renewing a login through a real Pi: made-up logins in a temporary home, and a token server on localhost. */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { HelmClient } from "../../src/client/client.ts";
import { createMemoryLogger, startDaemon } from "../../src/daemon/index.ts";
import { profilesPlugin } from "../../src/daemon/profiles/index.ts";
import { supervisorPlugin } from "../../src/daemon/supervisor/index.ts";
import { usagePlugin } from "../../src/daemon/usage/index.ts";
import { type FetchLike, type LimitsOptions, SubscriptionLimitsReader } from "../../src/daemon/usage/limits.ts";
import { piRenewer, type RenewOutcome } from "../../src/daemon/usage/renew.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import { RENEW_EXIT, renewFailure } from "../../src/protocol/renew-login.ts";
import { helmPaths } from "../../src/store/paths.ts";
import { profileAgentDir, readProfiles, writeProfiles } from "../../src/store/profiles.ts";
import { fakeClaudePlugin, tempHome, testEnv } from "../helpers.ts";

const ROOT = join(import.meta.dirname, "../..");
const HOUR = 3_600_000;
const PROVIDERS = ["openai-codex", "pi-sub-anthropic"] as const;
/** OpenAI's access token is a JWT that names the account. */
const jwt = (id: string): string => {
	const payload = { "https://api.openai.com/auth": { chatgpt_account_id: "acct" }, id };
	return `e30.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.sig`;
};
const access = (provider: string, id: string): string => (provider === "openai-codex" ? jwt(id) : `sk-ant-oat-${id}`);

type Answer = (res: ServerResponse, n: number, pid: number) => void | Promise<void>;
const closers: (() => void)[] = [];
afterEach(() => {
	for (const close of closers.splice(0).reverse()) close();
});

async function setup(provider: string, profile = "main") {
	const { home, cleanup } = tempHome("helm-renew-");
	closers.push(cleanup);
	const paths = helmPaths(home);
	const piDir = join(home, "pi-agent");
	fakeClaudePlugin(piDir, false);
	mkdirSync(paths.runDir, { recursive: true });
	const requests: string[] = [];
	const state: { answer: Answer } = {
		answer: (res, n) => {
			res.end(
				JSON.stringify({ access_token: access(provider, `new-${n}`), refresh_token: `r-${n}`, expires_in: 3600 }),
			);
		},
	};
	const server = createServer((req: IncomingMessage, res) => {
		let body = "";
		req.on("data", (d) => {
			body += d;
		});
		req.on("end", () => {
			requests.push(`${req.url} ${body}`);
			void state.answer(res, requests.length, Number(req.headers["x-pid"] ?? /"pid":(\d+)/.exec(body)?.[1]));
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	closers.push(() => {
		server.closeAllConnections();
		server.close();
	});
	const env: NodeJS.ProcessEnv = {
		...testEnv(home),
		PATH: process.env.PATH,
		PI_CODING_AGENT_DIR: piDir,
		HELM_PI_BIN: join(ROOT, "node_modules/.bin/pi"),
		FAKE_TOKEN_SERVER: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		// Nothing listens there: a request the redirect missed fails instead of reaching a provider.
		HTTPS_PROXY: "http://127.0.0.1:9",
		https_proxy: "http://127.0.0.1:9",
		NO_PROXY: "127.0.0.1",
		no_proxy: "127.0.0.1",
		NODE_OPTIONS: `--import=${pathToFileURL(join(ROOT, "test/fixtures/fake-token-fetch.mjs")).href}`,
	};
	if (profile !== "main") {
		const registry = readProfiles(paths);
		const first = registry.profiles[0];
		assert.ok(first);
		writeProfiles(paths, { ...registry, profiles: [...registry.profiles, { ...first, id: profile, name: profile }] });
	}
	const file = join(profileAgentDir(paths, profile, env), "auth.json");
	const save = (id: string, expires: number, path = file): void => {
		const login = { type: "oauth", access: access(provider, id), refresh: `r-${id}`, expires, accountId: "acct" };
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, JSON.stringify({ [provider]: login, other: { type: "api_key", key: "kept" } }));
	};
	const saved = () => JSON.parse(readFileSync(file, "utf8"));
	save("old", Date.now() - HOUR);
	const asked: string[] = [];
	const fetch: FetchLike = async (_url, init) => {
		asked.push(init.headers.authorization ?? "");
		return { ok: true, status: 200, json: async () => ({ five_hour: { utilization: 7 }, rate_limit: {} }) };
	};
	const log = createMemoryLogger();
	const renew = piRenewer(paths, env);
	const reader = (options: LimitsOptions = {}) =>
		new SubscriptionLimitsReader(paths, { env, fetch, log, renew, random: () => 0, ...options });
	const one = async (r: SubscriptionLimitsReader) => (await r.read()).logins[0];
	return { fetch, paths, env, file, save, saved, requests, asked, state, renew, reader, one, log, home };
}

const wait = async (what: string, until: () => boolean): Promise<void> => {
	for (let i = 0; i < 400; i++) {
		if (until()) return;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	assert.fail(`timed out: ${what}`);
};

describe("renewing a login", () => {
	for (const provider of PROVIDERS) {
		it(`${provider}: renewed and saved through Pi on the profile's own directory, then read`, async () => {
			const t = await setup(provider, "personal");
			const limits = await t.one(t.reader());
			assert.equal(limits?.status, "ok");
			assert.equal(limits?.access, undefined);
			assert.deepEqual(t.asked, [`Bearer ${access(provider, "new-1")}`]);
			assert.equal(t.requests.length, 1);
			assert.match(t.requests[0] ?? "", /r-old/);
			assert.equal(t.saved()[provider].refresh, "r-1");
			assert.equal(t.saved().other.key, "kept");
			const log = JSON.stringify(t.log);
			assert.match(log, new RegExp(`renewing the login of profile personal, ${provider}: renewed`));
			assert.doesNotMatch(log, /sk-ant-oat|r-old|r-1"|e30\./);
		});

		it(`${provider}: two processes at once renew it once`, async () => {
			const t = await setup(provider);
			const plain = t.state.answer;
			t.state.answer = (res, n, pid) => void setTimeout(() => plain(res, n, pid), 800);
			const login = { profileId: "main", provider };
			const both = await Promise.all([t.renew(login), t.renew(login)]);
			assert.deepEqual(
				both.map((o) => o.kind),
				["ok", "ok"],
			);
			assert.equal(t.requests.length, 1);
			assert.equal(t.saved()[provider].refresh, "r-1");
		});

		it(`${provider}: a refused login is not tried again until it changes`, async () => {
			const t = await setup(provider);
			t.state.answer = (res) => {
				res.writeHead(400).end('{"error":"invalid_grant"}');
			};
			let now = Date.now();
			const notes: boolean[] = [];
			const options: LimitsOptions = { now: () => now, onLogin: (_l, refused) => notes.push(refused) };
			const first = t.reader(options);
			assert.equal((await t.one(first))?.access, "refused");
			now += 30 * 24 * HOUR;
			assert.equal((await t.one(first))?.access, "refused");
			assert.equal((await t.one(t.reader(options)))?.access, "refused", "after a helmd restart");
			assert.equal(t.requests.length, 1);
			assert.deepEqual(t.asked, []);
			t.save("signed-in", now + HOUR);
			assert.equal((await t.one(first))?.status, "ok");
			assert.deepEqual(notes, [true, true, false]);
		});

		it(`${provider}: the server fails or cannot be reached: waits, and does not say sign in`, async () => {
			const t = await setup(provider);
			t.state.answer = (res) => {
				res.writeHead(503).end("busy");
			};
			const reader = t.reader();
			const limits = await t.one(reader);
			assert.equal(limits?.waiting?.reason, "error");
			assert.equal(limits?.access, undefined);
			await t.one(reader);
			assert.equal(t.requests.length, 1, "no second try during the wait");
			assert.equal(t.saved()[provider].refresh, "r-old");
			// A Pi renewed it meanwhile: no need to wait.
			t.save("by-pi", Date.now() + HOUR);
			assert.equal((await t.one(reader))?.status, "ok");
			assert.equal(t.requests.length, 1);

			t.state.answer = (res) => void res.destroy();
			assert.equal((await t.renew({ profileId: "main", provider })).kind, "ok", "not past its time: nothing asked");
			t.save("old", Date.now() - HOUR);
			assert.equal((await t.renew({ profileId: "main", provider })).kind, "network");
		});

		it(`${provider}: a save that fails is told apart, and a file that cannot be written is not tried`, async () => {
			const t = await setup(provider);
			const plain = t.state.answer;
			t.state.answer = (res, n, pid) => {
				chmodSync(t.file, 0o400);
				return plain(res, n, pid);
			};
			const login = { profileId: "main", provider };
			assert.match((await t.renew(login)).detail, /could not save/);
			assert.equal(t.requests.length, 1);
			assert.match((await t.renew(login)).detail, /nothing was asked/);
			assert.equal(t.requests.length, 1);
			assert.equal(t.saved()[provider].refresh, "r-old");
		});

		it(`${provider}: helmd killed and Pi told to stop during a renewal: it is still saved`, async () => {
			const t = await setup(provider);
			const plain = t.state.answer;
			let pi = 0;
			let release = (): void => {};
			t.state.answer = (res, n, pid) => {
				pi = pid;
				release = () => void plain(res, n, pid);
			};
			const script = `
				const { piRenewer } = await import(${JSON.stringify(pathToFileURL(join(ROOT, "src/daemon/usage/renew.ts")).href)});
				const { helmPaths } = await import(${JSON.stringify(pathToFileURL(join(ROOT, "src/store/paths.ts")).href)});
				piRenewer(helmPaths(${JSON.stringify(t.home)}), process.env)({ profileId: "main", provider: "${provider}" });
				setInterval(() => {}, 1000);`;
			const helmd = spawn(process.execPath, ["--input-type=module", "-e", script], { env: t.env, stdio: "ignore" });
			closers.push(() => void helmd.kill("SIGKILL"));
			await wait("the request", () => pi !== 0);
			assert.notEqual(pi, helmd.pid);
			const gone = new Promise((resolve) => helmd.once("exit", resolve));
			helmd.kill("SIGKILL");
			await gone;
			process.kill(pi, "SIGTERM");
			await new Promise((resolve) => setTimeout(resolve, 300));
			release();
			await wait("the save", () => t.saved()[provider].refresh === "r-1");
			await wait("Pi to end", () => {
				try {
					process.kill(pi, 0);
					return false;
				} catch {
					return true;
				}
			});
		});
	}

	it("a refused renewal shows in Settings too, and ends with a new login", async () => {
		const t = await setup("pi-sub-anthropic");
		let result: RenewOutcome = { kind: "refused", detail: "the provider refused the login" };
		const daemon = await startDaemon({
			home: t.home,
			env: t.env,
			plugins: [
				supervisorPlugin({ extensionPath: null }),
				profilesPlugin({ env: t.env }),
				usagePlugin({ intervalMs: 0, env: t.env, fetch: t.fetch, renew: async () => result }),
			],
			logger: createMemoryLogger(),
			piChildFactory: new FakePiWorld().factory,
		});
		let client: HelmClient | undefined;
		try {
			client = await HelmClient.connect({ socketPath: daemon.paths.socket, hello: { role: "cli" }, reconnect: false });
			const c = client;
			// Settings lists a problem only while an agent uses the login.
			const model = { provider: "pi-sub-anthropic", id: "claude-opus-5-6" };
			// Its first (fake) run works, which ends any problem: let that be over first.
			const ran = new Promise<void>((resolve) => {
				daemon.ctx.onEvent((e) => e.type === "thread.reply" && resolve());
			});
			await c.request("agent.create", { name: "Board", purpose: "p", model, firstMessage: "hi" });
			await ran;
			const state = async () => {
				const limits = (await c.request("usage.limits", { look: true })).logins[0];
				const main = (await c.request("profile.list", {})).profiles.find((p) => p.id === "main");
				return [limits?.access, main?.authProblems?.map((p) => p.kind)];
			};
			assert.deepEqual(await state(), ["refused", ["expired"]]);
			result = { kind: "ok", detail: "renewed" };
			t.save("signed-in", Date.now() + HOUR);
			assert.deepEqual(await state(), [undefined, undefined]);
		} finally {
			await client?.close();
			await daemon.shutdown("test done");
		}
	});

	it("another process renewed it since it was read: uses that, without a renewal", async () => {
		const t = await setup("pi-sub-anthropic");
		const reader = t.reader({ renew: async () => assert.fail("renewed") });
		const [stale] = reader.logins();
		assert.ok(stale);
		t.save("by-pi", Date.now() + HOUR);
		assert.equal((await reader.one(stale)).status, "ok");
		assert.deepEqual(t.asked, ["Bearer sk-ant-oat-by-pi"]);
	});

	it("a login copied into two profiles is left alone", async () => {
		const t = await setup("pi-sub-anthropic", "personal");
		t.save("old", Date.now() - HOUR, join(t.home, "pi-agent", "auth.json"));
		const limits = await t.one(t.reader({ renew: async () => assert.fail("renewed") }));
		assert.equal(limits?.access, "lapsed");
	});

	it("reads what a provider's error means", () => {
		const of = (cause: unknown) => renewFailure(new Error("OAuth refresh failed for x", { cause }));
		const http = (status: number, text: string) => of(new Error(`HTTP ${status}: ${text}`));
		assert.equal(of(new Error("OpenAI Codex token refresh failed (401): refresh_token_expired")), RENEW_EXIT.refused);
		assert.equal(of(new Error("status=400; url=u; body={invalid_grant}")), RENEW_EXIT.refused);
		assert.equal(http(400, "bad request"), RENEW_EXIT.failed);
		assert.equal(http(403, "blocked"), RENEW_EXIT.failed);
		assert.equal(http(429, "slow down"), RENEW_EXIT.failed);
		assert.equal(http(502, "invalid_grant"), RENEW_EXIT.failed);
		const save = (code: string) => renewFailure(new Error("Credential store modify failed for x", { cause: { code } }));
		assert.equal(save("ELOCKED"), RENEW_EXIT.busy);
		assert.equal(save("ENOSPC"), RENEW_EXIT.unsaved);
	});
});
