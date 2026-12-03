/**
 * Independent review (WP8): the helmd socket, hello/authorization, scoping of captain and crew
 * connections, the pid lock, and file modes.
 *
 * Tests marked FIXED are regression tests for the review findings (they failed before the fix).
 * Tests marked SOUND document checks that passed (kept because they are cheap).
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
	createMemoryLogger,
	DaemonAlreadyRunningError,
	type RunningDaemon,
	startDaemon,
} from "../../src/daemon/index.ts";
import { MAX_REQUEST_LINE_BYTES } from "../../src/daemon/server.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import {
	ErrorCode,
	HELM_METHODS,
	type HelmError,
	LineReader,
	METHOD_ROLES,
	PROTOCOL_VERSION,
} from "../../src/protocol/index.ts";
import { ensureDir } from "../../src/store/fs.ts";
import { helmPaths } from "../../src/store/index.ts";
import { tempHome, testEnv, waitFor } from "../helpers.ts";
import { boot, type Harness } from "../supervisor/harness.ts";

/** Send raw lines on one connection and collect `expect` responses. */
function raw(socketPath: string, lines: unknown[], expect: number): Promise<Array<Record<string, unknown>>> {
	return new Promise((resolve, reject) => {
		const socket = createConnection(socketPath);
		const got: Array<Record<string, unknown>> = [];
		let buf = "";
		const timer = setTimeout(() => {
			socket.destroy();
			reject(new Error(`timed out with ${got.length}/${expect} responses: ${JSON.stringify(got)}`));
		}, 5000);
		socket.on("data", (d) => {
			buf += d.toString();
			let nl = buf.indexOf("\n");
			while (nl !== -1) {
				got.push(JSON.parse(buf.slice(0, nl)));
				buf = buf.slice(nl + 1);
				nl = buf.indexOf("\n");
			}
			if (got.length >= expect) {
				clearTimeout(timer);
				socket.end();
				resolve(got);
			}
		});
		socket.on("error", (e) => {
			clearTimeout(timer);
			reject(e);
		});
		socket.on("connect", () => {
			for (const line of lines) socket.write(typeof line === "string" ? `${line}\n` : `${JSON.stringify(line)}\n`);
		});
	});
}

const hello = (role: string, extra: Record<string, unknown> = {}, id: number | string = 1) => ({
	jsonrpc: "2.0",
	id,
	method: "hello",
	params: { role, protocolVersion: PROTOCOL_VERSION, ...extra },
});
const req = (id: number, method: string, params: unknown = {}) => ({ jsonrpc: "2.0", id, method, params });
const codeOf = (r: Record<string, unknown>) => (r.error as { code: number } | undefined)?.code;

