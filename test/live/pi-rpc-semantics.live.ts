/**
 * Live test against the real `pi` (not part of `mise run check`). Run with `mise run test:live`.
 *
 * Documents Pi RPC-mode semantics Helm relies on, using the live model (test/live/model.ts) and a few short calls:
 * 1. `abort` during a run: order of `agent_settled` vs the abort response; fate of a queued follow-up.
 * 2. Raw `steer` / `follow_up` sent to an idle child: queued, not started; delivered with the next prompt.
 * 3. `prompt` with streamingBehavior "followUp": starts a run when idle; queued and answered in the same run when busy.
 *
 * Each step is logged with a monotonic counter so the order on stdout is visible in the output.
 */

import assert from "node:assert/strict";
import { accessSync, constants } from "node:fs";
import { delimiter, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { RpcPiChild } from "../../src/pi-child/index.ts";
import type { PiSessionInfo, SettledRun } from "../../src/pi-child/types.ts";
import { tempHome } from "../helpers.ts";
import { LIVE_MODEL_REF, LIVE_PROVIDER_ARGS } from "./model.ts";

function findPi(): string {
	if (process.env.HELM_PI_BIN) return process.env.HELM_PI_BIN;
	for (const dir of (process.env.PATH ?? "").split(delimiter)) {
		if (!dir || dir.includes("node_modules")) continue;
		const candidate = join(dir, "pi");
		try {
			accessSync(candidate, constants.X_OK);
			return candidate;
		} catch {
			// next
		}
	}
	throw new Error("pi not found on PATH; set HELM_PI_BIN");
}

const MODEL = LIVE_MODEL_REF;
const LONG = "Count from 1 to 200, one number per line. Do not use any tools.";

/** Records the child's stream and command resolutions in order. */
class Recorder {
	seq = 0;
	log: string[] = [];
	settled: SettledRun[] = [];
	private waiters: { pred: (entry: string) => boolean; resolve: () => void }[] = [];

	constructor(child: RpcPiChild) {
		child.on((e) => {
			if (e.type === "pi_event") {
				// message_update floods; record only the first per message.
				if (e.event.type === "message_update" && this.log.at(-1)?.endsWith("message_update")) return;
				this.push(`event ${e.event.type}`);
			} else if (e.type === "settled") {
				this.settled.push(e.run);
				this.push(`settled aborted=${e.run.aborted} text=${JSON.stringify(e.run.text.slice(0, 80))}`);
			} else if (e.type === "run_start") this.push("run_start");
			else if (e.type === "error") this.push(`error ${e.source}: ${e.message}`);
		});
	}

	push(entry: string): number {
		const n = ++this.seq;
		this.log.push(`${n} ${entry}`);
		for (const w of [...this.waiters]) {
			if (w.pred(entry)) {
				this.waiters.splice(this.waiters.indexOf(w), 1);
				w.resolve();
			}
		}
		return n;
	}

	/** Await a command and log when its response arrives. */
	async cmd<T>(label: string, promise: Promise<T>): Promise<T> {
		const value = await promise;
		const shown =
			value && typeof value === "object" && "pendingMessageCount" in value
				? {
						isStreaming: (value as unknown as PiSessionInfo).isStreaming,
						pending: (value as unknown as PiSessionInfo).pendingMessageCount,
					}
				: value;
		this.push(`response ${label} -> ${JSON.stringify(shown)}`);
		return value;
	}

	waitFor(pred: (entry: string) => boolean, ms = 60_000): Promise<void> {
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error(`timeout waiting; log:\n${this.log.join("\n")}`)), ms);
			this.waiters.push({
				pred,
				resolve: () => {
					clearTimeout(timer);
					resolve();
				},
			});
		});
	}

	index(pred: (entry: string) => boolean): number {
		return this.log.findIndex((l) => pred(l.slice(l.indexOf(" ") + 1)));
	}

	print(title: string): void {
		console.log(`--- ${title}\n${this.log.join("\n")}`);
	}
}

