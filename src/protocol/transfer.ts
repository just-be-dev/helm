/**
 * Machine-to-machine transfer (docs/DESIGN.md "Machine-to-machine transfer"). The state repo is the
 * control plane: an offer is a JSON file on the receiving machine's `transfers/<machineId>` branch.
 * The bytes travel peer to peer through the `helm-iroh` sidecar (iroh-blobs, BLAKE3 verified,
 * resumable), which serves only the node ids of the user's other machines.
 */

import * as Schema from "effect/Schema";
import { MutableStruct } from "./schema.ts";

/** `voice`: a narration voice (`~/.helm/voices/<name>/`); `file` and `dir`: anything else. */
export const TransferKind = Schema.Literals(["voice", "file", "dir"]).annotate({ identifier: "TransferKind" });
export type TransferKind = typeof TransferKind.Type;

/**
 * `offered`: waiting for the receiver. `accepted`: the receiver is fetching. `received`: the
 * files are in place on the receiver. `rejected`: dismissed. `failed`: the fetch or install failed
 * (`error`); accepting again retries, keeping what was already downloaded.
 */
export const TransferStatus = Schema.Literals(["offered", "accepted", "received", "rejected", "failed"]).annotate({
	identifier: "TransferStatus",
});
export type TransferStatus = typeof TransferStatus.Type;

export const TransferFile = MutableStruct({
	/** `/`-separated, relative to the sent directory (a single file: its name). */
	path: Schema.String,
	size: Schema.Finite,
	/** BLAKE3, hex. */
	hash: Schema.String,
}).annotate({ identifier: "TransferFile" });
export interface TransferFile extends Schema.Schema.Type<typeof TransferFile> {}

/** An offer, as stored in the state repo (`transfers/<to>/<id>.json`). */
export const TransferOffer = MutableStruct({
	id: Schema.String,
	/** Sending machine id. */
	from: Schema.String,
	/** Its display name when sent. */
	fromName: Schema.optionalKey(Schema.String),
	/** Receiving machine id. */
	to: Schema.String,
	kind: TransferKind,
	/** The sent file's or directory's name (a voice's name). */
	name: Schema.String,
	/** The root hash: the file's blob, or a directory's collection (a manifest of its files' hashes). */
	root: Schema.String,
	/** `raw`: one file. `hashseq`: a directory (iroh-blobs collection). */
	format: Schema.Literals(["raw", "hashseq"]),
	/** Total bytes of the files. */
	size: Schema.Finite,
	files: Schema.mutable(Schema.Array(TransferFile)),
	/** The sender's iroh node id (where the bytes are fetched from). */
	fromNode: Schema.String,
	/** Direct address hints for `fromNode` (`ip:port`); peers otherwise find it through relays and address lookup. */
	fromAddrs: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
	/** ISO 8601. */
	created: Schema.String,
	/** ISO 8601: the receiver ignores the offer after this. */
	expires: Schema.String,
	status: TransferStatus,
	/** ISO 8601: the last status change. */
	updated: Schema.optionalKey(Schema.String),
	/** The receiver's node id, written when it accepts (so the sender serves it even before its record syncs). */
	acceptNode: Schema.optionalKey(Schema.String),
	/** Where the files landed on the receiver (`received`). */
	landedAt: Schema.optionalKey(Schema.String),
	/** Why it `failed`. */
	error: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "TransferOffer" });
export interface TransferOffer extends Schema.Schema.Type<typeof TransferOffer> {}

export const TransferDirection = Schema.Literals(["in", "out"]).annotate({ identifier: "TransferDirection" });
export type TransferDirection = typeof TransferDirection.Type;

export const TransferEntry = MutableStruct({
	direction: TransferDirection,
	offer: TransferOffer,
}).annotate({ identifier: "TransferEntry" });
export interface TransferEntry extends Schema.Schema.Type<typeof TransferEntry> {}

