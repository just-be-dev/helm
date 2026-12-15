/**
 * helmd plugin: this machine's identity (`~/.helm/machine.json`, created on first start) and
 * `machine.get`.
 */

import { ensureMachine, type EnsureMachineOptions } from "../../store/machine.ts";
import type { DaemonPlugin } from "../context.ts";

export function machinePlugin(options: EnsureMachineOptions = {}): DaemonPlugin {
	return (ctx) => {
		const machine = ensureMachine(ctx.paths.machine, options);
		ctx.handlers.register("machine.get", () => ({ machine: ensureMachine(ctx.paths.machine, options) }));
		ctx.log.info(`machine ${machine.id} (${machine.name})`);
		return undefined;
	};
}

export const defaultMachinePlugin: DaemonPlugin = machinePlugin();
