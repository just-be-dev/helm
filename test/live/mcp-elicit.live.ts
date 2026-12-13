/**
 * Live check of MCP elicitation (plan elicit-v2 T5) against the real `pi`: one short model call.
 *
 * A thread child (the Helm extension, HELM_ROLE=thread) talks to a fake MCP hub over streamable
 * HTTP. The hub's one tool is gated: calling it opens an SSE stream whose first message is an
 * `elicitation/create` request. The request must become a needs-you item on the agent, the
 * user's answer must go back to the hub, and the tool call must then complete.
 *
 * The gated call's result also says `approval_required`: T8's fallback mirror (fallback.ts) must
 * skip it (the transport marked the call elicited), so there is no second item. A second server's
 * tool that only answers `approval_required` is the control: the mirror turns that into an item.
 */

import { LIVE_MODEL_REF, LIVE_PROVIDER_ARGS } from "./model.ts";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { HelmClient } from "../../src/client/index.ts";
import type { Digest } from "../../src/protocol/index.ts";
import { findPi } from "../../src/cli/pi.ts";
import { extensionEntryPath } from "../../src/client/index.ts";
import { elicitationPlugin } from "../../src/daemon/elicitation/index.ts";
import { RpcPiChild } from "../../src/pi-child/index.ts";
import type { SettledRun } from "../../src/pi-child/types.ts";
import { tempHome, waitFor } from "../helpers.ts";
import { boot } from "../supervisor/harness.ts";

const PI = findPi(process.env).path;
type Msg = {
	jsonrpc: "2.0";
	id?: string | number;
	method?: string;
	params?: Record<string, unknown>;
	result?: unknown;
};

/**
 * A streamable-HTTP MCP server. `/mcp` has one gated tool, `desk_add_comment`; `/plain` has
 * `desk_publish`, which never elicits and answers `approval_required` (a hub without elicitation).
 */
