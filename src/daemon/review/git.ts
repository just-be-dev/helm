/** Git for guided review: one runner with a large buffer and no trimming (diffs, `-z` lists). */

import { execFile, spawn } from "node:child_process";
import { helmGitEnv } from "../../protocol/env.ts";

const GIT_TIMEOUT_MS = 60_000;
const MAX_BUFFER = 256 * 1024 * 1024;

function gitEnv(): NodeJS.ProcessEnv {
	return { ...helmGitEnv(process.env), GIT_OPTIONAL_LOCKS: "0" };
}

/** Run git in `repo`; resolves with stdout as is. */
export function runGit(repo: string, args: string[]): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile(
			"git",
			["-c", "core.quotepath=off", ...args],
			{ cwd: repo, timeout: GIT_TIMEOUT_MS, env: gitEnv(), maxBuffer: MAX_BUFFER, encoding: "utf8" },
			(error, stdout, stderr) => {
				if (error) reject(new Error(`git ${args.join(" ")}: ${String(stderr || error.message).trim()}`));
				else resolve(stdout);
			},
		);
	});
}

/**
 * The first `maxBytes` of each blob (`<rev>:<path>` specs), through one `git cat-file --batch`.
 * Missing objects are left out of the result.
 */
export function readBlobHeads(repo: string, specs: string[], maxBytes: number): Promise<Map<string, string>> {
	const result = new Map<string, string>();
	const wanted = specs.filter((s) => !s.includes("\n"));
	if (wanted.length === 0) return Promise.resolve(result);
	return new Promise((resolve, reject) => {
		const child = spawn("git", ["cat-file", "--batch"], { cwd: repo, env: gitEnv(), stdio: ["pipe", "pipe", "pipe"] });
		const chunks: Buffer[] = [];
		let stderr = "";
		const timer = setTimeout(() => child.kill(), GIT_TIMEOUT_MS);
		child.stdout.on("data", (c: Buffer) => chunks.push(c));
		child.stderr.on("data", (c: Buffer) => {
			stderr += String(c);
		});
		child.on("error", (e) => {
			clearTimeout(timer);
			reject(e);
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			if (code !== 0) {
				reject(new Error(`git cat-file --batch: exit ${code} ${stderr.trim()}`));
				return;
			}
			const out = Buffer.concat(chunks);
			let at = 0;
			for (const spec of wanted) {
				const nl = out.indexOf(10, at);
				if (nl < 0) break;
				const header = out.subarray(at, nl).toString("utf8");
				at = nl + 1;
				const m = /^\S+ (\S+) (\d+)$/.exec(header);
				if (!m) continue; // "<spec> missing" or "ambiguous"
				const size = Number(m[2]);
				if (m[1] === "blob") result.set(spec, out.subarray(at, at + Math.min(size, maxBytes)).toString("utf8"));
				at += size + 1;
			}
			resolve(result);
		});
		// git may exit before it reads the list (EPIPE); its exit code and stderr say why.
		child.stdin.on("error", () => undefined);
		child.stdin.end(`${wanted.join("\n")}\n`);
	});
}
