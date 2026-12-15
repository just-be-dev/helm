/**
 * Spike P0-13 (portable agents): what real Pi does when a session JSONL made on one machine is
 * resumed on another machine whose worktree has a different path. Not part of `mise run check`;
 * a handful of `HELM_LIVE_MODEL` (haiku) calls.
 *
 * What it shows (Pi 1.10):
 * - `--session <file>` opens the file with the cwd from its header (`{"type":"session","cwd":…}`),
 *   not the process cwd. Tools (bash, read, …) run in the header's cwd.
 * - When the header cwd does not exist, non-interactive modes (print, rpc) exit 1 with
 *   "Stored session working directory does not exist"; interactive mode asks continue/fork.
 * - When it exists but is the wrong directory (say the old path is also a checkout on machine B),
 *   Pi silently works there: the dangerous case.
 * - Rewriting only the header's `cwd` to the new worktree fixes both: history, tool cwd and
 *   compaction work, and `SessionManager.list(newCwd, sessionDir)` (what `/resume` shows) finds it.
 *   (Compaction here needs `--approve` so the project setting keepRecentTokens: 1 applies.)
 *   Message entries keep the old paths in their text; that is history, not state.
 */

import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { findPi } from "../../src/cli/pi.ts";
import { tempHome } from "../helpers.ts";
import { LIVE_MODEL, LIVE_PROVIDER_ARGS } from "./model.ts";

const PI = findPi(process.env).path;

/** The rewrite rule for a handed-over session: replace the header's cwd, keep every other line. */
export function rewriteSessionCwd(sessionFile: string, newCwd: string): void {
	const text = readFileSync(sessionFile, "utf8");
	const nl = text.indexOf("\n");
	const header = JSON.parse(nl < 0 ? text : text.slice(0, nl)) as { type?: string; cwd?: string };
	if (header.type !== "session") throw new Error(`not a Pi session header: ${sessionFile}`);
	header.cwd = newCwd;
	writeFileSync(sessionFile, JSON.stringify(header) + (nl < 0 ? "\n" : text.slice(nl)));
}

function baseArgs(): string[] {
	return [
		"--model",
		LIVE_MODEL,
		"--thinking",
		"off",
		"--no-extensions",
		...LIVE_PROVIDER_ARGS,
		"--no-skills",
		"--no-context-files",
		"--no-mcp",
		"--no-prompt-templates",
	];
}

interface Run {
	code: number | null;
	stdout: string;
	stderr: string;
}

