import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const script = new URL("../scripts/app-install.sh", import.meta.url).pathname;
const skip = process.platform !== "darwin" && "macOS only (the installer, `sample`)";

/** Spawns `exe` as LaunchServices does (POSIX_SPAWN_START_SUSPENDED; no inherited fds) and never resumes it. Prints its pid. */
const SPAWN_SUSPENDED = `
import ctypes, sys
libc = ctypes.CDLL(None)
attr, pid = ctypes.c_void_p(), ctypes.c_int()
libc.posix_spawnattr_init(ctypes.byref(attr))
libc.posix_spawnattr_setflags(ctypes.byref(attr), ctypes.c_short(0x4080))
argv = (ctypes.c_char_p * 2)(sys.argv[1].encode(), None)
env = (ctypes.c_char_p * 1)(None)
if libc.posix_spawn(ctypes.byref(pid), argv[0], None, ctypes.byref(attr), argv, env): sys.exit(1)
print(pid.value)
`;

function fixture() {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "helm-app-install-")));
	const app = join(dir, "Fake.app");
	const exe = join(app, "Contents/MacOS/fake-app");
	mkdirSync(join(app, "Contents/MacOS"), { recursive: true });
	writeFileSync(join(dir, "fake.c"), "#include <unistd.h>\nint main(void) { for (;;) pause(); }\n");
	execFileSync("cc", ["-o", exe, join(dir, "fake.c")]);
	writeFileSync(join(dir, "suspended.py"), SPAWN_SUSPENDED);
	const calls = join(dir, "calls");
	const pids: number[] = [];
	const spawnSuspended = `python3 "${join(dir, "suspended.py")}" "${exe}"`;
	return {
		exe,
		pids,
		spawnSuspended: () => {
			const pid = Number(execFileSync("sh", ["-c", spawnSuspended], { encoding: "utf8" }));
			pids.push(pid);
			return pid;
		},
		/** Runs the script with a stub installer; `body` sees its call number as $n. */
		install: (body: string) => {
			const installer = join(dir, "installer.sh");
			writeFileSync(
				installer,
				`echo "$@" >> "${calls}"\nn=$(($(wc -l < "${calls}")))\nstuck() { ${spawnSuspended} >/dev/null; }\n${body}\n`,
			);
			const run = spawnSync("bash", [script, app, "fake-app", "bash", installer, "--name", "Fake App"], {
				encoding: "utf8",
				timeout: 60_000,
			});
			return { ...run, calls: existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : [] };
		},
		close: () => {
			spawnSync("pkill", ["-9", "-f", exe]);
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

function state(pid: number): string {
	return spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim();
}

test("app-install removes an app left stopped by an earlier failed launch, then installs", { skip }, () => {
	const f = fixture();
	try {
		const pid = f.spawnSuspended();
		assert.match(state(pid), /^T/);
		const run = f.install("exit 0");
		assert.equal(run.status, 0, run.stderr);
		assert.deepEqual(run.calls, ["--name Fake App"]);
		assert.match(run.stderr, new RegExp(`never finished launching pid ${pid}`));
		assert.doesNotMatch(state(pid), /^T/);
	} finally {
		f.close();
	}
});

test("app-install retries once when the new app is left stopped", { skip }, () => {
	const f = fixture();
	try {
		const run = f.install('[ "$n" = 1 ] || exit 0\nstuck\nexit 1');
		assert.equal(run.status, 0, run.stderr);
		assert.equal(run.calls.length, 2);
		assert.match(run.stderr, /installing once more/);
	} finally {
		f.close();
	}
});

test("app-install never kills an app that has run, and says what is still running", { skip }, async () => {
	const f = fixture();
	const child = spawn(f.exe, { stdio: "ignore" });
	try {
		// Let it reach main() before pausing it, as a user (or a debugger) might.
		await new Promise((resolve) => setTimeout(resolve, 1000));
		child.kill("SIGSTOP");
		const run = f.install("exit 3");
		assert.equal(run.status, 3);
		assert.equal(run.calls.length, 1, "no retry");
		assert.match(state(child.pid as number), /^T/, "still there");
		assert.match(run.stderr, new RegExp(`still running \\(pid state\\): ${child.pid} T`));
	} finally {
		child.kill("SIGKILL");
		f.close();
	}
});
