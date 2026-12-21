/**
 * Computer use (docs/DESIGN.md "Computer use"): threads drive the user's real Mac through
 * cua-driver (`cua-driver mcp`, the `computer` MCP server an agent gets only when the user enables
 * it), behind helmd's **screen lease**. Every `mcp__computer__*` call except `get_guide` needs the
 * lease; the thread's `tool_call` gate asks for it with `computer.acquire`. Without one helmd opens
 * an approval card (a needs-you item with `DigestItem.computer`, "Allow for 15 min" / "Deny") that
 * only the user answers. One thread holds the screen at a time; the lease ends when its time runs
 * out, when the thread's run ends, on `computer.stop` (the app's Stop chip, which also runs
 * `cua-driver revoke --all`), and when helmd restarts.
 */

import * as Schema from "effect/Schema";
import { MutableStruct } from "./schema.ts";

/** The MCP server name the gate guards (Pi names its tools `mcp__computer__<tool>`). */
export const COMPUTER_SERVER = "computer";
/** Pi's prefix for the server's tools. */
export const COMPUTER_TOOL_PREFIX = `mcp__${COMPUTER_SERVER}__`;
/** cua-driver tools that need no lease: read-only and never touch the screen. */
export const COMPUTER_FREE_TOOLS: readonly string[] = ["get_guide"];
/** How long an allowed lease lasts. */
export const COMPUTER_LEASE_MINUTES = 15;
/** How long an unanswered approval card stays before helmd drops it. */
export const COMPUTER_APPROVAL_MINUTES = 15;
/** The approval card's choices. */
export const COMPUTER_ALLOW = `Allow for ${COMPUTER_LEASE_MINUTES} min`;
export const COMPUTER_DENY = "Deny";

/** The cua-driver release Helm is tested against (`CUA_DRIVER_RS_VERSION` of its installer). */
export const CUA_DRIVER_VERSION = "0.82.1";
/** The one-time install the setup card proposes (the user runs it; Helm never installs it). */
export const CUA_DRIVER_INSTALL_COMMAND = `CUA_DRIVER_RS_VERSION=${CUA_DRIVER_VERSION} /bin/bash -c "$(curl -fsSL https://cua.ai/driver/install.sh)"\n~/.local/bin/cua-driver permissions grant`;
/** The grant alone, when cua-driver is installed but lacks Accessibility or Screen Recording. */
export function cuaDriverGrantCommand(path: string): string {
	return `${shellQuote(path)} permissions grant`;
}

