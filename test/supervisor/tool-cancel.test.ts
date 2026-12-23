import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ShellReaper } from "../../src/daemon/supervisor/shells.ts";
import { pickCall } from "../../src/daemon/supervisor/tool-cancel.ts";
import type { OpenCall } from "../../src/daemon/supervisor/tool-watchdog.ts";
import { registerToolCancel } from "../../src/extension/tool-cancel/index.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import type { PiChildEvent } from "../../src/pi-child/types.ts";
import { cancelledToolFile } from "../../src/protocol/cancelled-tool.ts";
import { tempHome, waitFor } from "../helpers.ts";
import { boot, roleOf } from "./harness.ts";

function pi(event: Record<string, unknown>): PiChildEvent {
	// SAFETY: helmd reads only these fields of Pi events.
	return { type: "pi_event", event } as unknown as PiChildEvent;
}

/** A shell as Pi's bash tool starts one. */
function shell(command: string, env: Record<string, string>): ChildProcess {
	return spawn("/bin/bash", ["-c", command], { detached: true, env: { ...process.env, ...env }, stdio: "ignore" });
}

const running = (c: ChildProcess) => c.exitCode === null && c.signalCode === null;

function kill(c: ChildProcess): void {
	try {
		if (c.pid) process.kill(-c.pid, "SIGKILL");
	} catch {
		// gone
	}
}

const call = (toolCallId: string, toolName: string, args: unknown = {}): OpenCall => ({
	threadId: "t",
	toolCallId,
	toolName,
	args,
	startedMs: 0,
	alerted: false,
});

test("pickCall: the named call, else the only command; never a guess", () => {
	const a = call("a", "bash", { command: "npm test" });
	const b = call("b", "bash", { command: "npm run lint" });
	const r = call("r", "read");
	assert.equal(pickCall([a, r], undefined), a);
	assert.equal(pickCall([a, b], "b"), b);
	assert.throws(() => pickCall([a, b], undefined), /a \(npm test\); b \(npm run lint\)/);
	assert.throws(() => pickCall([r], undefined), /no shell command/);
	assert.throws(() => pickCall([r], "r"), /only shell commands/);
	assert.throws(() => pickCall([a], "gone"), /not running any more/);
});

test("the tool result says who cancelled it, only for the cancelled call", (t) => {
	const { home, cleanup } = tempHome();
	t.after(cleanup);
	const dir = mkdtempSync(join(home, "s-"));
	writeFileSync(join(dir, cancelledToolFile("a|b/c")), "The user");
	type Handler = (e: unknown) => { content: Array<{ text: string }>; isError: boolean } | undefined;
	let handler: Handler | undefined;
	// SAFETY: registerToolCancel only calls `on`.
	registerToolCancel({ on: (_: string, h: Handler) => (handler = h) } as unknown as ExtensionAPI, dir);
	const event = { toolName: "bash", toolCallId: "a|b/c", content: [{ type: "text", text: "partial" }] };
	const out = handler?.(event);
	assert.equal(out?.content[0]?.text, "partial", "the output so far is kept");
	assert.match(out?.content[1]?.text ?? "", /^The user cancelled this command/);
	assert.equal(out?.isError, true);
	assert.equal(handler?.({ ...event, toolCallId: "other" }), undefined);
});

