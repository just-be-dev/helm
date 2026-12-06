/**
 * Live check of Helm's background compaction against the real `pi` (not part of `mise run check`;
 * run with `mise run test:live`). A thread child (HELM_ROLE=thread, the Helm extension with -e) against
 * a helmd with test handlers and the live model (test/live/model.ts) as both the session's and the summary's
 * model. Thresholds of 1 token so every boundary qualifies; runs of about 6k tokens of filler; 18k
 * kept verbatim. Up to nine short runs and a few summary calls (well under a dollar); about three minutes.
 *
 * What it shows:
 * - Idle path: a summary ready only after its run settled is applied with ctx.compact() through the
 *   extension's session_before_compact handler, with Helm's own firstKeptEntryId. (While the
 *   session is under Pi's own keepRecentTokens, 20k, Pi refuses with "Nothing to compact" before
 *   the handler runs; the summary stays held.) Later summaries use the update prompt.
 * - Boundary path: in a run with two tool calls, the summary started at the first turn boundary is
 *   swapped in at a later one as a compaction draft, inside the run.
 * - The code word from the first run survives the compactions.
 */

import { LIVE_MODEL, LIVE_MODEL_REF, LIVE_PROVIDER_ARGS } from "./model.ts";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { findPi } from "../../src/cli/pi.ts";
import { extensionEntryPath } from "../../src/client/index.ts";
import { RpcPiChild } from "../../src/pi-child/index.ts";
import type { SettledRun } from "../../src/pi-child/types.ts";
import type { HelmConfigFile } from "../../src/protocol/index.ts";
import { startTestHelm } from "../agent/harness.ts";
import { sleep, waitFor } from "../helpers.ts";

const PI = findPi(process.env).path;
const HAIKU = LIVE_MODEL;

interface Entry {
	type: string;
	id: string;
	firstKeptEntryId?: string;
	fromHook?: boolean;
	summary?: string;
	details?: { helm?: { path?: string } };
	customType?: string;
	message?: { role?: string };
}

const entries = (file: string): Entry[] =>
	readFileSync(file, "utf8")
		.split("\n")
		.filter((l) => l.trim())
		.map((l) => JSON.parse(l) as Entry);

async function ask(c: RpcPiChild, text: string): Promise<SettledRun> {
	const settled = new Promise<SettledRun>((resolve) => {
		const off = c.on((e) => {
			if (e.type === "settled") {
				off();
				resolve(e.run);
			}
			if (e.type === "error") console.log("child error:", e.message);
		});
	});
	assert.equal(await c.prompt(text), "started");
	return settled;
}

