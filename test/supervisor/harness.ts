/**
 * Test harness for the supervisor: helmd with the supervisor plugin on a FakePiWorld, a Dispatch
 * client subscribed to every event, and helpers to connect as an agent or thread child.
 */

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { HelmClient } from "../../src/client/index.ts";
import type { Clock } from "../../src/daemon/clock.ts";
import type { DaemonContext, DaemonPlugin } from "../../src/daemon/context.ts";
import { createMemoryLogger, type RunningDaemon, startDaemon } from "../../src/daemon/index.ts";
import type { NetworkMonitorOptions } from "../../src/daemon/network.ts";
import {
	type Digests,
	type Scheduler,
	type Supervisor,
	type SupervisorPluginOptions,
	supervisorPlugin,
} from "../../src/daemon/supervisor/index.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import type { HelmConfigFile, HelmEvent } from "../../src/protocol/index.ts";
import type { ParamsOf, ResultOf } from "../../src/protocol/methods.ts";
import { testEnv, waitFor } from "../helpers.ts";

export interface Harness {
	home: string;
	daemon: RunningDaemon;
	client: HelmClient;
	events: HelmEvent[];
	world: FakePiWorld;
	supervisor: Supervisor;
	scheduler: Scheduler;
	digests: Digests;
	ctx: DaemonContext;
	logs: string[];
	/** helmd's clock (`ctx.clock`): the system clock, or the `ManualClock` passed to boot(). */
	clock: Clock;
	clients: HelmClient[];
	/** Connect as an agent or thread child of `threadId`. */
	child(role: "agent" | "thread", threadId: string): Promise<HelmClient>;
	/** Wait for an event matching `pred` (seen or future). */
	event<T extends HelmEvent["type"]>(
		type: T,
		pred?: (e: Extract<HelmEvent, { type: T }>) => boolean,
		timeoutMs?: number,
	): Promise<Extract<HelmEvent, { type: T }>>;
	eventsOf<T extends HelmEvent["type"]>(type: T): Array<Extract<HelmEvent, { type: T }>>;
	close(): Promise<void>;
}

export async function boot(
	home: string,
	options: {
		world?: FakePiWorld;
		config?: HelmConfigFile;
		plugin?: SupervisorPluginOptions;
		/** More plugins, after the supervisor. */
		plugins?: DaemonPlugin[];
		/** The connectivity monitor's probe and backoff (offline tests). */
		network?: Pick<NetworkMonitorOptions, "probe" | "backoffMs">;
		/**
		 * The role `client` signs in as. Default "dispatch" (a terminal Dispatch); "cli" when the
		 * test runs helmd's hosted Dispatch, which refuses to start beside a terminal one.
		 */
		clientRole?: "dispatch" | "cli";
		/** helmd's clock. Pass a `ManualClock` so timeouts fire only when the test advances it. */
		clock?: Clock;
		/** A restart's timeouts. */
		restartTimeouts?: { quietMs?: number; pauseMs?: number; stopMs?: number };
	} = {},
): Promise<Harness> {
	if (options.config) writeFileSync(join(home, "config.json"), JSON.stringify(options.config));
	const world = options.world ?? new FakePiWorld();
	let parts: { supervisor: Supervisor; scheduler: Scheduler; digests: Digests; ctx: DaemonContext } | undefined;
	const logger = createMemoryLogger();
	const daemon = await startDaemon({
		home,
		env: testEnv(home),
		plugins: [
			supervisorPlugin({
				extensionPath: null,
				htmlPreview: null,
				activityRunner: null,
				// Reports wake an idle agent at once unless a test opens the wake window itself.
				wakeWindowMs: 0,
				...options.plugin,
				onReady: (p) => {
					parts = p;
				},
			}),
			...(options.plugins ?? []),
		],
		logger,
		piChildFactory: world.factory,
		disposeTimeoutMs: 5000,
		...(options.network ? { network: options.network } : {}),
		...(options.clock ? { clock: options.clock } : {}),
		...(options.restartTimeouts ? { restartTimeouts: options.restartTimeouts } : {}),
	});
	if (!parts) throw new Error("supervisor did not start");
	const ready = parts;
	const client = await HelmClient.connect({
		socketPath: daemon.paths.socket,
		hello: { role: options.clientRole ?? "dispatch" },
		backoff: { initialMs: 20, maxMs: 100 },
	});
	const events: HelmEvent[] = [];
	await client.subscribe({ sinceSeq: 0 }, (e) => events.push(e));
	const clients: HelmClient[] = [client];
	const h: Harness = {
		home,
		daemon,
		client,
		events,
		world,
		...ready,
		logs: logger.lines,
		clock: ready.ctx.clock,
		clients,
		async child(role, threadId) {
			const c = await HelmClient.connect({
				socketPath: daemon.paths.socket,
				hello: { role, threadId, token: ready.ctx.tokens.issue(threadId) },
				reconnect: false,
			});
			clients.push(c);
			return c;
		},
		event(type, pred = () => true, timeoutMs = 3000) {
			return waitFor(() => events.find((e) => e.type === type && pred(e as never)) as never, timeoutMs);
		},
		eventsOf(type) {
			return events.filter((e) => e.type === type) as never;
		},
		async close() {
			for (const c of clients) await c.close().catch(() => undefined);
			await daemon.shutdown("test end");
		},
	};
	return h;
}

/** A responder that tells agent and thread children apart by HELM_ROLE. */
export function roleOf(child: { options: { env?: Record<string, string> } }): "agent" | "thread" | undefined {
	const role = child.options.env?.HELM_ROLE;
	return role === "agent" || role === "thread" ? role : undefined;
}

/** `thread.start`, then wait until the thread's worktree is made (`thread.start` answers before that). */
export async function startThread(
	h: Pick<Harness, "client">,
	params: ParamsOf<"thread.start">,
): Promise<ResultOf<"thread.start">> {
	const { thread, delivery } = await h.client.request("thread.start", params);
	let now = thread;
	await waitFor(async () => {
		now = (await h.client.request("thread.get", { threadId: thread.id })).thread;
		return now.worktreePending === undefined || now.state !== "idle";
	});
	return { thread: now, delivery };
}
