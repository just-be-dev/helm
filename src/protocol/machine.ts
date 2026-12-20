/**
 * Machine identity (portable agents, P0-3): which computer this helmd runs on. Stored in
 * `~/.helm/machine.json`, created on helmd's first start and never synced (each machine has its own).
 * Leases, profile machine policies and the state repo name machines by `id`.
 */

import * as Schema from "effect/Schema";
import { MutableStruct } from "./schema.ts";

export const Machine = MutableStruct({
	/** Stable slug (from the hostname at creation, suffixed `-2`, `-3`… on collision). Never changes. */
	id: Schema.String,
	/** Display name; starts as the hostname and may be renamed without changing `id`. */
	name: Schema.String,
	/** `process.platform` at creation (`darwin`, `linux`, …). */
	platform: Schema.String,
	/** ISO timestamp. */
	createdAt: Schema.String,
	/**
	 * The `helm-iroh` sidecar's node id (its public key), set once the sidecar has started here. Peers
	 * read it from `machines/<id>.json` to know whom to serve (DESIGN.md "Machine-to-machine transfer").
	 */
	irohNodeId: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "Machine" });
export interface Machine extends Schema.Schema.Type<typeof Machine> {}

export const MachineGetParams = MutableStruct({}).annotate({ identifier: "MachineGetParams" });
export interface MachineGetParams extends Schema.Schema.Type<typeof MachineGetParams> {}

export const MachineGetResult = MutableStruct({ machine: Machine }).annotate({ identifier: "MachineGetResult" });
export interface MachineGetResult extends Schema.Schema.Type<typeof MachineGetResult> {}
