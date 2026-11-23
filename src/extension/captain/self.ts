/**
 * Who this child is: its thread, its captain, and the Drive. Used by the captain and crew modules
 * to build their system prompt additions.
 *
 * The source is helmd (`hello`'s `self`, refreshed with `captain.get` / `thread.get` so edits to
 * the captain show up on the next run). When helmd cannot be reached, the files helmd wrote are
 * read directly (other processes may read Helm state), so a prompt is never left without its
 * role.
 */

import type { HelmEnv } from "../../protocol/env.ts";
import type { Captain, Thread } from "../../protocol/model.ts";
import { readJson } from "../../store/fs.ts";
import { captainPaths, type HelmPaths, threadJsonPath } from "../../store/paths.ts";
import type { HelmExtension } from "../context.ts";

export interface SelfInfo {
	thread: Thread;
	captain: Captain;
	drivePath: string;
	/** Where the information came from. */
	source: "helmd" | "files";
}

type SelfSource = Pick<HelmExtension, "client" | "env" | "paths">;

/** Read the child's thread and captain from helmd, falling back to the files on disk. */
export async function loadSelf(helm: SelfSource): Promise<SelfInfo | undefined> {
	try {
		const client = await helm.client();
		const self = client.hello.self;
		if (self) {
			let captain = self.captain;
			let thread = self.thread;
			// Fresh copies: the user may have changed the captain since this process connected.
			const [freshCaptain, freshThread] = await Promise.allSettled([
				client.request("captain.get", { captainId: self.captain.id }),
				client.request("thread.get", { threadId: self.thread.id }),
			]);
			if (freshCaptain.status === "fulfilled") captain = freshCaptain.value.captain;
			if (freshThread.status === "fulfilled") thread = freshThread.value.thread;
			return { thread, captain, drivePath: self.drivePath, source: "helmd" };
		}
	} catch {
		// fall through to the files
	}
	return loadSelfFromFiles(helm.paths, helm.env);
}

export function loadSelfFromFiles(paths: HelmPaths, env: HelmEnv): SelfInfo | undefined {
	if (!env.captainId || !env.threadId) return undefined;
	const cp = captainPaths(paths, env.captainId);
	try {
		const captain = readJson<Captain>(cp.captainJson);
		const thread = readJson<Thread>(threadJsonPath(paths, env.captainId, env.threadId));
		if (!captain || !thread) return undefined;
		return { captain, thread, drivePath: cp.drive, source: "files" };
	} catch {
		return undefined;
	}
}
