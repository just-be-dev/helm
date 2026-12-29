/**
 * Which protocol types the Helm app reads, and the few choices the schema cannot make for Rust.
 * `scripts/protocol-rust/generate.ts` turns this list plus `docs/protocol.schema.json` into
 * `app/src/protocol_gen.rs` (`mise run protocol:gen`). Types are generated with every field of
 * their schema; struct types they reference are generated too, so only the entry points are
 * listed here.
 *
 * Rules (see `generate.ts` for the code):
 * - every struct is `#[serde(rename_all = "camelCase", default)]` and derives `Default`, so a
 *   record from an older or newer helmd still parses;
 * - a required field is `T`; an optional one is `Option<T>`, except arrays (`Vec<T>`, empty when
 *   absent), records (`BTreeMap`) and booleans (`bool`, false when absent);
 * - strings and string-literal unions are `String`; other unions, and objects without
 *   properties, are `serde_json::Value`;
 * - JSON numbers are `f64` unless `INTEGERS` names the property.
 */

/** `$defs` names the app deserializes (method results, records, event payloads). */
export const ROOTS: readonly string[] = [
	// status, daemon
	"StatusResult",
	"DaemonInfo",
	// agents and threads
	"AgentListResult",
	"AgentGetResult",
	"AgentMcpResult",
	"SettingsMcpResult",
	"ThreadReadResult",
	"BackgroundReadResult",
	"BackgroundStopResult",
	"ReplyQuestion",
	// digests, needs-you items, commands
	"NeedsYouHistoryResult",
	// tasks
	"TaskListResult",
	// profiles, models, settings
	"ProfileListResult",
	"ModelsListResult",
	"SettingsGetResult",
	// Orchestrator host
	"DispatchStateResult",
	"DispatchHostState",
	"DispatchReadResult",
	"DispatchSeenResult",
	// artifacts and outputs
	"ArtifactListResult",
	"ArtifactGetResult",
	"ArtifactDecisionsResult",
	"ArtifactCancelDecisionsResult",
	"ArtifactDecideResult",
	"ArtifactCommentsResult",
	"ArtifactSaveCommentResult",
	"ArtifactSendCommentsResult",
	"ArtifactFollowUpResult",
	"ArtifactResolveProposalResult",
	"ArtifactResolveLinkResult",
	"OutputListResult",
	// machine
	"MachineGetResult",
	// auto-update
	"UpdateStatus",
	// leases
	"LeaseStatusResult",
	"LeaseAcquireResult",
	"LeaseReleaseResult",
	// computer use (the screen lease)
	"ComputerStatusResult",
	"ComputerStopResult",
	// usage
	"UsageSummaryResult",
	"UsageLimitsResult",
	// recent work
	"WorkRecentResult",
	// guided review
	"ReviewSkeleton",
	"ReviewGuide",
	"ReviewState",
	"ReviewGetResult",
	"ReviewStateResult",
	"ReviewFollowUpResult",
	"ReviewSetStateResult",
	"ReviewSubmitGuideResult",
];

/** Names for inline object schemas (`Def.prop`, `Def.prop[]` for array items). */
export const INLINE_NAMES: Readonly<Record<string, string>> = {
	"StatusResult.daemon": "DaemonStatus",
	"DaemonStatus.liveReload": "LiveReloadInfo",
	"StatusResult.counts": "Counts",
	"DaemonInfo.liveReload": "LiveReloadInfo",
	"AgentGetResult.threadCounts": "ThreadCounts",
	"AgentInfo.threadCounts": "ThreadCounts",
	"Agent.createdBy": "AgentCreator",
	"ThreadReadResult.transcript": "Transcript",
	"CommandProposal.declined": "CommandDeclined",
};