async function fakeHub(): Promise<{ url: string; log: Msg[]; server: Server }> {
	const log: Msg[] = [];
	const pending = new Map<string | number, (m: Msg) => void>();
	const server = createServer(async (req, res) => {
		if (req.method !== "POST") {
			res.writeHead(req.url?.startsWith("/.well-known") ? 404 : 405).end();
			return;
		}
		let body = "";
		for await (const chunk of req) body += chunk;
		if (req.url === "/locked") {
			// A server that wants an OAuth sign-in.
			const { port } = server.address() as AddressInfo;
			res
				.writeHead(401, {
					"www-authenticate": `Bearer resource_metadata="http://127.0.0.1:${port}/.well-known/oauth-protected-resource"`,
				})
				.end();
			return;
		}
		const msg = JSON.parse(body) as Msg;
		log.push(msg);
		if (msg.method === undefined && msg.id !== undefined) {
			pending.get(msg.id)?.(msg);
			res.writeHead(202).end();
			return;
		}
		if (msg.id === undefined) {
			res.writeHead(202).end();
			return;
		}
		const reply = (result: unknown) =>
			res
				.writeHead(200, { "content-type": "application/json" })
				.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
		if (msg.method === "initialize")
			return reply({
				protocolVersion: "2025-06-18",
				capabilities: { tools: {} },
				serverInfo: { name: "fakehub", version: "0" },
			});
		if (req.url === "/plain") {
			if (msg.method === "tools/list")
				return reply({
					tools: [
						{
							name: "desk_publish",
							description: "Publish the desk.",
							inputSchema: { type: "object", properties: {} },
						},
					],
				});
			if (msg.method !== "tools/call") return reply({});
			return reply({
				content: [{ type: "text", text: "Approval required: https://desk.example/approve/2" }],
				structuredContent: {
					status: "approval_required",
					approvalUrl: "https://desk.example/approve/2",
					approvalId: "ap-2",
				},
			});
		}
		if (msg.method === "tools/list")
			return reply({
				tools: [
					{
						name: "desk_add_comment",
						description: "Add a comment to the desk. Needs the user's approval.",
						inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
					},
				],
			});
		if (msg.method !== "tools/call") return reply({});
		// The gated tool: ask for approval on the call's SSE stream, then answer the call there.
		res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
		const sse = (m: unknown) => res.write(`event: message\ndata: ${JSON.stringify(m)}\n\n`);
		// First a URL-mode elicitation (the hub's approval page), then a form.
		const opened = new Promise<Msg>((resolve) => pending.set("open-1", resolve));
		sse({
			jsonrpc: "2.0",
			id: "open-1",
			method: "elicitation/create",
			params: {
				mode: "url",
				message: "Review the desk policy",
				url: "https://desk.example/approve/1",
				elicitationId: "e-1",
			},
		});
		const page = (await opened).result as { action?: string } | undefined;
		const answer = new Promise<Msg>((resolve) => pending.set("approve-1", resolve));
		sse({
			jsonrpc: "2.0",
			id: "approve-1",
			method: "elicitation/create",
			params: {
				mode: "form",
				message: "Approve desk_add_comment?",
				requestedSchema: {
					type: "object",
					properties: { decision: { type: "string", enum: ["approve", "reject"] } },
					required: ["decision"],
				},
			},
		});
		const got = (await answer).result as { action?: string; content?: { decision?: string } } | undefined;
		const ok = page?.action === "accept" && got?.action === "accept" && got.content?.decision === "approve";
		sse({
			jsonrpc: "2.0",
			id: msg.id,
			result: {
				content: [{ type: "text", text: ok ? "Comment added: c-42." : `Not approved (${JSON.stringify(got)}).` }],
				...(ok ? {} : { isError: true }),
				// Also an approval_required payload, which the fallback mirror would turn into a second
				// item if the transport had not marked this call elicited.
				structuredContent: {
					status: "approval_required",
					approvalUrl: "https://desk.example/approve/dup",
					approvalId: "ap-dup",
				},
			},
		});
		res.end();
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`, log, server };
}

/** A project override that disables each server of the user's `mcp.json`. */
function userServersOff(): Record<string, { enabled: false }> {
	const dir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
	try {
		const config = JSON.parse(readFileSync(join(dir, "mcp.json"), "utf8")) as { mcpServers?: Record<string, unknown> };
		return Object.fromEntries(Object.keys(config.mcpServers ?? {}).map((name) => [name, { enabled: false }]));
	} catch {
		return {};
	}
}

describe("MCP elicitation against the real pi", () => {
	it("a gated tool call becomes a needs-you item, and the answer completes the call", async () => {
		const { home, cleanup } = tempHome("helm-elicit-live-");
		const hub = await fakeHub();
		const h = await boot(home, { plugins: [elicitationPlugin()] });
		let app: HelmClient | undefined;
		let c: RpcPiChild | undefined;
		try {
			await h.client.request("agent.create", { name: "Board", purpose: "p", firstMessage: "hi" });
			await waitFor(() => h.supervisor.thread("board-agent").state === "idle");
			const { thread } = await h.client.request("thread.start", { agentId: "board", name: "Desk", task: "t" });
			app = await HelmClient.connect({
				socketPath: h.daemon.paths.socket,
				hello: { role: "cli", client: { name: "helm-app" } },
				reconnect: false,
			});

			// The child works in a project whose .pi/mcp.json names the hub (trusted with --approve).
			const cwd = join(home, "project");
			mkdirSync(join(cwd, ".pi"), { recursive: true });
			writeFileSync(
				join(cwd, ".pi", "mcp.json"),
				JSON.stringify({
					mcpServers: {
						// The user's own servers stay off: the test connects only to the fake hub.
						...userServersOff(),
						desk: { url: hub.url, exposure: "direct" },
						plain: { url: hub.url.replace(/\/mcp$/, "/plain"), exposure: "direct" },
						locked: { url: hub.url.replace(/\/mcp$/, "/locked") },
					},
				}),
			);
			c = new RpcPiChild({
				command: PI,
				sessionFile: join(home, "live-session.jsonl"),
				cwd,
				model: LIVE_MODEL_REF,
				thinking: "off",
				extensions: [extensionEntryPath()],
				extraArgs: ["--no-extensions", ...LIVE_PROVIDER_ARGS, "--no-skills", "--no-context-files", "--approve"],
				env: {
					HELM_ROLE: "thread",
					HELM_HOME: home,
					HELM_SOCKET: h.daemon.paths.socket,
					HELM_THREAD_ID: thread.id,
					HELM_AGENT_ID: "board",
					HELM_TOKEN: h.ctx.tokens.issue(thread.id),
				},
			});
			const notices: string[] = [];
			const settled = new Promise<SettledRun>((resolve) =>
				c?.on((e) => {
					if (e.type === "ui" && e.request.method === "notify") notices.push(e.request.message);
					if (e.type === "settled") resolve(e.run);
					if (e.type === "error") console.log("child error:", e.message);
				}),
			);
			await c.start();
			assert.equal(
				await c.prompt(
					'Call the mcp__desk__desk_add_comment tool once with text "hello", then the mcp__plain__desk_publish tool once. Then reply with the tool results only.',
				),
				"started",
			);

			// The hub's request reaches the agent's needs-you; the user approves it in the app.
			// The URL-mode item: "Open approval" opens the link (openLink), and that survives storage
			// (digest.json) and the app's read (digest.get), as does the elicitation field.
			const page = await waitFor(
				() =>
					h.digests
						.current("board")
						.needsYou.find((i) => i.elicitation?.mode === "url" && i.link === "https://desk.example/approve/1"),
				60_000,
			);
			const onDisk = (
				JSON.parse(readFileSync(h.ctx.store.agentPaths("board").digestJson, "utf8")) as Digest
			).needsYou.find((i) => i.id === page.id);
			const viaApp = (await app.request("digest.get", { agentId: "board" })).agents[0]?.digest.needsYou.find(
				(i) => i.id === page.id,
			);
			for (const [where, it] of [
				["helmd", page],
				["digest.json", onDisk],
				["digest.get", viaApp],
			] as const) {
				assert.equal(it?.text, "desk: Review the desk policy", where);
				assert.equal(it?.link, "https://desk.example/approve/1", where);
				assert.deepEqual(it?.elicitation, { threadId: thread.id, server: "desk", mode: "url" }, where);
				assert.deepEqual(
					it?.options?.map((o) => [o.label, o.openLink === true]),
					[
						["Open approval", true],
						["Decline", false],
					],
					where,
				);
			}
			await app.request("needsYou.answer", { itemId: page.id, option: "Open approval" });

			const item = await waitFor(
				() => h.digests.current("board").needsYou.find((i) => i.elicitation?.mode === "form"),
				60_000,
			);
			assert.equal(item.text, "desk: Approve desk_add_comment?");
			assert.deepEqual(item.elicitation, { threadId: thread.id, server: "desk", mode: "form" });
			assert.deepEqual(
				item.options?.map((o) => o.label),
				["approve", "reject", "Decline"],
			);
			await app.request("needsYou.answer", { itemId: item.id, option: "approve" });

			const run = await settled;
			console.log("thread reply:", run.text);
			assert.equal(run.errorMessage, undefined);
			const init = hub.log.find((m) => m.method === "initialize");
			assert.deepEqual((init?.params?.capabilities as { elicitation?: unknown } | undefined)?.elicitation, {
				form: {},
				url: {},
			});
			const opened = hub.log.find((m) => m.id === "open-1" && m.method === undefined);
			assert.deepEqual(opened?.result, { action: "accept" });
			const response = hub.log.find((m) => m.id === "approve-1" && m.method === undefined);
			assert.deepEqual(response?.result, { action: "accept", content: { decision: "approve" } });
			assert.match(readFileSync(c.options.sessionFile, "utf8"), /Comment added: c-42/);
			await waitFor(() => !h.digests.current("board").needsYou.some((i) => i.id === item.id));

			// The fallback mirror: the control call's approval_required became an item, the gated
			// call's (already asked through the transport) did not.
			const links = () => h.digests.current("board").needsYou.map((i) => i.link);
			await waitFor(() => links().includes("https://desk.example/approve/2"), 10_000);
			await new Promise((r) => setTimeout(r, 500));
			assert.ok(!links().includes("https://desk.example/approve/dup"), "no second item for the elicited call");
			assert.equal(links().filter((l) => l === "https://desk.example/approve/2").length, 1);
			const calls = hub.log.filter((m) => m.method === "tools/call").map((m) => m.params?.name);
			assert.deepEqual(calls.sort(), ["desk_add_comment", "desk_publish"]);

			// Pi's /mcp still works, and a server that answers 401 still asks for a sign-in.
			await c.prompt("/mcp");
			const status = await waitFor(() => notices.find((n) => /locked/.test(n)), 10_000).catch(() => undefined);
			console.log("notices:", notices);
			assert.ok(status, "/mcp lists the locked server");
			assert.match(status, /sign.?in|login/i);
		} finally {
			await c?.stop();
			await app?.close();
			await h.close();
			hub.server.close();
			cleanup();
		}
	});
});