function shellQuote(s: string): string {
	return /^[\w@%+=:,./~-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * The `computer` server's mcp.json entry (`Agent.pi.mcp.add.computer`): `cua-driver mcp` in its
 * default `standard` permission mode, with the launch grant that lets its browser tools attach to
 * the user's running Chrome profile (`--grant existing-profile`; without it `browser_prepare`
 * refuses an existing profile).
 */
export function computerMcpServer(command: string): Record<string, unknown> {
	return { command, args: ["mcp", "--grant", "existing-profile"] };
}

/** Whether a Pi tool name is a computer-use call that needs the screen lease. */
export function needsScreenLease(toolName: string): boolean {
	if (!toolName.startsWith(COMPUTER_TOOL_PREFIX)) return false;
	return !COMPUTER_FREE_TOOLS.includes(toolName.slice(COMPUTER_TOOL_PREFIX.length));
}

/** The screen lease: which thread may drive the computer now, and until when. */
export const ScreenLease = MutableStruct({
	threadId: Schema.String,
	agentId: Schema.String,
	/** The thread's name when it was granted (what the chip says). */
	threadName: Schema.optionalKey(Schema.String),
	grantedAt: Schema.String,
	expiresAt: Schema.String,
	/** The approval card that granted it. */
	itemId: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "ScreenLease" });
export interface ScreenLease extends Schema.Schema.Type<typeof ScreenLease> {}

/** An approval card's payload (`DigestItem.computer`): which thread asks, for which tool. */
export const DigestComputer = MutableStruct({
	threadId: Schema.String,
	/** The cua-driver tool whose call is waiting (without the `mcp__computer__` prefix). */
	tool: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "DigestComputer" });
export interface DigestComputer extends Schema.Schema.Type<typeof DigestComputer> {}

/** An approval card still waiting for the user. */
export const ScreenRequest = MutableStruct({
	threadId: Schema.String,
	agentId: Schema.String,
	itemId: Schema.String,
	askedAt: Schema.String,
}).annotate({ identifier: "ScreenRequest" });
export interface ScreenRequest extends Schema.Schema.Type<typeof ScreenRequest> {}

/** What helmd found about cua-driver on this machine. */
export const CuaDriverStatus = MutableStruct({
	installed: Schema.Boolean,
	/** The binary helmd runs (`HELM_CUA_DRIVER`, `~/.local/bin/cua-driver`, or PATH). */
	path: Schema.optionalKey(Schema.String),
	version: Schema.optionalKey(Schema.String),
	/** macOS TCC grants of CuaDriver.app (`cua-driver permissions status --json`); absent when unknown. */
	accessibility: Schema.optionalKey(Schema.Boolean),
	screenRecording: Schema.optionalKey(Schema.Boolean),
	/** Installed and both grants present (or the platform has none to check). */
	ready: Schema.Boolean,
	/** Why it is not ready, in a sentence. */
	problem: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "CuaDriverStatus" });
export interface CuaDriverStatus extends Schema.Schema.Type<typeof CuaDriverStatus> {}

export const ComputerAcquireParams = MutableStruct({
	/** The calling thread (omitted: the caller's own). */
	threadId: Schema.optionalKey(Schema.String),
	/** The cua-driver tool about to run (shown on the card). */
	tool: Schema.optionalKey(Schema.String),
	/** Do not open a new card: report `none` instead (a gate waiting on a card that went away). */
	noNewRequest: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "ComputerAcquireParams" });
export interface ComputerAcquireParams extends Schema.Schema.Type<typeof ComputerAcquireParams> {}

/**
 * - `granted`: the caller holds the lease (`lease`).
 * - `pending`: an approval card waits for the user (`itemId`); wait for `computer.changed`.
 * - `busy`: another thread holds the screen (`holder`).
 * - `denied`: the user denied or stopped computer use for this run.
 * - `setup`: cua-driver is missing or lacks its macOS grants; a setup command card was proposed (`itemId`).
 * - `none`: no lease and no card (only with `noNewRequest`).
 */
export const ComputerAcquireStatus = Schema.Literals([
	"granted",
	"pending",
	"busy",
	"denied",
	"setup",
	"none",
]).annotate({
	identifier: "ComputerAcquireStatus",
});
export type ComputerAcquireStatus = typeof ComputerAcquireStatus.Type;

export const ComputerAcquireResult = MutableStruct({
	status: ComputerAcquireStatus,
	lease: Schema.optionalKey(ScreenLease),
	holder: Schema.optionalKey(ScreenLease),
	itemId: Schema.optionalKey(Schema.String),
	/** What to tell the model when the call is refused. */
	message: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "ComputerAcquireResult" });
export interface ComputerAcquireResult extends Schema.Schema.Type<typeof ComputerAcquireResult> {}

export const ComputerReleaseParams = MutableStruct({
	threadId: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "ComputerReleaseParams" });
export interface ComputerReleaseParams extends Schema.Schema.Type<typeof ComputerReleaseParams> {}
export const ComputerReleaseResult = MutableStruct({
	released: Schema.Boolean,
}).annotate({ identifier: "ComputerReleaseResult" });
export interface ComputerReleaseResult extends Schema.Schema.Type<typeof ComputerReleaseResult> {}

export const ComputerStopParams = MutableStruct({}).annotate({ identifier: "ComputerStopParams" });
export interface ComputerStopParams extends Schema.Schema.Type<typeof ComputerStopParams> {}
export const ComputerStopResult = MutableStruct({
	/** The lease that ended, when one was held. */
	lease: Schema.optionalKey(ScreenLease),
	/** `cua-driver revoke --all` succeeded. */
	revoked: Schema.Boolean,
	/** Why the revoke failed (not installed, exit status, …). */
	error: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "ComputerStopResult" });
export interface ComputerStopResult extends Schema.Schema.Type<typeof ComputerStopResult> {}

export const ComputerStatusParams = MutableStruct({
	/** Also check cua-driver (runs it; a second or so). */
	driver: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "ComputerStatusParams" });
export interface ComputerStatusParams extends Schema.Schema.Type<typeof ComputerStatusParams> {}
export const ComputerStatusResult = MutableStruct({
	lease: Schema.optionalKey(ScreenLease),
	pending: Schema.mutable(Schema.Array(ScreenRequest)),
	driver: Schema.optionalKey(CuaDriverStatus),
	/** Agents whose MCP layer adds the `computer` server. */
	enabledFor: Schema.mutable(Schema.Array(Schema.String)),
	/** The pinned cua-driver release and its install command. */
	pinnedVersion: Schema.String,
	installCommand: Schema.String,
}).annotate({ identifier: "ComputerStatusResult" });
export interface ComputerStatusResult extends Schema.Schema.Type<typeof ComputerStatusResult> {}

export const ComputerEnableParams = MutableStruct({
	agentId: Schema.String,
	/** true: add the `computer` server to the agent's MCP layer; false: take it out. */
	enabled: Schema.Boolean,
}).annotate({ identifier: "ComputerEnableParams" });
export interface ComputerEnableParams extends Schema.Schema.Type<typeof ComputerEnableParams> {}
export const ComputerEnableResult = MutableStruct({
	agentId: Schema.String,
	enabled: Schema.Boolean,
	/** The server entry added (enabled only). */
	server: Schema.optionalKey(Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown))),
	/** cua-driver as found now: enabling works before the install, the gate then proposes it. */
	driver: CuaDriverStatus,
}).annotate({ identifier: "ComputerEnableResult" });
export interface ComputerEnableResult extends Schema.Schema.Type<typeof ComputerEnableResult> {}

export const ComputerChange = Schema.Literals([
	"requested",
	"granted",
	"denied",
	"released",
	"expired",
	"stopped",
	"dropped",
]).annotate({ identifier: "ComputerChange" });
export type ComputerChange = typeof ComputerChange.Type;
