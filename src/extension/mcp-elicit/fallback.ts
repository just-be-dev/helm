/**
 * Fallback mirror (plan elicit-v2 T8): an MCP server that cannot elicit (today's hub) returns an
 * error result with `structuredContent.status === "approval_required"` and an approval URL. The
 * thread mirrors it as the same URL-mode needs-you item an elicitation would open ("Open approval"
 * plus the link), expiring at `expiresAt`. No auto-retry: the agent's instructions already say to
 * call the tool again once approved. Calls the eliciting transport already handled are skipped.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { HelmClient } from "../../client/index.ts";
import type { ElicitationOpenParams } from "../../protocol/index.ts";

export interface ApprovalRequired {
	approvalId?: string;
	url: string;
	expiresAt?: string;
	message?: string;
}

/** Tool call ids the eliciting transport already prompted for; the fallback skips them. */
const elicited = new Set<string>();
export function markElicited(toolCallId: string): void {
	elicited.add(toolCallId);
}

function toIso(v: unknown): string | undefined {
	if (typeof v === "number" && Number.isFinite(v)) return new Date(v).toISOString();
	if (typeof v === "string" && !Number.isNaN(Date.parse(v))) return new Date(v).toISOString();
	return undefined;
}

/**
 * Reads an `approval_required` payload out of a result's structured content, or undefined. Pi's MCP
 * tools put the whole `CallToolResult` there (`{ content, structuredContent, isError }`, Pi 1.10
 * `extensions/mcp/tools.ts`), so the server's own structured content is one level down.
 */
export function approvalRequired(structured: unknown): ApprovalRequired | undefined {
	if (!structured || typeof structured !== "object" || Array.isArray(structured)) return undefined;
	const s = structured as Record<string, unknown>;
	if (s.status === undefined && "structuredContent" in s) return approvalRequired(s.structuredContent);
	if (s.status !== "approval_required") return undefined;
	const url = typeof s.approvalUrl === "string" ? s.approvalUrl : typeof s.url === "string" ? s.url : undefined;
	if (!url || !/^https?:\/\//.test(url)) return undefined;
	const out: ApprovalRequired = { url };
	if (typeof s.approvalId === "string") out.approvalId = s.approvalId;
	const exp = toIso(s.expiresAt);
	if (exp) out.expiresAt = exp;
	if (typeof s.message === "string") out.message = s.message;
	return out;
}

/** The MCP server name from Pi's `mcp__<server>__<tool>` tool name. */
export function serverOf(toolName: string): string {
	const m = /^mcp__(.+?)__/.exec(toolName);
	return m?.[1] ?? toolName;
}

export function openParams(toolName: string, a: ApprovalRequired, threadId?: string): ElicitationOpenParams {
	const tool = toolName.replace(/^mcp__.+?__/, "");
	const params: ElicitationOpenParams = {
		server: serverOf(toolName),
		mode: "url",
		message: a.message ?? `Approve ${tool}? Open the approval page, then the thread calls it again.`,
		url: a.url,
	};
	if (threadId) params.threadId = threadId;
	if (a.expiresAt) params.expiresAt = a.expiresAt;
	return params;
}

export interface FallbackDeps {
	client: () => Promise<HelmClient>;
	threadId?: string;
	onError?: (e: unknown) => void;
}

export function registerFallback(pi: ExtensionAPI, deps: FallbackDeps): void {
	/** Approvals already mirrored, so a repeated call with the same pending approval adds no second item. */
	const seen = new Set<string>();
	pi.on("tool_result", async (event) => {
		if (elicited.delete(event.toolCallId)) return;
		const a = approvalRequired(event.structuredContent);
		if (!a) return;
		const key = a.approvalId ?? a.url;
		if (seen.has(key)) return;
		seen.add(key);
		try {
			const client = await deps.client();
			await client.request("elicitation.open", openParams(event.toolName, a, deps.threadId));
		} catch (e) {
			seen.delete(key);
			deps.onError?.(e);
		}
	});
}
