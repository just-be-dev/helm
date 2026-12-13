import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { HelmExtension } from "../../src/extension/context.ts";
import { resolveConfigValue } from "../../src/extension/mcp-elicit/config-value.ts";
import {
	type McpElicitDeps,
	type McpTransportFactory,
	type PiMcp,
	registerMcpElicit,
	sameMinor,
} from "../../src/extension/mcp-elicit/index.ts";
import {
	ElicitingTransport,
	type JsonRpcMessage,
	type McpTransport,
} from "../../src/extension/mcp-elicit/transport.ts";
import { waitFor } from "../helpers.ts";

const dir = mkdtempSync(join(tmpdir(), "helm-mcp-elicit-"));
after(() => rmSync(dir, { recursive: true, force: true }));

type Handler = (event: Record<string, unknown>) => unknown;
function fakePi(): {
	pi: ExtensionAPI;
	events: string[];
	emit: (event: string, data: Record<string, unknown>) => void;
} {
	const events: string[] = [];
	const handlers = new Map<string, Handler[]>();
	const api = {
		registerCommand() {},
		on(event: string, handler: Handler) {
			events.push(event);
			handlers.set(event, [...(handlers.get(event) ?? []), handler]);
		},
	};
	const emit = (event: string, data: Record<string, unknown>) => {
		for (const h of handlers.get(event) ?? []) h({ type: event, ...data });
	};
	// SAFETY: registerMcpElicit only checks registerCommand and calls on; createMcpExtension is faked.
	return { pi: api as unknown as ExtensionAPI, events, emit };
}

const helm = (token: string | undefined) =>
	// SAFETY: registerMcpElicit reads env.token, and client() only when an elicitor is not given.
	({ env: token ? { role: "thread", home: dir, token } : { role: "thread", home: dir } }) as unknown as HelmExtension;

const built: FakeTransport[] = [];
class FakeTransport implements McpTransport {
	sent: JsonRpcMessage[] = [];
	readonly options: unknown;
	constructor(options: unknown) {
		this.options = options;
		built.push(this);
	}
	async start() {}
	async close() {}
	listeners: ((m: JsonRpcMessage) => void)[] = [];
	async send(m: JsonRpcMessage) {
		this.sent.push(m);
	}
	onMessage(l: (m: JsonRpcMessage) => void) {
		this.listeners.push(l);
		return () => {};
	}
	push(m: JsonRpcMessage) {
		for (const l of this.listeners) l(m);
	}
	onError() {
		return () => {};
	}
	onClose() {
		return () => {};
	}
}
class Http extends FakeTransport {}
class Stdio extends FakeTransport {}
const fakeMcp: PiMcp = {
	StreamableHttpTransport: Http,
	StdioTransport: Stdio,
	createMcpToolName: (server, tool) => `mcp__${server}__${tool}`,
};

function deps(over: Partial<McpElicitDeps> = {}): McpElicitDeps & { factory: () => McpTransportFactory | undefined } {
	let factory: McpTransportFactory | undefined;
	return {
		createMcpExtension: (options) => {
			factory = options.createTransport;
			return () => {};
		},
		loadPiMcp: async () => ({ mcp: fakeMcp, version: "1.10.0" }),
		piVersion: "1.10.2",
		argv: [],
		agentDir: dir,
		elicitor: { open: async () => ({ itemId: "i", answer: new Promise(() => {}) }), close: async () => {} },
		...over,
		factory: () => factory,
	};
}

describe("registerMcpElicit", () => {
	it("keeps Pi's built-in MCP without helmd, in a stand-in API, or with MCP turned off", async () => {
		assert.equal(await registerMcpElicit(fakePi().pi, helm(undefined), deps()), "no-helmd");
		// SAFETY: an API without registerCommand, like the unit tests' stand-ins.
		const bare = { on() {} } as unknown as ExtensionAPI;
		assert.equal(await registerMcpElicit(bare, helm("t"), deps()), "no-api");
		assert.equal(await registerMcpElicit(fakePi().pi, helm("t"), deps({ argv: ["pi", "--no-mcp"] })), "mcp-off");
		const off = mkdtempSync(join(dir, "off-"));
		writeFileSync(join(off, "settings.json"), JSON.stringify({ extensions: ["-builtin:mcp"] }));
		assert.equal(await registerMcpElicit(fakePi().pi, helm("t"), deps({ agentDir: off })), "mcp-off");
	});

	it("falls back, with a warning at session start, when Pi or pi-mcp does not fit", async () => {
		const a = fakePi();
		assert.equal(
			await registerMcpElicit(a.pi, helm("t"), deps({ createMcpExtension: undefined })),
			"no-createMcpExtension",
		);
		assert.deepEqual(a.events, ["session_start"]);
		const b = fakePi();
		assert.equal(await registerMcpElicit(b.pi, helm("t"), deps({ piVersion: "1.11.0" })), "version-mismatch");
		assert.deepEqual(b.events, ["session_start"]);
		const c = fakePi();
		const failing = deps({
			loadPiMcp: async () => {
				throw new Error("nope");
			},
		});
		assert.equal(await registerMcpElicit(c.pi, helm("t"), failing), "no-pi-mcp");
		assert.ok(!sameMinor("1.10.0", undefined));
		assert.ok(sameMinor("1.10.0", "1.10.9"));
	});

	it("wraps HTTP and stdio transports built like Pi's defaults", async () => {
		process.env.HELM_T5_TOKEN = "s3cret";
		const d = deps();
		const p = fakePi();
		assert.equal(await registerMcpElicit(p.pi, helm("t"), d), "wrapped");
		assert.ok(!p.events.includes("session_start"), "no fallback warning");
		const factory = d.factory();
		assert.ok(factory);
		const auth = { token: () => undefined };
		const http = factory(
			// biome-ignore lint/suspicious/noTemplateCurlyInString: mcp.json's own syntax
			{ name: "hub", config: { url: "https://hub/mcp", headers: { Authorization: "Bearer ${HELM_T5_TOKEN}" } } },
			"/work",
			auth,
		);
		assert.ok(http instanceof ElicitingTransport);
		await http.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { capabilities: {} } });
		const stdio = factory(
			{ name: "local", config: { command: "~/bin/srv", args: ["x"], cwd: "sub", env: { K: "$$1" } } },
			"/work",
			undefined,
		);
		assert.ok(stdio instanceof ElicitingTransport);
		const [h, s] = built.slice(-2);
		assert.ok(h instanceof Http && s instanceof Stdio);
		assert.deepEqual(h.options, {
			url: "https://hub/mcp",
			headers: { Authorization: "Bearer s3cret" },
			authProvider: auth,
		});
		assert.deepEqual((h.sent[0]?.params as { capabilities?: unknown } | undefined)?.capabilities, {
			elicitation: { form: {}, url: {} },
		});
		assert.deepEqual(s.options, {
			command: join(homedir(), "bin/srv"),
			args: ["x"],
			cwd: "/work/sub",
			env: { K: "$1" },
			stderr: "pipe",
		});
		delete process.env.HELM_T5_TOKEN;
	});
});

