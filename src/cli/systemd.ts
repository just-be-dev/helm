/**
 * helmd as a systemd user service (Linux, headless machines): `helm daemon install-service`
 * renders `templates/helmd.service` into `~/.config/systemd/user/helmd.service`, and `helm doctor`
 * checks it with `systemctl --user`.
 *
 * The unit runs `node <helmd entry> --foreground` with `HELM_SUPERVISOR=systemd`, so a requested
 * restart exits with code 75 and systemd starts helmd again (`Restart=on-failure`). Secrets come
 * from the optional `EnvironmentFile` (`$HELM_HOME/helmd.env`), never from the unit itself.
 */

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { daemonEntryPath, resolveNodeBinary } from "../client/index.ts";
import { writeFileAtomic } from "../store/fs.ts";
import type { Check } from "./doctor.ts";
import { type CliIO, CliError, cliHome, printJson } from "./io.ts";
import { run } from "./pi.ts";

export const UNIT_NAME = "helmd.service";

export interface UnitParams {
	node: string;
	entry: string;
	home: string;
	envFile: string;
	path: string;
	user: string;
}

/** The unit template next to this module (copied into dist/ by the build). */
export function unitTemplatePath(): string {
	const here = fileURLToPath(import.meta.url);
	return join(dirname(here), "templates", UNIT_NAME);
}

export function renderUnit(params: UnitParams, template = readFileSync(unitTemplatePath(), "utf8")): string {
	const values: Record<string, string> = {
		NODE: params.node,
		ENTRY: params.entry,
		HELM_HOME: params.home,
		ENV_FILE: params.envFile,
		PATH: params.path,
		USER: params.user,
	};
	return template.replace(/\{\{([A-Z_]+)\}\}/g, (match, key: string) => {
		const value = values[key];
		if (value === undefined) return match;
		// Values sit inside double quotes; systemd expands % specifiers. Refuse what would break out.
		if (/["\\\n]/.test(value))
			throw new CliError(`cannot write ${key} into the unit: no quotes, backslashes or newlines`);
		return value.replaceAll("%", "%%");
	});
}

/** `$XDG_CONFIG_HOME/systemd/user/helmd.service` (default `~/.config/...`). */
export function unitPath(env: NodeJS.ProcessEnv): string {
	const config = env.XDG_CONFIG_HOME || join(env.HOME || homedir(), ".config");
	return join(config, "systemd", "user", UNIT_NAME);
}

export function envFilePath(home: string): string {
	return join(home, "helmd.env");
}

/** The unit as `helm daemon install-service` would write it now, from this checkout and env. */
export function unitParams(io: CliIO): UnitParams {
	const home = cliHome(io);
	let node = resolveNodeBinary({ env: io.env });
	// systemd needs an absolute ExecStart; resolve a bare `node` against PATH.
	if (!node.includes("/")) {
		const found = (io.env.PATH ?? "")
			.split(":")
			.map((dir) => join(dir, node))
			.find((p) => existsSync(p));
		if (!found) throw new CliError(`cannot find "${node}" on PATH; set HELM_NODE to an absolute Node 24+ path`);
		node = found;
	}
	return {
		node,
		entry: daemonEntryPath(),
		home,
		envFile: envFilePath(home),
		path: io.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
		user: io.env.USER ?? userInfo().username,
	};
}

function systemctl(io: CliIO): string {
	return io.env.HELM_SYSTEMCTL ?? "systemctl";
}

export async function installService(io: CliIO, opts: { json: boolean; enable: boolean }): Promise<number> {
	const params = unitParams(io);
	const path = unitPath(io.env);
	const text = renderUnit(params);
	mkdirSync(dirname(path), { recursive: true });
	writeFileAtomic(path, text);
	const steps: string[] = [];
	if (opts.enable) {
		for (const args of [
			["--user", "daemon-reload"],
			["--user", "enable", "--now", UNIT_NAME],
		]) {
			const result = await run(systemctl(io), args, { env: io.env, timeoutMs: 30_000 });
			if (result.code !== 0)
				throw new CliError(`systemctl ${args.join(" ")} failed: ${(result.stderr || result.stdout).trim()}`);
			steps.push(`systemctl ${args.join(" ")}`);
		}
	}
	if (opts.json) {
		printJson(io, { path, enabled: opts.enable, envFile: params.envFile });
		return 0;
	}
	io.stdout(`wrote ${path}\n`);
	for (const step of steps) io.stdout(`ran ${step}\n`);
	if (!opts.enable)
		io.stdout(`start it: systemctl --user daemon-reload && systemctl --user enable --now ${UNIT_NAME}\n`);
	io.stdout(
		`secrets and extra variables: ${params.envFile} (KEY=value lines, optional)\n` +
			`stop helmd before starting the service if one already runs (helm daemon stop)\n` +
			`keep it running after logout: loginctl enable-linger ${params.user}\n`,
	);
	return 0;
}

/**
 * Doctor checks for the service: skipped (none) when the unit is not installed and this is not
 * Linux. Otherwise: the unit file is current, and `systemctl --user` says it is enabled and active.
 */
export async function serviceChecks(io: CliIO, platform: NodeJS.Platform = process.platform): Promise<Check[]> {
	const path = unitPath(io.env);
	if (!existsSync(path)) {
		if (platform !== "linux") return [];
		return [
			{
				name: "systemd service",
				level: "ok",
				detail: "not installed (optional; `helm daemon install-service` runs helmd as a user service)",
			},
		];
	}
	const checks: Check[] = [];
	let expected: string | undefined;
	try {
		expected = renderUnit(unitParams(io));
	} catch {
		expected = undefined;
	}
	const current = readFileSync(path, "utf8");
	checks.push(
		current === expected
			? { name: "systemd unit", level: "ok", detail: path }
			: {
					name: "systemd unit",
					level: "warn",
					detail: `${path} differs from what this Helm would write (run \`helm daemon install-service\` again)`,
				},
	);
	const enabled = await run(systemctl(io), ["--user", "is-enabled", UNIT_NAME], { env: io.env, timeoutMs: 10_000 });
	const active = await run(systemctl(io), ["--user", "is-active", UNIT_NAME], { env: io.env, timeoutMs: 10_000 });
	const enabledState = enabled.stdout.trim() || (enabled.code === 0 ? "enabled" : "unknown");
	const activeState = active.stdout.trim() || (active.code === 0 ? "active" : "unknown");
	checks.push({
		name: "systemd service",
		level: enabledState === "enabled" && activeState === "active" ? "ok" : "warn",
		detail: `${enabledState}, ${activeState}${enabledState === "enabled" ? "" : ` (systemctl --user enable --now ${UNIT_NAME})`}`,
	});
	return checks;
}
