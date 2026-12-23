/**
 * Helm extension, thread module (WP5).
 *
 * - On every run (`before_agent_start`), the system prompt gets: who this thread works for and
 *   that its final message is the agent's report (`helm_thread`), its original task
 *   (`thread_task`, only once a compaction dropped the first message that carries it, so it is not
 *   sent twice), and the agent's THREADS.md (`thread_rules`), re-read each time. Pi only sends a
 *   section again when it changed.
 * - Skills outside `pi.threadSkills` (when set) or matching `pi.threadExcludeSkills` leave the prompt (tools: helmd passes
 *   `pi.threadExcludeTools` to Pi as `--exclude-tools`).
 * - Tools: `report` and `ask_agent` (`tools.ts`).
 * - Background compaction (`../compaction/`). The sections above are part of the system prompt, which
 *   Pi keeps through a compaction, so the task and the rules survive it.
 *
 * Nothing here opens a socket during registration: the client connects on first use.
 */

import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { DEFAULT_THREAD_EXCLUDE_SKILLS, matchesNamePattern } from "../../protocol/config.ts";
import { readText } from "../../store/fs.ts";
import { agentPaths } from "../../store/paths.ts";
import { LEGACY_THREADS_MD, THREADS_MD } from "../../store/migrate-agents.ts";
import { loadSelf } from "../agent/self.ts";
import { registerCompaction } from "../compaction/index.ts";
import type { HelmExtension } from "../context.ts";
import { registerHelmSkills } from "../agent/video/skill.ts";
import { registerFallback } from "../mcp-elicit/fallback.ts";
import { registerPauseGate } from "../pause-gate/index.ts";
import { registerToolCancel } from "../tool-cancel/index.ts";
import { registerToolEconomy } from "../tool-economy/index.ts";
import { registerToolPairing } from "../tool-pairing/index.ts";
import {
	buildThreadPrompt,
	buildThreadRulesSection,
	buildThreadTaskSection,
	THREAD_RULES_SECTION,
	THREAD_SECTION,
	THREAD_TASK_SECTION,
	taskInContext,
} from "./prompt.ts";
import { threadTools } from "./tools.ts";
import { registerMcpElicit } from "../mcp-elicit/index.ts";
import { registerComputerGate } from "../computer-gate/index.ts";

export async function register(pi: ExtensionAPI, helm: HelmExtension): Promise<void> {
	const toolContext: Parameters<typeof threadTools>[0] = { client: () => helm.client() };
	if (helm.env.threadId) toolContext.threadId = helm.env.threadId;
	toolContext.drivePath = async () => {
		const self = (await helm.client()).hello.self;
		if (!self) throw new Error("helmd did not say which agent this thread works for");
		return agentPaths(helm.paths, self.agent.id).drive;
	};
	for (const tool of threadTools(toolContext)) pi.registerTool(tool);
	// A run cut short can leave a tool call without a result; repair it before each model call.
	registerToolPairing(pi);
	// The helm-video skill (videos as corte films).
	registerHelmSkills(pi);
	// Long reads end with a continuation notice; a whole-file rewrite gets a nudge toward `edit`.
	registerToolEconomy(pi);
	// A paused thread stops at its next step boundary.
	registerPauseGate(pi, helm);
	// A command cancelled on its own (thread.cancelTool): its result says so.
	registerToolCancel(pi);
	// cua-driver calls (the `computer` MCP server) need helmd's screen lease and the user's approval.
	registerComputerGate(pi, helm);
	registerCompaction(pi, helm, { role: "thread" });
	// An MCP `approval_required` result (a server that cannot elicit) becomes a needs-you item.
	registerFallback(pi, { client: () => helm.client() });

	const excludedSkills = threadExcludedSkills(helm);
	pi.on("before_agent_start", async (event, ctx) => {
		const sections = event.systemPromptOptions.sections;
		const skills = event.systemPromptOptions.skills;
		if (skills && skills.length > 0) {
			const { only, exclude } = await excludedSkills();
			const kept = skills.filter(
				(skill) => (!only || matchesNamePattern(skill.name, only)) && !matchesNamePattern(skill.name, exclude),
			);
			if (kept.length !== skills.length) skills.splice(0, skills.length, ...kept);
		}
		const self = await loadSelf(helm);
		if (!self) {
			sections[THREAD_SECTION] =
				"You are a thread in Helm, but Helm's daemon could not be reached to say for whom. Do the task in your messages; your final message of each turn is the report your agent reads.";
			return;
		}
		sections[THREAD_SECTION] = buildThreadPrompt(self);
		const task = self.thread.task?.trim();
		// `ctx` is Pi's ExtensionContext; tests may pass none.
		const entries = ctx?.sessionManager?.buildContextEntries?.() ?? [];
		const prompt = event.messageType === "user" ? event.prompt : undefined;
		if (task && !taskInContext(task, prompt, entries)) sections[THREAD_TASK_SECTION] = buildThreadTaskSection(task);
		else delete sections[THREAD_TASK_SECTION];

		// THREADS.md; CREW.md in a Drive from before the agents rename (one release).
		let threadPath = join(self.drivePath, THREADS_MD);
		let threadsMd = readText(threadPath);
		if (threadsMd === undefined) {
			threadPath = join(self.drivePath, LEGACY_THREADS_MD);
			threadsMd = readText(threadPath);
		}
		if (threadsMd?.trim()) sections[THREAD_RULES_SECTION] = buildThreadRulesSection(threadsMd, threadPath);
		else delete sections[THREAD_RULES_SECTION];
	});
	// Pi's MCP, with server elicitations (approvals) going to the agent's needs-you.
	await registerMcpElicit(pi, helm);
}

const CONFIG_TTL_MS = 5 * 60_000;

interface SkillFilter {
	/** `pi.threadSkills`: when set, only these skills stay. */
	only?: string[];
	/** `pi.threadExcludeSkills`. */
	exclude: string[];
}

/** `pi.threadSkills` and `pi.threadExcludeSkills` from helmd's config, cached; the defaults while helmd cannot be reached. */
function threadExcludedSkills(helm: Pick<HelmExtension, "client">): () => Promise<SkillFilter> {
	let cached: { at: number; value: SkillFilter } | undefined;
	return async () => {
		if (cached && Date.now() - cached.at < CONFIG_TTL_MS) return cached.value;
		try {
			const client = await helm.client();
			const pi = (await client.request("config.get", {})).config.pi;
			const value: SkillFilter = { exclude: pi.threadExcludeSkills ?? [...DEFAULT_THREAD_EXCLUDE_SKILLS] };
			if (pi.threadSkills) value.only = pi.threadSkills;
			cached = { at: Date.now(), value };
			return value;
		} catch {
			return cached?.value ?? { exclude: [...DEFAULT_THREAD_EXCLUDE_SKILLS] };
		}
	};
}
