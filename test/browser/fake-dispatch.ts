/**
 * A stand-in for the Dispatch extension on a FakePiWorld, for the browser tests (the native host
 * test and `scripts/browser-e2e.ts`): helmd's Dispatch host starts a fake Pi child, and this
 * responder does what Dispatch's router does with a browser message. It writes the Dispatch session
 * the way Pi and the Dispatch extension would (the user's message, a `helm-routed` entry, then a
 * `helm-reply` entry when the agent answers), sends the message with `agent.send` to the agent
 * its typed text addresses (`@handle`, read by the router's own `parseAddress`/`readMentions`), else to
 * the first matched agent, and answers itself when nothing matched.
 */

import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { splitBrowserContext } from "../../src/browser/context-block.ts";
import type { HelmClient } from "../../src/client/index.ts";
import { toMentionAgent } from "../../src/extension/dispatch/mentions.ts";
import { parseAddress, readMentions } from "../../src/extension/dispatch/router.ts";
import type { FakeReply, FakeTurnInput } from "../../src/pi-child/fake.ts";

export interface FakeDispatch {
	/** The world's responder: Dispatch children route; agents answer `agentReply(text)`. */
	respond(input: FakeTurnInput): Promise<FakeReply>;
	/** Messages Dispatch received, and where it sent them (undefined: answered itself). */
	routed: Array<{ text: string; agentId?: string; messageId: string }>;
}

function entry(file: string, value: Record<string, unknown>): void {
	if (!existsSync(file)) {
		mkdirSync(dirname(file), { recursive: true });
		appendFileSync(file, `${JSON.stringify({ type: "session", version: 3, id: "s0", timestamp: now(), cwd: "/" })}\n`);
	}
	appendFileSync(file, `${JSON.stringify({ id: randomUUID().slice(0, 8), timestamp: now(), ...value })}\n`);
}

/** The agent the typed text addresses or alone mentions, as Dispatch's router reads it. */
async function addressed(client: HelmClient, body: string): Promise<{ agentId: string; name: string } | undefined> {
	if (!body.includes("@")) return undefined;
	const agents = (await client.request("agent.list", {})).agents.map(toMentionAgent);
	const address = parseAddress(body, agents);
	if (address.kind === "match") return { agentId: address.agent.id, name: address.agent.name };
	const mentioned = readMentions(body, agents);
	if (mentioned.kind === "one") return { agentId: mentioned.agent.id, name: mentioned.agent.name };
	return undefined;
}

function now(): string {
	return new Date().toISOString();
}

export function fakeDispatch(
	client: HelmClient,
	options: { agentReply?: (text: string) => string } = {},
): FakeDispatch {
	const agentReply = options.agentReply ?? ((text) => `ok: ${text.split("\n")[0]}`);
	const routed: FakeDispatch["routed"] = [];
	return {
		routed,
		async respond({ text, child }) {
			if (child.options.env?.HELM_ROLE !== "dispatch") return agentReply(text);
			const file = child.options.sessionFile;
			const messageId = `m-${randomUUID()}`;
			const parts = splitBrowserContext(text);
			const target = (await addressed(client, parts?.body ?? text)) ?? parts?.hints[0];
			if (!target) {
				// Dispatch's model answers: Pi records the user's message, then the reply.
				routed.push({ text, messageId });
				entry(file, { type: "message", message: { role: "user", content: [{ type: "text", text }] } });
				const reply = "No captain matched that page; which project is it?";
				entry(file, { type: "message", message: { role: "assistant", content: [{ type: "text", text: reply }] } });
				return reply;
			}
			// The router sends it without a model turn: one `helm-routed` item, then the agent's reply.
			routed.push({ text, agentId: target.agentId, messageId });
			const details = {
				messageId,
				text,
				agentId: target.agentId,
				agentName: target.name,
				mode: "queue",
				step: "classifier",
			};
			entry(file, {
				type: "custom_message",
				customType: "helm-routed",
				content: `→ ${target.name}`,
				display: true,
				details,
			});
			const sub = await client.subscribe({}, (e) => {
				if (e.type !== "agent.reply" || e.inReplyTo !== messageId) return;
				entry(file, {
					type: "custom",
					customType: "helm-reply",
					data: {
						agentId: e.agentId,
						agentName: target.name,
						text: e.text,
						inReplyTo: messageId,
					},
				});
				void sub.close();
			});
			await client.request("agent.send", { agentId: target.agentId, text, messageId, fromUser: true });
			return "";
		},
	};
}