describe("review: socket skeleton", () => {
	let home: string;
	let cleanup: () => void;
	let daemon: RunningDaemon | undefined;
	const killMe: number[] = [];
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-rvs-"));
	});
	afterEach(async () => {
		await daemon?.shutdown("test end");
		daemon = undefined;
		// Only pids this test spawned itself.
		for (const pid of killMe.splice(0)) {
			try {
				process.kill(pid, "SIGKILL");
			} catch {
				// already gone
			}
		}
		cleanup();
	});

	const start = () =>
		startDaemon({ home, env: testEnv(home), logger: createMemoryLogger(), piChildFactory: new FakePiWorld().factory });

	// FIXED (review finding #1, medium): a stale pid file whose pid now belongs to an unrelated live
	// process (pid reuse after a crash, kill -9, or reboot: run/helmd.pid survives) blocked helmd
	// forever, because any live pid (and EPERM) counted as a running helmd. Now the holder must
	// look like a helmd (its command line names daemon/main.*).
	it("FIXED: starts when run/helmd.pid names a live process that is not helmd (same user)", async () => {
		const paths = helmPaths(home, testEnv(home));
		ensureDir(paths.runDir, 0o700);
		const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
		assert.ok(other.pid);
		killMe.push(other.pid);
		writeFileSync(paths.pid, `${other.pid}\n`);
		daemon = await start();
		assert.equal(readFileSync(paths.pid, "utf8").trim(), String(process.pid));
	});

	it("FIXED: starts when run/helmd.pid names a live process of another user (EPERM, e.g. pid 1)", async () => {
		const paths = helmPaths(home, testEnv(home));
		ensureDir(paths.runDir, 0o700);
		writeFileSync(paths.pid, "1\n");
		daemon = await start();
	});

	it("FIXED: still refuses when the live pid holder looks like a helmd (it may be starting)", async () => {
		const paths = helmPaths(home, testEnv(home));
		ensureDir(paths.runDir, 0o700);
		// a process whose command line names helmd's entry point
		const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)", "/x/src/daemon/main.ts"], {
			stdio: "ignore",
		});
		assert.ok(other.pid);
		killMe.push(other.pid);
		writeFileSync(paths.pid, `${other.pid}\n`);
		await assert.rejects(start(), DaemonAlreadyRunningError);
		assert.equal(readFileSync(paths.pid, "utf8").trim(), String(other.pid), "the holder's pid file is left alone");
	});

	// SOUND: after kill -9 (dead pid + stale socket file) a new helmd starts.
	it("SOUND: starts over a dead pid and a stale socket file", async () => {
		const paths = helmPaths(home, testEnv(home));
		ensureDir(paths.runDir, 0o700);
		// a stale socket file: a listener in a child process killed with SIGKILL
		const child = spawn(
			process.execPath,
			["-e", `require("net").createServer().listen(${JSON.stringify(paths.socket)}, () => console.log("up"))`],
			{ stdio: ["ignore", "pipe", "ignore"] },
		);
		assert.ok(child.pid);
		killMe.push(child.pid);
		await new Promise<void>((resolve) => child.stdout?.once("data", () => resolve()));
		const exited = new Promise((resolve) => child.once("exit", resolve));
		process.kill(child.pid, "SIGKILL");
		await exited;
		writeFileSync(paths.pid, `${child.pid}\n`);
		assert.ok(statSync(paths.socket).isSocket());
		daemon = await start();
		const [r] = await raw(paths.socket, [hello("cli")], 1);
		assert.ok(r?.result);
	});

	// SOUND: a second helmd on the same home refuses while the first runs.
	it("SOUND: a second helmd on the same home is refused", async () => {
		daemon = await start();
		await assert.rejects(start(), /already running/);
		// still serving
		const [r] = await raw(daemon.paths.socket, [hello("cli")], 1);
		assert.ok(r?.result);
	});

	// FIXED (review finding #2, medium): a HELM_HOME created before helmd with the umask (as
	// `helm` did with ensureDir(paths.dispatchDir)) stayed 0755, so events, transcripts, reports and
	// digests were readable by every local user. helmd now chmods the home to 0700 at start (and
	// openDispatch creates it 0700).
	it("FIXED: HELM_HOME ends up private even when it was created 0755 before helmd", async () => {
		const sub = `${home}/h`;
		const paths = helmPaths(sub, testEnv(sub));
		ensureDir(paths.dispatchDir); // what openDispatch used to do first: home created with the umask
		daemon = await startDaemon({
			home: sub,
			env: testEnv(sub),
			logger: createMemoryLogger(),
			piChildFactory: new FakePiWorld().factory,
		});
		assert.equal(statSync(paths.runDir).mode & 0o777, 0o700);
		assert.equal(statSync(paths.socket).mode & 0o777, 0o600);
		assert.equal(statSync(sub).mode & 0o077, 0, `HELM_HOME mode is ${(statSync(sub).mode & 0o777).toString(8)}`);
	});

	// SOUND: protocol-level gatekeeping.
	it("SOUND: no method before hello, hello once, bad JSON answered, unknown/proto methods refused", async () => {
		daemon = await start();
		const s = daemon.paths.socket;
		const before = await raw(s, [req(1, "status"), req(2, "shutdown")], 2);
		assert.deepEqual(
			before.map(codeOf),
			[ErrorCode.Unauthorized, ErrorCode.Unauthorized],
			"methods before hello are refused",
		);
		const twice = await raw(s, [hello("crew", {}, 1), hello("cli", {}, 2), req(3, "status")], 3);
		assert.equal(codeOf(twice[0] as never), ErrorCode.Unauthorized);
		assert.ok(twice[1]?.result, "a failed hello can be followed by a good one");
		const again = await raw(s, [hello("cli", {}, 1), hello("dispatch", {}, 2)], 2);
		assert.equal(codeOf(again[1] as never), ErrorCode.InvalidRequest);
		const junk = await raw(
			s,
			["{not json", "[1,2]", hello("cli", {}, 9), req(10, "__proto__"), req(11, "toString"), req(12, "constructor")],
			6,
		);
		assert.equal(codeOf(junk[0] as never), ErrorCode.ParseError);
		assert.equal(codeOf(junk[1] as never), ErrorCode.InvalidRequest);
		for (const r of junk.slice(3)) assert.equal(codeOf(r), ErrorCode.MethodNotFound);
		// a JSON-RPC notification (no id) is ignored, even for shutdown
		await raw(s, [hello("cli", {}, 1), { jsonrpc: "2.0", method: "shutdown" }, req(2, "status")], 2);
	});

	it("SOUND: captain/crew roles need a valid token for that thread", async () => {
		daemon = await start();
		const s = daemon.paths.socket;
		const rs = await raw(
			s,
			[
				hello("captain", {}, 1),
				hello("captain", { threadId: "x-captain" }, 2),
				hello("captain", { threadId: "x-captain", token: "" }, 3),
				hello("crew", { threadId: "x-1", token: "A".repeat(32) }, 4),
				hello("crew", { threadId: { length: 1 }, token: ["a"] }, 5),
			],
			5,
		);
		// Ill-typed params fail the schema check (InvalidParams) before the token check.
		const want = (r: unknown) =>
			JSON.stringify(r).includes('"id":5') ? ErrorCode.InvalidParams : ErrorCode.Unauthorized;
		for (const r of rs) assert.equal(codeOf(r), want(r), JSON.stringify(r));
	});

	it("SOUND: METHOD_ROLES has an entry for every method; crew may not call user-only methods", () => {
		for (const m of HELM_METHODS) assert.ok(Array.isArray(METHOD_ROLES[m]) && METHOD_ROLES[m].length > 0, m);
		for (const m of ["shutdown", "captain.create", "captain.delete", "captain.send", "thread.release", "routing.log"])
			assert.ok(!METHOD_ROLES[m as keyof typeof METHOD_ROLES].includes("crew"), m);
	});
});