describe("config values (as Pi resolves mcp.json)", () => {
	it("interpolates env vars, escapes, and runs !commands", () => {
		const env = { A: "x", B: "" };
		// biome-ignore lint/suspicious/noTemplateCurlyInString: mcp.json's own syntax
		assert.equal(resolveConfigValue("pre-${A}-$A", env), "pre-x-x");
		// biome-ignore lint/suspicious/noTemplateCurlyInString: mcp.json's own syntax
		assert.equal(resolveConfigValue("$$A $! ${not-a-name}", env), "$A ! ${not-a-name}");
		// biome-ignore lint/suspicious/noTemplateCurlyInString: mcp.json's own syntax
		assert.equal(resolveConfigValue("${B}", env), undefined);
		assert.equal(resolveConfigValue("!echo hi", env), "hi");
		assert.equal(resolveConfigValue("plain", env), "plain");
	});
});

describe("marking elicited calls for the fallback mirror", () => {
	it("traces a tools/call the transport asked for back to Pi's tool call id", async () => {
		const marked: string[] = [];
		const opened: string[] = [];
		const d = deps({
			markElicited: (id) => marked.push(id),
			elicitor: {
				async open(req) {
					opened.push(req.message);
					return { itemId: `i${opened.length}`, answer: new Promise(() => {}) };
				},
				async close() {},
			},
		});
		const p = fakePi();
		assert.equal(await registerMcpElicit(p.pi, helm("t"), d), "wrapped");
		const factory = d.factory();
		assert.ok(factory);
		const t = factory({ name: "hub", config: { url: "https://hub/mcp" } }, "/w", undefined);
		const inner = built.at(-1);
		assert.ok(inner);
		const call = (id: number, text: string) =>
			t.send({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "desk_add_comment", arguments: { text } } });
		const ask = (id: string) =>
			inner.push({
				jsonrpc: "2.0",
				id,
				method: "elicitation/create",
				params: { mode: "url", url: "https://x", message: id, elicitationId: id },
			});
		// One MCP call in flight and a built-in tool: the server's request marks the MCP call.
		p.emit("tool_call", { toolCallId: "a", toolName: "mcp__hub__desk_add_comment", input: { text: "one" } });
		p.emit("tool_call", { toolCallId: "c", toolName: "read", input: {} });
		await call(1, "one");
		ask("r1");
		await waitFor(() => opened.length === 1);
		assert.deepEqual(marked, ["a"]);
		// A second request for the same call marks nothing more.
		ask("r2");
		await waitFor(() => opened.length === 2);
		assert.deepEqual(marked, ["a"]);
		// Two calls of one tool in flight: the one with matching arguments.
		p.emit("tool_call", { toolCallId: "b1", toolName: "mcp__hub__desk_add_comment", input: { text: "x" } });
		p.emit("tool_call", { toolCallId: "b2", toolName: "mcp__hub__desk_add_comment", input: { text: "y" } });
		await t.close();
		const t2 = factory({ name: "hub", config: { url: "https://hub/mcp" } }, "/w", undefined);
		const inner2 = built.at(-1);
		assert.ok(inner2 && inner2 !== inner);
		await t2.send({
			jsonrpc: "2.0",
			id: 2,
			method: "tools/call",
			params: { name: "desk_add_comment", arguments: { text: "y" } },
		});
		inner2.push({
			jsonrpc: "2.0",
			id: "r3",
			method: "elicitation/create",
			params: { mode: "url", url: "https://x", message: "r3", elicitationId: "r3" },
		});
		await waitFor(() => opened.length === 3);
		assert.deepEqual(marked, ["a", "b2"]);
		await t2.close();
	});
});
