/**
 * How the artifact handlers and the mail plugin reach the transfer plugin's remote Drive reads per
 * daemon context, without importing it (as `mail/gate.ts` does for the mail service).
 */

import type { DaemonContext } from "../context.ts";

/** What a holder sends back for a Drive file another machine asked for. */
export interface DriveServed {
	hash: string;
	format: "raw" | "hashseq";
	size: number;
	/** The holder's sidecar node id. */
	nodeId: string;
	/** Direct address hints (peers on one host: tests). */
	addrs?: string[];
}

export interface RemoteDrive {
	/** The machine holding `agentId`'s Drive when that is not this one; undefined when it is here. */
	holder(agentId: string): string | undefined;
	/** `transfer.fetch`: the file at `path` (Drive-relative) of a remote agent, as a local cached path. */
	fetch(agentId: string, path: string): Promise<string>;
	/** The holder's side: import a file of a Drive here for `node` (the asking machine's sidecar). */
	serve(agentId: string, path: string, node: string | undefined): Promise<DriveServed>;
}

const drives = new WeakMap<DaemonContext, RemoteDrive>();

/** Remote Drive reads of a running helmd; undefined without the transfer plugin. */
export function remoteDrive(ctx: DaemonContext): RemoteDrive | undefined {
	return drives.get(ctx);
}

export function setRemoteDrive(ctx: DaemonContext, value: RemoteDrive | undefined): void {
	if (value) drives.set(ctx, value);
	else drives.delete(ctx);
}