function runPi(
	cwd: string,
	args: string[],
	stdin?: (write: (line: string) => void, out: () => string) => Promise<void>,
): Promise<Run> {
	return new Promise((resolve, reject) => {
		const child = spawn(PI, [...baseArgs(), ...args], { cwd, stdio: ["pipe", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (d) => {
			stdout += d;
		});
		child.stderr.on("data", (d) => {
			stderr += d;
		});
		child.on("error", reject);
		child.on("close", (code) => resolve({ code, stdout, stderr }));
		if (stdin) {
			stdin(
				(line) => child.stdin.write(`${line}\n`),
				() => stdout,
			).then(
				() => child.stdin.end(),
				(e) => {
					child.kill();
					reject(e);
				},
			);
		} else child.stdin.end();
	});
}

interface Entry {
	type: string;
	cwd?: string;
	message?: { role?: string; toolName?: string; content?: unknown };
}

function entries(file: string): Entry[] {
	return readFileSync(file, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((l) => JSON.parse(l) as Entry);
}

function toolResults(file: string): string[] {
	return entries(file)
		.filter((e) => e.type === "message" && e.message?.role === "toolResult")
		.map((e) => JSON.stringify(e.message?.content));
}

function onlySession(dir: string): string {
	const files = readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
	assert.equal(files.length, 1, `one session in ${dir}: ${files.join(", ")}`);
	return join(dir, files[0] as string);
}

const PWD_PROMPT = "Run the bash command `pwd` with the bash tool, then reply with its output and nothing else.";

describe("resume a Pi session from a different cwd (P0-13)", { timeout: 600_000 }, () => {
	it("needs the header cwd rewritten; then tools, history, compaction and listing work", async () => {
		const { home: root, cleanup } = tempHome("helm-p013-");
		// Machine A: worktree at a/work/agent; machine B: b/somewhere-else/agent.
		const cwdA = join(root, "a", "work", "agent");
		const cwdB = join(root, "b", "somewhere-else", "agent");
		const sessionsA = join(root, "a", "sessions");
		const sessionsB = join(root, "b", "sessions");
		for (const d of [cwdA, cwdB, sessionsA, sessionsB]) mkdirSync(d, { recursive: true });
		writeFileSync(join(cwdB, "marker-b.txt"), "b\n");

		// 1. Machine A: a session with a tool call and a fact to remember.
		const a = await runPi(cwdA, ["--session-dir", sessionsA, "-p", `Remember the secret word PELICAN. ${PWD_PROMPT}`]);
		assert.equal(a.code, 0, a.stderr);
		const fileA = onlySession(sessionsA);
		assert.equal(entries(fileA)[0]?.cwd, cwdA);
		assert.ok(
			toolResults(fileA).some((r) => r.includes(cwdA)),
			"A's bash ran in A",
		);

		// 2. Hand over: copy the JSONL to B; A's worktree path does not exist on B.
		const fileB = join(sessionsB, "handed-over.jsonl");
		cpSync(fileA, fileB);
		rmSync(cwdA, { recursive: true, force: true });

		const missing = await runPi(cwdB, ["-p", "--session", fileB, "hi"]);
		assert.equal(missing.code, 1);
		assert.match(missing.stderr, /Stored session working directory does not exist/);

		// 3. The old path exists on B (another checkout): Pi silently runs tools there.
		mkdirSync(cwdA, { recursive: true });
		const wrong = await runPi(cwdB, ["-p", "--session", fileB, PWD_PROMPT]);
		assert.equal(wrong.code, 0, wrong.stderr);
		const afterWrong = toolResults(fileB);
		assert.ok(afterWrong.at(-1)?.includes(cwdA), `tool ran in the stale header cwd: ${afterWrong.at(-1)}`);
		rmSync(cwdA, { recursive: true, force: true });

		// 4. The rewrite rule: header cwd -> B. Tools run in B; history (the secret word) survives.
		rewriteSessionCwd(fileB, cwdB);
		const resumed = await runPi(cwdB, [
			"-p",
			"--session",
			fileB,
			`${PWD_PROMPT.replace(" and nothing else.", "")}, then on a new line the secret word I gave you earlier.`,
		]);
		assert.equal(resumed.code, 0, resumed.stderr);
		assert.ok(toolResults(fileB).at(-1)?.includes(cwdB), "bash ran in B after the rewrite");
		assert.match(resumed.stdout, /PELICAN/);
		assert.equal(entries(fileB)[0]?.cwd, cwdB, "Pi keeps the rewritten header");

		// 5. Compaction after the move (rpc `compact`, one summary call).
		// keepRecentTokens 1 in B's project settings so a short session has something to summarize.
		mkdirSync(join(cwdB, ".pi"), { recursive: true });
		writeFileSync(join(cwdB, ".pi", "settings.json"), JSON.stringify({ compaction: { keepRecentTokens: 1 } }));
		const compactRun = await runPi(cwdB, ["--mode", "rpc", "--approve", "--session", fileB], async (write, out) => {
			write(JSON.stringify({ id: "c1", type: "compact" }));
			const deadline = Date.now() + 180_000;
			while (!/"id":"c1"/.test(out())) {
				if (Date.now() > deadline) throw new Error("compact timed out");
				await new Promise((r) => setTimeout(r, 200));
			}
		});
		const reply = compactRun.stdout
			.split("\n")
			.filter((l) => l.includes('"id":"c1"'))
			.map((l) => JSON.parse(l) as { success?: boolean; error?: string })[0];
		assert.equal(reply?.success, true, `compact: ${reply?.error ?? compactRun.stderr}`);
		const compacted = entries(fileB);
		assert.ok(compacted.some((e) => e.type === "compaction"));
		assert.equal(compacted[0]?.cwd, cwdB);

		// 6. History rendering: export to HTML (no model call) still shows A's turns.
		const html = join(root, "b", "export.html");
		const exp = await runPi(cwdB, ["--export", fileB, html]);
		assert.equal(exp.code, 0, exp.stderr);
		assert.ok(existsSync(html) && readFileSync(html, "utf8").length > 1000);

		// 7. `/resume` lists by header cwd: found under B, not under A's path.
		const forB = await SessionManager.list(cwdB, sessionsB);
		assert.ok(forB.some((s) => s.path === fileB));
		const forA = await SessionManager.list(cwdA, sessionsB);
		assert.ok(!forA.some((s) => s.path === fileB));

		cleanup();
	});
});
