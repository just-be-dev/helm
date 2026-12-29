/**
 * The one-call router's pre-started Pi child. A cold `pi --mode rpc` takes ~0.8 s to start, about
 * as long as the routing answer itself (measured 2026-12-06: start ~0.8 s, answer ~1.0 s). So
 * helmd keeps one child started and idle with the routing system prompt and model, and each call
 * takes it: the prompt goes out at once, and a new spare starts while the model answers.
 *
 * Each child answers exactly one prompt and is stopped, as the cold runner does: no session
 * grows, nothing leaks from one message into the next. A spare that no longer fits (the model,
 * the Pi command or its flags changed) or that died while idle is stopped and the call runs cold.
 */

import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PiChild, PiChildFactory } from "../../pi-child/types.ts";
import { parseModelRef } from "../../protocol/config.ts";
import { ENV } from "../../protocol/env.ts";
import { settleWithin, withTimeout } from "../supervisor/util.ts";
import { type ModelAnswer, type ModelCall, ONE_CALL_PI_ARGS } from "../work/summarize.ts";

export interface WarmLaunch {
	/** The Pi command. */
	command: string;
	extraArgs: readonly string[];
	/** "provider/id". */
	model: string;
	system: string;
}

interface Spare {
	key: string;
	child: PiChild;
	sessionFile: string;
	/** Settles true when started, false when the start failed. */
	ready: Promise<boolean>;
}

function keyOf(launch: WarmLaunch): string {
	return JSON.stringify([launch.command, launch.extraArgs, launch.model, launch.system]);
}

export class WarmRunner {
	private readonly factory: PiChildFactory;
	private readonly name: string;
	private spare: Spare | undefined;
	private closed = false;
	/** Calls that took a started spare / ran cold (tests, logs). */
	warmCalls = 0;
	coldCalls = 0;

	constructor(factory: PiChildFactory, name: string) {
		this.factory = factory;
		this.name = name;
	}

	/** Have a spare for `launch` starting or started (no-op when one fits). */
	prewarm(launch: WarmLaunch): void {
		if (this.closed) return;
		const key = keyOf(launch);
		if (this.spare && this.spare.key === key && this.spare.child.status !== "exited") return;
		this.discard();
		try {
			const spare = this.launch(launch, key);
			if (spare) this.spare = spare;
		} catch {
			// It cannot start (no extension for the login): the next call says why.
		}
	}

	/** One prompt: on the spare when it fits, else on a cold child; then start the next spare. */
	async run(
		launch: WarmLaunch,
		call: Pick<ModelCall, "prompt">,
		signal: AbortSignal,
		timeoutMs: number,
	): Promise<ModelAnswer> {
		const key = keyOf(launch);
		let taken: Spare | undefined;
		if (this.spare && this.spare.key === key && this.spare.child.status !== "exited") {
			taken = this.spare;
			this.spare = undefined;
		} else this.discard();
		if (taken) this.warmCalls++;
		else {
			this.coldCalls++;
			taken = this.launch(launch, key);
			if (!taken) throw new Error(`router model "${launch.model}" is not "provider/id"`);
		}
		// The next message should not wait for a start either.
		this.prewarm(launch);
		const { child, sessionFile } = taken;
		const onAbort = (): void => {
			void child.stop({ timeoutMs: 1000 }).catch(() => undefined);
		};
		signal.addEventListener("abort", onAbort, { once: true });
		try {
			const started = await withTimeout(taken.ready, timeoutMs, "Pi did not start in time");
			if (!started) throw new Error("Pi did not start");
			if (signal.aborted) throw new Error("aborted");
			await child.prompt(call.prompt);
			const run = await child.waitForSettled(timeoutMs);
			if (!run) throw new Error("the router model did not answer in time");
			if (run.stopReason === "error" || run.aborted)
				throw new Error(run.errorMessage ?? (run.aborted ? "aborted" : "the model failed"));
			return { text: run.text, costUsd: run.usage.costUsd };
		} finally {
			signal.removeEventListener("abort", onAbort);
			await settleWithin(
				child.stop({ timeoutMs: 2000 }).catch(() => undefined),
				5000,
			);
			rmSync(sessionFile, { force: true });
		}
	}

	/** Drop the spare: it was started on a login that changed. */
	reset(): void {
		this.discard();
	}

	close(): void {
		this.closed = true;
		this.discard();
	}

	private launch(launch: WarmLaunch, key: string): Spare | undefined {
		const model = parseModelRef(launch.model);
		if (!model) return undefined;
		const sessionFile = join(
			tmpdir(),
			`helm-router-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.jsonl`,
		);
		const child = this.factory({
			sessionFile,
			cwd: tmpdir(),
			model,
			thinking: "off",
			env: { [ENV.role]: "" },
			command: launch.command,
			extraArgs: [...ONE_CALL_PI_ARGS, ...launch.extraArgs],
			appendSystemPrompt: [launch.system],
			name: this.name,
		});
		const ready = child.start().then(
			() => true,
			() => false,
		);
		return { key, child, sessionFile, ready };
	}

	private discard(): void {
		const spare = this.spare;
		this.spare = undefined;
		if (!spare) return;
		void spare.child
			.stop({ timeoutMs: 1000 })
			.catch(() => undefined)
			.finally(() => rmSync(spare.sessionFile, { force: true }));
	}
}