describe("background compaction against the real pi", () => {
	it("applies a held summary through the hook while idle and as a boundary draft inside a run", async () => {
		const helm = await startTestHelm();
		const config: HelmConfigFile = {
			compaction: {
				model: HAIKU,
				keepRecentTokens: 18_000,
				// No growth floor after a compaction: the tool run after the hook compaction must summarise again.
				minGrowthTokens: 0,
				thread: { startTokens: 1, swapTokens: 1 },
			},
		};
		writeFileSync(join(helm.home, "config.json"), JSON.stringify(config));
		helm.daemon.ctx.reloadConfig();
		const sessionFile = join(helm.home, "agents", "board", "sessions", "board-1.jsonl");
		// Pi prepares its own cut before it fires session_before_compact and refuses ("Nothing to
		// compact") when its keepRecentTokens (default 20000) keeps the whole session. With Helm keeping
		// 18000, the held summary of the first message is ready before Pi would cut anywhere, so give Pi
		// a smaller budget (project settings in the child's cwd, trusted with --approve); the hook still decides the cut.
		const drive = join(helm.home, "agents", "board", "drive");
		mkdirSync(join(drive, ".pi"), { recursive: true });
		writeFileSync(join(drive, ".pi", "settings.json"), JSON.stringify({ compaction: { keepRecentTokens: 5000 } }));
		const c = new RpcPiChild({
			command: PI,
			sessionFile,
			cwd: join(helm.home, "agents", "board", "drive"),
			model: LIVE_MODEL_REF,
			thinking: "off",
			extensions: [extensionEntryPath()],
			extraArgs: [
				"--no-extensions",
				...LIVE_PROVIDER_ARGS,
				"--no-skills",
				"--no-context-files",
				"--no-mcp",
				"--no-prompt-templates",
				// Trust the cwd so Pi reads the .pi/settings.json above.
				"--approve",
			],
			env: {
				HELM_ROLE: "thread",
				HELM_HOME: helm.home,
				HELM_SOCKET: "",
				HELM_THREAD_ID: "board-1",
				HELM_AGENT_ID: "board",
				HELM_TOKEN: helm.threadToken,
			},
		});
		const statuses: string[] = [];
		let stderr = "";
		c.on((e) => {
			if (e.type === "exit") stderr = e.stderrTail;
			if (e.type === "ui" && e.request.method === "setStatus" && e.request.statusKey === "helm-compaction")
				statuses.push(String(e.request.statusText ?? "(cleared)"));
		});
		const filler = (run: number): string =>
			Array.from(
				{ length: 240 },
				(_, i) => `Filler ${run}.${i}: the harbour log lists crates, ropes, gulls and tides without meaning.`,
			).join("\n");
		const compactions = () => entries(sessionFile).filter((e) => e.type === "compaction");
		const paths = () => compactions().map((e) => e.details?.helm?.path ?? "pi");
		try {
			await c.start();
			for (let run = 1; run <= 9; run++) {
				const first = run === 1 ? "Remember the code word PELICAN-7; it matters later. " : "";
				const reply = await ask(
					c,
					`${first}Ignore the filler below. Do not use tools. Reply with: ok.\n\n${filler(run)}`,
				);
				assert.equal(reply.errorMessage, undefined);
				// Let a background summary finish and an idle compaction land.
				await waitFor(() => statuses.at(-1) !== "summarising context in the background", 90_000, {
					stepMs: 250,
					ignoreErrors: true,
				});
				await sleep(3000);
				console.log(`after run ${run}: compactions ${JSON.stringify(paths())}, statuses ${statuses.length}`);
				if (paths().includes("hook")) break;
			}
			// A run with two tool calls: the summary started at its first turn boundary is ready by a
			// later one (after the 15 s sleep) and swapped in there, inside the run.
			const tools = await ask(
				c,
				`Ignore the filler below. Use the bash tool twice, one call at a time: first run \`echo one\`, then, after its result, run \`sleep 15 && echo two\`. Then reply: done.\n\n${filler(99)}`,
			);
			assert.equal(tools.errorMessage, undefined);
			console.log(`after the tool run: compactions ${JSON.stringify(paths())}`);
			const all = compactions();
			for (const e of all)
				console.log(
					`${e.details?.helm?.path}: kept from ${e.firstKeptEntryId} (${entries(sessionFile).find((x) => x.id === e.firstKeptEntryId)?.message?.role}), summary:\n${e.summary?.slice(0, 600)}`,
				);
			assert.ok(paths().includes("boundary"), "a held summary was swapped in at a turn boundary");
			assert.ok(paths().includes("hook"), "a held summary was applied through session_before_compact");
			assert.ok(all.every((e) => e.fromHook === true && /## Goal/.test(e.summary ?? "")));
			for (const e of all) assert.ok(entries(sessionFile).some((x) => x.id === e.firstKeptEntryId));

			const last = await ask(c, "What was the code word from the start? Reply with just the code word.");
			console.log("after compaction:", last.text);
			assert.match(last.text, /PELICAN-7/);
		} catch (error) {
			await c.stop();
			console.log("statuses:", statuses);
			console.log(
				"entries:",
				entries(sessionFile).map((e) => `${e.type}:${e.message?.role ?? e.customType ?? ""}`),
			);
			console.log("pi stderr:", stderr.slice(-3000));
			throw error;
		} finally {
			await c.stop();
			await helm.stop();
		}
	});
});
