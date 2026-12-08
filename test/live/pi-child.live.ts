/**
 * Live test against the real `pi` (not part of `mise run check`). Run with `mise run test:live`.
 *
 * Makes two cheap calls with the live model (test/live/model.ts): one prompt in a first child, then a
 * second child continues the same session file and must remember the first answer.
 *
 * The pi binary: HELM_PI_BIN, else the first `pi` on PATH that is not under node_modules (the
 * devDependency's `node_modules/.bin/pi` would also work, but the point is the user's install).
 */

import assert from "node:assert/strict";
import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { RpcPiChild } from "../../src/pi-child/index.ts";
import type { PiChildEvent, SettledRun } from "../../src/pi-child/types.ts";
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

describe("RpcPiChild against the real pi", () => {
	let home: string;
	let cleanup: () => void;
	const pi = findPi();
	before(() => {
		({ home, cleanup } = tempHome("helm-live-"));
	});
	after(() => cleanup());

	const child = (sessionFile: string): RpcPiChild =>
		new RpcPiChild({
			command: pi,
			sessionFile,
			cwd: home,
			model: MODEL,
			thinking: "off",
			// Keep the child hermetic and cheap: no user extensions, skills, context files, or MCP.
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

	async function ask(c: RpcPiChild, text: string): Promise<{ run: SettledRun; events: PiChildEvent[] }> {
		const events: PiChildEvent[] = [];
		const off = c.on((e) => events.push(e));
		const settled = new Promise<SettledRun>((resolve) =>
			c.on((e) => {
				if (e.type === "settled") resolve(e.run);
			}),
		);
		assert.equal(await c.prompt(text), "started");
		const run = await settled;
		off();
		return { run, events };
	}

	it("answers a prompt, then a second child continues the same session file and remembers", async () => {
		const sessionFile = join(home, "sessions", "live-1.jsonl");
		console.log(`pi: ${pi}`);

		const first = child(sessionFile);
		const info = await first.start();
		assert.equal(info.sessionFile, sessionFile);
		assert.equal(info.model?.id, MODEL.id);
		const one = await ask(
			first,
			"Remember this code word: PELICAN-42. Reply with exactly: Noted PELICAN-42. Do not use any tools.",
		);
		console.log("first reply:", JSON.stringify(one.run));
		assert.equal(one.run.aborted, false);
		assert.match(one.run.text, /PELICAN-42/);
		assert.ok(one.run.usage.inputTokens > 0 && one.run.usage.outputTokens > 0, "usage reported");
		assert.ok(one.run.usage.costUsd > 0, "cost reported");
		assert.ok(one.events.some((e) => e.type === "run_start"));
		await first.stop();
		assert.equal(first.status, "exited");
		assert.ok(existsSync(sessionFile), "pi wrote the session file");

		const second = child(sessionFile);
		const info2 = await second.start();
		assert.ok(info2.messageCount >= 2, `continued session has messages (got ${info2.messageCount})`);
		const two = await ask(second, "What was the code word I asked you to remember? Reply with just the code word.");
		console.log("second reply:", JSON.stringify(two.run));
		assert.match(two.run.text, /PELICAN-42/);
		await second.stop();

		const lines = readFileSync(sessionFile, "utf8").trim().split("\n");
		const users = lines.map((l) => JSON.parse(l)).filter((e) => e.type === "message" && e.message?.role === "user");
		assert.equal(users.length, 2, "both prompts are in one session file");
	});
});
