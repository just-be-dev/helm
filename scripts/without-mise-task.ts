/**
 * `node scripts/without-mise-task.ts <command> [args…]`: runs a command as if no mise task had started it
 * (`src/store/mise-env.ts`). `open` hands its environment to the app it opens, so app:install installs through this.
 */

import { spawnSync } from "node:child_process";
import { withoutMiseTask } from "../src/store/mise-env.ts";

const [command, ...args] = process.argv.slice(2);
if (!command) {
	process.stderr.write("usage: without-mise-task.ts <command> [args…]\n");
	process.exit(2);
}
const run = spawnSync(command, args, { stdio: "inherit", env: withoutMiseTask(process.env) });
if (run.error) process.stderr.write(`could not run ${command}: ${run.error.message}\n`);
process.exit(run.status ?? 1);
