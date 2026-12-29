/**
 * Small helpers shared by the agent and thread tool modules: a typed tool constructor, a string
 * enum schema, helmd calls with model-readable errors, and text truncation.
 */

import type { AgentToolResult, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type TSchema, Type } from "typebox";
import type { HelmClient } from "../../client/index.ts";
import { ErrorCode, HelmError } from "../../protocol/errors.ts";
import type { HelmMethod, ParamsOf, ResultOf } from "../../protocol/methods.ts";

/** Identity function that keeps parameter inference for a tool definition. */
export function defineHelmTool<T extends TSchema, D>(definition: ToolDefinition<T, D>): ToolDefinition<T, D> {
	return definition;
}

/**
 * `{ type: "string", enum: [...] }`, the string enum shape every provider accepts (the same
 * schema `StringEnum` from pi-ai builds, without a runtime import of pi-ai).
 */
export function stringEnum<const T extends readonly string[]>(values: T, options: { description?: string } = {}) {
	return Type.Unsafe<T[number]>({ type: "string", enum: [...values], ...options });
}

/** Something that hands out the shared helmd client (`HelmExtension.client`). */
export type ClientSource = () => Promise<HelmClient>;

/** The connected client, or an error a model can act on. */
export async function connectHelm(client: ClientSource): Promise<HelmClient> {
	try {
		return await client();
	} catch (error) {
		throw new Error(
			`Helm's daemon (helmd) is not reachable: ${(error as Error).message}. Try again in a moment; if it keeps failing, tell the user.`,
		);
	}
}

/** Call helmd; turn protocol errors into messages a model can act on. */
export async function callHelm<M extends HelmMethod>(
	client: ClientSource,
	method: M,
	params: ParamsOf<M>,
): Promise<ResultOf<M>> {
	const connected = await connectHelm(client);
	try {
		return await connected.request(method, params);
	} catch (error) {
		throw explainHelmError(method, error);
	}
}

export function explainHelmError(method: string, error: unknown): Error {
	if (!(error instanceof HelmError)) return error instanceof Error ? error : new Error(String(error));
	switch (error.code) {
		case ErrorCode.NotImplemented:
			return new Error(`Helm cannot do this yet (${method} is not implemented by this helmd).`);
		case ErrorCode.Unavailable:
			if ((error.data as { reason?: unknown } | undefined)?.reason === "timeout")
				return new Error(
					`Helm's daemon (helmd) did not answer ${method} in time. It may still be doing it: check whether it happened before you do it again.`,
				);
			return new Error(`Helm's daemon (helmd) is not reachable right now (${error.message}). Try again in a moment.`);
		case ErrorCode.NotFound:
			return new Error(`Not found: ${error.message}.`);
		case ErrorCode.Forbidden:
			return new Error(`Not allowed: ${error.message}.`);
		case ErrorCode.InvalidState:
			return new Error(`Not possible in the current state: ${error.message}.`);
		case ErrorCode.LimitReached:
			return new Error(`Limit reached: ${error.message}.`);
		case ErrorCode.InvalidParams:
			return new Error(`Invalid arguments: ${error.message}.`);
		default:
			return new Error(`${method} failed: ${error.message}`);
	}
}

/** A text result for the model, with structured details for renderers and scripts. */
export function textResult<D>(text: string, details: D): AgentToolResult<D> {
	return { content: [{ type: "text", text }], details };
}

/** Cut text to `max` characters, marking the cut. */
export function clip(text: string, max: number): string {
	if (text.length <= max) return text;
	return `${text.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

/** First line of a text, clipped. */
export function firstLine(text: string | undefined, max = 160): string {
	if (!text) return "";
	const line = text.trim().split("\n", 1)[0] ?? "";
	return clip(line.trim(), max);
}

/** Indent every line of a block (for quoting replies inside tool output). */
export function indent(text: string, prefix = "  "): string {
	return text
		.split("\n")
		.map((line) => (line.length > 0 ? `${prefix}${line}` : line))
		.join("\n");
}