/** Rust types of JSON numbers, by property name (`Def.prop` wins over a bare property name). */
export const INTEGERS: Readonly<Record<string, "u32" | "u64" | "i64" | "usize" | "f64">> = {
	// counts
	running: "u32",
	"PullRequest.number": "u64",
	"DigestPullRequest.number": "u64",
	"PullRequestInput.number": "u64",
	unresolvedThreads: "u32",
	needsInput: "u32",
	agents: "u32",
	threads: "u32",
	waiting: "u32",
	processes: "u32",
	subscribers: "u32",
	pending: "u32",
	"ThreadCounts.total": "u32",
	"ThreadBackground.restarts": "u32",
	pid: "u32",
	version: "u32",
	line: "u32",
	width: "u32",
	height: "u32",
	// tokens, sizes, sequence numbers
	turns: "u64",
	calls: "u64",
	// (`input` and friends are also the names of per-token prices, so only for these.)
	"TranscriptUsage.input": "u64",
	"TranscriptUsage.output": "u64",
	"TranscriptUsage.cacheRead": "u64",
	"TranscriptUsage.cacheWrite": "u64",
	inputTokens: "u64",
	outputTokens: "u64",
	cacheReadTokens: "u64",
	cacheWriteTokens: "u64",
	tokensBefore: "u64",
	threadCount: "u64",
	durationMs: "u64",
	bytes: "u64",
	headSeq: "u64",
	oldestSeq: "u64",
	seq: "u64",
	// byte offsets into text
	start: "usize",
	end: "usize",
	// …except video spans, which are seconds
	"VideoRange.start": "f64",
	"VideoRange.end": "f64",
	"VideoScene.start": "f64",
	"VideoScene.end": "f64",
	"VideoSegment.start": "f64",
	"VideoSegment.end": "f64",
	"VideoTranscriptMark.segment": "usize",
	"VideoTranscriptMark.last": "usize",
	exitCode: "i64",
	// guided review
	"ReviewHunk.oldStart": "u32",
	"ReviewHunk.oldLines": "u32",
	"ReviewHunk.newStart": "u32",
	"ReviewHunk.newLines": "u32",
	"ReviewHunk.added": "u32",
	"ReviewHunk.removed": "u32",
	"ReviewFile.added": "u32",
	"ReviewFile.removed": "u32",
	"ReviewFile.similarity": "u32",
	"ReviewSkeleton.commits": "u32",
	"ReviewTotals.files": "u32",
	"ReviewTotals.hunks": "u32",
	"ReviewTotals.added": "u32",
	"ReviewTotals.removed": "u32",
	"ReviewTotals.mechanical": "u32",
	"ReviewHunkText.oldStart": "u32",
	"ReviewHunkText.newStart": "u32",
	revision: "u32",
	"ReviewSent.count": "u32",
	"ReviewAnchor.startLine": "u32",
	"ReviewAnchor.endLine": "u32",
};

/**
 * Field types the rules get wrong for the app, by `Def.prop`. Keep each one explained: every
 * entry here is a field a protocol change does not update by itself.
 */
export const FIELD_TYPES: Readonly<Record<string, string>> = {
	// Absent means true: older records lack them, so the app must tell absent from false.
	"DigestItem.allowText": "Option<bool>",
	"CommandProposal.shareOutput": "Option<bool>",
	"SoundChoice.enabled": "Option<bool>",
	"ExtraUsage.enabled": "Option<bool>",
	// A select dialog has options, an input dialog none.
	"DispatchDialog.options": "Option<Vec<String>>",
	// Absent on items that are not assistant messages.
	"DispatchItem.toolCalls": "Option<Vec<String>>",
	// The app shows open tasks by phase name; the schema lists the phases as fields.
	"AgentDigest.taskCounts": "BTreeMap<String, u32>",
};

/** Structs that embed another struct's fields (`#[serde(flatten)]`): struct → field → type. */
export const FLATTEN: Readonly<Record<string, Readonly<Record<string, string>>>> = {
	UsageByBilling: { totals: "UsageTotals" },
	UsageByRole: { totals: "UsageTotals" },
	UsageByModel: { totals: "UsageTotals" },
	UsageByAgent: { totals: "UsageTotals" },
	UsageByProfile: { totals: "UsageTotals" },
	UsageByThread: { totals: "UsageTotals" },
};

/** Structs the app also sends back to helmd (`Serialize`; absent optional fields stay absent). */
export const SERIALIZE: readonly string[] = ["ArtifactCommentAnchor", "SoundChoice"];

/** Small all-number structs the app copies around (`Copy`). */
export const COPY: readonly string[] = ["TranscriptUsage"];
