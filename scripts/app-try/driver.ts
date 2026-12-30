// `mise run app:try <script>… [--out DIR] [--names]`: runs the real app (blood/out/release/helm-app) on its
// made-up data with its windows off screen, does what the script says, and saves a picture of each window after each
// step. blood/AGENTS.md "Trying the app" has the steps. The app's half is off_screen.m.
//
// The app gets a home, a clipboard and a temp folder of its own, in a sandbox that can't write elsewhere, reach the
// network or helmd, make sound or open other apps. It ends with this process, however that ends.
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { basename, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import {
	aim,
	describe,
	findWindow,
	type Look,
	parseScript,
	type Script,
	ScriptError,
	type Step,
	says,
	type Target,
	visible,
} from "./steps.ts";

const REPO = realpathSync(resolve(import.meta.dirname, "../.."));
const APP = join(REPO, "blood/out/release/helm-app");
const OUT = join(REPO, "blood/out/try");
/** How long a step waits for what it names, or expects, to be there. */
const PATIENCE = 3000;

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

class Failed extends Error {}

function shim(): string {
	const source = join(import.meta.dirname, "off_screen.m");
	const hash = createHash("sha256").update(readFileSync(source)).digest("hex").slice(0, 12);
	const lib = join(OUT, `.off_screen-${hash}.dylib`);
	if (!existsSync(lib)) {
		mkdirSync(OUT, { recursive: true });
		const frameworks = ["AppKit", "Metal", "QuartzCore"].flatMap((f) => ["-framework", f]);
		execFileSync(
			"clang",
			["-dynamiclib", "-fobjc-arc", "-O1", "-Wall", "-mmacosx-version-min=15.0", ...frameworks, source, "-o", lib],
			{ stdio: "inherit" },
		);
	}
	return lib;
}

function sandbox(home: string, out: string): string {
	const q = JSON.stringify;
	return `(version 1)
(allow default)
(deny file-write*)
(allow file-write* (subpath ${q(home)}) (subpath ${q(out)}) (subpath "/dev") (regex #"^/private/var/folders/.*/C/"))
(deny file-read-data (subpath ${q(join(homedir(), ".helm"))}))
(allow file-read-data (subpath ${q(REPO)}))
(deny network*)
(deny process-exec (literal "/usr/bin/afplay") (literal "/usr/bin/open") (literal "/usr/bin/osascript") (literal "/bin/launchctl") (literal "/usr/bin/say"))
(deny lsopen)
(deny appleevent-send)
(deny mach-lookup (global-name-regex #"^com\\.apple\\.audio") (global-name-regex #"^com\\.apple\\.usernotif") (global-name-regex #"^com\\.apple\\.tccd"))
`;
}

/** Removes the homes of runs that were killed before they could. */
function sweep(): void {
	for (const dir of readdirSync(tmpdir())) {
		const pid = /^helm-try-(\d+)-/.exec(dir)?.[1];
		if (!pid) continue;
		try {
			process.kill(Number(pid), 0);
		} catch {
			rmSync(join(tmpdir(), dir), { recursive: true, force: true });
		}
	}
}

type Answer = { id: number; wrong?: string } & Record<string, unknown>;

class App {
	readonly child: ChildProcess;
	readonly events: string[] = [];
	ended: string | undefined;
	private readonly home: string;
	private readonly to: Writable;
	private readonly waiting = new Map<number, { done: (a: Answer) => void; fail: (e: Error) => void }>();
	private n = 0;

	constructor(options: string[], out: string, log: (line: string) => void) {
		sweep();
		this.home = realpathSync(mkdtempSync(join(tmpdir(), `helm-try-${process.pid}-`)));
		const env = {
			SHELL: "/bin/sh",
			PATH: "/usr/bin:/bin",
			USER: userInfo().username,
			HOME: this.home,
			CFFIXED_USER_HOME: this.home,
			TMPDIR: `${this.home}/`,
			HELM_HOME: join(this.home, ".helm"),
			HELM_BIN: "/usr/bin/false",
			DYLD_INSERT_LIBRARIES: shim(),
		};
		const vars = Object.entries(env).map(([k, v]) => `${k}=${v}`);
		const errors = openSync(join(out, "app.log"), "w");
		// Through `env`: macOS takes DYLD_* away from the programs of its own, such as sandbox-exec.
		const args = [
			"-p",
			sandbox(this.home, out),
			"/usr/bin/env",
			"-i",
			...vars,
			APP,
			"--sample",
			"--running",
			...options,
		];
		this.child = spawn("/usr/bin/sandbox-exec", args, {
			stdio: ["ignore", errors, errors, "pipe", "pipe"],
			detached: true,
			// The scenes name their pictures from here (`sample/shot.svg`).
			cwd: join(REPO, "blood"),
		});
		this.to = this.child.stdio[3] as Writable;
		this.to.on("error", () => {});
		createInterface({ input: this.child.stdio[4] as Readable }).on("line", (line) => {
			const said = JSON.parse(line) as Answer & { event?: string };
			if (said.event !== undefined) {
				this.events.push(said.event);
				log(`      app: ${said.event}`);
				return;
			}
			this.waiting.get(said.id)?.done(said);
			this.waiting.delete(said.id);
		});
		const over = (how: string): void => {
			this.ended ??= how;
			for (const w of this.waiting.values()) w.fail(new Failed(`the app ended (${how}); its output is in app.log`));
			this.waiting.clear();
		};
		this.child.on("error", (e) => over(e.message));
		this.child.on("close", (code, signal) => over(signal ?? `exit ${code}`));
	}

	async ask(op: string, args: object = {}): Promise<Answer> {
		if (this.ended) throw new Failed(`the app ended (${this.ended}); its output is in app.log`);
		const id = ++this.n;
		const answer = new Promise<Answer>((done, fail) => this.waiting.set(id, { done, fail }));
		this.to.write(`${JSON.stringify({ ...args, op, id })}\n`);
		let timer: NodeJS.Timeout | undefined;
		const late = new Promise<never>((_, fail) => {
			timer = setTimeout(() => fail(new Failed("the app hangs: no answer in 10 s")), 10_000);
		});
		try {
			return await Promise.race([answer, late]);
		} finally {
			clearTimeout(timer);
		}
	}
	/** [ask], where an answer that something is wrong fails the step. */
	async must(op: string, args: object = {}): Promise<Answer> {
		const a = await this.ask(op, args);
		if (a.wrong) throw new Failed(a.wrong);
		return a;
	}
	async look(): Promise<Look> {
		return (await this.must("look")) as unknown as Look; // SAFETY: off_screen.m's look() writes this shape.
	}
	/** Until nothing new has been drawn for a moment; what moves all the time is given up on. */
	async settle(): Promise<void> {
		await sleep(200);
		for (const until = Date.now() + 700; Date.now() < until; await sleep(40)) {
			if (((await this.must("frames")).since as number) > 120) return;
		}
	}
	/** Ends the app and what it started, and removes its home. */
	end(): void {
		try {
			if (this.child.pid) process.kill(-this.child.pid, "SIGKILL");
		} catch {}
		rmSync(this.home, { recursive: true, force: true, maxRetries: 5 });
	}
}

/** Asks `f` until it has an answer that isn't a text; the last text is why the step failed. */
async function patiently<T extends object>(f: () => Promise<T | string>): Promise<T> {
	for (const until = Date.now() + PATIENCE; ; await sleep(80)) {
		const got = await f();
		if (typeof got !== "string") return got;
		if (Date.now() > until) throw new Failed(got);
	}
}

const WAYS = { up: [0, -1], down: [0, 1], left: [-1, 0], right: [1, 0] } as const;

/** Does one step; answers with what it acted on. */
async function perform(app: App, s: Step): Promise<string> {
	const find = (t: Target) => patiently(async () => aim(await app.look(), t));
	const press = async (t: Target, button: string, times: number): Promise<string> => {
		const { win, x, y, what } = await find(t);
		const at = { win: win.id, x, y, button, mods: 0 };
		await app.must("mouse", { ...at, what: "move", clicks: 0 });
		await sleep(60);
		for (let clicks = 1; clicks <= times; clicks++) {
			await app.must("mouse", { ...at, what: "down", clicks });
			await sleep(60);
			await app.must("mouse", { ...at, what: "up", clicks });
			await sleep(40);
		}
		return `${what} in ${win.title}`;
	};
	const windowed = async (title: string, what: string): Promise<string> => {
		const w = await patiently(
			async () => findWindow(await app.look(), title) ?? `there is no window ${JSON.stringify(title)}`,
		);
		await app.must("window", { win: w.id, what });
		return w.title;
	};
	switch (s.do) {
		case "click":
			return press(s.target, "left", 1);
		case "double-click":
			return press(s.target, "left", 2);
		case "right-click":
			return press(s.target, "right", 1);
		case "hover": {
			const { win, x, y, what } = await find(s.target);
			await app.must("mouse", { win: win.id, x, y, what: "move", clicks: 0, mods: 0 });
			return `${what} in ${win.title}`;
		}
		case "scroll": {
			const { win, x, y, what } = await find(s.target);
			const [dx, dy] = WAYS[s.direction];
			// In steps, as a wheel does; what comes in from below is the wheel's minus.
			for (let left = s.by; left > 0; left -= 40) {
				const n = Math.min(left, 40);
				await app.must("wheel", { win: win.id, x, y, dx: -dx * n, dy: -dy * n });
				await sleep(16);
			}
			return `${what} in ${win.title}`;
		}
		case "drag": {
			const { win, x, y, what } = await find(s.target);
			const [dx, dy] = WAYS[s.direction];
			const send = (w: string, by: number) =>
				app.must("mouse", { win: win.id, x: x + dx * by, y: y + dy * by, what: w, clicks: 1, mods: 0 });
			await send("move", 0);
			await send("down", 0);
			for (let by = 0; by < s.by; by += 8) {
				await send("drag", by);
				await sleep(16);
			}
			await send("drag", s.by);
			await send("up", s.by);
			return `${what} in ${win.title}`;
		}
		case "type":
			for (const c of s.text)
				await app.must(
					"key",
					c === "\n" ? { code: 36, chars: "\r", plain: "\r", mods: 0 } : { code: 0, chars: c, plain: c, mods: 0 },
				);
			return `${[...s.text].length} characters`;
		case "key":
			await app.must("key", s.key);
			return "";
		case "wait":
			await sleep(s.ms);
			return "";
		case "minimise":
		case "restore":
		case "close":
			return windowed(s.window, s.do);
		case "dock":
		case "background":
			await app.must("window", { what: s.do });
			return "";
		case "expect":
			await patiently(async () =>
				says(await app.look(), s.text) === s.there
					? {}
					: s.there
						? `nothing in view says ${JSON.stringify(s.text)}`
						: `${JSON.stringify(s.text)} is still in view`,
			);
			return "";
		case "expect-window":
			await patiently(async () => {
				const w = findWindow(await app.look(), s.window);
				const is = w?.key ? "front" : w?.seen ? "shown" : w?.minimised ? "minimised" : "hidden";
				return is === s.state || (s.state === "shown" && is === "front")
					? {}
					: `the window ${JSON.stringify(s.window)} is ${is}, not ${s.state}`;
			});
			return "";
		case "expect-clipboard":
			await patiently(async () => {
				const { text } = await app.must("clipboard");
				return text === s.text ? {} : `the clipboard has ${JSON.stringify(text)}`;
			});
			return "";
		case "expect-cursor":
			await patiently(async () => {
				const { text } = await app.must("cursor");
				return text === s.text ? {} : `the pointer is ${JSON.stringify(text)}`;
			});
			return "";
		case "expect-log":
			await patiently(async () =>
				app.events.some((e) => e.includes(s.text)) ? {} : `the app's log has no ${JSON.stringify(s.text)}`,
			);
			return "";
	}
}

const slug = (s: string): string =>
	s
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.slice(0, 40)
		.replace(/^-|-$/g, "") || "x";

/** A picture of every window that is up. */
async function pictures(app: App, out: string, name: string): Promise<string[]> {
	const files: string[] = [];
	for (const w of (await app.look()).windows.filter((x) => x.seen)) {
		const file = `${name}${w.title === "Helm" ? "" : `--${slug(w.title)}`}.png`;
		await patiently(async () => {
			const now = findWindow(await app.look(), w.title);
			// It went while we drew the others.
			if (!now?.seen) return {};
			const { wrong } = await app.ask("save", { win: w.id, file: join(out, file) });
			return wrong ? `no picture of ${w.title}: ${wrong}` : {};
		});
		if (existsSync(join(out, file))) files.push(file);
	}
	return files;
}

let running: App | undefined;

async function run(name: string, script: Script, out: string, names: boolean): Promise<boolean> {
	rmSync(out, { recursive: true, force: true });
	mkdirSync(out, { recursive: true });
	const dir = realpathSync(out);
	const began = Date.now();
	const log = (line: string): void => {
		console.log(line);
		appendFileSync(join(dir, "log.txt"), `${line}\n`);
	};
	log(`${name}: helm-app --sample ${script.options.join(" ")}`);
	const app = new App(script.options, dir, log);
	running = app;
	const at = (): string => `${((Date.now() - began) / 1000).toFixed(1)}s`.padStart(6);
	const digits = Math.max(2, String(script.steps.length).length);
	let doing = "start";
	let ok = true;
	try {
		await patiently(async () => (findWindow(await app.look(), "Helm")?.seen ? {} : "the app opened no window"));
		await app.settle();
		log(`${at()} start -> ${(await pictures(app, dir, `${"0".repeat(digits)}-start`)).join(" ")}`);
		for (const [i, s] of script.steps.entries()) {
			doing = `line ${s.line}: ${s.source}`;
			const what = await perform(app, s);
			// An expectation changes nothing, so the picture before it stands.
			let files: string[] = [];
			if (!s.do.startsWith("expect")) {
				await app.settle();
				files = await pictures(app, dir, `${String(i + 1).padStart(digits, "0")}-${slug(s.source)}`);
			}
			if (app.ended) throw new Failed(`the app ended (${app.ended}); its output is in app.log`);
			log(`${at()} ok    ${s.source}${what ? `  [${what}]` : ""}${files.length ? ` -> ${files.join(" ")}` : ""}`);
		}
	} catch (e) {
		if (!(e instanceof Failed)) throw e;
		ok = false;
		log(`${at()} FAILED ${doing}\n    ${e.message}`);
		if (!app.ended) {
			const files = await pictures(app, dir, "failed").catch(() => []);
			if (files.length) log(`    then: ${files.join(" ")}`);
		}
	} finally {
		if (!app.ended && (names || !ok)) {
			const look = await app.look().catch(() => undefined);
			if (look) {
				const title = (id: number) => look.windows.find((w) => w.id === id)?.title;
				const lines = visible(look)
					.filter((e) => e.label || e.value)
					.map((e) => `${title(e.win)}: ${describe(e)}${e.enabled ? "" : " disabled"}`);
				writeFileSync(join(dir, "names.txt"), `${lines.join("\n")}\n`);
				log("    what is in view, by name: names.txt");
			}
		}
		app.end();
		running = undefined;
	}
	log(`${at()} ${ok ? "passed" : "failed"}: ${dir}`);
	return ok;
}

const USAGE = `mise run app:try <script>… [--out DIR] [--names]
  <script>   a file of steps (blood/try/*.try), or - for standard input
  --out      where the pictures and log.txt go, a folder per script (default blood/out/try)
  --names    also write names.txt: what is in view at the end, as steps can name it`;

async function main(args: string[]): Promise<number> {
	const files: string[] = [];
	let out = OUT;
	let names = false;
	for (let i = 0; i < args.length; i++) {
		const a = args[i]!;
		if (a === "--names") names = true;
		else if (a === "--out" && args[i + 1]) out = resolve(args[++i]!);
		else if (a === "-h" || a === "--help") {
			console.log(USAGE);
			return 0;
		} else if (a.startsWith("-") && a !== "-") {
			console.error(USAGE);
			return 2;
		} else files.push(a);
	}
	if (files.length === 0) {
		console.error(USAGE);
		return 2;
	}
	if (process.platform !== "darwin") {
		console.error("app:try needs a Mac");
		return 2;
	}
	const scripts: [string, Script][] = [];
	for (const f of files) {
		try {
			scripts.push([
				f === "-" ? "stdin" : basename(f).replace(/\.[^.]*$/, ""),
				parseScript(readFileSync(f === "-" ? 0 : f, "utf8")),
			]);
		} catch (e) {
			console.error(`${f}: ${e instanceof ScriptError ? `\n${e.message}` : (e as Error).message}`);
			return 2;
		}
	}
	let ok = true;
	for (const [name, script] of scripts) ok = (await run(name, script, join(out, name), names)) && ok;
	return ok ? 0 : 1;
}

process.on("exit", () => running?.end());
for (const [signal, code] of [
	["SIGINT", 130],
	["SIGTERM", 143],
	["SIGHUP", 129],
] as const)
	process.on(signal, () => process.exit(code));
process.exitCode = await main(process.argv.slice(2));
