/**
 * The computer-use gate (docs/DESIGN.md "Computer use"): every `mcp__computer__*` call (cua-driver)
 * except `get_guide` needs helmd's screen lease. Before such a call this `tool_call` handler asks
 * `computer.acquire`; when helmd opens an approval card it waits for the user's answer
 * (`computer.changed`), and blocks the call with helmd's reason when the answer is no, another
 * thread holds the screen, or cua-driver still needs setting up. Screenshots count: they send the
 * screen to the model provider.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	COMPUTER_APPROVAL_MINUTES,
	COMPUTER_TOOL_PREFIX,
	type ComputerAcquireParams,
	type ComputerAcquireResult,
	needsScreenLease,
} from "../../protocol/computer.ts";
import type { HelmEvent } from "../../protocol/events.ts";
import type { EventsSubscribeParams } from "../../protocol/methods.ts";

/** What the gate needs of `HelmClient`. */
export interface ComputerGateClient {
	request(method: "computer.acquire", params: ComputerAcquireParams): Promise<ComputerAcquireResult>;
	subscribe(params: EventsSubscribeParams, onEvent: (event: HelmEvent) => void): Promise<unknown>;
}

export type GateDecision = { ok: true } | { ok: false; reason: string };

/** How long one call waits for the card before it gives up (helmd drops the card by then). */
const WAIT_MS = (COMPUTER_APPROVAL_MINUTES + 1) * 60_000;

/** The gate's logic, without Pi: `check(tool, signal)` says whether the call may run. */
export function computerGate(client: () => Promise<ComputerGateClient>, waitMs = WAIT_MS) {
	/** Cards something happened to (granted, denied, dropped), with the waiters on each. */
	const settled = new Set<string>();
	const waiters = new Map<string, Set<() => void>>();
	let subscribed: Promise<unknown> | undefined;

	const onEvent = (event: HelmEvent) => {
		if (event.type !== "computer.changed" || !event.itemId || event.change === "requested") return;
		settled.add(event.itemId);
		if (settled.size > 200) settled.delete(settled.values().next().value as string);
		for (const wake of waiters.get(event.itemId) ?? []) wake();
	};

	const waitFor = (itemId: string, signal: AbortSignal | undefined): Promise<"settled" | "aborted" | "timeout"> =>
		new Promise((resolve) => {
			if (settled.has(itemId)) return resolve("settled");
			if (signal?.aborted) return resolve("aborted");
			const set = waiters.get(itemId) ?? new Set();
			waiters.set(itemId, set);
			const done = (how: "settled" | "aborted" | "timeout") => {
				clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
				set.delete(wake);
				if (set.size === 0) waiters.delete(itemId);
				resolve(how);
			};
			const wake = () => done("settled");
			const onAbort = () => done("aborted");
			const timer = setTimeout(() => done("timeout"), waitMs);
			set.add(wake);
			signal?.addEventListener("abort", onAbort, { once: true });
		});

	return {
		async check(tool: string, signal?: AbortSignal): Promise<GateDecision> {
			const c = await client();
			subscribed ??= c.subscribe({ types: ["computer.changed"] }, onEvent).catch((error) => {
				subscribed = undefined;
				throw error;
			});
			await subscribed;
			let result = await c.request("computer.acquire", { tool });
			if (result.status === "pending" && result.itemId) {
				const how = await waitFor(result.itemId, signal);
				if (how === "aborted") return { ok: false, reason: "The run was stopped while waiting for the user." };
				if (how === "timeout")
					return {
						ok: false,
						reason: "The user did not answer the computer-use request in time. Carry on without it.",
					};
				result = await c.request("computer.acquire", { tool, noNewRequest: true });
			}
			if (result.status === "granted") return { ok: true };
			if (result.status === "none")
				return { ok: false, reason: "The computer-use request was dropped unanswered. Carry on without it." };
			return { ok: false, reason: result.message ?? `Computer use is not available (${result.status}).` };
		},
	};
}

/** Register the gate on a Helm session (agent, thread or Orchestrator: only a thread's call can pass). */
export function registerComputerGate(pi: ExtensionAPI, helm: { client: () => Promise<ComputerGateClient> }): void {
	const gate = computerGate(() => helm.client());
	pi.on("tool_call", async (event, ctx) => {
		if (!needsScreenLease(event.toolName)) return;
		const tool = event.toolName.slice(COMPUTER_TOOL_PREFIX.length);
		try {
			const decision = await gate.check(tool, ctx.signal);
			if (decision.ok) return;
			return { block: true, reason: decision.reason };
		} catch (error) {
			return {
				block: true,
				reason: `Computer use is unavailable: ${error instanceof Error ? error.message : String(error)}`,
			};
		}
	});
}
