/**
 * The screen lease (docs/DESIGN.md "Computer use"): which thread may drive the user's computer
 * through cua-driver (the `computer` MCP server), one thread at a time.
 *
 * - `computer.acquire` (the thread's `tool_call` gate, before every `mcp__computer__*` call but
 *   `get_guide`): `granted` when the caller holds the lease; else `busy` (another thread holds it),
 *   `denied` (the user said no, or stopped it, for this run), `setup` (cua-driver missing or lacking
 *   its macOS grants: a setup command card is proposed) or `pending` with a new approval card
 *   (`DigestItem.computer`, "Allow for 15 min" / "Deny").
 * - `needsYou.answer` on an approval card (the user only) grants or denies; the card leaves the list
 *   and `computer.changed` tells the waiting gate. Other items go to the handler before this one.
 * - The lease ends when its time is up, when the holder's run ends (any state but `running`), on
 *   `computer.release`, and on `computer.stop` (the app's Stop chip), which also runs
 *   `cua-driver revoke --all` and denies the rest of that run. It lives in memory only: a helmd
 *   restart ends it, and leftover cards are dropped at start.
 * - `computer.enable` adds or removes the `computer` server in an agent's MCP layer (`agent.mcp`).
 */

import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	COMPUTER_ALLOW,
	COMPUTER_APPROVAL_MINUTES,
	COMPUTER_DENY,
	COMPUTER_LEASE_MINUTES,
	COMPUTER_SERVER,
	type ComputerAcquireResult,
	type ComputerChange,
	CUA_DRIVER_INSTALL_COMMAND,
	CUA_DRIVER_VERSION,
	type CuaDriverStatus,
	computerMcpServer,
	cuaDriverGrantCommand,
	type ScreenLease,
	type ScreenRequest,
} from "../../protocol/computer.ts";
import { forbidden, invalidParams, invalidState, notFound } from "../../protocol/errors.ts";
import type { NeedsYouAnswerResult } from "../../protocol/methods.ts";
import type { CommandProposal, DigestItem, NeedsYouAnswer, Thread } from "../../protocol/model.ts";
import { formatClock } from "../../protocol/time.ts";
import { newDigestItemId } from "../../store/digest.ts";
import type { ClockTimer } from "../clock.ts";
import type { DaemonContext, DaemonPlugin } from "../context.ts";
import { actsHere } from "../lease/gate.ts";
import type { HandlerContext } from "../registry.ts";
import { askedFrom, digestsOf } from "../supervisor/digests.ts";
import { checkNeedsYouAnswer } from "../supervisor/handlers.ts";
import { type CuaDriver, findCuaDriver, systemCuaDriver } from "./driver.ts";

export interface ComputerPluginOptions {
	/** cua-driver; tests pass a fake. Default: the real binary (`findCuaDriver`). */
	driver?: CuaDriver;
}

interface Pending extends ScreenRequest {
	timer: ClockTimer;
}

/** Thread states in which a run is over. */
const RUNNING: ReadonlySet<Thread["state"]> = new Set(["running"]);

