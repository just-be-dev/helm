/**
 * The handler registry: method name → handler. The server dispatches every request through it.
 * The skeleton registers core handlers and a "not implemented" stub for every other protocol
 * method; WP2 replaces the stubs with `registry.register(method, handler, { replace: true })`.
 */

import { ErrorCode, HelmError, notImplemented } from "../protocol/errors.ts";
import { HELM_METHODS, type HelmMethod, type ParamsOf, type ResultOf } from "../protocol/methods.ts";
import type { ConnectionInfo, DaemonContext } from "./context.ts";

export interface HandlerContext {
	/** The calling connection (after `hello`). */
	conn: ConnectionInfo;
	daemon: DaemonContext;
	/** Push a notification to this connection only. */
	notify(method: string, params: unknown): void;
	/** Register cleanup to run when this connection closes. */
	onClose(cleanup: () => void): void;
	/** Run after this request's response is written (e.g. to stream replayed events after the result). */
	afterResponse(fn: () => void): void;
	/** The method name as the client sent it: differs from the handler's name for a legacy alias (`bridge.subscribe`). */
	calledAs?: string;
}

export type Handler<M extends HelmMethod> = (
	params: ParamsOf<M>,
	ctx: HandlerContext,
) => ResultOf<M> | Promise<ResultOf<M>>;

type AnyHandler = (params: unknown, ctx: HandlerContext) => unknown;

interface Entry {
	handler: AnyHandler;
	stub: boolean;
}

export class HandlerRegistry {
	private readonly handlers = new Map<string, Entry>();

	/** Register a handler. Throws if one exists unless it is a stub or `replace` is set. */
	register<M extends HelmMethod>(method: M, handler: Handler<M>, options: { replace?: boolean } = {}): void {
		const existing = this.handlers.get(method);
		if (existing && !existing.stub && !options.replace) {
			throw new Error(`handler for ${method} already registered`);
		}
		this.handlers.set(method, { handler: handler as AnyHandler, stub: false });
	}

	/** Register "not implemented" stubs for every protocol method without a handler. */
	stubRemaining(): void {
		for (const method of HELM_METHODS) {
			if (this.handlers.has(method)) continue;
			this.handlers.set(method, {
				stub: true,
				handler: () => {
					throw notImplemented(method);
				},
			});
		}
	}

	/** The current handler of `method` (a plugin that wraps another's handler calls it). */
	get(method: string): ((params: unknown, ctx: HandlerContext) => unknown) | undefined {
		return this.handlers.get(method)?.handler;
	}

	has(method: string): boolean {
		return this.handlers.has(method);
	}

	isStub(method: string): boolean {
		return this.handlers.get(method)?.stub ?? false;
	}

	/** Methods with a real handler. */
	implemented(): string[] {
		return [...this.handlers].filter(([, e]) => !e.stub).map(([m]) => m);
	}

	async dispatch(method: string, params: unknown, ctx: HandlerContext): Promise<unknown> {
		const entry = this.handlers.get(method);
		if (!entry) throw new HelmError(ErrorCode.MethodNotFound, `unknown method ${method}`);
		return entry.handler(params ?? {}, ctx);
	}
}
