/**
 * helmd plugin: machine-to-machine transfer (`service.ts`) and its `helm-iroh` sidecar
 * (`sidecar.ts`). Inert without a state remote (the lease plugin's `local` mode); without a built
 * sidecar binary, `transfer.list` says so and sending or accepting fails with `Unavailable`.
 */

import { join } from "node:path";
import { ensureMachine } from "../../store/machine.ts";
import type { DaemonPlugin } from "../context.ts";
import { leaseService } from "../lease/gate.ts";
import { mailService } from "../mail/gate.ts";
import { setRemoteDrive } from "./gate.ts";
import { SidecarBuilder } from "./build.ts";
import { TransferService } from "./service.ts";
import { checkoutRoot, ProcessSidecar, resolveSidecarBinary, type Sidecar } from "./sidecar.ts";

export interface TransferPluginOptions {
	/**
	 * Environment for git and for the sidecar (`HELM_IROH_BIN`: its binary; `HELM_IROH=off`: none,
	 * as in tests that do not test it); default `process.env`.
	 */
	env?: NodeJS.ProcessEnv;
	pollMs?: number;
	/** The sidecar binary (default: `HELM_IROH_BIN`, else this checkout's `sidecar/target`). */
	binary?: string;
	/** Build the sidecar when its binary is missing or stale (default true; off with `binary` or `HELM_IROH_BIN`). */
	autoBuild?: boolean;
	/** Run the sidecar without relays or address lookup, and put its addresses in offers (tests on one host). */
	local?: boolean;
	/** Starts a sidecar instead of the `helm-iroh` process (tests: `FakeSidecar`). */
	sidecar?: (home: string) => Sidecar;
	/** Called with the service once it runs (tests). */
	onService?: (service: TransferService | undefined) => void;
}

export function transferPlugin(options: TransferPluginOptions = {}): DaemonPlugin {
	return async (ctx) => {
		const env = options.env ?? process.env;
		const log = ctx.log.child("transfer");
		const machine = ensureMachine(ctx.paths.machine);
		const off = env.HELM_IROH === "off" && !options.binary;
		const fixed = options.binary ?? env.HELM_IROH_BIN;
		// Built by helmd itself when it runs from a checkout (macOS and Linux): see build.ts.
		const root = fixed || off || options.sidecar || options.autoBuild === false ? undefined : checkoutRoot();
		const builder = root
			? new SidecarBuilder({
					root,
					logPath: join(ctx.paths.runDir, "helm-iroh-build.log"),
					log,
					now: () => ctx.clock.now(),
				})
			: undefined;
		const given = options.sidecar;
		const sidecar: (() => Sidecar | undefined) | undefined = given
			? () => given(ctx.paths.home)
			: off
				? undefined
				: () => {
						const binary = fixed ?? resolveSidecarBinary(env);
						if (!binary) return undefined;
						return new ProcessSidecar({
							binary,
							dir: join(ctx.paths.home, "iroh"),
							local: options.local ?? false,
							log,
						});
					};
		const service = new TransferService({
			state: { home: ctx.paths.home, env, machine },
			machinePath: ctx.paths.machine,
			ledgerPath: join(ctx.paths.runDir, "transfers.json"),
			sidecar,
			...(builder ? { maintain: () => builder.maintain(), buildStatus: () => builder.status() } : {}),
			sidecarMissing: off ? "turned off (HELM_IROH=off)" : "helm-iroh is not built here: run mise run sidecar:build",
			shared: () => leaseService(ctx)?.getMode() === "shared",
			clock: ctx.clock,
			log,
			publish: (event) => {
				ctx.publish(event);
			},
			...(options.pollMs !== undefined ? { pollMs: options.pollMs } : {}),
			...(options.local ? { addrHints: true } : {}),
			drivePath: (agentId) => ctx.store.agentPaths(agentId).drive,
			holderOf: (agentId) => {
				const view = leaseService(ctx)?.view(agentId);
				return view?.role === "viewer" && view.lease && !view.lease.released ? view.lease.holder : undefined;
			},
			askDrive: () => {
				const mail = mailService(ctx);
				return mail ? (agentId, holder, path, node) => mail.askDrive(agentId, holder, path, node) : undefined;
			},
		});

		ctx.handlers.register("transfer.send", async (params) => {
			const offer = await service.send(params);
			return { id: offer.id, offer };
		});
		ctx.handlers.register("transfer.list", (params) => ({
			transfers: service.list(params),
			sidecar: service.sidecarState(),
		}));
		ctx.handlers.register("transfer.accept", async (params) => ({
			offer: await service.accept(params.id, params.replace ?? false),
		}));
		ctx.handlers.register("transfer.reject", async (params) => ({ offer: await service.reject(params.id) }));
		ctx.handlers.register("transfer.fetch", (params) => service.fetchDrive(params.agent, params.path));
		setRemoteDrive(ctx, {
			holder: (agentId) => service.driveHolder(agentId),
			fetch: async (agentId, path) => (await service.fetchDrive(agentId, path)).path,
			serve: (agentId, path, node) => service.serveDrive(agentId, path, node),
		});

		service.start();
		options.onService?.(service);
		return async () => {
			setRemoteDrive(ctx, undefined);
			options.onService?.(undefined);
			await service.stop();
		};
	};
}

export const defaultTransferPlugin: DaemonPlugin = transferPlugin();
