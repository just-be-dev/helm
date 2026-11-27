/**
 * Manual check helper: run a helmd that serves fixture captains, digests, threads and
 * transcripts, so the Dispatch UI can be looked at in the real `pi` TUI without a model call.
 *
 *   HELM_HOME=$(mktemp -d) node test/ui/fixture-helmd.ts [design|many|empty] [--tick]
 *   HELM_HOME=... HELM_ROLE=dispatch pi -e ./src/extension/index.ts --no-extensions …
 *
 * `--tick` changes a thread state and a digest every few seconds (to watch live updates).
 * Stops on SIGINT/SIGTERM. Never point HELM_HOME at the real ~/.helm.
 */

import { homedir } from "node:os";
import { join } from "node:path";
import { createMemoryLogger, startDaemon } from "../../src/daemon/index.ts";
import type { ThreadState, TranscriptItem } from "../../src/protocol/model.ts";
import { type FixtureWorld, fixtureDaemon } from "./fixture-daemon.ts";
import { designCaptains, digest, manyCaptains, thread } from "./fixtures.ts";

const home = process.env.HELM_HOME;
if (!home || home === join(homedir(), ".helm")) {
	console.error("set HELM_HOME to a temp directory");
	process.exit(1);
}
const scenario = process.argv[2] ?? "design";
const tick = process.argv.includes("--tick");
const iso = (minAgo: number) => new Date(Date.now() - minAgo * 60_000).toISOString();

function transcript(task: string, reply: string): TranscriptItem[] {
	return [
		{ entryId: "e1", timestamp: iso(9), role: "user", text: task },
		{ entryId: "e2", timestamp: iso(8), role: "assistant", text: "Looking at the test runner config first." },
		{
			entryId: "e3",
			timestamp: iso(8),
			role: "tool",
			toolName: "bash",
			text: "npx playwright test e2e/inspector.spec.ts\n3 passed, 1 flaky",
		},
		{ entryId: "e4", timestamp: iso(6), role: "tool", toolName: "read", text: "e2e/inspector.spec.ts (212 lines)" },
		{ entryId: "e5", timestamp: iso(2), role: "assistant", text: reply },
	];
}

function world(): FixtureWorld {
	if (scenario === "empty") return { captains: [], threads: [], transcripts: {}, calls: [] };
	const captains = scenario === "many" ? manyCaptains() : designCaptains();
	const threads = [];
	const transcripts: Record<string, TranscriptItem[]> = {};
	for (const c of captains) {
		threads.push(
			thread(`${c.captainId}-captain`, c.captainId, "captain", c.captainThreadState, {
				lastReply: `Updated the digest for ${c.name}.`,
				updatedAt: iso(3),
			}),
		);
		for (let i = 0; i < c.running; i++) {
			const id = `${c.captainId}-${i + 1}`;
			const reply =
				i === 0 ? "Found the race: the inspector mounts before fonts load. Patching the wait." : "Halfway through.";
			threads.push(
				thread(id, c.captainId, i === 0 ? "fix e2e flake" : `task ${i + 1}`, "running", {
					lastReply: reply,
					updatedAt: iso(i + 1),
					task: "Fix the flaky inspector e2e test",
				}),
			);
			transcripts[id] = transcript("Fix the flaky inspector e2e test", reply);
		}
		for (let i = 0; i < c.needsInput; i++) {
			const id = `${c.captainId}-q${i + 1}`;
			threads.push(
				thread(id, c.captainId, "restyle", "needs_input", {
					needs: "Which breakpoint should the panel collapse at?",
					updatedAt: iso(4),
				}),
			);
		}
	}
	threads.push(
		thread("board-9", "board", "docs pass", "idle", { lastReply: "Docs updated; PR #44 open.", updatedAt: iso(40) }),
	);
	threads.push(
		thread("board-10", "board", "lint fix", "error", {
			error: "anthropic: overloaded (529) after 3 retries",
			updatedAt: iso(12),
		}),
	);
	transcripts["board-captain"] = transcript(
		"You own the board app: inspector, e2e, release.",
		"Started board-1 on the flake; asked you about merging #41.",
	);
	return { captains, threads, transcripts, calls: [] };
}

const fx = fixtureDaemon(world());
const daemon = await startDaemon({ home, plugins: [fx.plugin], logger: createMemoryLogger(), handleSignals: true });
console.log(`fixture helmd (${scenario}) on ${daemon.paths.socket}`);

if (tick && fx.world.captains.length > 0) {
	let n = 0;
	const timer = setInterval(() => {
		n++;
		const t = fx.world.threads.find((x) => x.id === "warp-1");
		if (t) {
			const prev = t.state;
			const state: ThreadState = prev === "running" ? "idle" : "running";
			t.state = state;
			fx.publish({ type: "thread.state", captainId: "warp", threadId: t.id, state, prev });
		}
		const warp = fx.world.captains.find((c) => c.captainId === "warp");
		if (warp) {
			warp.digest = digest(`Codemode behind a flag; tick ${n}`, n % 2 ? ["approve flag rollout to 10%?"] : []);
			fx.publish({ type: "digest.changed", captainId: "warp", digest: warp.digest, needsYouChanged: true });
		}
	}, 4000);
	timer.unref();
}
await daemon.closed;
