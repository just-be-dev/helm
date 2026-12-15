/**
 * A fake 1Password CLI for tests of the `op` provider. Run it through `installFakeOp(dir)`, which
 * writes an executable `op` wrapper. Behaviour comes from the JSON file in `FAKE_OP_STATE`:
 *
 *   { "mode"?: "ok" | "signed-out" | "locked" | "hang", "secrets"?: { "op://V/I/F": "value" },
 *     "items"?: [{ "title", "vault": { "name" } }], "account"?: "my.1password.com" }
 *
 * Every call's argv (minus assigned values) is appended to `FAKE_OP_LOG` as a JSON line, along with
 * whether `OP_SERVICE_ACCOUNT_TOKEN` was set. Error texts copy the real `op` 2.x messages.
 */

import { appendFileSync, chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

interface FakeOpState {
	mode?: "ok" | "signed-out" | "locked" | "hang";
	secrets?: Record<string, string>;
	items?: { title: string; vault: { name: string } }[];
	account?: string;
}

/** Write `<dir>/op`, an executable that runs this script with the current Node. Returns its path. */
export function installFakeOp(dir: string): string {
	const bin = join(dir, "op");
	const script = fileURLToPath(import.meta.url);
	writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
	chmodSync(bin, 0o755);
	return bin;
}

function fail(message: string, code = 1): never {
	process.stderr.write(`[ERROR] 2026/01/01 00:00:00 ${message}\n`);
	process.exit(code);
}

function main(): void {
	const args = process.argv.slice(2);
	const state = JSON.parse(readFileSync(process.env.FAKE_OP_STATE ?? "", "utf8")) as FakeOpState;
	if (process.env.FAKE_OP_LOG) {
		const logged = args.map((a) => (a.includes("=") ? `${a.split("=")[0]}=<value>` : a));
		appendFileSync(
			process.env.FAKE_OP_LOG,
			`${JSON.stringify({ args: logged, token: Boolean(process.env.OP_SERVICE_ACCOUNT_TOKEN) })}\n`,
		);
	}
	const mode = state.mode ?? "ok";
	if (mode === "hang") {
		setTimeout(() => {}, 60_000);
		return;
	}
	if (mode === "signed-out") fail("You are not currently signed in. Please run `op signin --help` for instructions");
	if (mode === "locked") fail("error initializing client: connecting to desktop app: 1Password is locked");
	const valued = new Set(["--account", "--vault", "--format", "--category", "--title"]);
	const positional = args.filter((a, i) => !a.startsWith("--") && !valued.has(args[i - 1] ?? ""));
	const [cmd, sub] = positional;
	if (cmd === "whoami") {
		process.stdout.write(JSON.stringify({ url: state.account ?? "fake.1password.com", user_type: "HUMAN" }));
		return;
	}
	if (cmd === "read") {
		const ref = positional[1] ?? "";
		if (!ref.startsWith("op://")) fail(`invalid secret reference "${ref}"`);
		const value = state.secrets?.[ref];
		if (value === undefined) fail(`could not read secret '${ref}': "${ref.split("/")[3]}" isn't an item`);
		process.stdout.write(value);
		return;
	}
	if (cmd === "item" && sub === "list") {
		const vi = args.indexOf("--vault");
		const vault = vi >= 0 ? args[vi + 1] : undefined;
		const items = (state.items ?? []).filter((i) => !vault || i.vault.name === vault);
		if (vault && items.length === 0) fail(`"${vault}" isn't a vault in this account`);
		process.stdout.write(JSON.stringify(items));
		return;
	}
	if (cmd === "item" && sub === "edit") {
		const item = positional[2];
		if (!(state.items ?? []).some((i) => i.title === item)) fail(`"${item}" isn't an item in the vault`);
		return;
	}
	if (cmd === "item" && sub === "create") return;
	fail(`unknown command "${args.join(" ")}"`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