export const TransferSendParams = MutableStruct({
	/** Absolute path of a file or directory on this machine. */
	path: Schema.String,
	/** The receiving machine, by id or display name. */
	to: Schema.String,
	/** Default: `voice` under `~/.helm/voices/`, else `dir` or `file`. */
	kind: Schema.optionalKey(TransferKind),
}).annotate({ identifier: "TransferSendParams" });
export interface TransferSendParams extends Schema.Schema.Type<typeof TransferSendParams> {}

export const TransferSendResult = MutableStruct({ id: Schema.String, offer: TransferOffer }).annotate({
	identifier: "TransferSendResult",
});
export interface TransferSendResult extends Schema.Schema.Type<typeof TransferSendResult> {}

export const TransferListParams = MutableStruct({
	direction: Schema.optionalKey(TransferDirection),
	status: Schema.optionalKey(TransferStatus),
}).annotate({ identifier: "TransferListParams" });
export interface TransferListParams extends Schema.Schema.Type<typeof TransferListParams> {}

export const TransferListResult = MutableStruct({
	/** Newest first. */
	transfers: Schema.mutable(Schema.Array(TransferEntry)),
	/** The sidecar's state: `ready`, `starting`, or why it is not running. */
	sidecar: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "TransferListResult" });
export interface TransferListResult extends Schema.Schema.Type<typeof TransferListResult> {}

export const TransferAcceptParams = MutableStruct({
	id: Schema.String,
	/** A voice whose name exists here is refused unless this is set. */
	replace: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "TransferAcceptParams" });
export interface TransferAcceptParams extends Schema.Schema.Type<typeof TransferAcceptParams> {}

/** The offer as accepted (`accepted`): the fetch runs in the background; `transfer.changed` tells the end. */
export const TransferAcceptResult = MutableStruct({ offer: TransferOffer }).annotate({
	identifier: "TransferAcceptResult",
});
export interface TransferAcceptResult extends Schema.Schema.Type<typeof TransferAcceptResult> {}

export const TransferRejectParams = MutableStruct({ id: Schema.String }).annotate({
	identifier: "TransferRejectParams",
});
export interface TransferRejectParams extends Schema.Schema.Type<typeof TransferRejectParams> {}

export const TransferRejectResult = MutableStruct({ offer: TransferOffer }).annotate({
	identifier: "TransferRejectResult",
});
export interface TransferRejectResult extends Schema.Schema.Type<typeof TransferRejectResult> {}

/**
 * A file of an agent's Drive that lives on another machine (its lease holder): helmd asks the holder
 * for it and fetches it into `~/.helm/cache/remote/` (content-addressed).
 */
export const TransferFetchParams = MutableStruct({
	/** The agent whose Drive holds the file. */
	agent: Schema.String,
	/** Relative to the agent's Drive, with `/` separators (`artifacts/<id>/v1.png`); never leaves it. */
	path: Schema.String,
}).annotate({ identifier: "TransferFetchParams" });
export interface TransferFetchParams extends Schema.Schema.Type<typeof TransferFetchParams> {}

export const TransferFetchResult = MutableStruct({
	/** A local path: the cached copy of the file. */
	path: Schema.String,
	/** The content hash (the cache key). */
	hash: Schema.String,
	/** The machine that served it. */
	from: Schema.String,
	/** Served from the cache without asking the holder. */
	cached: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "TransferFetchResult" });
export interface TransferFetchResult extends Schema.Schema.Type<typeof TransferFetchResult> {}

/** "retro sent voices me (3 files, 48 MB)": the feed's line for an incoming offer. */
export function describeOffer(offer: TransferOffer): string {
	const who = offer.fromName ?? offer.from;
	const what = offer.kind === "voice" ? `voice ${offer.name}` : offer.name;
	const count = offer.files.length === 1 ? "1 file" : `${offer.files.length} files`;
	return `${who} sent ${what} (${count}, ${formatBytes(offer.size)})`;
}

export function formatBytes(n: number): string {
	if (n < 1000) return `${n} B`;
	const units = ["KB", "MB", "GB", "TB"];
	let v = n;
	let i = -1;
	while (v >= 1000 && i < units.length - 1) {
		v /= 1000;
		i++;
	}
	return `${v >= 10 || Number.isInteger(v) ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}
