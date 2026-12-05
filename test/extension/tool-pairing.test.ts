import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ContextEvent } from "@earendil-works/pi-coding-agent";
import { MISSING_RESULT_TEXT, pairToolCalls, registerToolPairing } from "../../src/extension/tool-pairing/index.ts";

type AgentMessage = ContextEvent["messages"][number];

const user = (text: string) => ({ role: "user", content: [{ type: "text", text }], timestamp: 1 }) as AgentMessage;
const assistant = (stopReason: string, ...callIds: string[]) =>
	({
		role: "assistant",
		content: [
			{ type: "text", text: "working" },
			...callIds.map((id) => ({ type: "toolCall", id, name: "bash", arguments: {} })),
		],
		stopReason,
		timestamp: 1,
	}) as unknown as AgentMessage; // SAFETY: test fixture; only role, content and stopReason are read.
const result = (id: string) =>
	({
		role: "toolResult",
		toolCallId: id,
		toolName: "bash",
		content: [{ type: "text", text: "done" }],
		isError: false,
		timestamp: 1,
	}) as AgentMessage;

const shape = (messages: readonly AgentMessage[]) =>
	messages.map((m) => {
		const r = m as { role: string; toolCallId?: string; content?: unknown };
		if (r.role === "toolResult") return `result:${r.toolCallId}`;
		if (r.role === "assistant") {
			const ids = (r.content as { type: string; id?: string }[]).filter((b) => b.type === "toolCall").map((b) => b.id);
			return ids.length ? `assistant:${ids.join(",")}` : "assistant";
		}
		return r.role;
	});

describe("pairToolCalls", () => {
	it("leaves a well-formed history alone", () => {
		const messages = [user("go"), assistant("toolUse", "a", "b"), result("a"), result("b"), assistant("stop")];
		assert.equal(pairToolCalls(messages), undefined);
	});

	it("drops an aborted message whose tool call never ran (helm-24: restart mid-stream, then a resume note)", () => {
		const messages = [
			user("go"),
			assistant("toolUse", "a"),
			result("a"),
			user("[helm] helmd restarted while you were working"),
			assistant("aborted", "orphan"),
			user("helmd restarted and cut your turn short"),
		];
		assert.deepEqual(shape(pairToolCalls(messages) ?? []), ["user", "assistant:a", "result:a", "user", "user"]);
	});

	it("drops an aborted tool call at the end of the history", () => {
		assert.deepEqual(shape(pairToolCalls([user("go"), assistant("error", "x")]) ?? []), ["user"]);
	});

	it("keeps an aborted message whose tool calls all have results (aborted after the tools ran)", () => {
		const messages = [user("go"), assistant("aborted", "a"), result("a"), user("next")];
		assert.equal(pairToolCalls(messages), undefined);
	});

	it("adds an error result for a completed tool call that has none (Pi killed while the tool ran)", () => {
		const repaired = pairToolCalls([user("go"), assistant("toolUse", "a", "b"), result("a"), user("resume")]);
		assert.deepEqual(shape(repaired ?? []), ["user", "assistant:a,b", "result:a", "result:b", "user"]);
		const added = repaired?.[3] as { isError: boolean; content: { text: string }[] };
		assert.equal(added.isError, true);
		assert.equal(added.content[0]?.text, MISSING_RESULT_TEXT);
	});

	it("drops a tool result with no matching call", () => {
		assert.deepEqual(shape(pairToolCalls([user("go"), result("stray"), assistant("stop")]) ?? []), [
			"user",
			"assistant",
		]);
	});

	it("keeps system messages in place and lets a result follow a system message", () => {
		// SAFETY: a transcript system message as context_with_system delivers it; only its role is read.
		const sys = { role: "system", sections: { mcp_servers: "x" } } as unknown as AgentMessage;
		assert.equal(
			pairToolCalls([sys, user("go"), assistant("toolUse", "a"), sys, result("a"), sys, user("more")]),
			undefined,
		);
		assert.deepEqual(shape(pairToolCalls([sys, user("go"), assistant("aborted", "x"), sys, user("again")]) ?? []), [
			"system",
			"user",
			"system",
			"user",
		]);
	});

	it("is wired to Pi's context_with_system hook (a `context` result would rebuild the prompt head) and returns nothing when there is nothing to repair", async () => {
		let handler: ((event: { messages: AgentMessage[] }) => unknown) | undefined;
		// SAFETY: registerToolPairing only calls pi.on("context_with_system", …).
		const on = (name: string, h: typeof handler) => {
			if (name === "context_with_system") handler = h;
		};
		const pi = { on } as unknown as Parameters<typeof registerToolPairing>[0];
		registerToolPairing(pi);
		assert.ok(handler);
		assert.equal(await handler({ messages: [user("go")] }), undefined);
		const out = (await handler({ messages: [user("go"), assistant("aborted", "x"), user("again")] })) as {
			messages: AgentMessage[];
		};
		assert.deepEqual(shape(out.messages), ["user", "user"]);
	});
});