test("cancelling one command leaves the run, parallel commands and other threads alive", async (t) => {
	const { home, cleanup } = tempHome("helm-cancel-");
	const world = new FakePiWorld({
		respond: ({ text, child }) =>
			roleOf(child) === "thread" && text.includes("work") ? { text: "done", delayMs: 60_000 } : "ok",
	});
	const shells = new ShellReaper({ dir: join(home, "run", "shells"), graceMs: 200 });
	const h = await boot(home, { world, plugin: { shells } });
	const started: ChildProcess[] = [];
	t.after(async () => {
		for (const c of started) kill(c);
		await h.close();
		cleanup();
	});
	await h.client.request("agent.create", { name: "Board", purpose: "p" });
	await waitFor(() => h.supervisor.thread("board-agent").state === "idle");
	const { thread } = await h.client.request("thread.start", { agentId: "board", name: "Fix", task: "plan" });
	await waitFor(() => h.supervisor.thread(thread.id).state === "idle");
	await h.client.request("thread.send", { threadId: thread.id, text: "work" });
	await waitFor(() => h.supervisor.thread(thread.id).state === "running");
	const child = world.children.find((c) => c.options.sessionFile === thread.sessionFile && c.status === "ready");
	assert.ok(child);

	const env = shells.childEnv(thread.id);
	const hung = "echo start\nsleep 61 & sleep 62; echo end";
	const sibling = "sleep 63; echo end";
	const start = (toolCallId: string, command: string, childEnv = env) => {
		if (childEnv === env)
			child.inject(pi({ type: "tool_execution_start", toolCallId, toolName: "bash", args: { command } }));
		const c = shell(command, childEnv);
		started.push(c);
		return c;
	};
	const a = start("a", hung);
	const b = start("b", sibling);
	const elsewhere = start("x", hung, shells.childEnv("other-1"));
	child.inject(pi({ type: "tool_execution_start", toolCallId: "r", toolName: "read", args: {} }));
	await waitFor(async () => (await shells.processesSince(thread.id, 0)).length >= 5, 8000, { stepMs: 50 });
	await waitFor(() => existsSync(join(env.HELM_SHELLS_DIR!, String(b.pid))));

	const request = (toolCallId?: string) =>
		h.client.request("thread.cancelTool", { threadId: thread.id, ...(toolCallId ? { toolCallId } : {}) });
	await assert.rejects(request(), /several commands/);
	await assert.rejects(request("r"), /only shell commands/);

	const outsider = await h.child("thread", thread.id);
	await assert.rejects(outsider.request("thread.cancelTool", { threadId: thread.id }), "a thread may not");

	const result = await request("a");
	assert.equal(result.toolCallId, "a");
	await waitFor(() => !running(a));
	const pids = (await shells.processesSince(thread.id, 0)).map((p) => p.pgid);
	assert.ok(!pids.includes(a.pid!), "the whole process tree of the command is gone");
	assert.ok(running(b), "the parallel command runs on");
	assert.ok(running(elsewhere), "the same command in another thread runs on");
	assert.equal(h.supervisor.thread(thread.id).state, "running", "the run goes on");
	const notes = () => readdirSync(env.HELM_SHELLS_DIR!).filter((n) => n.startsWith("cancelled-"));
	assert.deepEqual(notes(), [cancelledToolFile("a")]);
	child.inject(pi({ type: "tool_execution_end", toolCallId: "a" }));
	assert.deepEqual(notes(), [], "the note goes with the call");
	await assert.rejects(request("a"), /not running any more/);

	// The thread's agent may too, without an id when one command runs.
	const agent = await h.child("agent", "board-agent");
	assert.equal((await agent.request("thread.cancelTool", { threadId: thread.id })).toolCallId, "b");
	await waitFor(() => !running(b));
	await h.client.request("thread.stop", { threadId: thread.id });
});

test("the same command twice in one thread is refused, and nothing is killed", async (t) => {
	const { home, cleanup } = tempHome("helm-cancel-");
	const shells = new ShellReaper({ dir: join(home, "run", "shells"), graceMs: 200 });
	const env = shells.childEnv("t-1");
	const startedMs = Date.now();
	const both = [shell("sleep 64; :", env), shell("sleep 64; :", env)];
	t.after(() => {
		for (const c of both) kill(c);
		cleanup();
	});
	const cancel = (command: string, open = true) =>
		shells.cancel("t-1", { toolCallId: "a", command, startedMs, by: "The user" }, () => open);
	await waitFor(async () => (await shells.processesSince("t-1", 0)).length >= 4, 8000, { stepMs: 50 });
	assert.deepEqual(await cancel("sleep 64; :"), { refused: "ambiguous" });
	assert.deepEqual(await cancel("sleep 64"), { refused: "not_found" });
	assert.deepEqual(await cancel("sleep 64; :", false), { refused: "ended" });
	assert.ok(both.every(running));
});
