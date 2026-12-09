/**
 * The protocol as one JSON Schema document (draft 2020-12), generated from the Effect Schemas:
 * for readers and tools outside TypeScript (the Rust app, other clients). Written to
 * `docs/protocol.schema.json` by `mise run protocol:gen`; `test/protocol/` fails when the
 * committed file is out of date.
 *
 * The root is an object whose properties name the entry points: every method's params and
 * result, the event and Orchestrator-event unions, the JSON-RPC framing, and the records helmd keeps
 * on disk. Each named schema is a `$defs` entry (its `identifier` annotation).
 */

import * as Schema from "effect/Schema";
import { Artifact, OutputFile } from "./artifacts.ts";
import { HelmConfigFile } from "./config.ts";
import { DispatchEventNotificationParams } from "./dispatch.ts";
import { HelmErrorShape } from "./errors.ts";
import { HelmEvent } from "./events.ts";
import { JsonRpcMessage } from "./jsonrpc.ts";
import { EventNotificationParams, HelmMethods, PROTOCOL_VERSION } from "./methods.ts";
import { Agent, Digest, NeedsYouRecord, RoutingRecord, Schedule, Thread } from "./model.ts";
import { ReviewGuide, ReviewGuideSubmission, ReviewSkeleton, ReviewState } from "./review.ts";
import { Task } from "./tasks.ts";
import { WorkLogEntry, WorkSummary } from "./work.ts";

/** The entry points of the protocol, by name. */
export const Protocol = Schema.Struct({
	/** `HelmMethods`: method name → `{ params, result }`. */
	methods: HelmMethods,
	/** `event` notification params, and the event union itself. */
	eventNotification: EventNotificationParams,
	event: HelmEvent,
	/** `dispatch.event` notification params. */
	dispatchEventNotification: DispatchEventNotificationParams,
	jsonRpc: JsonRpcMessage,
	error: HelmErrorShape,
	/** Files under `~/.helm`. */
	records: Schema.Struct({
		config: HelmConfigFile,
		agent: Agent,
		thread: Thread,
		task: Task,
		digest: Digest,
		needsYou: NeedsYouRecord,
		schedule: Schedule,
		routing: RoutingRecord,
		artifact: Artifact,
		output: OutputFile,
		workLog: WorkLogEntry,
		workSummary: WorkSummary,
		reviewGuide: ReviewGuide,
		reviewState: ReviewState,
	}),
	/** Guided review shapes no method result carries (`review.submitGuide` takes the submission untyped). */
	review: Schema.Struct({
		skeleton: ReviewSkeleton,
		submission: ReviewGuideSubmission,
	}),
}).annotate({ identifier: "HelmProtocol" });

/** A standalone JSON Schema: `$schema`, the root `$ref`, and `$defs`. */
export interface ProtocolJsonSchema {
	$schema: string;
	$id: string;
	$ref?: string;
	$defs: Record<string, unknown>;
	[key: string]: unknown;
}

/** The JSON Schema document, as committed in `docs/protocol.schema.json`. */
export function protocolJsonSchema(): ProtocolJsonSchema {
	const doc = Schema.toJsonSchemaDocument(Protocol);
	return {
		$schema: "https://json-schema.org/draft/2020-12/schema",
		$id: `urn:helm:protocol:v${PROTOCOL_VERSION}`,
		...doc.schema,
		$defs: doc.definitions,
	};
}

/** The file's text: key order from the schemas, tabs, trailing newline. Generated, so Biome skips it. */
export function protocolJsonSchemaText(): string {
	return `${JSON.stringify(protocolJsonSchema(), null, "\t")}\n`;
}
