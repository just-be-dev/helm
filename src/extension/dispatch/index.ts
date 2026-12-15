/**
 * Helm extension, Orchestrator module (WP3): the router (address → classifier → escalation), the
 * classifier, the Orchestrator model's tools and system prompt, the Orchestrator commands, agent replies and
 * needs-you changes in the thread, and event catch-up.
 *
 * `register` runs in Pi's extension factory: it only registers tools, commands, and handlers.
 * The helmd connection and the event stream start in `session_start`.
 *
 * How Pi 1.5.2–1.8.0 delivers input (checked in its source and against the real `pi`):
 * - Extension commands (`/agent`, `/to`, …) run before `input` fires.
 * - `input` fires for typed (`interactive`), RPC (`rpc`), and `pi.sendUserMessage` (`extension`)
 *   input, idle or while the model streams (`streamingBehavior` "steer"/"followUp"). Returning
 *   `handled` skips the model entirely, also mid-stream (the text is not queued as a steer).
 * - A throwing `input` handler is reported and the message continues to the model.
 * - In the TUI a line starting with `!` is a shell command and never reaches `input`.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerCompaction } from "../compaction/index.ts";
import type { HelmExtension } from "../context.ts";
import { setRouterLink } from "../shared/router-link.ts";
import { registerDispatchCommands } from "./commands.ts";
import { Dispatch, type DispatchOptions } from "./dispatch.ts";
import { isSlashCommand } from "./images.ts";
import { cachedMentionSource, createMentionProvider, toMentionAgent } from "./mentions.ts";
import { DISPATCH_READ_TOOLS, DISPATCH_SYSTEM_PROMPT, PROMPT_SECTION } from "./prompt.ts";
import { DISPATCH_TOOLS, registerDispatchTools } from "./tools.ts";

/** Every tool the Orchestrator model may have: reading and searching files, and Helm's own tools. */
export const DISPATCH_ALLOWED_TOOLS: readonly string[] = [...DISPATCH_READ_TOOLS, ...DISPATCH_TOOLS];
const ALLOWED = new Set(DISPATCH_ALLOWED_TOOLS);

/** The allowlist, restricted to tools that are registered (Pi may not have all of them). */
function allowedRegistered(pi: ExtensionAPI, fallback: readonly string[]): string[] {
	try {
		return pi
			.getAllTools()
			.map((t) => t.name)
			.filter((name) => ALLOWED.has(name));
	} catch {
		return fallback.filter((name) => ALLOWED.has(name));
	}
}

export type { DispatchOptions } from "./dispatch.ts";

/** Register the Orchestrator module and return its runtime (tests drive it directly). */
export function registerDispatch(pi: ExtensionAPI, helm: HelmExtension, options: DispatchOptions = {}): Dispatch {
	const dispatch = new Dispatch(pi, helm, options);

	registerDispatchTools(pi, dispatch);
	registerDispatchCommands(pi, dispatch);
	dispatch.reloader.register();
	// The ui module's dashboard sends through the router (one routed item, logged, /reroute-able).
	setRouterLink(helm, { sendUserMessage: (ctx, req) => dispatch.sendUserMessage(ctx, req) });

	pi.on("session_start", (_event, ctx) => {
		dispatch.bind(ctx);
		// The Orchestrator model routes and manages: an allowlist, not a denylist, so a subagent manager,
		// a shell-like tool or an MCP server from the user's Pi setup never reaches it. Tools that
		// register later (MCP servers connect after start-up and activate their tools) are dropped
		// again in before_agent_start, and a call to one mid-run is blocked in tool_call.
		try {
			pi.setActiveTools(allowedRegistered(pi, pi.getActiveTools()));
		} catch {
			// tool registry not ready; before_agent_start sets the tools again
		}
		// `@` at the start of a message lists the agents (then Pi's file matches); see mentions.ts.
		// Pi drops the providers on reload and session switch, and this runs again.
		if (ctx.hasUI && typeof ctx.ui.addAutocompleteProvider === "function") {
			const source = cachedMentionSource(async () => (await dispatch.listAgents(true)).map(toMentionAgent));
			ctx.ui.addAutocompleteProvider((current) => createMentionProvider(current, source));
		}
		const restored = dispatch.restore(ctx);
		void dispatch.startEvents(restored.cursor !== undefined);
	});

	pi.on("input", (event, ctx) => {
		// Messages other extensions inject with pi.sendUserMessage are theirs, not the user's.
		if (event.source === "extension") return { action: "continue" };
		const text = event.text.trim();
		// Empty input, or a slash command no extension claimed (skills, prompt templates): Pi's. A
		// message that starts with a file path (an image pasted in the terminal) is no command, and
		// images without text are a message too.
		if (!text && !event.images?.length) return { action: "continue" };
		if (isSlashCommand(text)) return { action: "continue" };
		return dispatch.handleInput(event, ctx);
	});

	pi.on("before_agent_start", (event) => {
		const options = event.systemPromptOptions;
		options.sections[PROMPT_SECTION] = DISPATCH_SYSTEM_PROMPT;
		// The Orchestrator routes and cannot act on a skill (no shell, no edits): the user's skills list
		// (about 3k tokens) leaves its prompt.
		if (options.skills && options.skills.length > 0) options.skills.splice(0);
		const selected = allowedRegistered(pi, options.selectedTools);
		const same =
			selected.length === options.selectedTools.length && selected.every((n) => options.selectedTools.includes(n));
		if (!same) options.selectedTools = selected;
	});

	// The last line of defense: a tool another extension activated during the run is still not run.
	pi.on("tool_call", (event) => {
		if (ALLOWED.has(event.toolName)) return undefined;
		return {
			block: true,
			reason: `Helm's dispatch may only read files and use the helm_* tools; ${event.toolName} is not available here. Route project work to an agent.`,
		};
	});

	// Orchestrator is meant to be one thread: `helm` continues the newest Orchestrator session, so `/new`
	// makes the fresh one "the" Orchestrator from now on. Agents and their work are unaffected (they
	// live in helmd), and the new session lists open needs-you items, but the old conversation is
	// out of view. Ask first when someone can answer; RPC hosts and print mode go ahead.
	pi.on("session_before_switch", async (event, ctx) => {
		if (event.reason !== "new" || !ctx.hasUI) return undefined;
		const ok = await ctx.ui.confirm(
			"Start a new Orchestrator thread?",
			"Orchestrator is one thread. A new one becomes the thread `helm` opens from now on; agents keep working and their open questions are listed again, but this conversation leaves the view. (/compact shortens this thread instead.)",
		);
		return ok ? undefined : { cancel: true };
	});

	// Pi has appended everything it held during the run: a deferred cursor save can go now.
	pi.on("agent_end", (event) => dispatch.onAgentEnd(event.messages));
	pi.on("agent_settled", (_event, ctx) => dispatch.onSettled(ctx));

	helm.onShutdown(() => {
		setRouterLink(helm, undefined);
		return dispatch.stop();
	});
	return dispatch;
}

export function register(pi: ExtensionAPI, helm: HelmExtension): void {
	registerDispatch(pi, helm);
	// Helm's background compaction (docs/guide.md "Compaction"), with Orchestrator's thresholds.
	registerCompaction(pi, helm, { role: "dispatch" });
}
