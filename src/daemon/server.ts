/**
 * The helmd socket server: newline-delimited JSON-RPC 2.0 over a Unix socket.
 *
 * Per connection: the first request must be `hello` (role, protocol version, and for agent
 * and thread children the thread id and token). Every later request is checked against
 * METHOD_ROLES and dispatched through the HandlerRegistry. Requests on one connection run
 * concurrently; responses carry the request id.
 */

import { randomUUID } from "node:crypto";
import { chmodSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { ErrorCode, HelmError } from "../protocol/errors.ts";
import {
	encodeLine,
	isNotification,
	isRequest,
	type JsonRpcFailure,
	type JsonRpcId,
	type JsonRpcSuccess,
	LineReader,
} from "../protocol/jsonrpc.ts";
import {
	type HelloParams,
	HelloParams as HelloParamsSchema,
	type HelloResult,
	isHelmMethod,
	METHOD_ROLES,
	PROTOCOL_VERSION,
	paramsSchema,
	resolveMethodAlias,
} from "../protocol/methods.ts";
import {
	type AgentIds,
	downgradeToV1,
	upgradeMethod,
	upgradeRole,
	upgradeV1,
	V1_PROTOCOL_VERSION,
} from "../protocol/legacy.ts";
import { resolveRole } from "../protocol/model.ts";
import { type DecodableSchema, decodeJson } from "../protocol/schema.ts";
import type { ConnectionInfo, DaemonContext } from "./context.ts";
import type { HandlerContext } from "./registry.ts";

/**
 * Longest request line helmd accepts (the client keeps LineReader's larger default for responses
 * such as `thread.read` transcripts). Requests carry text a person or a model wrote, and images
 * (base64) up to `attachments.maxTotalBytes` (24 MiB by default, 32 MiB as base64); a request
 * over the limit closes the connection, so the limits in config.json should stay below it.
 */
export const MAX_REQUEST_LINE_BYTES = 40 * 1024 * 1024;

interface Connection {
	socket: Socket;
	info: ConnectionInfo | undefined;
	cleanups: Array<() => void>;
	closed: boolean;
	/** The client speaks protocol v1 (names from before the captains → agents rename). */
	v1: boolean;
}

export class HelmServer {
	private server: Server | undefined;
	private readonly connections = new Set<Connection>();
	private readonly ctx: DaemonContext;
	private accepting = true;

	constructor(ctx: DaemonContext) {
		this.ctx = ctx;
	}

	get connectionCount(): number {
		return this.connections.size;
	}

	/** Listen on the socket path with mode 0600. The caller has removed any stale socket. */
	listen(socketPath: string): Promise<void> {
		const server = createServer((socket) => this.accept(socket));
		this.server = server;
		return new Promise((resolve, reject) => {
			const previous = process.umask(0o177);
			server.once("error", (error) => {
				process.umask(previous);
				reject(error);
			});
			server.listen(socketPath, () => {
				process.umask(previous);
				try {
					chmodSync(socketPath, 0o600);
				} catch {
					// best effort; umask already applied
				}
				resolve();
			});
		});
	}

	/** Stop accepting, close every connection, remove the socket file. */
	async close(socketPath: string): Promise<void> {
		this.accepting = false;
		const server = this.server;
		// server.close() only calls back once every connection is gone, so drop them first.
		const closed = server ? new Promise<void>((resolve) => server.close(() => resolve())) : Promise.resolve();
		for (const conn of this.connections) this.closeConnection(conn);
		for (const conn of this.connections) conn.socket.destroy();
		this.connections.clear();
		await closed;
		rmSync(socketPath, { force: true });
	}

	/** The identified connections (after `hello`). */
	connectionInfos(): ConnectionInfo[] {
		const infos: ConnectionInfo[] = [];
		for (const conn of this.connections) if (conn.info && !conn.closed) infos.push(conn.info);
		return infos;
	}

	/** Close the connections authenticated as this thread (its token was revoked). */
	dropThread(threadId: string): void {
		for (const conn of this.connections) {
			if (conn.info?.threadId !== threadId) continue;
			this.ctx.log.info(`closing connection ${conn.info.id}: the token of ${threadId} was revoked`);
			this.closeConnection(conn);
			conn.socket.destroy();
		}
	}

	private accept(socket: Socket): void {
		if (!this.accepting) {
			socket.destroy();
			return;
		}
		const conn: Connection = { socket, info: undefined, cleanups: [], closed: false, v1: false };
		this.connections.add(conn);
		const reader = new LineReader((line) => this.handleLine(conn, line), { maxLineBytes: MAX_REQUEST_LINE_BYTES });
		socket.on("data", (chunk) => {
			try {
				reader.push(chunk);
			} catch (error) {
				this.ctx.log.warn("dropping connection with oversized line", (error as Error).message);
				socket.destroy();
			}
		});
		socket.on("error", () => {
			// peer vanished; "close" follows
		});
		socket.on("close", () => {
			this.closeConnection(conn);
			this.connections.delete(conn);
		});
	}

	private closeConnection(conn: Connection): void {
		if (conn.closed) return;
		conn.closed = true;
		for (const cleanup of conn.cleanups.splice(0)) {
			try {
				cleanup();
			} catch (error) {
				this.ctx.log.warn("connection cleanup failed", error);
			}
		}
	}

	/** Own-thread ids are told apart from other strings by the agents that exist. */
	private readonly agentIds: AgentIds = { has: (id) => this.ctx.store.getAgent(id) !== undefined };

	private send(conn: Connection, message: unknown): void {
		if (conn.closed || conn.socket.destroyed) return;
		conn.socket.write(encodeLine(conn.v1 ? downgradeToV1(message, this.agentIds) : message));
	}

	private sendError(conn: Connection, id: JsonRpcId | null, error: HelmError): void {
		const failure: JsonRpcFailure = { jsonrpc: "2.0", id, error: error.toJSON() };
		this.send(conn, failure);
	}

	private handleLine(conn: Connection, line: string): void {
		let message: unknown;
		try {
			message = JSON.parse(line);
		} catch {
			this.sendError(conn, null, new HelmError(ErrorCode.ParseError, "invalid JSON"));
			return;
		}
		if (isNotification(message)) return; // clients have nothing to notify helmd about
		if (!isRequest(message)) {
			this.sendError(conn, null, new HelmError(ErrorCode.InvalidRequest, "expected a JSON-RPC request"));
			return;
		}
		void this.handleRequest(conn, message.id, message.method, message.params);
	}

	private async handleRequest(conn: Connection, id: JsonRpcId, method: string, params: unknown): Promise<void> {
		const afterResponse: Array<() => void> = [];
		try {
			let result: unknown;
			if (method === "hello") {
				if (isV1Hello(params) && !conn.info) {
					conn.v1 = true;
					params = upgradeV1({ ...params, role: upgradeRole(String(params.role)) }, this.agentIds);
				}
				result = this.hello(conn, checkParams(HelloParamsSchema, method, params));
			} else {
				const info = conn.info;
				if (!info) throw new HelmError(ErrorCode.Unauthorized, "send hello first");
				const calledAs = method;
				if (conn.v1) {
					method = upgradeMethod(method);
					params = upgradeV1(params, this.agentIds);
				}
				method = resolveMethodAlias(method);
				if (!isHelmMethod(method)) throw new HelmError(ErrorCode.MethodNotFound, `unknown method ${calledAs}`);
				if (!METHOD_ROLES[method].includes(info.role)) {
					throw new HelmError(ErrorCode.Forbidden, `${info.role} connections may not call ${method}`);
				}
				const hctx: HandlerContext = {
					conn: info,
					daemon: this.ctx,
					notify: (m, p) => this.send(conn, { jsonrpc: "2.0", method: m, params: p }),
					onClose: (cleanup) => {
						if (conn.closed) cleanup();
						else conn.cleanups.push(cleanup);
					},
					afterResponse: (fn) => afterResponse.push(fn),
					calledAs,
				};
				result = await this.ctx.handlers.dispatch(method, checkParams(paramsSchema(method), method, params), hctx);
			}
			const success: JsonRpcSuccess = { jsonrpc: "2.0", id, result: result ?? {} };
			this.send(conn, success);
			for (const fn of afterResponse) fn();
		} catch (error) {
			const helmError = HelmError.from(error);
			if (helmError.code === ErrorCode.InternalError) this.ctx.log.error(`${method} failed`, error);
			this.sendError(conn, id, helmError);
		}
	}

	private hello(conn: Connection, params: HelloParams): HelloResult {
		if (conn.info) throw new HelmError(ErrorCode.InvalidRequest, "hello already done on this connection");
		if (params.protocolVersion !== PROTOCOL_VERSION && !conn.v1) {
			throw new HelmError(
				ErrorCode.VersionMismatch,
				`protocol version ${params.protocolVersion} not supported (helmd speaks ${PROTOCOL_VERSION})`,
				{ protocolVersion: PROTOCOL_VERSION },
			);
		}
		// A legacy role name (`bridge`) is the role it stands for.
		const role = resolveRole(params.role);
		if (!role) throw new HelmError(ErrorCode.InvalidParams, `unknown role ${params.role}`);

		const info: ConnectionInfo = { id: randomUUID(), role };
		if (typeof params.client?.pid === "number") info.pid = params.client.pid;
		if (typeof params.client?.name === "string") info.clientName = params.client.name;
		const result: HelloResult = {
			protocolVersion: conn.v1 ? V1_PROTOCOL_VERSION : PROTOCOL_VERSION,
			daemon: this.ctx.info,
			connectionId: info.id,
			role,
		};
		if (role === "agent" || role === "thread") {
			const { threadId, token } = params;
			if (!threadId || !token || !this.ctx.tokens.verify(threadId, token)) {
				throw new HelmError(ErrorCode.Unauthorized, "invalid thread id or token");
			}
			const thread = this.ctx.store.getThread(threadId);
			const agent = thread ? this.ctx.store.getAgent(thread.agentId) : undefined;
			if (!thread || !agent) throw new HelmError(ErrorCode.Unauthorized, `unknown thread ${threadId}`);
			if (thread.role !== role) {
				throw new HelmError(ErrorCode.Unauthorized, `thread ${threadId} has role ${thread.role}, not ${role}`);
			}
			info.threadId = thread.id;
			info.agentId = agent.id;
			result.self = { thread, agent, drivePath: this.ctx.store.agentPaths(agent.id).drive };
		}
		conn.info = info;
		this.ctx.log.debug(`hello ${info.role}${info.threadId ? ` ${info.threadId}` : ""}`, params.client);
		return result;
	}
}

/** A `hello` from a client built before the rename (protocol v1, served through the adapter). */
function isV1Hello(params: unknown): params is { role?: unknown; protocolVersion: number } {
	return (
		params !== null &&
		typeof params === "object" &&
		(params as { protocolVersion?: unknown }).protocolVersion === V1_PROTOCOL_VERSION
	);
}

/** A request's params checked against the method's schema; omitted params are `{}`. */
function checkParams<S extends DecodableSchema>(schema: S, method: string, params: unknown): S["Type"] {
	const r = decodeJson(schema, params ?? {});
	if (!r.ok) throw new HelmError(ErrorCode.InvalidParams, `${method}: ${r.error}`);
	return r.value;
}
