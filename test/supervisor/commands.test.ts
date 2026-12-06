/**
 * Proposed commands (DESIGN.md "Proposed commands"): `command.propose` from captains and crew,
 * `command.run` / `command.cancel` / `command.decline` from the user's app, the result directory
 * helmd watches, and the `[helm]` notes back to the proposer.
 */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { HelmClient } from "../../src/client/index.ts";
import {
	commandCwd,
	commandTitle,
	declinedMessage,
	outputTail,
	plainOutput,
	ranMessage,
} from "../../src/daemon/supervisor/commands.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import { COMMAND_TAIL_CHARS, COMMAND_TAIL_LINES, ErrorCode, type HelmError } from "../../src/protocol/index.ts";
import { tempHome, waitFor } from "../helpers.ts";
import { boot, type Harness } from "./harness.ts";

const isCode = (code: number) => (e: HelmError) => e.code === code;

describe("proposed commands: pure parts", () => {
	it("titles a command by its first line unless given one", () => {
		assert.equal(commandTitle("mise run cloudflare:profile", undefined), "Run `mise run cloudflare:profile`");
		assert.equal(commandTitle("cd app\nnpm ci", " "), "Run `cd app` …");
		assert.equal(commandTitle("x", "  Rotate the   tokens "), "Rotate the tokens");
		assert.ok(commandTitle("y".repeat(500), undefined).length <= 120);
	});

	it("runs in the given directory, the thread's, or home with a note when it is missing", () => {
		const { home, cleanup } = tempHome("helm-cwd-");
		try {
			assert.deepEqual(commandCwd(undefined, home), { cwd: home });
			mkdirSync(join(home, "sub"));
			assert.deepEqual(commandCwd("sub", home), { cwd: join(home, "sub") });
			assert.deepEqual(commandCwd("~", home), { cwd: homedir() });
			const gone = commandCwd("/definitely/not/here", home);
			assert.equal(gone.cwd, homedir());
			assert.match(gone.note ?? "", /\/definitely\/not\/here does not exist; it runs in ~ instead/);
		} finally {
			cleanup();
		}
	});

	it("turns a terminal transcript into plain text and keeps a bounded tail", () => {
		const raw =
			"\u001b]0;title\u0007\u001b[1mbold\u001b[0m line\r\n" +
			"progress 10%\rprogress 100%\r\n" +
			"typo\b\b\bpo!\r\n\r\n\r\n\r\n" +
			"\u001b[?25hdone\r\n^D\b\b";
		assert.equal(plainOutput(raw), "bold line\nprogress 100%\ntpo!\n\ndone");
		const many = Array.from({ length: 100 }, (_, i) => `line ${i}`).join("\n");
		const tail = outputTail(many);
		assert.equal(tail.split("\n").length, COMMAND_TAIL_LINES);
		assert.ok(tail.endsWith("line 99"));
		const long = outputTail("x".repeat(COMMAND_TAIL_CHARS * 2));
		assert.equal(long.length, COMMAND_TAIL_CHARS);
		assert.ok(long.startsWith("…"));
	});

	it("writes the [helm] notes: exit status with the tail, unshared output, lost runs, declines", () => {
		const base = {
			command: "npm test\nnpm run lint",
			why: "w",
			shell: "zsh" as const,
			cwd: homedir(),
			shareOutput: true,
			proposedBy: "t",
			proposedAt: "2026-01-01T00:00:00Z",
		};
		const run = { startedAt: "s", cwd: homedir(), resultDir: "/r" };
		const ran = ranMessage({ id: "c1" }, { ...base, run: { ...run, exitCode: 0, outputTail: "ok ```x```" } });
		assert.match(
			ran,
			/^\[helm\] The user ran your proposed command `npm test` \(and more lines\) \(item `c1`\) in ~: exit 0\./,
		);
		assert.match(ran, /```\nok '''x'''\n```/, "a fence in the output cannot end the block");
		assert.match(ran, /you do not need to resolve it/);
		assert.match(ranMessage({ id: "c1" }, { ...base, run: { ...run, exitCode: 130 } }), /exit 130 \(interrupted/);
		assert.match(
			ranMessage({ id: "c1" }, { ...base, shareOutput: false, run: { ...run, exitCode: 1, outputTail: "secret" } }),
			/not shared/,
		);
		assert.doesNotMatch(
			ranMessage({ id: "c1" }, { ...base, shareOutput: false, run: { ...run, exitCode: 1, outputTail: "secret" } }),
			/secret/,
		);
		assert.match(ranMessage({ id: "c1" }, { ...base, run: { ...run, lost: true } }), /lost track of the run/);
		// Run inline in the app: the note says where, and 129 means the app quit.
		const inline = ranMessage({ id: "c1" }, { ...base, run: { ...run, inline: true, exitCode: 129 } });
		assert.match(inline, /\(item `c1`\) in the Helm app, in ~: exit 129 \(the Helm app quit while it ran\)\./);
		assert.match(ranMessage({ id: "c1" }, { ...base, run: { ...run, exitCode: 129 } }), /terminal window was closed/);
		const declined = declinedMessage({ id: "c1" }, base, "not now");
		assert.match(declined, /^\[helm\] The user declined your proposed command `npm test`/);
		assert.match(declined, /> not now/);
	});
});

describe("proposed commands: helmd", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness | undefined;
	let app: HelmClient | undefined;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-cmd-"));
	});
	afterEach(async () => {
		await app?.close();
		app = undefined;
		await h?.close();
		h = undefined;
		cleanup();
	});

	async function setup() {
		const world = new FakePiWorld();
		h = await boot(home, { world, plugin: { commandPollMs: 20, commandPidGoneMs: 100 } });
		await h.client.request("captain.create", { name: "Board", purpose: "p", firstMessage: "hi" });
		await waitFor(() => h?.supervisor.thread("board-captain").state === "idle");
		const captain = await h.child("captain", "board-captain");
		app = await HelmClient.connect({
			socketPath: h.daemon.paths.socket,
			hello: { role: "cli", client: { name: "helm-app" } },
			reconnect: false,
		});
		return { h, world, captain, app };
	}

	const receivedBy = (world: FakePiWorld, pattern: RegExp) =>
		world
			.live()
			.flatMap((c) => c.received.map((r) => r.text))
			.find((t) => pattern.test(t));

	it("proposes, runs, reads the result directory, tells the captain and resolves the item", async () => {
		const { h, world, captain, app } = await setup();
		const project = join(home, "project");
		mkdirSync(project);
		const proposed = await captain.request("command.propose", {
			command: "mise run cloudflare:profile\n",
			why: "Rotate the leaked tokens",
			cwd: project,
		});
		const item = proposed.item;
		assert.equal(item.text, "Run `mise run cloudflare:profile`");
		assert.equal(item.command?.command, "mise run cloudflare:profile", "kept verbatim, minus the trailing newline");
		assert.equal(item.command?.cwd, project);
		assert.equal(item.command?.shell, "zsh");
		assert.equal(item.command?.shareOutput, true);
		assert.equal(item.command?.proposedBy, "board-captain");
		assert.equal(item.command?.run, undefined, "nothing runs on its own");
		assert.equal((await h.event("command.changed", (e) => e.phase === "proposed")).itemId, item.id);

		// A needs-you answer is not how a command item is handled; Dispatch cannot run it.
		await assert.rejects(
			h.client.request("needsYou.answer", { itemId: item.id, text: "ok" }),
			isCode(ErrorCode.InvalidParams),
		);
		await assert.rejects(
			h.client.request("command.run", { itemId: item.id, command: item.command!.command }),
			isCode(ErrorCode.Forbidden),
		);
		await assert.rejects(
			captain.request("command.run", { itemId: item.id, command: item.command!.command }),
			isCode(ErrorCode.Forbidden),
		);
		// Only the text that was shown runs.
		await assert.rejects(
			app.request("command.run", { itemId: item.id, command: "rm -rf ~" }),
			isCode(ErrorCode.InvalidParams),
		);

		const started = await app.request("command.run", { itemId: item.id, command: "mise run cloudflare:profile" });
		const run = started.command.run!;
		assert.equal(run.cwd, project);
		assert.equal(run.by, "helm-app");
		assert.ok(existsSync(run.resultDir), "helmd made the result directory");
		await assert.rejects(
			app.request("command.run", { itemId: item.id, command: "mise run cloudflare:profile" }),
			isCode(ErrorCode.InvalidState),
			"a second click does not run it twice",
		);
		await h.event("command.changed", (e) => e.phase === "started");

		// The terminal's wrapper writes the transcript, then the status.
		writeFileSync(join(run.resultDir, "output.log"), "\u001b[32mProfile saved\u001b[0m\r\n");
		writeFileSync(join(run.resultDir, "exit"), "0\n");
		const ended = await h.event("command.changed", (e) => e.phase === "ended");
		assert.equal(ended.command.run?.exitCode, 0);
		assert.equal(ended.command.run?.outputTail, "Profile saved");
		assert.ok(ended.command.run?.endedAt);
		await waitFor(() => !existsSync(run.resultDir), 2000);

		const note = await waitFor(() => receivedBy(world, /proposed command `mise run/), 3000);
		assert.match(
			note,
			/^\[helm\] The user ran your proposed command `mise run cloudflare:profile` \(item `\w+`\) in .*: exit 0\./,
		);
		assert.match(note, /Profile saved/);

		const digest = h.ctx.store.getDigest("board");
		assert.equal(digest.needsYou.length, 0, "resolved by itself");
		assert.ok(!digest.done.some((i) => i.id === item.id), "a finished command card does not go to done");
		const history = await h.client.request("needsYou.history", { captainId: "board" });
		const record = history.records.find((r) => r.itemId === item.id);
		assert.equal(record?.outcome, "resolved");
		assert.equal(record?.command?.run?.exitCode, 0);
	});

	it("keeps the output to itself when shareOutput is false, and falls back to home for a missing cwd", async () => {
		const { h, world, captain, app } = await setup();
		const { item } = await captain.request("command.propose", {
			command: "print-a-token",
			why: "w",
			cwd: join(home, "gone"),
			shareOutput: false,
			shell: "bash",
		});
		assert.equal(item.command?.cwd, homedir());
		assert.match(item.command?.cwdNote ?? "", /does not exist/);
		const { command } = await app.request("command.run", { itemId: item.id, command: "print-a-token" });
		writeFileSync(join(command.run!.resultDir, "output.log"), "sk-secret\n");
		writeFileSync(join(command.run!.resultDir, "exit"), "2");
		const ended = await h.event("command.changed", (e) => e.phase === "ended");
		assert.equal(ended.command.run?.exitCode, 2);
		assert.equal(ended.command.run?.outputTail, undefined);
		const note = await waitFor(() => receivedBy(world, /print-a-token/), 3000);
		assert.match(note, /exit 2/);
		assert.doesNotMatch(note, /sk-secret/);
	});

	it("lets the user keep the output of a run to themselves (never turn sharing on)", async () => {
		const { h, world, captain, app } = await setup();
		const { item } = await captain.request("command.propose", { command: "show-keys", why: "w" });
		assert.equal(item.command?.shareOutput, true);
		const { command } = await app.request("command.run", { itemId: item.id, command: "show-keys", shareOutput: false });
		assert.equal(command.shareOutput, false, "the run records the user's choice");
		writeFileSync(join(command.run!.resultDir, "output.log"), "token=abc123\n");
		writeFileSync(join(command.run!.resultDir, "exit"), "0");
		const ended = await h.event("command.changed", (e) => e.phase === "ended");
		assert.equal(ended.command.run?.outputTail, undefined);
		const note = await waitFor(() => receivedBy(world, /show-keys/), 3000);
		assert.match(note, /not shared/);
		assert.doesNotMatch(note, /abc123/);

		const { item: quiet } = await captain.request("command.propose", { command: "q", why: "w", shareOutput: false });
		const { command: run } = await app.request("command.run", { itemId: quiet.id, command: "q", shareOutput: true });
		assert.equal(run.shareOutput, false, "the user's click cannot widen what the proposer asked for");
	});

	it("declines (the proposer is told, the item dropped) and cancels a run that could not start", async () => {
		const { h, world, captain, app } = await setup();
		const { item } = await captain.request("command.propose", { command: "make deploy", why: "ship" });
		assert.equal(item.command?.cwd, h.ctx.store.getThread("board-captain")?.cwd, "default: the thread's directory");

		const { command } = await app.request("command.run", { itemId: item.id, command: "make deploy" });
		const cancelled = await app.request("command.cancel", { itemId: item.id, error: "no Terminal" });
		assert.equal(cancelled.item.command?.run, undefined, "open again");
		assert.ok(!existsSync(command.run!.resultDir));
		assert.ok(h.logs.some((l) => l.includes("no Terminal")));

		// Dispatch may decline (it is the user's), with a reason.
		const declined = await h.client.request("command.decline", { itemId: item.id, text: "not today" });
		assert.equal(declined.command.declined?.text, "not today");
		assert.equal(declined.digest.needsYou.length, 0);
		assert.equal(
			declined.digest.done.some((d) => d.id === item.id),
			false,
			"dropped, not done",
		);
		const note = await waitFor(() => receivedBy(world, /declined your proposed command/), 3000);
		assert.match(note, /`make deploy`/);
		assert.match(note, /> not today/);
		const record = (await h.client.request("needsYou.history", { captainId: "board" })).records.find(
			(r) => r.itemId === item.id,
		);
		assert.equal(record?.outcome, "dropped");
		assert.ok(record?.command?.declined);
		assert.equal((await h.event("command.changed", (e) => e.phase === "declined")).itemId, item.id);
	});

	it("lets crew propose; the result goes to the crew thread; captains cannot propose as another thread", async () => {
		const { h, world, captain, app } = await setup();
		const { thread } = await h.client.request("thread.start", { captainId: "board", name: "Fix", task: "t" });
		await waitFor(() => h.supervisor.thread(thread.id).state === "idle");
		const crew = await h.child("crew", thread.id);
		await assert.rejects(
			captain.request("command.propose", { command: "ls", why: "w", threadId: thread.id }),
			isCode(ErrorCode.Forbidden),
		);
		const { item, captainId } = await crew.request("command.propose", { command: "gh auth login", why: "w" });
		assert.equal(captainId, "board");
		assert.equal(item.threadId, thread.id, "the card names the crew thread");
		assert.equal(item.command?.proposedBy, thread.id);
		assert.equal(item.source?.threadId, thread.id, "the card links to the proposing conversation");
		const { command } = await app.request("command.run", { itemId: item.id, command: "gh auth login" });
		writeFileSync(join(command.run!.resultDir, "exit"), "0");
		// The result note itself (the crew's echoing reply can reach the captain in a crew report).
		const note = /^\[helm\] The user ran your proposed command `gh auth login`/u;
		await waitFor(() => receivedBy(world, note), 3000);
		const crewChild = world.live().find((c) => c.received.some((r) => note.test(r.text)));
		assert.equal(crewChild?.options.env?.HELM_THREAD_ID, thread.id, "told the crew thread, not the captain");
	});

	it("reports a run whose result directory vanished as lost, and validates proposals", async () => {
		const { h, world, captain, app } = await setup();
		for (const bad of [
			{ command: " ", why: "w" },
			{ command: "ls", why: "" },
			{ command: "x".repeat(8001), why: "w" },
			{ command: "ls", why: "w", shell: "fish" },
		]) {
			await assert.rejects(
				captain.request("command.propose", bad as never),
				isCode(ErrorCode.InvalidParams),
				JSON.stringify(bad).slice(0, 60),
			);
		}
		const { item } = await captain.request("command.propose", { command: "ls", why: "w" });
		const { command } = await app.request("command.run", { itemId: item.id, command: "ls" });
		const { rmSync } = await import("node:fs");
		rmSync(command.run!.resultDir, { recursive: true });
		const ended = await h.event("command.changed", (e) => e.phase === "ended");
		assert.equal(ended.command.run?.lost, true);
		await waitFor(() => receivedBy(world, /lost track/), 3000);
	});

	it("records an inline run and says so in the note", async () => {
		const { h, world, captain, app } = await setup();
		const { item } = await captain.request("command.propose", { command: "wrangler login", why: "w" });
		const { command } = await app.request("command.run", { itemId: item.id, command: "wrangler login", inline: true });
		assert.equal(command.run?.inline, true);
		writeFileSync(join(command.run!.resultDir, "pid"), String(process.pid));
		writeFileSync(join(command.run!.resultDir, "output.log"), "\u001b[1mLogged in\u001b[0m\r\n");
		writeFileSync(join(command.run!.resultDir, "exit"), "0");
		const ended = await h.event("command.changed", (e) => e.phase === "ended");
		assert.equal(ended.command.run?.inline, true);
		assert.equal(ended.command.run?.outputTail, "Logged in");
		const note = await waitFor(() => receivedBy(world, /wrangler login/), 3000);
		assert.match(note, /in the Helm app, in .*: exit 0\./);
		const { item: plain } = await captain.request("command.propose", { command: "ls", why: "w" });
		const { command: ext } = await app.request("command.run", { itemId: plain.id, command: "ls" });
		assert.equal(ext.run?.inline, undefined, "a run in the user's terminal is not inline");
	});

	it("marks a run lost when the process in its pid file is gone without an exit; a live or missing pid waits", async () => {
		const { h, world, captain, app } = await setup();
		const { spawnSync } = await import("node:child_process");
		// A pid that existed and is gone now.
		const dead = spawnSync("sh", ["-c", "echo $$"], { encoding: "utf8" }).stdout.trim();
		const { item: alive } = await captain.request("command.propose", { command: "alive", why: "w" });
		const { command: a } = await app.request("command.run", { itemId: alive.id, command: "alive", inline: true });
		writeFileSync(join(a.run!.resultDir, "pid"), String(process.pid));
		const { item: old } = await captain.request("command.propose", { command: "old-runner", why: "w" });
		await app.request("command.run", { itemId: old.id, command: "old-runner" });
		const { item } = await captain.request("command.propose", { command: "crashed", why: "w", shareOutput: true });
		const { command } = await app.request("command.run", { itemId: item.id, command: "crashed", inline: true });
		writeFileSync(join(command.run!.resultDir, "pid"), dead);
		writeFileSync(join(command.run!.resultDir, "output.log"), "partial\n");
		const ended = await h.event("command.changed", (e) => e.phase === "ended" && e.itemId === item.id);
		assert.equal(ended.command.run?.lost, true);
		assert.equal(ended.command.run?.exitCode, undefined);
		await waitFor(() => receivedBy(world, /`crashed`.*lost track/), 3000);
		await new Promise((r) => setTimeout(r, 300));
		const open = h.ctx.store.getDigest("board").needsYou.map((i) => i.id);
		assert.ok(open.includes(alive.id), "a live pid keeps the run going");
		assert.ok(open.includes(old.id), "a run without a pid file (an older runner) keeps going");
	});
});
