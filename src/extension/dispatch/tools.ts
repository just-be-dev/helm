/**
 * Tools of the Dispatch model, used only on escalation: route a message, manage captains, read
 * status, digests, and threads. All of them call helmd; none touches the project.
 */

import type { AgentToolResult, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	type CaptainSettingsInput,
	captainSettingsPatch,
	describeCaptainSettings,
} from "../../protocol/captain-settings.ts";
import { ErrorCode, isHelmError } from "../../protocol/errors.ts";
import type { CaptainCreateParams, CaptainCreateResult, CaptainUpdateParams } from "../../protocol/methods.ts";
import type { DeliveryMode } from "../../protocol/model.ts";
import type { Dispatch } from "./dispatch.ts";
import type { UserMessageRecord } from "./state.ts";

export const DISPATCH_TOOLS = [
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

function excerpt(text: string, max = 80): string {
	const flat = text.replace(/\s+/gu, " ").trim();
	return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

/**
 * The escalated message a tool call is about: the one named by `messageId`, else the only open
 * one, else (none open) the newest one, so a second call for the same request is refused rather
 * than sent twice. With more than one open, guessing could send the wrong text: the model must
 * name it.
 */
export function pickEscalation(
	dispatch: Dispatch,
	messageId: string | undefined,
): { ok: true; escalation: UserMessageRecord | undefined } | { ok: false; error: string } {
	if (messageId) {
		const named = dispatch.state.escalations.get(messageId);
		return named ? { ok: true, escalation: named } : { ok: false, error: `no escalated message ${messageId}` };
	}
	const open = dispatch.state.openEscalations();
	if (open.length > 1) {
		const list = open
			.slice(-5)
			.map((r) => `${r.messageId} "${excerpt(r.text)}"`)
			.join("; ");
		return {
			ok: false,
			error: `${open.length} escalated messages are not routed yet (${list}). Pass messageId (from the router hint) to say which one this is.`,
		};
	}
	return { ok: true, escalation: open[0] ?? dispatch.state.latestEscalation() };
}

export function registerDispatchTools(pi: ExtensionAPI, dispatch: Dispatch): void {
	pi.registerTool({
		name: "helm_route",
		label: "Route to captain",
		description:
			"Send the user's message to a captain. By default sends the escalated user message word for word; pass `message` only to send different text (for example a version the user approved). Pass `messageId` (from the router hint) when more than one escalated message is waiting. Each escalated message can be routed once; a second call is refused.",
		promptSnippet: "Send the user's escalated message to a captain",
		promptGuidelines: [
			"Use helm_route only when one captain clearly fits; otherwise ask the user which captain they mean.",
		],
		parameters: Type.Object({
			captain: Type.String({ description: "Captain id, alias, or name" }),
			message: Type.Optional(Type.String({ description: "Text to send. Default: the escalated user message." })),
			messageId: Type.Optional(
				Type.String({
					description: "Id of the escalated message (from the router hint). Needed when more than one is waiting.",
				}),
			),
			mode: Type.Optional(
				Type.Union([Type.Literal("queue"), Type.Literal("steer"), Type.Literal("interrupt")], {
					description: "queue (default): after the captain's current turn; steer: into it; interrupt: abort it",
				}),
			),
		}),
		async execute(_id, params) {
			try {
				const target = await dispatch.resolveCaptain(params.captain);
				if (!target.ok) return fail(target.error);
				const picked = pickEscalation(dispatch, params.messageId);
				if (!picked.ok) return fail(picked.error);
				const escalation = picked.escalation;
				if (escalation?.routedTo) {
					return fail(
						`message ${escalation.messageId} was already sent to ${dispatch.state.captainName(escalation.routedTo)}; not sending it twice`,
					);
				}
				// `message` may rephrase the request; it still answers (and closes) the same escalation.
				const given = params.message?.trim();
				const text = given || escalation?.text || "";
				if (!text && !escalation?.images?.length) return fail("no message to send: pass `message`");
				const messageId = escalation?.messageId ?? `m-${crypto.randomUUID()}`;
				const mode: DeliveryMode = params.mode ?? escalation?.mode ?? "queue";
				const result = await dispatch.sendToCaptain({
					captainId: target.captain.captain.id,
					text,
					mode,
					messageId,
					step: "escalation",
					note: "routed by the Dispatch model",
					reworded: given !== undefined && given !== "" && given !== escalation?.text.trim(),
					// The user's images go with their message, reworded or not.
					...(escalation?.images?.length ? { images: escalation.images } : {}),
				});
				const name = target.captain.captain.name;
				const how = result.kept
					? `helmd keeps it for ${name}'s next run (Pi did not take it right away); do not send it again`
					: result.duplicate
						? "it had already reached it; helmd did not deliver it twice"
						: result.delivery;
				return ok(
					`Sent to ${name} (${how}). Its reply will appear in this thread; you do not need to add anything.`,
					{
						captainId: result.captainId,
						messageId: result.messageId,
						delivery: result.delivery,
						...(result.duplicate ? { duplicate: true } : {}),
					},
					true,
				);
			} catch (error) {
				const unknown = isHelmError(error, ErrorCode.Unavailable) || /timed out/iu.test(errorText(error));
				return fail(
					unknown
						? `could not confirm the send: ${errorText(error)}. Calling helm_route again for this message is safe (it keeps the message id, and helmd delivers a repeat only once).`
						: `could not send: ${errorText(error)}. Tell the user it was not sent; do not retry without asking.`,
				);
			}
		},
	});

	pi.registerTool({
		name: "helm_captain_create",
		label: "Create captain",
		description:
			"Create a captain: a long-lived agent that owns one area of work. When the user asked for a captain and said what it is for (and, for code, the directory), create it right away; do not ask them to confirm. Only when the captain is your own suggestion, propose it first and create it after the user agrees.",
		promptSnippet: "Create a captain for an area of work",
		parameters: Type.Object({
			name: Type.String({ description: "Display name, e.g. 'Board'" }),
			purpose: Type.String({ description: "One or two sentences: what this captain owns. The router's main signal." }),
			alias: Type.Optional(Type.String({ description: "Short name for @addressing, e.g. 'board'" })),
			projectDir: Type.Optional(Type.String({ description: "Absolute path of the project its crew works in" })),
			firstMessage: Type.Optional(
				Type.String({
					description:
						"The user's own request, word for word, when they asked for work to be done: it becomes the captain's first task and its answer shows in this thread. Omit it when the user only asked to set up a captain. Never write a task the user did not ask for.",
				}),
			),
			messageId: Type.Optional(
				Type.String({
					description:
						"With firstMessage: id of the escalated message it comes from (from the router hint). Needed when more than one is waiting.",
				}),
			),
			charter: Type.Optional(
				Type.String({
					description:
						"Charter (whose account and credentials the captain runs on), by id or name. Only when the user named one; otherwise Helm picks it from the charters' descriptions.",
				}),
			),
		}),
		async execute(_id, params) {
			try {
				const create: CaptainCreateParams & { messageId?: string } = { name: params.name, purpose: params.purpose };
				if (params.alias) create.alias = params.alias;
				if (params.projectDir) create.projectDir = params.projectDir;
				Object.assign(
					create,
					await dispatch.chooseCharter(
						{ name: params.name, purpose: params.purpose, firstMessage: params.firstMessage },
						params.charter,
					),
				);
				const firstMessage = params.firstMessage?.trim();
				let escalation: UserMessageRecord | undefined;
				if (firstMessage) {
					create.firstMessage = firstMessage;
					const picked = pickEscalation(dispatch, params.messageId);
					if (!picked.ok) return fail(picked.error);
					if (picked.escalation && !picked.escalation.routedTo) {
						escalation = picked.escalation;
						// helmd (WP7 protocol additions) delivers firstMessage as a user message with this id,
						// so the captain's answer comes back as a reply to it and shows in this thread.
						create.messageId = escalation.messageId;
						if (escalation.images?.length) create.images = escalation.images.map((i) => i.input);
						dispatch.state.markOwn(escalation.messageId);
					}
				}
				const client = await dispatch.client();
				const created: CaptainCreateResult & { messageId?: string } = await client.request("captain.create", create);
				const { captain } = created;
				dispatch.state.upsertCaptain({
					id: captain.id,
					name: captain.name,
					needsYou: [],
					...(captain.alias ? { alias: captain.alias } : {}),
				});
				// The user's request went to the new captain: that escalation is routed.
				if (firstMessage && escalation) {
					dispatch.recordRouted(
						{
							captainId: captain.id,
							text: firstMessage,
							mode: "queue",
							messageId: escalation.messageId,
							step: "escalation",
							note: "first message of a captain the Dispatch model created",
							reworded: firstMessage !== escalation.text.trim(),
							...(escalation.images?.length ? { images: escalation.images } : {}),
						},
						{
							captainId: captain.id,
							messageId: created.messageId ?? escalation.messageId,
							...(created.images?.length ? { images: created.images } : {}),
						},
					);
				}
				const charter = captain.charter
					? ` It sails under the ${captain.charter} charter (${captain.charterChoice?.reason ?? "chosen"}).`
					: "";
				return ok(
					`Created captain ${captain.name} (id ${captain.id}${captain.alias ? `, @${captain.alias}` : ""}).${charter}${firstMessage ? " It received the request as its first task; its answer will appear in this thread." : " It has no task yet."}`,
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
		description:
			"Change a captain's name, alias, purpose, project directory, or its settings: its own model and thinking level, the model behind each crew kind (coding, simple, trivial), and its crew limit. Change settings only when the user asked for it. A changed model or thinking applies from the captain's next run; crew models apply to crew threads started afterwards.",
		parameters: Type.Object({
			captain: Type.String({ description: "Captain id, alias, or name" }),
			name: Type.Optional(Type.String()),
			alias: Type.Optional(Type.String({ description: "New alias; empty string clears it" })),
			purpose: Type.Optional(Type.String()),
			projectDir: Type.Optional(Type.String({ description: "New project directory; empty string clears it" })),
			model: Type.Optional(Type.String({ description: "The captain's own model, provider/id" })),
			thinking: Type.Optional(
				Type.String({ description: "The captain's thinking level: off, minimal, low, medium, high, xhigh, max" }),
			),
			crewCoding: Type.Optional(Type.String({ description: "Model for coding crew threads, provider/id" })),
			crewSimple: Type.Optional(Type.String({ description: "Model for simple crew threads, provider/id" })),
			crewTrivial: Type.Optional(Type.String({ description: "Model for trivial crew threads, provider/id" })),
			maxCrew: Type.Optional(
				Type.String({ description: 'Most crew threads it may have (not archived): a number, or "default"' }),
			),
		}),
		async execute(_id, params) {
			try {
				const target = await dispatch.resolveCaptain(params.captain, { includeArchived: true });
				if (!target.ok) return fail(target.error);
				let patch: CaptainUpdateParams["patch"] = {};
				const settings: CaptainSettingsInput = {
					model: params.model,
					thinking: params.thinking,
					coding: params.crewCoding,
					simple: params.crewSimple,
					trivial: params.crewTrivial,
					maxCrew: params.maxCrew,
				};
				if (Object.values(settings).some((v) => v !== undefined)) patch = captainSettingsPatch(settings).patch;
				if (params.name) patch.name = params.name;
				if (params.alias !== undefined) patch.alias = params.alias === "" ? null : params.alias;
				if (params.purpose) patch.purpose = params.purpose;
				if (params.projectDir !== undefined) patch.projectDir = params.projectDir === "" ? null : params.projectDir;
				if (Object.keys(patch).length === 0) return fail("nothing to change");
				const client = await dispatch.client();
				const { captain } = await client.request("captain.update", { captainId: target.captain.captain.id, patch });
				const lines = describeCaptainSettings(captain, dispatch.helmConfig().limits.maxCrewPerCaptain);
				return ok(`Updated ${captain.name}.\n${lines.join("\n")}`, { captainId: captain.id });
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
				const target = await dispatch.resolveCaptain(params.captain);
				if (!target.ok) return fail(target.error);
				const client = await dispatch.client();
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
				const client = await dispatch.client();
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
				const client = await dispatch.client();
				let captainId: string | undefined;
				if (params.captain) {
					const target = await dispatch.resolveCaptain(params.captain);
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
				const client = await dispatch.client();
				let threadId = params.thread.trim();
				if (!/-(?:captain|\d+)$/u.test(threadId)) {
					const target = await dispatch.resolveCaptain(threadId);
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
