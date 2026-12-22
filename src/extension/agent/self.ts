/**
 * Who this child is: its thread, its agent, and the Drive. Used by the agent and thread modules
 * to build their system prompt additions.
 *
 * The source is helmd (`hello`'s `self`, refreshed with `agent.get` / `thread.get` so edits to
 * the agent show up on the next run). When helmd cannot be reached, the files helmd wrote are
 * read directly (other processes may read Helm state), so a prompt is never left without its
 * role.
 */

import { type AllowedThreadModel, kindThinking, threadChoicesFor } from "../../protocol/thread-models.ts";
import type { HelmEnv } from "../../protocol/env.ts";
import type { Agent, ThinkingLevel, Thread, ThreadKind, ThreadThinking } from "../../protocol/model.ts";
import { loadConfig } from "../../store/config.ts";
import { readJson } from "../../store/fs.ts";
import { agentPaths, type HelmPaths, threadJsonPath } from "../../store/paths.ts";
import type { HelmExtension } from "../context.ts";

export interface SelfInfo {
	thread: Thread;
	agent: Agent;
	drivePath: string;
	/** The models the agent's threads may run on (allowlist plus kind models). */
	threadChoices: AllowedThreadModel[];
	/** The default thinking level of each thread kind. */
	threadThinking: Record<ThreadKind, ThinkingLevel>;
	/** Where the information came from. */
	source: "helmd" | "files";
}

type SelfSource = Pick<HelmExtension, "client" | "env" | "paths">;

/** Read the child's thread and agent from helmd, falling back to the files on disk. */
export async function loadSelf(helm: SelfSource): Promise<SelfInfo | undefined> {
	try {
		const client = await helm.client();
		const self = client.hello.self;
		if (self) {
			let agent = self.agent;
			let thread = self.thread;
			// Fresh copies: the user may have changed the agent since this process connected.
			const [freshAgent, freshThread] = await Promise.allSettled([
				client.request("agent.get", { agentId: self.agent.id }),
				client.request("thread.get", { threadId: self.thread.id }),
			]);
			let threadChoices: AllowedThreadModel[] | undefined;
			let defaults: ThreadThinking | undefined;
			if (freshAgent.status === "fulfilled") {
				agent = freshAgent.value.agent;
				threadChoices = freshAgent.value.threadChoices;
				defaults = freshAgent.value.threadThinkingDefaults;
			}
			if (freshThread.status === "fulfilled") thread = freshThread.value.thread;
			threadChoices ??= choicesFromConfig(helm.paths, agent);
			const threadThinking = defaults
				? thinkingByKind(agent, { models: { threadThinking: defaults } })
				: thinkingFromConfig(helm.paths, agent);
			return { thread, agent, drivePath: self.drivePath, threadChoices, threadThinking, source: "helmd" };
		}
	} catch {
		// fall through to the files
	}
	return loadSelfFromFiles(helm.paths, helm.env);
}

export function loadSelfFromFiles(paths: HelmPaths, env: HelmEnv): SelfInfo | undefined {
	if (!env.agentId || !env.threadId) return undefined;
	const cp = agentPaths(paths, env.agentId);
	try {
		const agent = readJson<Agent>(cp.agentJson);
		const thread = readJson<Thread>(threadJsonPath(paths, env.agentId, env.threadId));
		if (!agent || !thread) return undefined;
		return {
			agent,
			thread,
			drivePath: cp.drive,
			threadChoices: choicesFromConfig(paths, agent),
			threadThinking: thinkingFromConfig(paths, agent),
			source: "files",
		};
	} catch {
		return undefined;
	}
}

/** The agent's thread choices computed from config.json (when helmd is older or unreachable). */
function choicesFromConfig(paths: HelmPaths, agent: Agent): AllowedThreadModel[] {
	try {
		return threadChoicesFor(agent, loadConfig(paths.config).config);
	} catch {
		return threadChoicesFor(agent, { models: {} });
	}
}

function thinkingByKind(
	agent: Agent,
	config: { models: { threadThinking?: ThreadThinking } },
): Record<ThreadKind, ThinkingLevel> {
	const of = (kind: ThreadKind) => kindThinking(agent, config, kind);
	return { coding: of("coding"), simple: of("simple"), trivial: of("trivial") };
}

/** The kinds' thinking levels computed from config.json, as `choicesFromConfig`. */
function thinkingFromConfig(paths: HelmPaths, agent: Agent): Record<ThreadKind, ThinkingLevel> {
	try {
		return thinkingByKind(agent, loadConfig(paths.config).config);
	} catch {
		return thinkingByKind(agent, { models: {} });
	}
}