export function computerPlugin(options: ComputerPluginOptions = {}): DaemonPlugin {
	return (ctx: DaemonContext) => {
		const store = ctx.store;
		const reg = ctx.handlers;
		const driver = options.driver ?? systemCuaDriver();
		const digests = digestsOf(ctx);
		if (!digests) {
			ctx.log.warn("computer: no supervisor digests; computer.* stay unimplemented");
			return () => undefined;
		}

		let lease: (ScreenLease & { timer: ClockTimer }) | undefined;
		/** Open approval cards, by item id. */
		const pending = new Map<string, Pending>();
		/** Threads the user denied (or stopped) for the rest of their current run. */
		const denied = new Set<string>();
		/** Open setup cards, by agent id. */
		const setupCards = new Map<string, string>();

		const iso = (ms: number) => new Date(ms).toISOString();
		const view = (l: ScreenLease): ScreenLease => {
			const { timer: _t, ...rest } = l as ScreenLease & { timer?: ClockTimer };
			return { ...rest };
		};
		const announce = (change: ComputerChange, threadId: string, extra: { agentId?: string; itemId?: string } = {}) => {
			ctx.publish({
				type: "computer.changed",
				change,
				threadId,
				...extra,
				...(lease ? { lease: view(lease) } : {}),
			});
		};

		const endLease = (change: "released" | "expired" | "stopped"): ScreenLease | undefined => {
			if (!lease) return undefined;
			const ended = view(lease);
			lease.timer.clear();
			lease = undefined;
			ctx.log.info(`computer: ${ended.threadId} lease ${change}`);
			announce(change, ended.threadId, { agentId: ended.agentId });
			return ended;
		};

		const dropCard = (itemId: string, change: "dropped" | "denied" = "dropped"): void => {
			const entry = pending.get(itemId);
			if (!entry) return;
			entry.timer.clear();
			pending.delete(itemId);
			digests.closeItem(entry.agentId, itemId, true);
			announce(change, entry.threadId, { agentId: entry.agentId, itemId });
		};

		/** The caller's own thread (a thread's gate asks only for itself). */
		const ownThread = (h: HandlerContext, threadId: string | undefined): Thread => {
			const own = h.conn.threadId;
			if (!own) throw forbidden("only an agent's or a thread's session can use the computer");
			if (threadId !== undefined && threadId !== own) throw forbidden("a thread may only ask for itself");
			const thread = store.getThread(own);
			if (!thread) throw notFound(`thread ${own}`);
			return thread;
		};

		const until = formatClock;

		/** A setup command card for the thread's agent (one at a time per agent). */
		const proposeSetup = (thread: Thread, status: CuaDriverStatus): string => {
			const open = setupCards.get(thread.agentId);
			if (open && store.getDigest(thread.agentId).needsYou.some((i) => i.id === open)) return open;
			const now = iso(ctx.clock.now());
			const command: CommandProposal = {
				command: status.installed && status.path ? cuaDriverGrantCommand(status.path) : CUA_DRIVER_INSTALL_COMMAND,
				why: status.installed
					? `${status.problem ?? "cua-driver is not ready"}. This opens CuaDriver.app's permission prompts: switch on Accessibility and Screen Recording for it.`
					: `Computer use needs cua-driver ${CUA_DRIVER_VERSION}. This installs it into ~/.local/bin, then opens CuaDriver.app's permission prompts: switch on Accessibility and Screen Recording for it.`,
				shell: "bash",
				cwd: homedir(),
				shareOutput: true,
				proposedBy: thread.id,
				proposedAt: now,
			};
			const item: DigestItem = {
				id: newDigestItemId(),
				text: status.installed ? "Grant cua-driver its macOS permissions" : "Install cua-driver for computer use",
				askedAt: now,
				command,
			};
			if (thread.role === "thread") item.threadId = thread.id;
			const source = askedFrom(ctx, thread.id);
			if (source) item.source = source;
			const digest = digests.addCommandItem(thread.agentId, item);
			const stored = digest.needsYou.find((i) => i.id === item.id) ?? item;
			ctx.publish({
				type: "command.changed",
				agentId: thread.agentId,
				threadId: thread.id,
				itemId: item.id,
				phase: "proposed",
				command: stored.command!,
			});
			setupCards.set(thread.agentId, item.id);
			return item.id;
		};

		const openCard = (thread: Thread, tool: string | undefined): string => {
			const now = ctx.clock.now();
			const who = thread.name || thread.id;
			const item: DigestItem = {
				id: newDigestItemId(),
				text: `${who} wants to use your computer${tool ? ` (${tool})` : ""}`,
				threadId: thread.id,
				options: [{ label: COMPUTER_ALLOW }, { label: COMPUTER_DENY }],
				allowText: false,
				context: `It sees your screen and acts in your apps through cua-driver, your logged-in Chrome included, for ${COMPUTER_LEASE_MINUTES} minutes or until its run ends. Stop ends it at once.`,
				askedAt: iso(now),
				computer: { threadId: thread.id, ...(tool ? { tool } : {}) },
			};
			const source = askedFrom(ctx, thread.id);
			if (source) item.source = source;
			digests.addCommandItem(thread.agentId, item);
			const timer = ctx.clock.setTimeout(() => dropCard(item.id), COMPUTER_APPROVAL_MINUTES * 60_000);
			pending.set(item.id, { threadId: thread.id, agentId: thread.agentId, itemId: item.id, askedAt: iso(now), timer });
			announce("requested", thread.id, { agentId: thread.agentId, itemId: item.id });
			return item.id;
		};

		const current = (): ScreenLease | undefined => {
			if (lease && Date.parse(lease.expiresAt) <= ctx.clock.now()) endLease("expired");
			return lease ? view(lease) : undefined;
		};

		reg.register("computer.acquire", async (params, h): Promise<ComputerAcquireResult> => {
			const thread = ownThread(h, params.threadId);
			if (!RUNNING.has(thread.state)) throw invalidState(`thread ${thread.id} is ${thread.state}`);
			const tool = typeof params.tool === "string" && params.tool.trim() ? params.tool.trim() : undefined;
			const held = current();
			if (held?.threadId === thread.id) return { status: "granted", lease: held };
			if (denied.has(thread.id))
				return {
					status: "denied",
					message:
						"The user did not allow computer use for this run (denied or stopped). Do not retry; carry on without it or ask your agent.",
				};
			if (held)
				return {
					status: "busy",
					holder: held,
					message: `Another thread (${held.threadName ?? held.threadId}) is using the computer until ${until(held.expiresAt)}. Try again later, or carry on without it.`,
				};
			for (const p of pending.values())
				if (p.threadId === thread.id)
					return {
						status: "pending",
						itemId: p.itemId,
						message: "Waiting for the user to allow computer use.",
					};
			if (params.noNewRequest === true) return { status: "none" };
			const status = await driver.status();
			if (!status.ready) {
				const itemId = proposeSetup(thread, status);
				return {
					status: "setup",
					itemId,
					message: `Computer use is not set up: ${status.problem ?? "cua-driver is not ready"}. A setup command was proposed to the user; you will be told when it ran. Do not retry until then.`,
				};
			}
			const itemId = openCard(thread, tool);
			return { status: "pending", itemId, message: "Waiting for the user to allow computer use." };
		});

		reg.register("computer.release", (params, h) => {
			const thread = ownThread(h, params.threadId);
			if (lease?.threadId !== thread.id) return { released: false };
			endLease("released");
			return { released: true };
		});

		reg.register("computer.stop", async () => {
			const ended = lease ? view(lease) : undefined;
			if (ended) denied.add(ended.threadId);
			for (const p of [...pending.values()]) {
				denied.add(p.threadId);
				dropCard(p.itemId, "denied");
			}
			endLease("stopped");
			const revoked = await driver.revokeAll();
			if (!revoked.ok) ctx.log.warn(`computer: cua-driver revoke --all failed: ${revoked.error ?? "?"}`);
			return {
				...(ended ? { lease: ended } : {}),
				revoked: revoked.ok,
				...(revoked.error ? { error: revoked.error } : {}),
			};
		});

		const enabledFor = (): string[] =>
			store
				.listAgents()
				.filter((a) => {
					const mcp = a.pi?.mcp;
					return Boolean(mcp?.add?.[COMPUTER_SERVER]) && !mcp?.disable?.includes(COMPUTER_SERVER);
				})
				.map((a) => a.id);

		reg.register("computer.status", async (params) => {
			const held = current();
			return {
				...(held ? { lease: held } : {}),
				pending: [...pending.values()].map(({ timer: _t, ...p }) => p),
				...(params.driver === true ? { driver: await driver.status() } : {}),
				enabledFor: enabledFor(),
				pinnedVersion: CUA_DRIVER_VERSION,
				installCommand: CUA_DRIVER_INSTALL_COMMAND,
			};
		});

		reg.register("computer.enable", async (params, h) => {
			if (typeof params.agentId !== "string" || !params.agentId) throw invalidParams("agentId is required");
			if (typeof params.enabled !== "boolean") throw invalidParams("enabled must be true or false");
			const agentMcp = reg.get("agent.mcp");
			if (!agentMcp) throw invalidState("agent.mcp is not available");
			const command = findCuaDriver() ?? join(homedir(), ".local", "bin", "cua-driver");
			const server = computerMcpServer(command);
			await agentMcp(
				params.enabled
					? { agentId: params.agentId, add: { [COMPUTER_SERVER]: server }, enable: [COMPUTER_SERVER] }
					: { agentId: params.agentId, remove: [COMPUTER_SERVER] },
				h,
			);
			return {
				agentId: params.agentId,
				enabled: params.enabled,
				...(params.enabled ? { server } : {}),
				driver: await driver.status(),
			};
		});

		const previousAnswer = reg.get("needsYou.answer");
		reg.register(
			"needsYou.answer",
			async (params, h) => {
				const entry = typeof params.itemId === "string" ? pending.get(params.itemId) : undefined;
				if (!entry) {
					if (!previousAnswer) throw notFound(`needs-you item ${params.itemId}`);
					return (await previousAnswer(params, h)) as NeedsYouAnswerResult;
				}
				if (params.agentId !== undefined && params.agentId !== entry.agentId)
					throw notFound(`needs-you item ${params.itemId} of agent ${params.agentId}`);
				if (h.conn.role === "agent" || h.conn.role === "thread")
					throw forbidden("computer use is allowed by the user only");
				const item = store.getDigest(entry.agentId).needsYou.find((i) => i.id === params.itemId);
				if (!item?.computer) throw notFound(`needs-you item ${params.itemId}`);
				const answer = checkNeedsYouAnswer(item, params.option, params.text);
				const allow = answer.option === COMPUTER_ALLOW;
				const held = current();
				if (allow && held && held.threadId !== entry.threadId)
					throw invalidState(
						`${held.threadName ?? held.threadId} is using the computer until ${until(held.expiresAt)}; stop it first`,
					);
				const messageId = params.messageId || `a-${randomUUID()}`;
				const recorded: NeedsYouAnswer = { ...answer, answeredAt: iso(ctx.clock.now()), messageId };
				if (h.conn.clientName) recorded.by = h.conn.clientName;
				const answered: DigestItem = { ...item, answer: recorded };
				entry.timer.clear();
				pending.delete(entry.itemId);
				const digest = digests.closeItem(entry.agentId, item.id, false, answered) ?? store.getDigest(entry.agentId);
				if (allow) {
					const now = ctx.clock.now();
					const expiresAt = now + COMPUTER_LEASE_MINUTES * 60_000;
					const thread = store.getThread(entry.threadId);
					lease = {
						threadId: entry.threadId,
						agentId: entry.agentId,
						...(thread?.name ? { threadName: thread.name } : {}),
						grantedAt: iso(now),
						expiresAt: iso(expiresAt),
						itemId: entry.itemId,
						timer: ctx.clock.setTimeout(() => endLease("expired"), expiresAt - now),
					};
					ctx.log.info(`computer: ${entry.threadId} holds the screen until ${iso(expiresAt)}`);
					announce("granted", entry.threadId, { agentId: entry.agentId, itemId: entry.itemId });
				} else {
					denied.add(entry.threadId);
					announce("denied", entry.threadId, { agentId: entry.agentId, itemId: entry.itemId });
				}
				return {
					agentId: entry.agentId,
					item: answered,
					digest,
					send: { agentId: entry.agentId, threadId: entry.threadId, messageId, delivery: "started" },
				};
			},
			{ replace: true },
		);

		const off = ctx.onEvent((event) => {
			if (event.type === "thread.state" && !RUNNING.has(event.state)) {
				// The run is over: its lease, cards and denial go with it.
				denied.delete(event.threadId);
				if (lease?.threadId === event.threadId) endLease("released");
				for (const p of [...pending.values()]) if (p.threadId === event.threadId) dropCard(p.itemId);
			} else if (event.type === "digest.changed") {
				// A card taken off by someone else (dropped in the app): forget it.
				const ids = new Set(event.digest.needsYou.map((i) => i.id));
				for (const [itemId, p] of pending) {
					if (p.agentId !== event.agentId || ids.has(itemId)) continue;
					p.timer.clear();
					pending.delete(itemId);
					announce("dropped", p.threadId, { agentId: p.agentId, itemId });
				}
				const setup = setupCards.get(event.agentId);
				if (setup && !ids.has(setup)) setupCards.delete(event.agentId);
			} else if (event.type === "daemon.started") {
				// Cards of an earlier helmd: its gates are gone with it.
				for (const agent of store.listAgents()) {
					if (!actsHere(ctx, agent.id)) continue;
					for (const item of store.getDigest(agent.id).needsYou) {
						if (item.computer && !pending.has(item.id)) digests.closeItem(agent.id, item.id, true);
					}
				}
			}
		});

		return () => {
			off();
			lease?.timer.clear();
			lease = undefined;
			for (const p of pending.values()) p.timer.clear();
			pending.clear();
		};
	};
}

export const defaultComputerPlugin: DaemonPlugin = computerPlugin();
