/**
 * Whether some process still has a Pi session file open, judged by command lines: `helm open`
 * runs `pi --session <file>`. helmd uses it before it takes back a thread whose holder vanished
 * without `thread.reclaim`, so there are never two writers to one session file.
 */

import { execFile } from "node:child_process";

/**
 * True when a running process has `sessionFile` on its command line. Any failure to list processes
 * counts as "in use" (the safe answer: the thread stays held and is checked again later).
 */
export function sessionFileInUse(sessionFile: string, timeoutMs = 10_000): Promise<boolean> {
	return new Promise((resolve) => {
		execFile(
			"ps",
			["-A", "-ww", "-o", "args="],
			{ timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 },
			(error, stdout) => {
				if (error) {
					resolve(true);
					return;
				}
				resolve(stdout.split("\n").some((line) => line.includes(sessionFile)));
			},
		);
	});
}