describe("review: scoping of captain and crew connections", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness | undefined;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-rvc-"));
	});
	afterEach(async () => {
		await h?.close();
		h = undefined;
		cleanup();
	});

	async function twoCaptains(harness: Harness) {
		await harness.client.request("captain.create", { name: "Board", purpose: "p" });
		await harness.client.request("captain.create", { name: "Warp", purpose: "secret plans of warp" });
		const a = (await harness.client.request("thread.start", { captainId: "board", name: "Fix", task: "t" })).thread;
		const b = (await harness.client.request("thread.start", { captainId: "warp", name: "Other", task: "t" })).thread;
		await waitFor(
			() => harness.supervisor.thread(a.id).state === "idle" && harness.supervisor.thread(b.id).state === "idle",
		);
		return { a, b };
	}

	const forbidden = (p: Promise<unknown>) =>
		assert.rejects(p, (e: HelmError) => e.code === ErrorCode.Forbidden || e.code === ErrorCode.NotFound);

	it("SOUND: a crew connection cannot act on other threads or captains", async () => {
		h = await boot(home);
		const { a, b } = await twoCaptains(h);
		const crew = await h.child("crew", a.id);
		await forbidden(crew.request("thread.get", { threadId: b.id }));
		await forbidden(crew.request("thread.get", { threadId: "board-captain" }));
		await forbidden(crew.request("thread.send", { threadId: b.id, text: "x" }));
		await forbidden(crew.request("thread.read", { threadId: a.id, transcript: true }));
		await forbidden(crew.request("crew.report", { threadId: b.id, title: "x", body: "y" }));
		await forbidden(crew.request("crew.ask", { threadId: b.id, question: "x" }));
		await forbidden(crew.request("digest.set", { digest: { headline: "x" } } as never));
		await forbidden(crew.request("schedule.list", {}));
		await forbidden(crew.request("digest.get", { captainId: "warp" }));
		await forbidden(crew.request("captain.get", { captainId: "warp" }));
		// report titles cannot escape the reports dir
		const { path } = await crew.request("crew.report", { title: "../../../../etc/evil", body: "b" });
		assert.ok(path.startsWith(`${h.ctx.store.captainPaths("board").reports}/`), path);
		// events are scoped to the crew's captain
		const seen: string[] = [];
		await crew.subscribe({ sinceSeq: 0 }, (e) => {
			if (e.captainId) seen.push(e.captainId);
		});
		await waitFor(() => seen.length > 0);
		assert.ok(!seen.includes("warp"));
	});

	it("SOUND: a captain connection cannot act on another captain's threads", async () => {
		h = await boot(home);
		const { b } = await twoCaptains(h);
		const cap = await h.child("captain", "board-captain");
		for (const m of ["thread.send", "thread.stop", "thread.archive"] as const)
			await forbidden(cap.request(m, { threadId: b.id, text: "x" } as never));
		await forbidden(cap.request("thread.read", { threadId: b.id, transcript: true }));
		await forbidden(cap.request("thread.list", { captainId: "warp" }));
		await forbidden(cap.request("thread.start", { captainId: "warp", name: "n", task: "t" }));
		await forbidden(cap.request("digest.set", { captainId: "warp", digest: { headline: "x" } } as never));
		await forbidden(cap.request("digest.needsYou", { captainId: "warp", drop: true } as never));
		await forbidden(
			cap.request("schedule.set", {
				captainId: "warp",
				task: "x",
				spec: { kind: "interval", everyMinutes: 60 },
			} as never),
		);
		await forbidden(cap.request("captain.update", { captainId: "warp", patch: { purpose: "x" } }));
		await forbidden(cap.request("shutdown", {}));
		await forbidden(cap.request("routing.recent", {}));
		await forbidden(cap.request("thread.release", { threadId: b.id, heldBy: "x", withToken: true }));
		// someone else's schedule cannot be cancelled by id
		const { schedule } = await h.client.request("schedule.set", {
			captainId: "warp",
			task: "x",
			spec: { kind: "interval", everyMinutes: 60 },
		} as never);
		await forbidden(cap.request("schedule.cancel", { scheduleId: schedule.id }));
	});

	// FIXED (review finding #4, low): `status` returned every captain's digest entry (name,
	// headline, needs-you items) to crew connections, which may only read their own captain.
	// Captains still see all (their captain_list/captain_digest tools read other captains).
	it("FIXED: status from a crew connection does not reveal other captains; a captain's does", async () => {
		h = await boot(home);
		const { a } = await twoCaptains(h);
		await h.client.request("digest.set", { captainId: "warp", digest: { headline: "warp secret headline" } } as never);
		const crew = await h.child("crew", a.id);
		const status = await crew.request("status", {});
		assert.ok(
			!JSON.stringify(status).includes("warp"),
			`crew sees: ${status.captains.map((c) => c.captainId).join(", ")}`,
		);
		assert.deepEqual(
			status.captains.map((c) => c.captainId),
			["board"],
		);
		const cap = await h.child("captain", "board-captain");
		assert.deepEqual((await cap.request("status", {})).captains.map((c) => c.captainId).sort(), ["board", "warp"]);
	});

	// FIXED (review finding #3, low): revoking a thread's token (archive / captain.delete ->
	// Supervisor.forget) did not drop connections already authenticated with it. A `helm open`
	// session of a deleted captain stayed connected as captainId "board"; a new captain with the
	// same name gets the same id, and the old session then acted as the new captain.
	it("FIXED: a captain connection does not survive the deletion of its captain", async () => {
		h = await boot(home);
		await h.client.request("captain.create", { name: "Board", purpose: "old" });
		await waitFor(() => h?.supervisor.thread("board-captain").state === "idle");
		const old = await h.child("captain", "board-captain");
		await h.client.request("captain.delete", { captainId: "board" });
		await h.client.request("captain.create", { id: "board", name: "Board", purpose: "a different captain" });
		// the connection itself is gone, whatever it asks
		await assert.rejects(old.request("status", {}));
		await assert.rejects(
			old.request("digest.set", { digest: { headline: "written by the deleted captain's session" } } as never),
			"the deleted captain's connection must not act on the new captain",
		);
		assert.equal(h.ctx.store.getDigest("board").headline === "written by the deleted captain's session", false);
	});

	it("FIXED: archiving a crew thread closes its connection; other connections stay", async () => {
		h = await boot(home);
		const { a } = await twoCaptains(h);
		const crew = await h.child("crew", a.id);
		const cap = await h.child("captain", "board-captain");
		await h.client.request("thread.archive", { threadId: a.id });
		await assert.rejects(crew.request("crew.report", { title: "late", body: "b" }));
		assert.equal((await cap.request("thread.get", { threadId: a.id })).thread.state, "archived");
	});

	// SOUND: tokens do not leak into events.jsonl or the log; Dispatch cannot get one.
	it("SOUND: thread.release withToken only for cli; token not in events or log", async () => {
		h = await boot(home);
		const { a } = await twoCaptains(h);
		const viaDispatch = await h.client.request("thread.release", { threadId: a.id, heldBy: "t", withToken: true });
		assert.equal(viaDispatch.token, undefined);
		const token = h.ctx.tokens.issue(a.id);
		assert.ok(!readFileSync(h.daemon.paths.events, "utf8").includes(token));
		assert.ok(!h.logs.join("\n").includes(token));
	});
});

