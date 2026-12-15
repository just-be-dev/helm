import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { classifyOpError, opProvider, SecretsRegistry } from "../../../src/daemon/secrets/index.ts";
import { parseSecretRef } from "../../../src/daemon/secrets/ref.ts";
import { ErrorCode, HelmError } from "../../../src/protocol/index.ts";
import { installFakeOp } from "../../fixtures/fake-op.ts";
import { tempHome } from "../../helpers.ts";

const VALUE = "sk-FAKE-op-value-5678";
const REF = "op://Helm/Anthropic/credential";

function reasonOf(error: unknown): string | undefined {
	assert.ok(error instanceof HelmError);
	assert.equal(error.code, ErrorCode.SecretUnavailable);
	return (error.data as { reason?: string }).reason;
}

describe("op provider (fake op)", () => {
	let home: string;
	let cleanup: () => void;
	let bin: string;
	let stateFile: string;
	let logFile: string;
	const setState = (state: object) => writeFileSync(stateFile, JSON.stringify(state));
	const calls = () =>
		readFileSync(logFile, "utf8")
			.trim()
			.split("\n")
			.filter(Boolean)
			.map((l) => JSON.parse(l) as { args: string[]; token: boolean });
	const make = (config: Record<string, unknown> = {}, now?: () => number) =>
		opProvider(
			{ bin, ...config },
			{ env: { PATH: process.env.PATH, FAKE_OP_STATE: stateFile, FAKE_OP_LOG: logFile }, homeDir: home },
			now ? { now } : {},
		);

	beforeEach(() => {
		({ home, cleanup } = tempHome());
		mkdirSync(join(home, "bin"), { recursive: true });
		bin = installFakeOp(join(home, "bin"));
		stateFile = join(home, "state.json");
		logFile = join(home, "calls.jsonl");
		writeFileSync(logFile, "");
		setState({ secrets: { [REF]: VALUE }, items: [{ title: "Anthropic", vault: { name: "Helm" } }] });
	});

	afterEach(() => cleanup());

	it("reads with op read --no-newline, passes --account, and caches for the TTL", async () => {
		let t = 0;
		const p = make({ account: "my.1password.com" }, () => t);
		assert.equal(await p.get(parseSecretRef(REF)), VALUE);
		assert.equal(await p.get(parseSecretRef(REF)), VALUE);
		assert.equal(calls().length, 1);
		assert.deepEqual(calls()[0]?.args, ["read", "--no-newline", REF, "--account", "my.1password.com"]);
		t = 5 * 60_000 + 1;
		await p.get(parseSecretRef(REF));
		assert.equal(calls().length, 2);
		p.clearCache?.();
		await p.get(parseSecretRef(REF));
		assert.equal(calls().length, 3);
	});

	it("maps not-found, signed-out, locked, invalid-ref and not-installed", async () => {
		const p = make();
		await assert.rejects(p.get(parseSecretRef("op://Helm/Nope/field")), (e) => reasonOf(e) === "not-found");
		await assert.rejects(p.get(parseSecretRef("op://Helm/only-two")), (e) => reasonOf(e) === "invalid-ref");
		setState({ mode: "signed-out" });
		await assert.rejects(p.get(parseSecretRef(REF)), (e) => reasonOf(e) === "signed-out");
		setState({ mode: "locked" });
		await assert.rejects(p.get(parseSecretRef(REF)), (e) => {
			assert.match((e as Error).message, /unlock 1Password/);
			return reasonOf(e) === "locked";
		});
		const missing = opProvider({ bin: join(home, "no-such-op") }, { env: {}, homeDir: home });
		await assert.rejects(missing.get(parseSecretRef(REF)), (e) => reasonOf(e) === "not-installed");
		assert.equal((await missing.status()).reason, "not-installed");
	});

	it("treats a hung op (Touch ID nobody sees) as locked", async () => {
		setState({ mode: "hang" });
		await assert.rejects(make({ timeoutMs: 300 }).get(parseSecretRef(REF)), (e) => reasonOf(e) === "locked");
	});

	it("status reports the account or the reason, never throwing", async () => {
		assert.deepEqual(await make().status(), { id: "op", ready: true, account: "fake.1password.com" });
		setState({ mode: "signed-out" });
		const s = await make({ account: "work.1password.com" }).status();
		assert.equal(s.ready, false);
		assert.equal(s.reason, "signed-out");
		assert.equal(s.account, "work.1password.com");
	});

	it("lists op://vault/item references, scoped to a vault", async () => {
		const p = make();
		assert.deepEqual(await p.list(), [{ ref: "op://Helm/Anthropic", name: "Anthropic", provider: "op" }]);
		assert.deepEqual(calls().at(-1)?.args, ["item", "list", "--format", "json"]);
		await p.list("Helm");
		assert.deepEqual(calls().at(-1)?.args, ["item", "list", "--format", "json", "--vault", "Helm"]);
		await assert.rejects(p.list("Other"), (e) => reasonOf(e) === "not-found");
	});

	it("puts with item edit, falling back to item create", async () => {
		const p = make();
		await p.put?.(parseSecretRef(REF), "new");
		assert.deepEqual(calls().at(-1)?.args, [
			"item",
			"edit",
			"Anthropic",
			"--vault",
			"Helm",
			"credential[password]=<value>",
		]);
		await p.put?.(parseSecretRef("op://Helm/Fresh/sec/key"), "v");
		const last = calls().slice(-2);
		assert.equal(last[0]?.args[1], "edit");
		assert.deepEqual(last[1]?.args.slice(0, 2), ["item", "create"]);
		assert.equal(last[1]?.args.at(-1), "sec.key[password]=<value>");
	});

	it("passes the service account token from its file, and errors never carry values", async () => {
		writeFileSync(join(home, "op-token"), "ops_FAKE\n");
		const p = make({ serviceAccountTokenFile: "~/op-token" });
		await p.get(parseSecretRef(REF));
		assert.equal(calls().at(-1)?.token, true);
		const noFile = make({ serviceAccountTokenFile: "~/missing" });
		await assert.rejects(noFile.get(parseSecretRef(REF)), (e) => {
			assert.ok(!(e as Error).message.includes(VALUE));
			return reasonOf(e) === "signed-out";
		});
	});

	it("is a built-in registry provider once configured", async () => {
		const env = { PATH: process.env.PATH, FAKE_OP_STATE: stateFile, FAKE_OP_LOG: logFile };
		const off = new SecretsRegistry({ deps: { env, homeDir: home } });
		await assert.rejects(off.resolve(REF), (e) => reasonOf(e) === "not-configured");
		const on = new SecretsRegistry({ config: { providers: { op: { bin } } }, deps: { env, homeDir: home } });
		assert.deepEqual(await on.resolve(REF), { provider: "op", value: VALUE });
		on.dispose();
	});
});

describe("classifyOpError", () => {
	it("recognises real op messages", () => {
		assert.equal(classifyOpError("[ERROR] 2026/12/14 22:03:22 no account found for filter"), "signed-out");
		assert.equal(classifyOpError("account is not signed in"), "signed-out");
		assert.equal(classifyOpError("authorization prompt dismissed, please try again"), "locked");
		assert.equal(classifyOpError('"x" isn\'t a vault in this account'), "not-found");
		assert.equal(classifyOpError("something else"), "error");
	});
});
