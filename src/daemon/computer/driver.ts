/**
 * cua-driver on this machine (docs/DESIGN.md "Computer use"): where its binary is, whether it has
 * its macOS grants, and `revoke --all` for the Stop chip. Helm never installs it or grants
 * anything: a missing driver or grant becomes a setup card the user runs.
 */

import { execFile } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import type { CuaDriverStatus } from "../../protocol/computer.ts";

/** What helmd needs of cua-driver; tests pass a fake. */
export interface CuaDriver {
	status(): Promise<CuaDriverStatus>;
	/** `cua-driver revoke --all`: ends every session the driver's daemon holds. */
	revokeAll(): Promise<{ ok: boolean; error?: string }>;
}

function executable(path: string): boolean {
	try {
		accessSync(path, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

/**
 * The binary: `HELM_CUA_DRIVER`, then the installer's default `~/.local/bin/cua-driver`, then PATH.
 * Undefined when none is found.
 */
export function findCuaDriver(env: NodeJS.ProcessEnv = process.env, home = homedir()): string | undefined {
	const given = env.HELM_CUA_DRIVER?.trim();
	if (given) return executable(given) ? given : undefined;
	const local = join(home, ".local", "bin", "cua-driver");
	if (executable(local)) return local;
	for (const dir of (env.PATH ?? "").split(delimiter)) {
		if (!dir) continue;
		const candidate = join(dir, "cua-driver");
		if (executable(candidate)) return candidate;
	}
	return undefined;
}

function run(
	path: string,
	args: string[],
	timeoutMs: number,
): Promise<{ code: number; stdout: string; stderr: string }> {
	return new Promise((resolve) => {
		execFile(path, args, { timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
			const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
			resolve({ code, stdout: String(stdout), stderr: String(stderr || (error && !stderr ? error.message : "")) });
		});
	});
}

/**
 * Read `cua-driver permissions status --json`: the `check_permissions` result, whose
 * `accessibility` and `screen_recording` booleans are the TCC grants of CuaDriver.app. Other
 * shapes (`"status": "unknown"` when the app cannot be asked) leave them undefined.
 */
export function parsePermissions(stdout: string): { accessibility?: boolean; screenRecording?: boolean } {
	try {
		const json = JSON.parse(stdout) as Record<string, unknown>;
		const out: { accessibility?: boolean; screenRecording?: boolean } = {};
		if (typeof json.accessibility === "boolean") out.accessibility = json.accessibility;
		if (typeof json.screen_recording === "boolean") out.screenRecording = json.screen_recording;
		return out;
	} catch {
		return {};
	}
}

/** The status from what the probes found (pure, for tests). */
export function driverStatus(
	path: string | undefined,
	version: string | undefined,
	grants: { accessibility?: boolean; screenRecording?: boolean },
	platform: NodeJS.Platform = process.platform,
): CuaDriverStatus {
	if (!path) return { installed: false, ready: false, problem: "cua-driver is not installed" };
	const status: CuaDriverStatus = { installed: true, path, ready: true };
	if (version) status.version = version;
	if (grants.accessibility !== undefined) status.accessibility = grants.accessibility;
	if (grants.screenRecording !== undefined) status.screenRecording = grants.screenRecording;
	if (platform !== "darwin") return status;
	const missing: string[] = [];
	if (grants.accessibility !== true) missing.push("Accessibility");
	if (grants.screenRecording !== true) missing.push("Screen Recording");
	if (missing.length > 0) {
		status.ready = false;
		status.problem =
			grants.accessibility === undefined && grants.screenRecording === undefined
				? "could not read CuaDriver.app's macOS permissions"
				: `CuaDriver.app lacks ${missing.join(" and ")}`;
	}
	return status;
}

/** The real cua-driver, found as `findCuaDriver` says, on every call (an install shows up at once). */
export function systemCuaDriver(env: NodeJS.ProcessEnv = process.env): CuaDriver {
	return {
		async status() {
			const path = findCuaDriver(env);
			if (!path) return driverStatus(undefined, undefined, {});
			const [version, perms] = await Promise.all([
				run(path, ["--version"], 5000),
				run(path, ["permissions", "status", "--json"], 10_000),
			]);
			const v = version.code === 0 ? version.stdout.trim().replace(/^cua-driver\s+/, "") : undefined;
			return driverStatus(path, v || undefined, perms.code === 0 ? parsePermissions(perms.stdout) : {});
		},
		async revokeAll() {
			const path = findCuaDriver(env);
			if (!path) return { ok: false, error: "cua-driver is not installed" };
			const out = await run(path, ["revoke", "--all"], 10_000);
			return out.code === 0
				? { ok: true }
				: { ok: false, error: out.stderr.trim() || `cua-driver revoke --all exited ${out.code}` };
		},
	};
}