describe("Pi RPC semantics against the real pi", () => {
	let home: string;
	let cleanup: () => void;
	const pi = findPi();
	const children: RpcPiChild[] = [];
	before(() => {
		({ home, cleanup } = tempHome("helm-live-"));
	});
	after(async () => {
		await Promise.all(children.map((c) => c.stop()));
		cleanup();
	});

	async function spawn(name: string): Promise<{ child: RpcPiChild; rec: Recorder }> {
		const child = new RpcPiChild({
			command: pi,
			sessionFile: join(home, "sessions", `${name}.jsonl`),
			cwd: home,
			model: MODEL,
			thinking: "off",
			extraArgs: [
				"--no-extensions",
				...LIVE_PROVIDER_ARGS,
				"--no-skills",
				"--no-context-files",
				"--no-mcp",
				"--no-prompt-templates",
			],
			env: { HELM_ROLE: "" },
		});
		children.push(child);
		const rec = new Recorder(child);
		await child.start();
		return { child, rec };
	}

	const state = (child: RpcPiChild) => child.command<PiSessionInfo>({ type: "get_state" });
	const isFirstUpdate = (e: string) => e === "event message_update";
	const isSettled = (e: string) => e.startsWith("settled");

	it("1a: abort during a run — settled arrives before the abort response; queued follow-up stays pending", async () => {
		const { child, rec } = await spawn("abort");
		try {
			const firstUpdate = rec.waitFor(isFirstUpdate);
			await rec.cmd("prompt", child.prompt(LONG));
			await firstUpdate;
			await rec.cmd("follow_up", child.command({ type: "follow_up", message: "Reply with exactly: AFTER" }));
			await rec.cmd("abort", child.command({ type: "abort" }));
			const st = await rec.cmd("get_state", state(child));
			rec.print("1a abort with queued follow_up");
			const settledAt = rec.index(isSettled);
			const abortAt = rec.index((e) => e.startsWith("response abort"));
			assert.ok(settledAt >= 0 && settledAt < abortAt, "agent_settled precedes the abort response");
			assert.equal(rec.settled[0]?.aborted, true);
			console.log(`pendingMessageCount after abort: ${st.pendingMessageCount}`);
			// Give Pi a moment: does the queued follow-up start a new run on its own?
			await new Promise((r) => setTimeout(r, 3000));
			const st2 = await rec.cmd("get_state (3s later)", state(child));
			rec.print("1a after 3s");
			assert.equal(st.pendingMessageCount, 1, "abort does not clear the follow-up queue");
			assert.equal(st2.pendingMessageCount, 1, "the stranded follow-up does not start a run by itself");
			assert.equal(rec.settled.length, 1);
		} finally {
			await child.stop();
		}
	});

	it("1b: clear_queue before abort returns the queued follow-up", async () => {
		const { child, rec } = await spawn("clear");
		try {
			const firstUpdate = rec.waitFor(isFirstUpdate);
			await rec.cmd("prompt", child.prompt(LONG));
			await firstUpdate;
			await rec.cmd("follow_up", child.command({ type: "follow_up", message: "Reply with exactly: AFTER" }));
			const cleared = await rec.cmd(
				"clear_queue",
				child.command<{ steering: string[]; followUp: string[] }>({ type: "clear_queue" }),
			);
			await rec.cmd("abort", child.command({ type: "abort" }));
			const st = await rec.cmd("get_state", state(child));
			rec.print("1b clear_queue then abort");
			assert.deepEqual(cleared.followUp, ["Reply with exactly: AFTER"]);
			assert.equal(st.pendingMessageCount, 0);
		} finally {
			await child.stop();
		}
	});

	it("2: raw steer/follow_up to an idle child are queued; the next prompt delivers them", async () => {
		const { child, rec } = await spawn("idle-queue");
		try {
			const s1 = rec.waitFor(isSettled);
			await rec.cmd("prompt", child.prompt("Reply with exactly one word: READY"));
			await s1;
			const steer = await rec.cmd(
				"steer",
				child.command<{ disposition?: string }>({
					type: "steer",
					message: "Also include the word BANANA in your next reply.",
				}),
			);
			const fu = await rec.cmd(
				"follow_up",
				child.command<{ disposition?: string }>({
					type: "follow_up",
					message: "Also include the word CHERRY in your next reply.",
				}),
			);
			await new Promise((r) => setTimeout(r, 3000));
			const st = await rec.cmd("get_state (3s later)", state(child));
			const before = rec.settled.length;
			rec.print("2 after idle steer/follow_up");
			console.log(`steer=${JSON.stringify(steer)} follow_up=${JSON.stringify(fu)} pending=${st.pendingMessageCount}`);
			assert.equal(rec.settled.length, 1, "no new run started by idle steer/follow_up");
			assert.ok(st.pendingMessageCount > 0, "messages sit in the queue");

			const s2 = rec.waitFor((e) => isSettled(e) && rec.settled.length > before, 90_000);
			await rec.cmd("prompt", child.prompt("Reply with the word APPLE plus any words you were asked to include."));
			await s2;
			// Follow-ups may be answered in the same run; give a moment for anything trailing.
			await new Promise((r) => setTimeout(r, 2000));
			const st2 = await rec.cmd("get_state", state(child));
			rec.print("2 after next prompt");
			assert.equal(steer.disposition, "queued");
			assert.equal(fu.disposition, "queued");
			assert.equal(st2.pendingMessageCount, 0, "the next prompt drained the queue");
			assert.equal(rec.settled.length, 2, "all delivered within the one run");
			// The steer rides along with the prompt (first turn); the follow-up gets a second turn of the
			// same run, so the run's final text answers the follow-up.
			assert.equal(rec.settled[1]?.assistantMessages, 2, "two turns: prompt+steer, then follow-up");
			assert.match(rec.settled[1]?.text ?? "", /CHERRY/);
		} finally {
			await child.stop();
		}
	});

	it("3: prompt with followUp behavior starts a run when idle, queues into the same run when busy", async () => {
		const { child, rec } = await spawn("followup-prompt");
		try {
			const s1 = rec.waitFor(isSettled);
			const d1 = await rec.cmd("prompt(followUp) idle", child.prompt("Reply with exactly one word: ONE", "followUp"));
			assert.equal(d1, "started");
			await s1;

			const firstUpdate = rec.waitFor(isFirstUpdate);
			const s2 = rec.waitFor((e) => isSettled(e) && rec.settled.length === 2, 120_000);
			await rec.cmd("prompt", child.prompt("Count from 1 to 30, one number per line. Do not use any tools."));
			await firstUpdate;
			const d2 = await rec.cmd(
				"prompt(followUp) busy",
				child.prompt("Now reply with exactly one word: DONE", "followUp"),
			);
			await s2;
			await new Promise((r) => setTimeout(r, 2000));
			rec.print("3 followUp prompt");
			assert.equal(d2, "queued");
			assert.equal(rec.settled.length, 2, "one settled per run; the follow-up did not get its own");
			assert.match(rec.settled[1]?.text ?? "", /DONE/);
		} finally {
			await child.stop();
		}
	});
});
