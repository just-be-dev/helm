/**
 * Tools of the bridge model, used only on escalation: route a message, manage captains, read
 * status, digests, and threads. All of them call helmd; none touches the project.
 */

import type { AgentToolResult, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { CaptainCreateParams, CaptainUpdateParams } from "../../protocol/methods.ts";
import type { DeliveryMode } from "../../protocol/model.ts";
import type { Bridge } from "./bridge.ts";

export const BRIDGE_TOOLS = [
	"helm_route",
	"helm_captain_create",
	"helm_captain_update",
	"helm_captain_archive",
	"helm_status",
	"helm_digest",
	"helm_thread_read",
] as const;

type Details = Record<string, unknown>;

function ok(text: string, details: Details = {}, terminate = false): AgentToolResult<Details> {
	const result: AgentToolResult<Details> = { content: [{ type: "text", text }], details };
	if (terminate) result.terminate = true;
	return result;
}

function fail(text: string, details: Details = {}): AgentToolResult<Details> {
	return { content: [{ type: "text", text }], details, isError: true };
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function registerBridgeTools(pi: ExtensionAPI, bridge: Bridge): void {
	pi.registerTool({
		name: "helm_route",
		label: "Route to captain",
		description:
			"Send the user's message to a captain. By default sends the latest message the router escalated to you, word for word; pass `message` only to send different text (for example a version the user approved). Each escalated message can be routed once; a second call is refused.",
		promptSnippet: "Send the user's escalated message to a captain",
		promptGuidelines: [
			"Use helm_route only when one captain clearly fits; otherwise ask the user which captain they mean.",
		],
		parameters: Type.Object({
			captain: Type.String({ description: "Captain id, alias, or name" }),
			message: Type.Optional(Type.String({ description: "Text to send. Default: the escalated user message." })),
			messageId: Type.Optional(Type.String({ description: "Id of the escalated message (from the router hint)." })),
			mode: Type.Optional(
				Type.Union([Type.Literal("queue"), Type.Literal("steer"), Type.Literal("interrupt")], {
					description: "queue (default): after the captain's current turn; steer: into it; interrupt: abort it",
				}),
			),
		}),
		async execute(_id, params) {
			try {
				const target = await bridge.resolveCaptain(params.captain);
				if (!target.ok) return fail(target.error);
				// The escalated message this call routes: the one named, else the newest open one, else
				// the newest one (so a second call for the same request is refused, not sent twice).
				const escalation = params.messageId
					? bridge.state.escalations.get(params.messageId)
					: (bridge.state.latestOpenEscalation() ?? bridge.state.latestEscalation());
				if (params.messageId && !escalation) return fail(`no escalated message ${params.messageId}`);
				if (escalation?.routedTo) {
					return fail(
						`message ${escalation.messageId} was already sent to ${bridge.state.captainName(escalation.routedTo)}; not sending it twice`,
					);
				}
				// `message` may rephrase the request; it still answers (and closes) the same escalation.
				const text = params.message?.trim() || escalation?.text;
				if (!text) return fail("no message to send: pass `message`");
				const messageId = escalation?.messageId ?? `m-${crypto.randomUUID()}`;
				const mode: DeliveryMode = params.mode ?? "queue";
				const result = await bridge.sendToCaptain({
					captainId: target.captain.captain.id,
					text,
					mode,
					messageId,
					step: "escalation",
					note: "routed by the bridge model",
				});
				return ok(
					`Sent to ${target.captain.captain.name} (${result.delivery}). Its reply will appear in this thread; you do not need to add anything.`,
					{ captainId: result.captainId, messageId: result.messageId, delivery: result.delivery },
					true,
				);
			} catch (error) {
				return fail(`could not send: ${errorText(error)}. Do not retry without asking the user.`);
			}
		},
	});

	pi.registerTool({
		name: "helm_captain_create",
		label: "Create captain",
		description:
			"Create a captain: a long-lived agent that owns one area of work. Only after the user agreed to the name and purpose.",
		promptSnippet: "Create a captain for an area of work (after the user agrees)",
		parameters: Type.Object({
			name: Type.String({ description: "Display name, e.g. 'Board'" }),
			purpose: Type.String({ description: "One or two sentences: what this captain owns. The router's main signal." }),
			alias: Type.Optional(Type.String({ description: "Short name for @addressing, e.g. 'board'" })),
			projectDir: Type.Optional(Type.String({ description: "Absolute path of the project its crew works in" })),
			firstMessage: Type.Optional(
				Type.String({ description: "First task for the captain, e.g. the user's original request" }),
			),
		}),
		async execute(_id, params) {
			try {
				const client = await bridge.client();
				const create: CaptainCreateParams = { name: params.name, purpose: params.purpose };
				if (params.alias) create.alias = params.alias;
				if (params.projectDir) create.projectDir = params.projectDir;
				if (params.firstMessage) create.firstMessage = params.firstMessage;
				const { captain } = await client.request("captain.create", create);
				bridge.state.upsertCaptain({
					id: captain.id,
					name: captain.name,
					needsYou: [],
					...(captain.alias ? { alias: captain.alias } : {}),
				});
				// The first task went to the captain: the escalated message is handled.
				const open = bridge.state.latestOpenEscalation();
				if (params.firstMessage && open) bridge.state.markRouted(open.messageId, captain.id);
				return ok(
					`Created captain ${captain.name} (id ${captain.id}${captain.alias ? `, @${captain.alias}` : ""}).${params.firstMessage ? " It received its first task." : ""}`,
					{ captainId: captain.id },
				);
			} catch (error) {
				return fail(`could not create the captain: ${errorText(error)}`);
			}
		},
	});

	pi.registerTool({
		name: "helm_captain_update",
		label: "Update captain",
		description: "Change a captain's name, alias, purpose, or project directory.",
		parameters: Type.Object({
			captain: Type.String({ description: "Captain id, alias, or name" }),
			name: Type.Optional(Type.String()),
			alias: Type.Optional(Type.String({ description: "New alias; empty string clears it" })),
			purpose: Type.Optional(Type.String()),
			projectDir: Type.Optional(Type.String({ description: "New project directory; empty string clears it" })),
		}),
		async execute(_id, params) {
			try {
				const target = await bridge.resolveCaptain(params.captain);
				if (!target.ok) return fail(target.error);
				const patch: CaptainUpdateParams["patch"] = {};
				if (params.name) patch.name = params.name;
				if (params.alias !== undefined) patch.alias = params.alias === "" ? null : params.alias;
				if (params.purpose) patch.purpose = params.purpose;
				if (params.projectDir !== undefined) patch.projectDir = params.projectDir === "" ? null : params.projectDir;
				if (Object.keys(patch).length === 0) return fail("nothing to change");
				const client = await bridge.client();
				const { captain } = await client.request("captain.update", { captainId: target.captain.captain.id, patch });
				return ok(`Updated ${captain.name}.`, { captainId: captain.id });
			} catch (error) {
				return fail(`could not update the captain: ${errorText(error)}`);
			}
		},
	});

	pi.registerTool({
		name: "helm_captain_archive",
		label: "Archive captain",
		description: "Archive a captain whose work is finished. It can be unarchived later with /captain unarchive.",
		parameters: Type.Object({ captain: Type.String({ description: "Captain id, alias, or name" }) }),
		async execute(_id, params) {
			try {
				const target = await bridge.resolveCaptain(params.captain);
				if (!target.ok) return fail(target.error);
				const client = await bridge.client();
				const { captain } = await client.request("captain.archive", { captainId: target.captain.captain.id });
				return ok(`Archived ${captain.name}.`, { captainId: captain.id });
			} catch (error) {
				return fail(`could not archive the captain: ${errorText(error)}`);
			}
		},
	});

	pi.registerTool({
		name: "helm_status",
		label: "Helm status",
		description: "Captains with their purpose, headline, running threads, and what needs the user.",
		promptSnippet: "Read Helm's status: captains, headlines, what needs the user",
		parameters: Type.Object({}),
		async execute() {
			try {
				const client = await bridge.client();
				const [status, list] = await Promise.all([client.request("status", {}), client.request("captain.list", {})]);
				const lines = [
					`${status.counts.captains} captains, ${status.counts.running} running, ${status.counts.needsInput} waiting for input, ${status.counts.waiting} queued.`,
				];
				for (const info of list.captains) {
					const c = info.captain;
					lines.push(
						`- ${c.name} (id ${c.id}${c.alias ? `, @${c.alias}` : ""}): ${c.purpose}`,
						`  headline: ${info.digest.headline || "(none)"}; captain ${info.thread.state}; crew ${info.crew.running}/${info.crew.total} running`,
					);
					for (const item of info.digest.needsYou) lines.push(`  needs you: ${item.text}`);
				}
				if (list.captains.length === 0) lines.push("No captains yet.");
				return ok(lines.join("\n"), { counts: status.counts });
			} catch (error) {
				return fail(`could not read status: ${errorText(error)}`);
			}
		},
	});

	pi.registerTool({
		name: "helm_digest",
		label: "Helm digest",
		description: "The digest (headline, needs you, in progress, done) of one captain, or of all captains.",
		parameters: Type.Object({
			captain: Type.Optional(Type.String({ description: "Captain id, alias, or name. Omit for all." })),
		}),
		async execute(_id, params) {
			try {
				const client = await bridge.client();
				let captainId: string | undefined;
				if (params.captain) {
					const target = await bridge.resolveCaptain(params.captain);
					if (!target.ok) return fail(target.error);
					captainId = target.captain.captain.id;
				}
				const { markdown } = await client.request("digest.get", captainId ? { captainId } : {});
				return ok(markdown || "(empty digest)");
			} catch (error) {
				return fail(`could not read the digest: ${errorText(error)}`);
			}
		},
	});

	pi.registerTool({
		name: "helm_thread_read",
		label: "Read thread",
		description:
			"A thread's state and last reply, optionally with the end of its transcript. Thread ids look like 'board-12' (crew) or 'board-captain'.",
		parameters: Type.Object({
			thread: Type.String({ description: "Thread id, or a captain id/alias for its own thread" }),
			transcript: Type.Optional(Type.Boolean({ description: "Include the last transcript items. Default false." })),
			limit: Type.Optional(Type.Number({ description: "Transcript items to include. Default 10." })),
		}),
		async execute(_id, params) {
			try {
				const client = await bridge.client();
				let threadId = params.thread.trim();
				if (!/-(?:captain|\d+)$/u.test(threadId)) {
					const target = await bridge.resolveCaptain(threadId);
					if (target.ok) threadId = target.captain.thread.id;
				}
				const read = await client.request("thread.read", {
					threadId,
					transcript: params.transcript === true,
					limit: Math.max(1, Math.min(50, params.limit ?? 10)),
				});
				const t = read.thread;
				const lines = [
					`${t.id} (${t.role}, ${t.name}): ${t.state}${t.needs ? `, needs: ${t.needs}` : ""}${t.error ? `, error: ${t.error}` : ""}`,
				];
				if (t.task) lines.push(`task: ${t.task}`);
				if (t.lastReply) lines.push(`last reply: ${t.lastReply}`);
				for (const item of read.transcript?.items ?? []) {
					lines.push(`[${item.role}${item.toolName ? ` ${item.toolName}` : ""}] ${item.text.slice(0, 600)}`);
				}
				return ok(lines.join("\n"), { threadId: t.id, state: t.state });
			} catch (error) {
				return fail(`could not read the thread: ${errorText(error)}`);
			}
		},
	});
}
