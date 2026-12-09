/**
 * Tools of the Orchestrator model, used only on escalation: route a message, manage agents, read
 * status, digests, and threads. All of them call helmd; none touches the project.
 */

import type { AgentToolResult, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { type AgentSettingsInput, agentSettingsPatch, describeAgentSettings } from "../../protocol/agent-settings.ts";
import { ErrorCode, isHelmError } from "../../protocol/errors.ts";
import type { AgentCreateParams, AgentCreateResult, AgentUpdateParams } from "../../protocol/methods.ts";
import type { DeliveryMode } from "../../protocol/model.ts";
import type { Dispatch, SplitPartRequest } from "./dispatch.ts";
import type { UserMessageRecord } from "./state.ts";

export const DISPATCH_TOOLS = [
	"helm_route",
	"helm_route_split",
	"helm_agent_create",
	"helm_agent_update",
	"helm_agent_archive",
	"helm_status",
	"helm_digest",
	"helm_thread_read",
	"helm_handoff",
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
	dispatch: Orchestrator,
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

export function registerDispatchTools(pi: ExtensionAPI, dispatch: Orchestrator): void {
	pi.registerTool({
		name: "helm_route",
		label: "Route to agent",
		description:
			"Send the user's message to an agent. By default sends the escalated user message word for word; pass `message` only to send different text (for example a version the user approved). Pass `messageId` (from the router hint) when more than one escalated message is waiting. Each escalated message can be routed once; a second call is refused.",
		promptSnippet: "Send the user's escalated message to an agent",
		promptGuidelines: [
			"Use helm_route only when one agent clearly fits; otherwise ask the user which agent they mean.",
		],
		parameters: Type.Object({
			agent: Type.String({ description: "Agent id, alias, or name" }),
			message: Type.Optional(Type.String({ description: "Text to send. Default: the escalated user message." })),
			messageId: Type.Optional(
				Type.String({
					description: "Id of the escalated message (from the router hint). Needed when more than one is waiting.",
				}),
			),
			mode: Type.Optional(
				Type.Union([Type.Literal("queue"), Type.Literal("steer"), Type.Literal("interrupt")], {
					description: "queue (default): after the agent's current turn; steer: into it; interrupt: abort it",
				}),
			),
		}),
		async execute(_id, params) {
			try {
				const target = await dispatch.resolveAgent(params.agent);
				if (!target.ok) return fail(target.error);
				const picked = pickEscalation(dispatch, params.messageId);
				if (!picked.ok) return fail(picked.error);
				const escalation = picked.escalation;
				if (escalation?.routedTo) {
					return fail(
						`message ${escalation.messageId} was already sent to ${dispatch.state.agentName(escalation.routedTo)}; not sending it twice`,
					);
				}
				// `message` may rephrase the request; it still answers (and closes) the same escalation.
				const given = params.message?.trim();
				const text = given || escalation?.text || "";
				if (!text && !escalation?.images?.length) return fail("no message to send: pass `message`");
				const messageId = escalation?.messageId ?? `m-${crypto.randomUUID()}`;
				const mode: DeliveryMode = params.mode ?? escalation?.mode ?? "queue";
				const result = await dispatch.sendToAgent({
					agentId: target.agent.agent.id,
					text,
					mode,
					messageId,
					step: "escalation",
					note: "routed by the Orchestrator model",
					reworded: given !== undefined && given !== "" && given !== escalation?.text.trim(),
					// The user's images go with their message, reworded or not.
					...(escalation?.images?.length ? { images: escalation.images } : {}),
				});
				const name = target.agent.agent.name;
				const how = result.kept
					? `helmd keeps it for ${name}'s next run (Pi did not take it right away); do not send it again`
					: result.duplicate
						? "it had already reached it; helmd did not deliver it twice"
						: result.delivery;
				return ok(
					`Sent to ${name} (${how}). Its reply will appear in this thread; you do not need to add anything.`,
					{
						agentId: result.agentId,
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
		name: "helm_route_split",
		label: "Split to agents",
		description:
			"Send the user's escalated message to several agents at once, each with its own part: for a message that holds separate requests for different agents. Each agent receives its part, the names of the other agents, and the whole message for context. Pass at least two different agents. Write each part in the user's own words (it may repeat shared context). Sent right away; each escalated message can be routed once.",
		promptSnippet: "Send each agent its part of a message that holds requests for several agents",
		promptGuidelines: [
			"Use helm_route_split only when the message clearly holds separate requests for different agents; for one request use helm_route.",
		],
		parameters: Type.Object({
			parts: Type.Array(
				Type.Object({
					agent: Type.String({ description: "Agent id, alias, or name" }),
					text: Type.String({ description: "This agent's part, in the user's words" }),
					mode: Type.Optional(
						Type.Union([Type.Literal("queue"), Type.Literal("steer"), Type.Literal("interrupt")], {
							description: "queue (default), steer, or interrupt",
						}),
					),
				}),
				{ minItems: 2, description: "One entry per agent, in the order of the message" },
			),
			messageId: Type.Optional(
				Type.String({
					description: "Id of the escalated message (from the router hint). Needed when more than one is waiting.",
				}),
			),
		}),
		async execute(_id, params) {
			try {
				const picked = pickEscalation(dispatch, params.messageId);
				if (!picked.ok) return fail(picked.error);
				const escalation = picked.escalation;
				if (!escalation) return fail("no escalated message to split; use helm_route or ask the user");
				if (escalation.routedTo) {
					return fail(
						`message ${escalation.messageId} was already sent to ${dispatch.state.agentName(escalation.routedTo)}; not sending it twice`,
					);
				}
				// Resolve every agent first: a part that names no agent sends nothing.
				const byAgent = new Map<string, SplitPartRequest>();
				for (const p of params.parts) {
					const text = p.text.trim();
					if (!text) return fail(`the part for ${p.agent} is empty`);
					const target = await dispatch.resolveAgent(p.agent);
					if (!target.ok) return fail(`${target.error}; nothing was sent`);
					const id = target.agent.agent.id;
					const same = byAgent.get(id);
					if (same) {
						same.part = `${same.part}\n\n${text}`;
						same.segment = same.part;
					} else {
						byAgent.set(id, {
							target: { agentId: id },
							part: text,
							segment: text,
							mode: p.mode ?? escalation.mode ?? "queue",
						});
					}
				}
				if (byAgent.size < 2)
					return fail("all parts name the same agent: use helm_route to send the message to it; nothing was sent");
				const parts = [...byAgent.values()];
				const result = await dispatch.sendSplit(parts, {
					messageId: escalation.messageId,
					step: "escalation",
					message: escalation.text,
					note: `split by the Orchestrator model into ${parts.length} parts`,
					...(escalation.images?.length ? { images: escalation.images } : {}),
				});
				const sent = result.sent.map((s) => `${s.index}. ${s.name}`).join(", ");
				const failed = result.failed.map((f) => `${f.index}. ${f.name} (${f.error})`).join(", ");
				if (result.sent.length === 0) return fail(`no part could be sent: ${failed}. Tell the user.`);
				return ok(
					`Sent ${result.sent.length} of ${parts.length} parts: ${sent}.${failed ? ` Not sent: ${failed}; tell the user.` : " Their replies will appear in this thread; you do not need to add anything."}`,
					{ messageId: escalation.messageId, sent: result.sent.map((s) => s.agentId) },
					result.failed.length === 0,
				);
			} catch (error) {
				return fail(`could not send: ${errorText(error)}. Tell the user it was not sent; do not retry without asking.`);
			}
		},
	});

	pi.registerTool({
		name: "helm_agent_create",
		label: "Create agent",
		description:
			"Create an agent: a long-lived agent that owns one area of work. When the user asked for an agent and said what it is for (and, for code, the directory), create it right away; do not ask them to confirm. Only when the agent is your own suggestion, propose it first and create it after the user agrees.",
		promptSnippet: "Create an agent for an area of work",
		parameters: Type.Object({
			name: Type.String({ description: "Display name, e.g. 'Board'" }),
			purpose: Type.String({ description: "One or two sentences: what this agent owns. The router's main signal." }),
			alias: Type.Optional(Type.String({ description: "Short name for @addressing, e.g. 'board'" })),
			projectDir: Type.Optional(
				Type.String({
					description:
						"Path of the project its threads works in: absolute, ~/…, or a bare name resolved under the projects root. Helm creates it when missing.",
				}),
			),
			firstMessage: Type.Optional(
				Type.String({
					description:
						"The user's own request, word for word, when they asked for work to be done: it becomes the agent's first task and its answer shows in this thread. Omit it when the user only asked to set up an agent. Never write a task the user did not ask for.",
				}),
			),
			messageId: Type.Optional(
				Type.String({
					description:
						"With firstMessage: id of the escalated message it comes from (from the router hint). Needed when more than one is waiting.",
				}),
			),
			profile: Type.Optional(
				Type.String({
					description:
						"Profile (whose account and credentials the agent runs on), by id or name. Only when the user named one; otherwise Helm picks it from the profiles' descriptions.",
				}),
			),
		}),
		async execute(_id, params) {
			try {
				const create: AgentCreateParams & { messageId?: string } = { name: params.name, purpose: params.purpose };
				if (params.alias) create.alias = params.alias;
				if (params.projectDir) create.projectDir = params.projectDir;
				Object.assign(
					create,
					await dispatch.chooseProfile(
						{ name: params.name, purpose: params.purpose, firstMessage: params.firstMessage },
						params.profile,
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
						// so the agent's answer comes back as a reply to it and shows in this thread.
						create.messageId = escalation.messageId;
						if (escalation.images?.length) create.images = escalation.images.map((i) => i.input);
						dispatch.state.markOwn(escalation.messageId);
					}
				}
				const client = await dispatch.client();
				const created: AgentCreateResult & { messageId?: string } = await client.request("agent.create", create);
				const { agent } = created;
				dispatch.state.upsertAgent({
					id: agent.id,
					name: agent.name,
					needsYou: [],
					...(agent.alias ? { alias: agent.alias } : {}),
				});
				// The user's request went to the new agent: that escalation is routed.
				if (firstMessage && escalation) {
					dispatch.recordRouted(
						{
							agentId: agent.id,
							text: firstMessage,
							mode: "queue",
							messageId: escalation.messageId,
							step: "escalation",
							note: "first message of an agent the Orchestrator model created",
							reworded: firstMessage !== escalation.text.trim(),
							...(escalation.images?.length ? { images: escalation.images } : {}),
						},
						{
							agentId: agent.id,
							messageId: created.messageId ?? escalation.messageId,
							...(created.images?.length ? { images: created.images } : {}),
						},
					);
				}
				const profile = agent.profile
					? ` It uses the ${agent.profile} profile (${agent.profileChoice?.reason ?? "chosen"}).`
					: "";
				const madeDir = created.projectDirCreated ? ` Created the project directory ${agent.projectDir}.` : "";
				return ok(
					`Created agent ${agent.name} (id ${agent.id}${agent.alias ? `, @${agent.alias}` : ""}).${madeDir}${profile}${firstMessage ? " It received the request as its first task; its answer will appear in this thread." : " It has no task yet."}`,
					{ agentId: agent.id },
				);
			} catch (error) {
				return fail(`could not create the agent: ${errorText(error)}`);
			}
		},
	});

	pi.registerTool({
		name: "helm_agent_update",
		label: "Update agent",
		description:
			"Change an agent's name, alias, purpose, project directory, or its settings: its own model and thinking level, the model behind each thread kind (coding, simple, trivial), and its thread limit. Change settings only when the user asked for it. A changed model or thinking applies from the agent's next run; thread models apply to threads started afterwards.",
		parameters: Type.Object({
			agent: Type.String({ description: "Agent id, alias, or name" }),
			name: Type.Optional(Type.String()),
			alias: Type.Optional(Type.String({ description: "New alias; empty string clears it" })),
			purpose: Type.Optional(Type.String()),
			projectDir: Type.Optional(Type.String({ description: "New project directory; empty string clears it" })),
			model: Type.Optional(Type.String({ description: "The agent's own model, provider/id" })),
			thinking: Type.Optional(
				Type.String({ description: "The agent's thinking level: off, minimal, low, medium, high, xhigh, max" }),
			),
			threadCoding: Type.Optional(Type.String({ description: "Model for coding threads, provider/id" })),
			threadSimple: Type.Optional(Type.String({ description: "Model for simple threads, provider/id" })),
			threadTrivial: Type.Optional(Type.String({ description: "Model for trivial threads, provider/id" })),
			maxThreads: Type.Optional(
				Type.String({ description: 'Most threads it may have (not archived): a number, or "default"' }),
			),
		}),
		async execute(_id, params) {
			try {
				const target = await dispatch.resolveAgent(params.agent, { includeArchived: true });
				if (!target.ok) return fail(target.error);
				let patch: AgentUpdateParams["patch"] = {};
				const settings: AgentSettingsInput = {
					model: params.model,
					thinking: params.thinking,
					coding: params.threadCoding,
					simple: params.threadSimple,
					trivial: params.threadTrivial,
					maxThreads: params.maxThreads,
				};
				if (Object.values(settings).some((v) => v !== undefined)) patch = agentSettingsPatch(settings).patch;
				if (params.name) patch.name = params.name;
				if (params.alias !== undefined) patch.alias = params.alias === "" ? null : params.alias;
				if (params.purpose) patch.purpose = params.purpose;
				if (params.projectDir !== undefined) patch.projectDir = params.projectDir === "" ? null : params.projectDir;
				if (Object.keys(patch).length === 0) return fail("nothing to change");
				const client = await dispatch.client();
				const { agent, projectDirCreated } = await client.request("agent.update", {
					agentId: target.agent.agent.id,
					patch,
				});
				const lines = describeAgentSettings(agent, dispatch.helmConfig().limits.maxThreadsPerAgent);
				return ok(
					`Updated ${agent.name}.${projectDirCreated ? ` Created ${agent.projectDir}.` : ""}\n${lines.join("\n")}`,
					{ agentId: agent.id },
				);
			} catch (error) {
				return fail(`could not update the agent: ${errorText(error)}`);
			}
		},
	});

	pi.registerTool({
		name: "helm_agent_archive",
		label: "Archive agent",
		description: "Archive an agent whose work is finished. It can be unarchived later with /agent unarchive.",
		parameters: Type.Object({ agent: Type.String({ description: "Agent id, alias, or name" }) }),
		async execute(_id, params) {
			try {
				const target = await dispatch.resolveAgent(params.agent);
				if (!target.ok) return fail(target.error);
				const client = await dispatch.client();
				const { agent } = await client.request("agent.archive", { agentId: target.agent.agent.id });
				return ok(`Archived ${agent.name}.`, { agentId: agent.id });
			} catch (error) {
				return fail(`could not archive the agent: ${errorText(error)}`);
			}
		},
	});

	pi.registerTool({
		name: "helm_status",
		label: "Helm status",
		description: "Agents with their purpose, headline, running threads, and what needs the user.",
		promptSnippet: "Read Helm's status: agents, headlines, what needs the user",
		parameters: Type.Object({}),
		async execute() {
			try {
				const client = await dispatch.client();
				const [status, list] = await Promise.all([client.request("status", {}), client.request("agent.list", {})]);
				const lines = [
					`${status.counts.agents} agents, ${status.counts.running} running, ${status.counts.needsInput} waiting for input, ${status.counts.waiting} queued.`,
				];
				for (const info of list.agents) {
					const c = info.agent;
					lines.push(
						`- ${c.name} (id ${c.id}${c.alias ? `, @${c.alias}` : ""}): ${c.purpose}`,
						`  headline: ${info.digest.headline || "(none)"}; agent ${info.thread.state}; threads ${info.threadCounts.running}/${info.threadCounts.total} running`,
					);
					for (const item of info.digest.needsYou) lines.push(`  needs you: ${item.text}`);
				}
				if (list.agents.length === 0) lines.push("No agents yet.");
				return ok(lines.join("\n"), { counts: status.counts });
			} catch (error) {
				return fail(`could not read status: ${errorText(error)}`);
			}
		},
	});

	pi.registerTool({
		name: "helm_digest",
		label: "Helm digest",
		description: "The digest (headline, needs you, in progress, done) of one agent, or of all agents.",
		parameters: Type.Object({
			agent: Type.Optional(Type.String({ description: "Agent id, alias, or name. Omit for all." })),
		}),
		async execute(_id, params) {
			try {
				const client = await dispatch.client();
				let agentId: string | undefined;
				if (params.agent) {
					const target = await dispatch.resolveAgent(params.agent);
					if (!target.ok) return fail(target.error);
					agentId = target.agent.agent.id;
				}
				const { markdown } = await client.request("digest.get", agentId ? { agentId } : {});
				return ok(markdown || "(empty digest)");
			} catch (error) {
				return fail(`could not read the digest: ${errorText(error)}`);
			}
		},
	});

	pi.registerTool({
		name: "helm_handoff",
		label: "Hand off between agents",
		description:
			"Pass what one agent knows to another: Helm asks the source agent (`from`) to write a self-contained handoff about `about` and send it to `to` with its agent_handoff tool. The source has the context in its own conversation, so you do not read or summarise it yourself. The handoff lands in the receiver's Drive and shows as a line in this thread; the source's one-sentence reply answers the user. Pass `messageId` (from the router hint) for the user's message this handles.",
		promptSnippet: "Ask one agent to hand its findings or context to another agent",
		promptGuidelines: [
			"Use helm_handoff when the user asks to pass, share, forward or hand off what one agent found or knows to another agent; not helm_route.",
		],
		parameters: Type.Object({
			from: Type.String({ description: "The agent that has the information: id, alias, or name" }),
			to: Type.String({ description: "The agent that should receive it: id, alias, or name" }),
			about: Type.String({
				description: "What to hand off, in the user's words (the subject, and anything they said to include)",
			}),
			title: Type.Optional(Type.String({ description: "A title to suggest (the source may pick a better one)" })),
			messageId: Type.Optional(
				Type.String({ description: "Id of the escalated message (from the router hint) this handles." }),
			),
		}),
		async execute(_id, params) {
			try {
				const from = await dispatch.resolveAgent(params.from);
				if (!from.ok) return fail(from.error);
				const to = await dispatch.resolveAgent(params.to);
				if (!to.ok) return fail(to.error);
				if (from.agent.agent.id === to.agent.agent.id) return fail("from and to are the same agent");
				const picked = pickEscalation(dispatch, params.messageId);
				if (!picked.ok) return fail(picked.error);
				const escalation = picked.escalation?.routedTo === undefined ? picked.escalation : undefined;
				const messageId = escalation?.messageId ?? `m-${crypto.randomUUID()}`;
				const request: { from: string; to: string; about: string; messageId: string; title?: string } = {
					from: from.agent.agent.id,
					to: to.agent.agent.id,
					about: params.about,
					messageId,
				};
				if (params.title?.trim()) request.title = params.title.trim();
				const client = await dispatch.client();
				// helmd publishes agent.message before it answers: the echo must already count as ours.
				dispatch.state.markOwn(messageId);
				const sent = await client.request("agent.handoffRequest", request);
				// The user's message went to the source agent (framed as a handoff request): its reply answers it.
				if (escalation) {
					dispatch.recordRouted(
						{
							agentId: sent.agentId,
							text: escalation.text,
							mode: "queue",
							messageId,
							step: "escalation",
							note: `handoff request to ${to.agent.agent.id}`,
						},
						sent,
					);
				}
				const fromName = from.agent.agent.name;
				return ok(
					`Asked ${fromName} to hand off to ${to.agent.agent.name} (${sent.delivery}). The handoff shows in this thread when it is sent, and ${fromName}'s reply answers the user; you do not need to add anything.`,
					{ agentId: sent.agentId, toAgentId: sent.toAgentId, messageId: sent.messageId, delivery: sent.delivery },
					true,
				);
			} catch (error) {
				return fail(`could not ask for the handoff: ${errorText(error)}`);
			}
		},
	});

	pi.registerTool({
		name: "helm_thread_read",
		label: "Read thread",
		description:
			"A thread's state and last reply, optionally with the end of its transcript. Thread ids look like 'board-12' (work thread) or 'board-agent' (the agent's own).",
		parameters: Type.Object({
			thread: Type.String({ description: "Thread id, or an agent id/alias for its own thread" }),
			transcript: Type.Optional(Type.Boolean({ description: "Include the last transcript items. Default false." })),
			limit: Type.Optional(Type.Number({ description: "Transcript items to include. Default 10." })),
		}),
		async execute(_id, params) {
			try {
				const client = await dispatch.client();
				let threadId = params.thread.trim();
				if (!/-(?:agent|\d+)$/u.test(threadId)) {
					const target = await dispatch.resolveAgent(threadId);
					if (target.ok) threadId = target.agent.thread.id;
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
