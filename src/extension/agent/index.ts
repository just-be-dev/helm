/**
 * Helm extension, agent module (WP5).
 *
 * - Agent tools (thread_*, task_*, digest_set, digest_done, answer_user, needs_you, schedule, agent_list,
 *   agent_digest), each a thin call to helmd (`tools.ts`), and `notes` (`notes.ts`), which
 *   appends to and reads the Drive's NOTES.md directly.
 * - The system prompt addition (`prompt.ts`): added in `before_agent_start` as Pi prompt
 *   sections, rebuilt on every run from helmd's view of the agent and the Drive's AGENTS.md.
 * - Background compaction (`../compaction/`): the summary ends with a Helm state block (open thread
 *   threads, needs-you items, in-progress lines) read from helmd (`state-block.ts`).
 * - After any compaction the next run starts with the agent's NOTES.md (and the state block when
 *   Pi wrote the summary itself).
 *
 * Nothing here opens a socket during registration: the client connects on first use.
 */

import { realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readText } from "../../store/fs.ts";
import { agentPaths } from "../../store/paths.ts";
import { registerCompaction } from "../compaction/index.ts";
import type { HelmExtension } from "../context.ts";
import { registerPauseGate } from "../pause-gate/index.ts";
import { registerToolCancel } from "../tool-cancel/index.ts";
import { registerToolEconomy } from "../tool-economy/index.ts";
import { registerToolPairing } from "../tool-pairing/index.ts";
import {
	buildAgentPrompt,
	buildAgentRulesSection,
	buildNotesReminder,
	AGENT_RULES_SECTION,
	AGENT_SECTION,
	threadChoicesWithPrices,
} from "./prompt.ts";
import { loadSelf } from "./self.ts";
import { fetchStateBlock } from "./state-block.ts";
import { agentTools } from "./tools.ts";
import { registerHelmSkills } from "./video/skill.ts";
import { registerMcpElicit } from "../mcp-elicit/index.ts";
import { registerComputerGate } from "../computer-gate/index.ts";

export const NOTES_REMINDER_TYPE = "helm-agent-notes";

const realPath = (path: string): string => {
	try {
		return realpathSync(path);
	} catch {
		return resolve(path);
	}
};

/**
 * Whether Pi's context files already hold `path` with exactly `text`. Paths are compared by
 * real path: Pi builds them from `process.cwd()` (the physical path, e.g. /private/var/… on
 * macOS) while the Drive path comes from HELM_HOME as given. The text is compared too: Pi reads
 * context files once, at process start, so after the agent rewrites its AGENTS.md Pi's copy
 * is stale and the fresh one must be injected (an idle agent process lives for minutes).
 */
export function piHasContextFile(
	files: ReadonlyArray<{ path: string; content: string }>,
	path: string,
	text: string,
): boolean {
	const fresh = text.replace(/^\uFEFF/, ""); // Pi strips a BOM
	const real = realPath(path);
	return files.some((file) => file.content === fresh && realPath(file.path) === real);
}

export async function register(pi: ExtensionAPI, helm: HelmExtension): Promise<void> {
	const agentId = async (): Promise<string> => {
		if (helm.env.agentId) return helm.env.agentId;
		const self = (await helm.client()).hello.self;
		if (!self) throw new Error("this process is not a Helm agent (no HELM_AGENT_ID and no hello self)");
		return self.agent.id;
	};

	const drivePath = async (): Promise<string> => agentPaths(helm.paths, await agentId()).drive;
	for (const tool of agentTools({ client: () => helm.client(), agentId, drivePath })) pi.registerTool(tool);

	const stateBlock = async (): Promise<string> => fetchStateBlock(await helm.client(), await agentId());
	/** Set by a compaction; the next run starts with NOTES.md. */
	let compacted: { byHelm: boolean } | undefined;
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
	registerCompaction(pi, helm, {
		role: "agent",
		stateBlock,
		onCompacted: (info) => {
			compacted = info;
		},
	});

	pi.on("before_agent_start", async (event, ctx) => {
		const self = await loadSelf(helm);
		const sections = event.systemPromptOptions.sections;
		if (!self) {
			sections[AGENT_SECTION] =
				"You are an agent in Helm, but Helm's daemon could not be reached to say which one. Avoid project work, tell the user Helm is unavailable, and try again later.";
			return undefined;
		}
		const registry = ctx.modelRegistry;
		const threadChoices = threadChoicesWithPrices(self.threadChoices, (m) => registry?.find(m.provider, m.id)?.cost);
		sections[AGENT_SECTION] = buildAgentPrompt({
			agent: self.agent,
			drivePath: self.drivePath,
			threadChoices,
			threadThinking: self.threadThinking,
		});

		// The Drive's AGENTS.md, unless Pi already has the same text as a context file (an agent
		// runs in its Drive, so Pi loads it at process start and keeps that copy).
		const agentsPath = join(self.drivePath, "AGENTS.md");
		const agentsMd = readText(agentsPath);
		const alreadyLoaded =
			agentsMd !== undefined && piHasContextFile(event.systemPromptOptions.contextFiles, agentsPath, agentsMd);
		if (agentsMd?.trim() && !alreadyLoaded)
			sections[AGENT_RULES_SECTION] = buildAgentRulesSection(agentsMd, agentsPath);
		else delete sections[AGENT_RULES_SECTION];

		if (!compacted) return undefined;
		const { byHelm } = compacted;
		compacted = undefined;
		const notesPath = join(self.drivePath, "NOTES.md");
		let content = buildNotesReminder(readText(notesPath), notesPath);
		// Pi's own summary has no state block: add it here.
		if (!byHelm) {
			const block = await stateBlock().catch(() => undefined);
			if (block) content += `\n\n${block}`;
		}
		return {
			message: {
				customType: NOTES_REMINDER_TYPE,
				content,
				display: false,
			},
		};
	});
	// Pi's MCP, with server elicitations (approvals) going to the agent's needs-you.
	await registerMcpElicit(pi, helm);
}
