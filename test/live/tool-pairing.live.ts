/**
 * Live test against the real `pi`, with no model calls (not part of `mise run check`; run with
 * `mise run test:live`). The model is `test/fixtures/recording-provider.ts`, a provider that,
 * like pi-sub-anthropic, sends the history it gets without pi-ai's repair, and records it.
 *
 * Regression for helm-24: a run is aborted (here as by helmd shutting down for a restart) while
 * the model is still streaming a tool call. Pi records the assistant message `aborted` with the
 * tool call in it and runs no tool, so the session holds a tool call without a result. The next
 * child on the same session file gets a new message (helmd's resume note or the agent's
 * "continue"): without Helm's repair, the provider gets the orphan tool call (Anthropic answers
 * 400 "tool_use ids were found without tool_result blocks"); with it, every call has its result.
 *
 * The pi binary: HELM_PI_BIN, else the first `pi` on PATH that is not under node_modules.
 */

import assert from "node:assert/strict";
import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { extensionEntryPath } from "../../src/client/index.ts";
import { RpcPiChild } from "../../src/pi-child/index.ts";
import type { SettledRun } from "../../src/pi-child/types.ts";
import { HANG_MARKER, type RecordedMessage } from "../fixtures/recording-provider.ts";
import { tempHome } from "../helpers.ts";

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

const PROVIDER = fileURLToPath(new URL("../fixtures/recording-provider.ts", import.meta.url));

/** Tool calls the provider got without a result right after them. */
export function orphanToolCalls(messages: readonly RecordedMessage[]): string[] {
	const orphans: string[] = [];
	for (let i = 0; i < messages.length; i++) {
		const calls = messages[i]?.toolCalls;
		if (!calls) continue;
		const answered = new Set<string>();
		for (let j = i + 1; j < messages.length && messages[j]?.role === "toolResult"; j++) {
			const id = messages[j]?.toolCallId;
			if (id) answered.add(id);
		}
		orphans.push(...calls.filter((id) => !answered.has(id)));
	}
	return orphans;
}

describe("tool calls cut short by an abort (real pi, fake provider)", () => {
	let home: string;
	let cleanup: () => void;
	const pi = findPi();
	before(() => {
		({ home, cleanup } = tempHome("helm-live-pairing-"));
	});
	after(() => cleanup());

	function child(sessionFile: string, log: string, withHelm: boolean): RpcPiChild {
		return new RpcPiChild({
			command: pi,
			sessionFile,
			cwd: home,
			model: { provider: "helm-test", id: "recorder" },
			thinking: "off",
			extensions: withHelm ? [PROVIDER, extensionEntryPath()] : [PROVIDER],
			extraArgs: ["--no-extensions", "--no-skills", "--no-context-files", "--no-mcp", "--no-prompt-templates"],
			// A thread child without helmd: the thread module falls back to the files and defaults.
			env: { HELM_ROLE: withHelm ? "thread" : "", HELM_HOME: home, HELM_TEST_PROVIDER_LOG: log },
		});
	}

	function settled(c: RpcPiChild): Promise<SettledRun> {
		return new Promise((resolve) =>
			c.on((e) => {
				if (e.type === "settled") resolve(e.run);
			}),
		);
	}

	function requests(log: string): RecordedMessage[][] {
		if (!existsSync(log)) return [];
		return readFileSync(log, "utf8")
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line) as RecordedMessage[]);
	}

	/** First child: a run aborted mid tool call. Second child: the resume message. */
	async function cutShortThenResume(name: string, withHelm: boolean): Promise<RecordedMessage[]> {
		const sessionFile = join(home, "sessions", `${name}.jsonl`);
		const log = join(home, `${name}.log`);

		const first = child(sessionFile, log, withHelm);
		await first.start();
		const firstRun = settled(first);
		assert.equal(await first.prompt(`Start working. ${HANG_MARKER}`), "started");
		for (let i = 0; i < 100 && requests(log).length === 0; i++) await new Promise((r) => setTimeout(r, 50));
		assert.equal(requests(log).length, 1, "the provider got the first request");
		await first.abort(); // helmd stopping the child for a restart
		const run = await firstRun;
		assert.equal(run.aborted, true);
		await first.stop();

		const session = readFileSync(sessionFile, "utf8");
		assert.match(session, /"stopReason":"aborted"/);
		assert.match(session, /toolu_test_1/, "the aborted message keeps its tool call in the session");

		const second = child(sessionFile, log, withHelm);
		await second.start();
		const secondRun = settled(second);
		assert.equal(await second.prompt("helmd restarted and cut your turn short. Continue."), "started");
		await secondRun;
		await second.stop();

		const all = requests(log);
		const last = all[all.length - 1];
		assert.ok(last && all.length >= 2, "the provider got the resume request");
		return last;
	}

	it("without Helm, the provider gets the orphan tool call (the bug this guards against)", async () => {
		const sent = await cutShortThenResume("bare", false);
		assert.deepEqual(orphanToolCalls(sent), ["toolu_test_1"]);
	});

	it("with Helm's thread extension, the resumed request has no tool call without a result", async () => {
		const sent = await cutShortThenResume("helm", true);
		assert.deepEqual(orphanToolCalls(sent), []);
		assert.equal(sent[sent.length - 1]?.role, "user", "the resume message is sent");
	});
});
