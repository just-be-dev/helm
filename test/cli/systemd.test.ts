import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { CliIO } from "../../src/cli/io.ts";
import { installService, renderUnit, serviceChecks, unitPath } from "../../src/cli/systemd.ts";
import { tempHome, testEnv } from "../helpers.ts";

const GOLDEN = new URL("./golden/helmd.service", import.meta.url);

function io(env: NodeJS.ProcessEnv): CliIO & { out: string[] } {
	const out: string[] = [];
	return { env, out, stdout: (t) => out.push(t), stderr: (t) => out.push(t), readStdin: async () => "" };
}

/** A fake `systemctl` that logs its arguments and answers is-enabled/is-active from env. */
function fakeSystemctl(dir: string, enabled: string, active: string): string {
	const path = join(dir, "systemctl");
	writeFileSync(
		path,
		`#!/bin/sh\necho "$@" >> "${dir}/systemctl.log"\ncase "$2" in\n is-enabled) echo ${enabled}; [ ${enabled} = enabled ];;\n is-active) echo ${active}; [ ${active} = active ];;\n *) exit 0;;\nesac\n`,
	);
	chmodSync(path, 0o755);
	return path;
}

test("renderUnit matches the golden unit", () => {
	const text = renderUnit({
		node: "/usr/bin/node",
		entry: "/opt/helm/src/daemon/main.ts",
		home: "/home/ada/.helm",
		envFile: "/home/ada/.helm/helmd.env",
		path: "/usr/local/bin:/usr/bin:/bin",
		user: "ada",
	});
	if (process.env.UPDATE_GOLDEN) writeFileSync(GOLDEN, text);
	assert.equal(text, readFileSync(GOLDEN, "utf8"));
});

test("renderUnit refuses values systemd would split, escapes %", () => {
	const base = { node: "/n", entry: "/e", home: "/h", envFile: "/h/e", path: "/b", user: "u" };
	assert.throws(() => renderUnit({ ...base, home: '/my"home' }), /no quotes/);
	assert.match(renderUnit({ ...base, path: "/a b:/c" }), /^Environment="PATH=\/a b:\/c"$/m);
	assert.match(renderUnit({ ...base, home: "/h%x" }), /HELM_HOME=\/h%%x/);
});

test("install-service writes the unit, --now enables it, doctor checks it", async () => {
	const { home, cleanup } = tempHome();
	try {
		const env: NodeJS.ProcessEnv = {
			...testEnv(home),
			XDG_CONFIG_HOME: join(home, "xdg"),
			HELM_NODE: process.execPath,
			USER: "ada",
		};
		env.HELM_SYSTEMCTL = fakeSystemctl(home, "disabled", "inactive");
		const cli = io(env);
		assert.equal(await installService(cli, { json: false, enable: false }), 0);
		const path = unitPath(env);
		assert.equal(path, join(home, "xdg", "systemd", "user", "helmd.service"));
		const unit = readFileSync(path, "utf8");
		assert.match(unit, new RegExp(`^ExecStart="${process.execPath}" .*main\\.ts" --foreground$`, "m"));
		assert.match(unit, /^Environment="HELM_SUPERVISOR=systemd"$/m);
		assert.match(cli.out.join(""), /loginctl enable-linger ada/);
		assert.equal(existsSync(join(home, "systemctl.log")), false);

		let checks = await serviceChecks(cli, "linux");
		assert.deepEqual(
			checks.map((c) => [c.name, c.level]),
			[
				["systemd unit", "ok"],
				["systemd service", "warn"],
			],
		);

		env.HELM_SYSTEMCTL = fakeSystemctl(home, "enabled", "active");
		await installService(cli, { json: true, enable: true });
		const log = readFileSync(join(home, "systemctl.log"), "utf8");
		assert.match(log, /--user daemon-reload\n--user enable --now helmd.service/);
		checks = await serviceChecks(cli, "linux");
		assert.deepEqual(
			checks.map((c) => c.level),
			["ok", "ok"],
		);

		writeFileSync(path, "[Service]\nExecStart=/old\n");
		checks = await serviceChecks(cli, "darwin");
		assert.equal(checks[0]?.level, "warn");
	} finally {
		cleanup();
	}
});

test("doctor service checks: none off Linux without a unit, a note on Linux", async () => {
	const { home, cleanup } = tempHome();
	try {
		const cli = io({ ...testEnv(home), XDG_CONFIG_HOME: join(home, "xdg") });
		assert.deepEqual(await serviceChecks(cli, "darwin"), []);
		assert.equal((await serviceChecks(cli, "linux"))[0]?.level, "ok");
	} finally {
		cleanup();
	}
});
