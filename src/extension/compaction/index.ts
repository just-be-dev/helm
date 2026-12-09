/**
 * Helm's background compaction, wired into Pi (see `controller.ts` for how it works). Registered by
 * the agent, thread and Orchestrator modules with their role. Settings come from helmd's `config.get`
 * (the `compaction` section of config.json), read on first use and again every few minutes.
 */

import type {
	BoundaryResult,
	ExtensionAPI,
	ExtensionContext,
	SessionBeforeCompactResult,
	SessionBoundaryDraft,
} from "@earendil-works/pi-coding-agent";
import {
	type CompactionRole,
	type CompactionSettings,
	compactionSettings,
	DEFAULT_CONFIG,
} from "../../protocol/config.ts";
import type { HelmExtension } from "../context.ts";
import { type BoundaryDraft, type CompactionContext, CompactionController, type CompactionDeps } from "./controller.ts";
import { PI_DEFAULT_KEEP_RECENT_TOKENS, piKeepRecentTokens } from "./plan.ts";
import { type SummaryContext, summarizeWithModel } from "./summarize.ts";
import { capToolOutputs } from "./tool-cap.ts";

export { COMPACTION_STATUS_KEY, CompactionController, HELD_ENTRY_TYPE, STATUS_SUMMARISING } from "./controller.ts";

const SETTINGS_TTL_MS = 5 * 60_000;

export interface CompactionOptions {
	role: CompactionRole;
	stateBlock?: CompactionDeps["stateBlock"];
	onCompacted?: CompactionDeps["onCompacted"];
	/** Overrides for tests. */
	settings?: () => Promise<CompactionSettings>;
	summarize?: CompactionDeps["summarize"];
	piKeepRecentTokens?: CompactionDeps["piKeepRecentTokens"];
	/** The session's history thread id. Default: `HELM_THREAD_ID` (`helm.env.threadId`). */
	historyThreadId?: string;
	log?: (message: string) => void;
}

/** Settings from helmd, cached; defaults when helmd cannot be reached. */
export function helmdSettings(
	helm: Pick<HelmExtension, "client">,
	role: CompactionRole,
): () => Promise<CompactionSettings> {
	let cached: { at: number; value: CompactionSettings } | undefined;
	return async () => {
		if (cached && Date.now() - cached.at < SETTINGS_TTL_MS) return cached.value;
		let value = compactionSettings(DEFAULT_CONFIG, role);
		try {
			const client = await helm.client();
			value = compactionSettings((await client.request("config.get", {})).config, role);
			cached = { at: Date.now(), value };
		} catch {
			// defaults until helmd answers
		}
		return value;
	};
}

// SAFETY: ExtensionContext has every member CompactionContext names, with compatible shapes (the
// projection's entries are Pi's ProjectedSessionEntry, a superset of ProjectedLike).
const asCompactionContext = (ctx: ExtensionContext): CompactionContext => ctx as unknown as CompactionContext;
// SAFETY: ExtensionContext's model and modelRegistry are Pi's Model and ModelRegistry, which the
// summariser only calls `find` and `complete` on.
const asSummaryContext = (ctx: unknown): SummaryContext => ctx as unknown as SummaryContext;

/** Wrap drafts as a boundary result that keeps what earlier handlers proposed. */
function boundaryResult(
	existing: readonly SessionBoundaryDraft[],
	drafts: BoundaryDraft[],
): BoundaryResult | undefined {
	if (drafts.length === 0) return undefined;
	// SAFETY: BoundaryDraft mirrors Pi's CustomEntryDraft / CompactionEntryDraft; `usage` is the
	// Usage the summary model returned, passed through unchanged.
	return { entries: [...existing, ...(drafts as unknown as SessionBoundaryDraft[])] };
}

/** Tool call id → id of the session entry holding its result. */
function toolResultEntries(branch: readonly { id: string; message?: unknown }[]): Map<string, string> {
	const out = new Map<string, string>();
	for (const entry of branch) {
		const m = entry.message as { role?: string; toolCallId?: unknown } | undefined;
		if (m?.role === "toolResult" && typeof m.toolCallId === "string") out.set(m.toolCallId, entry.id);
	}
	return out;
}

export function registerCompaction(
	pi: ExtensionAPI,
	helm: Pick<HelmExtension, "client" | "onShutdown"> & { env?: HelmExtension["env"] },
	options: CompactionOptions,
): CompactionController {
	const deps: CompactionDeps = {
		role: options.role,
		settings: options.settings ?? helmdSettings(helm, options.role),
		summarize: options.summarize ?? ((request, ctx) => summarizeWithModel(asSummaryContext(ctx), request)),
		appendEntry: (customType, data) => pi.appendEntry(customType, data),
		piKeepRecentTokens:
			options.piKeepRecentTokens ??
			((ctx) => {
				const model = (ctx as { model?: { provider: string; id: string } }).model;
				try {
					return piKeepRecentTokens(pi.getSettings(), model);
				} catch {
					return PI_DEFAULT_KEEP_RECENT_TOKENS;
				}
			}),
	};
	const historyThreadId = options.historyThreadId ?? helm.env?.threadId;
	// Orchestrator has no history tools: no refs to point to.
	if (historyThreadId && options.role !== "dispatch") deps.historyThreadId = historyThreadId;
	if (options.stateBlock) deps.stateBlock = options.stateBlock;
	if (options.onCompacted) deps.onCompacted = options.onCompacted;
	const log =
		options.log ??
		(options.role === "dispatch" ? undefined : (message: string) => process.stderr.write(`[helm] ${message}\n`));
	if (log) deps.log = log;
	const controller = new CompactionController(deps);

	pi.on("session_start", (_event, ctx) => {
		controller.onSessionStart(asCompactionContext(ctx));
	});
	pi.on("turn_end", async (event, ctx) => {
		const drafts = await controller.onTurnEnd(asCompactionContext(ctx));
		return boundaryResult(event.entries, drafts);
	});
	pi.on("agent_before_settle", async (event, ctx) => {
		const drafts = await controller.onBeforeSettle(asCompactionContext(ctx), event.outcome);
		return boundaryResult(event.entries, drafts);
	});
	pi.on("agent_settled", async (_event, ctx) => {
		await controller.onSettled(asCompactionContext(ctx));
	});
	pi.on("session_before_compact", async (event, ctx) => {
		const result = await controller.onBeforeCompact(asCompactionContext(ctx), event);
		// SAFETY: the compaction's `usage` is the Usage the summary model returned, passed through.
		return result as SessionBeforeCompactResult | undefined;
	});
	pi.on("session_compact", (event) => {
		controller.onCompacted(event);
	});
	// The tool-output cap, on the context the model sees (the session file keeps the full output).
	pi.on("context", (event, ctx) => {
		let refs: Map<string, string> | undefined;
		const refOf = (toolCallId: string | undefined): string | undefined => {
			if (!toolCallId || !deps.historyThreadId) return undefined;
			refs ??= toolResultEntries(asCompactionContext(ctx).sessionManager.getBranch());
			const entryId = refs.get(toolCallId);
			return entryId ? `${deps.historyThreadId}:${entryId}` : undefined;
		};
		const { messages, capped } = capToolOutputs(event.messages, refOf);
		return capped > 0 ? { messages } : undefined;
	});
	helm.onShutdown(() => controller.dispose());
	return controller;
}
