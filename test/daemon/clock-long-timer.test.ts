import assert from "node:assert/strict";
import { it } from "node:test";
import { MAX_TIMER_MS, systemClock } from "../../src/daemon/clock.ts";

it("systemClock: a timeout past Node's 32-bit limit does not fire at once", async () => {
	const warnings: string[] = [];
	const onWarning = (w: Error) => warnings.push(w.name);
	process.on("warning", onWarning);
	let fired = false;
	const timer = systemClock.setTimeout(() => {
		fired = true;
	}, MAX_TIMER_MS * 40);
	await new Promise((r) => setTimeout(r, 30));
	timer.clear();
	process.off("warning", onWarning);
	assert.equal(fired, false);
	assert.deepEqual(warnings, []);
});
