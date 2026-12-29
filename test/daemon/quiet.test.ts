/**
 * Quiet threads in helmd (docs/DESIGN.md "Quiet threads"): one status check per quiet spell, a
 * needs-you item when it goes unanswered or the thread says it is stuck, the skip rules, the
 * settings, and a restart that does not send the check again.
 */

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { ManualClock } from "../../src/daemon/clock.ts";
import { quietAge, quietOf, quietPlugin } from "../../src/daemon/quiet/index.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import type { HelmConfigFile } from "../../src/protocol/config.ts";
import { tempHome, waitFor } from "../helpers.ts";
import { boot, type Harness } from "../supervisor/harness.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const isCheck = (text: string) => text.startsWith("[helm] Status check from Bark");

/** A gate a fake run waits on, so a thread stays `running` without activity. */
function gate() {
	let open!: () => void;
	const opened = new Promise<void>((resolve) => {
		open = resolve;
	});
	return { open, opened };
}

describe("quiet threads: helmd", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness | undefined;
	/** Runs that hang; opened before helmd closes, so it does not wait for them. */
	let gates: Array<() => void> = [];

	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-quiet-"));
	});
	afterEach(async () => {
		for (const open of gates) open();
		gates = [];
		await h?.close();
		h = undefined;
		cleanup();
	});

	/** Bark with one thread "Okta" whose task hangs until `hang.open()`; the check is answered with `answer`. */
	async function setup(options: { config?: HelmConfigFile; answer?: string; world?: FakePiWorld } = {}) {
		const world = options.world ?? new FakePiWorld();
		const hang = gate();
		gates.push(hang.open);
		const checks: string[] = [];
		world.respond = async ({ text }) => {
			if (text === "hang") await hang.opened;
			if (isCheck(text)) {
				checks.push(text);
				return options.answer ?? "WORKING: almost done";
			}
			return `ok: ${text.slice(0, 20)}`;
		};
		const clock = new ManualClock(Date.now());
		const booted = await boot(home, { world, clock, config: options.config, plugins: [quietPlugin()] });
		h = booted;
		await booted.client.request("agent.create", { name: "Bark", purpose: "p", firstMessage: "hi" });
		await waitFor(() => booted.supervisor.thread("bark-agent").state === "idle");
		return { h: booted, world, clock, hang, checks };
	}

	async function startThread(h: Harness, name: string, task: string): Promise<string> {
		const { thread } = await h.client.request("thread.start", { agentId: "bark", name, task });
		return thread.id;
	}

	const quietOfThread = (h: Harness, id: string) => h.ctx.store.getThread(id)?.quiet;
	const sentChecks = (h: Harness) =>
		new Set(
			h.eventsOf("thread.quiet").flatMap((e) => (e.quiet?.checkSentAt ? [`${e.threadId} ${e.quiet.checkSentAt}`] : [])),
		).size;

	it("sends one status check per spell, then raises needs-you when it goes unanswered", async () => {
		const { h, clock, hang } = await setup();
		const id = await startThread(h, "Okta", "hang");
		await waitFor(() => h.supervisor.thread(id).state === "running");

		await clock.advance(HOUR + 59 * MINUTE);
		assert.equal(quietOfThread(h, id), undefined, "not quiet before the window");

		await clock.advance(2 * MINUTE);
		const quiet = quietOfThread(h, id);
		assert.ok(quiet?.checkSentAt, "the check went out after one window");
		assert.equal(sentChecks(h), 1);

		await clock.advance(30 * MINUTE);
		await quietOf(h.ctx)?.tick();
		assert.equal(sentChecks(h), 1, "never twice for the same silence");
		let status = await h.client.request("status", {});
		assert.equal(status.quietAfterMinutes, 120);
		assert.equal(status.agents[0]?.quietThreads, undefined, "the line waits while the check is open");

		await clock.advance(90 * MINUTE);
		const graduated = quietOfThread(h, id);
		assert.ok(graduated?.graduatedAt && graduated.itemId);
		const item = h.digests.current("bark").needsYou.find((i) => i.id === graduated.itemId);
		assert.match(item?.text ?? "", /^Okta has been quiet 4h( \d+m)? and didn't answer a status check$/);
		assert.equal(item?.threadId, id);
		status = await h.client.request("status", {});
		assert.deepEqual(
			status.agents[0]?.quietThreads?.map((q) => [q.threadId, q.graduated]),
			[[id, true]],
		);
		await clock.advance(3 * HOUR);
		assert.equal(sentChecks(h), 1, "graduated: no more checks");
		assert.equal(h.digests.current("bark").needsYou.filter((i) => i.threadId === id).length, 1);

		// The turn timeout (3h) failed its run meanwhile: still quiet. A message gets it going again,
		// and its answer ends the spell and resolves the item.
		assert.equal(h.supervisor.thread(id).state, "error");
		hang.open();
		await h.client.request("thread.send", { threadId: id, text: "go on" });
		await waitFor(() => h.supervisor.thread(id).state === "idle");
		assert.equal(quietOfThread(h, id), undefined);
		assert.equal(
			h.digests.current("bark").needsYou.find((i) => i.id === graduated.itemId),
			undefined,
		);
	});

	it("an answer ends the spell; a stuck answer raises needs-you at once", async () => {
		const { h, clock, hang } = await setup({ answer: "STUCK: no credentials for the Okta tenant" });
		const id = await startThread(h, "Okta", "hang");
		await waitFor(() => h.supervisor.thread(id).state === "running");
		await clock.advance(2 * HOUR + MINUTE);
		assert.ok(quietOfThread(h, id)?.checkSentAt);
		hang.open();
		await waitFor(() => quietOfThread(h, id)?.graduatedAt !== undefined);
		const item = h.digests.current("bark").needsYou.find((i) => i.threadId === id);
		assert.equal(item?.text, "Okta says it is stuck: no credentials for the Okta tenant");
		// Its run ended (idle): the item stays until it is active again.
		await clock.advance(10 * MINUTE);
		assert.equal(h.supervisor.thread(id).state, "idle");
		assert.ok(h.digests.current("bark").needsYou.some((i) => i.id === item?.id));
		assert.ok(quietOfThread(h, id)?.graduatedAt);
	});

	it("a working answer: the line never shows and the clock starts over", async () => {
		const { h, clock, hang, checks } = await setup();
		const id = await startThread(h, "Okta", "hang");
		await waitFor(() => h.supervisor.thread(id).state === "running");
		await clock.advance(2 * HOUR + MINUTE);
		hang.open();
		await waitFor(() => h.supervisor.thread(id).state === "idle");
		assert.equal(checks.length, 1);
		assert.equal(quietOfThread(h, id), undefined);
		await clock.advance(5 * HOUR);
		assert.equal(sentChecks(h), 1, "an idle, finished thread is never checked");
		assert.equal(h.digests.current("bark").needsYou.length, 0);
	});

	it("skips threads that wait on an answer, are paused, finished or archived", async () => {
		const { h, clock } = await setup();
		const done = await startThread(h, "Done", "finish");
		await waitFor(() => h.supervisor.thread(done).state === "idle");
		const paused = await startThread(h, "Paused", "finish");
		await waitFor(() => h.supervisor.thread(paused).state === "idle");
		await h.client.request("thread.pause", { threadId: paused });
		await waitFor(() => h.supervisor.thread(paused).state === "paused");
		const archived = await startThread(h, "Archived", "finish");
		await waitFor(() => h.supervisor.thread(archived).state === "idle");
		await h.client.request("thread.archive", { threadId: archived });
		const asking = await startThread(h, "Asking", "finish");
		await waitFor(() => h.supervisor.thread(asking).state === "idle");
		const askingClient = await h.child("thread", asking);
		await askingClient.request("thread.ask", { question: "Which tenant?" });
		await waitFor(() => h.supervisor.thread(asking).state === "needs_input");

		await clock.advance(5 * HOUR);
		assert.equal(h.eventsOf("thread.quiet").length, 0);
		for (const id of [done, paused, archived, asking]) assert.equal(quietOfThread(h, id), undefined, id);
	});

	it("skips a thread that waits on a background command", async () => {
		const { h, clock, checks } = await setup();
		const id = await startThread(h, "Okta", "short");
		await waitFor(() => h.supervisor.thread(id).state === "idle");
		const at = new Date(clock.now()).toISOString();
		const background = [{ id: "bg-1", waitingOn: "CI", command: "true", startedAt: at, deadlineAt: at }];
		h.supervisor.updateThread(id, { background, state: "interrupted" });
		await clock.advance(3 * HOUR);
		assert.equal(checks.length, 0);
		h.supervisor.updateThread(id, { background: undefined });
		await clock.advance(3 * HOUR);
		await waitFor(() => checks.length === 1);
	});

	it("checks off: the thread shows as quiet without a check; an agent's override turns them on", async () => {
		const { h, clock } = await setup({ config: { limits: { statusChecks: false } } });
		const id = await startThread(h, "Okta", "hang");
		await waitFor(() => h.supervisor.thread(id).state === "running");
		await clock.advance(2 * HOUR + MINUTE);
		const quiet = quietOfThread(h, id);
		assert.ok(quiet && !quiet.checkSentAt);
		const status = await h.client.request("status", {});
		assert.deepEqual(
			status.agents[0]?.quietThreads?.map((q) => q.name),
			["Okta"],
		);
		// Too long quiet to nudge by itself; the user's Nudge sends it.
		await h.client.request("agent.update", { agentId: "bark", patch: { limits: { statusChecks: true } } });
		await clock.advance(MINUTE);
		assert.equal(sentChecks(h), 0);
		const nudged = await h.client.request("thread.statusCheck", { threadId: id });
		assert.ok(nudged.thread.quiet?.checkSentAt);
		assert.equal(nudged.thread.quiet?.since, quiet.since);

		const other = await startThread(h, "Other", "hang");
		await waitFor(() => h.supervisor.thread(other).state === "running");
		await clock.advance(2 * HOUR + MINUTE);
		assert.ok(quietOfThread(h, other)?.checkSentAt, "the agent's override sends the check");
	});

	it("a restart keeps the spell: the check is not sent again", async () => {
		const world = new FakePiWorld();
		const first = await setup({ world });
		const id = await startThread(first.h, "Okta", "hang");
		await waitFor(() => first.h.supervisor.thread(id).state === "running");
		await first.clock.advance(2 * HOUR + MINUTE);
		const sent = quietOfThread(first.h, id)?.checkSentAt;
		assert.ok(sent);
		await first.h.close();
		h = undefined;

		const clock = new ManualClock(first.clock.now());
		const hang = gate();
		gates.push(hang.open);
		world.respond = async () => {
			await hang.opened;
			return "ok";
		};
		h = await boot(home, { world, clock, plugins: [quietPlugin()] });
		await clock.advance(MINUTE);
		assert.equal(h.ctx.store.getThread(id)?.quiet?.checkSentAt, sent);
		assert.equal(h.eventsOf("thread.quiet").filter((e) => e.quiet?.checkSentAt !== sent).length, 0);
	});

	it("formats ages", () => {
		assert.equal(quietAge(2 * HOUR), "2h");
		assert.equal(quietAge(2 * HOUR + 5 * MINUTE), "2h 5m");
		assert.equal(quietAge(45 * MINUTE), "45m");
		assert.equal(quietAge(76 * HOUR), "3d 4h");
	});
});