describe("review: hello token edge cases", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness | undefined;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-rvt-"));
	});
	afterEach(async () => {
		await h?.close();
		h = undefined;
		cleanup();
	});

	// FIXED (review finding #5, low): a non-ASCII token of the right string length made
	// timingSafeEqual throw (buffers of different byte lengths): InternalError instead of
	// Unauthorized, and an error with a stack in the log.
	it("FIXED: a non-ASCII token of the right length is Unauthorized, not InternalError", async () => {
		h = await boot(home);
		await h.client.request("captain.create", { name: "Board", purpose: "p" });
		const real = h.ctx.tokens.issue("board-captain");
		const bad = `é${real.slice(1)}`;
		assert.equal(bad.length, real.length);
		const [r] = await raw(h.daemon.paths.socket, [hello("captain", { threadId: "board-captain", token: bad })], 1);
		assert.equal(codeOf(r as never), ErrorCode.Unauthorized, JSON.stringify(r));
	});
});

// FIXED (review finding #6, low): LineReader appended every chunk to one string and searched it all
// again, so a 40 MB line without LF cost helmd ~12 s of CPU (quadratic). It now searches only the
// new text; helmd also caps request lines at 8 MB (the client keeps the 64 MB default for
// responses such as thread.read transcripts).
describe("review: long lines", () => {
	it("FIXED: a 32 MB line in 4 KB chunks is read in linear time (the old reader took ~16 s)", () => {
		const lines: string[] = [];
		const reader = new LineReader((line) => lines.push(line));
		const chunk = Buffer.alloc(4 * 1024, "a");
		const started = Date.now();
		for (let i = 0; i < 8192; i++) reader.push(chunk);
		reader.push("b\nc");
		reader.end();
		const ms = Date.now() - started;
		assert.equal(lines.length, 2);
		assert.equal(lines[0]?.length, 32 * 1024 * 1024 + 1);
		assert.equal(lines[1], "c");
		assert.ok(ms < 3000, `took ${ms} ms`);
	});

	it("FIXED: the limit still applies across chunks", () => {
		const reader = new LineReader(() => undefined, { maxLineBytes: 10 });
		reader.push("12345");
		assert.throws(() => reader.push("678901"), /longer than 10/);
	});

	it("FIXED: helmd drops a connection whose request line exceeds MAX_REQUEST_LINE_BYTES, and serves the next", async () => {
		const { home, cleanup } = tempHome("helm-rvl-");
		const daemon = await startDaemon({
			home,
			env: testEnv(home),
			logger: createMemoryLogger(),
			piChildFactory: new FakePiWorld().factory,
		});
		try {
			const socket = createConnection(daemon.paths.socket);
			const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
			socket.on("error", () => undefined);
			await new Promise<void>((resolve) => socket.once("connect", () => resolve()));
			const chunk = "a".repeat(1024 * 1024);
			const chunks = Math.ceil(MAX_REQUEST_LINE_BYTES / chunk.length) + 1;
			for (let i = 0; i < chunks && !socket.destroyed; i++) {
				if (!socket.write(chunk)) await Promise.race([new Promise((r) => socket.once("drain", r)), closed]);
			}
			await closed;
			// a 1 MB request is fine
			const big = { jsonrpc: "2.0", id: 2, method: "status", params: { pad: "x".repeat(1024 * 1024) } };
			const rs = await raw(daemon.paths.socket, [hello("cli"), big], 2);
			assert.ok(rs[1]?.result);
		} finally {
			await daemon.shutdown("test end");
			cleanup();
		}
	});
});
