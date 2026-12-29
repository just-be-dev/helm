import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
	chmodSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const root = new URL("..", import.meta.url).pathname;
const skip = process.platform !== "darwin" && "macOS only (the installer)";

/**
 * A HOME with the Rust app installed (and open, with `open`), a copy of the scripts, and stand-ins for `blood` and
 * for what would reach the user's own apps: `ps`, `open` and `osascript`. Nothing here opens a window.
 */
function fixture({ blood = "0.0.26", builds = true, ready = true, open = true } = {}) {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "helm-blood-install-")));
	const checkout = join(home, "checkout");
	const bin = join(home, "bin");
	const file = (path: string, text: string, mode = 0o644): void => {
		mkdirSync(join(path, ".."), { recursive: true });
		writeFileSync(path, text);
		chmodSync(path, mode);
	};
	for (const path of ["scripts", "blood/package.blood", "blood/fonts", "blood/sample", "app/assets"])
		cpSync(join(root, path), join(checkout, path), { recursive: true });
	const app = join(home, "Applications/Helm.app");
	const exe = join(app, "Contents/MacOS/helm-app");
	file(exe, "rust\n", 0o755);
	const log = join(home, "log");
	const running = join(home, "running");
	// This process: the installer reads the arguments of the one it replaces.
	if (open) writeFileSync(running, String(process.pid));
	// `blood build … -o <file>` writes a program.
	const build = builds
		? 'while [ "$1" != -o ]; do shift; done; cp /usr/bin/true "$2"; chmod u+w "$2"'
		: "echo 'type_mismatch' >&2; exit 1";
	if (blood)
		file(
			join(bin, "blood"),
			`#!/bin/sh\ncase "$1" in --version) echo "blood ${blood} (#1)" ;; build) ${build} ;; esac\n`,
			0o755,
		);
	file(
		join(bin, "ps"),
		`#!/bin/sh\n[ -f "${running}" ] || exit 0\npid=$(cat "${running}")\ncase "$*" in *lstart*) echo "$pid Mon Dec 28 10:00:00 2026 ${exe}" ;; *) echo "$pid S ${exe}" ;; esac\n`,
		0o755,
	);
	// The new app says it is ready when it is one that starts; the one put back always starts.
	file(
		join(bin, "open"),
		`#!/bin/sh
dir=\${3#RUNE_READY_DIR=}
if grep -q rust "${exe}"; then pid=103; echo "open rust" >> "${log}"; else pid=102; echo "open blood" >> "${log}"; fi
echo $pid > "${running}"
if [ $pid = 103 ] || ${ready}; then echo "{\\"pid\\":$pid,\\"bundle_id\\":\\"dev.just-be.helm\\"}" > "$dir/dev.just-be.helm.$pid"; fi
`,
		0o755,
	);
	file(
		join(bin, "osascript"),
		`#!/bin/sh\nfor a; do :; done\nif [ "$a" = quit ]; then echo quit >> "${log}"; rm -f "${running}"; fi\necho yes\n`,
		0o755,
	);
	return {
		app,
		exe,
		kept: join(home, "Applications/.Helm.app.rust"),
		log: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []),
		isRust: () => readFileSync(exe, "utf8") === "rust\n",
		install: () => {
			const run = spawnSync("bash", [join(checkout, "scripts/blood-install.sh")], {
				encoding: "utf8",
				timeout: 90_000,
				env: { HOME: home, PATH: `${bin}:/usr/bin:/bin:/usr/sbin`, HELM_CHECK_JOBS: "0" },
			});
			return { status: run.status, output: run.stdout + run.stderr };
		},
		close: () => rmSync(home, { recursive: true, force: true }),
	};
}

const plist = (app: string, key: string): string =>
	spawnSync("plutil", ["-extract", key, "raw", join(app, "Contents/Info.plist")], { encoding: "utf8" }).stdout.trim();

test("the Blood app replaces the closed Rust app: same name, id, icon and executable, its own signature", {
	skip,
}, () => {
	const f = fixture({ open: false });
	try {
		writeFileSync(f.kept, "");
		const run = f.install();
		assert.equal(run.status, 0, run.output);
		assert.equal(f.isRust(), false);
		assert.equal(plist(f.app, "CFBundleIdentifier"), "dev.just-be.helm");
		assert.equal(plist(f.app, "CFBundleName"), "Helm");
		assert.equal(plist(f.app, "CFBundleExecutable"), "helm-app");
		assert.deepEqual(
			readFileSync(join(f.app, "Contents/Resources/Helm.icns")),
			readFileSync(join(root, "app/assets/Helm.icns")),
		);
		// What tells the app that it is the installed one (blood/bundle.blood).
		assert.equal(readFileSync(join(f.app, "Contents/Resources/id"), "utf8"), "dev.just-be.helm\n");
		assert.equal(spawnSync("codesign", ["--verify", "--deep", "--strict", f.app]).status, 0);
		assert.equal(existsSync(f.kept), false, "live reload updates the app again");
	} finally {
		f.close();
	}
});

test("an open Rust app is quit, replaced and opened again as the Blood app", { skip }, () => {
	const f = fixture();
	try {
		const run = f.install();
		assert.equal(run.status, 0, run.output);
		assert.deepEqual(f.log(), ["quit", "open blood"]);
		assert.equal(f.isRust(), false);
	} finally {
		f.close();
	}
});

test("an app with a message being typed is not quit until that pauses", { skip }, () => {
	const f = fixture();
	try {
		// The app's busy marker, which it takes down when the typing pauses.
		const busy = join(f.app, "../../Library/Caches/mac-app/busy", String(process.pid));
		mkdirSync(join(busy, ".."), { recursive: true });
		writeFileSync(busy, "");
		const log = join(f.app, "../../log");
		spawn("sh", ["-c", 'sleep 8; echo paused >> "$1"; rm "$2"', "sh", log, busy], { stdio: "ignore" });
		const run = f.install();
		assert.equal(run.status, 0, run.output);
		assert.deepEqual(f.log(), ["paused", "quit", "open blood"]);
	} finally {
		f.close();
	}
});

test("a Blood app that doesn't come up is replaced by the Rust app that was there", { skip }, () => {
	const f = fixture({ ready: false });
	try {
		const run = f.install();
		assert.notEqual(run.status, 0);
		assert.match(run.output, /did not become ready within 15s/);
		assert.equal(f.isRust(), true);
		assert.deepEqual(f.log(), ["quit", "open blood", "quit", "open rust"]);
	} finally {
		f.close();
	}
});

for (const [what, options, says] of [
	["without Blood", { blood: "" }, /Blood 0\.0\.26 is not installed[\s\S]*install\.sh --version 0\.0\.26/],
	["with another Blood", { blood: "0.0.25" }, /needs Blood 0\.0\.26, and this is blood 0\.0\.25/],
	["when the build fails", { builds: false }, /type_mismatch[\s\S]*did not build/],
] as const)
	test(`${what}, the installed app is left alone and keeps running`, { skip }, () => {
		const f = fixture(options);
		try {
			const run = f.install();
			assert.equal(run.status, 1);
			assert.match(run.output, says);
			assert.match(run.output, /The installed app is unchanged\./);
			assert.equal(f.isRust(), true);
			assert.deepEqual(f.log(), []);
		} finally {
			f.close();
		}
	});
