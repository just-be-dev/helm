/**
 * `~/.helm/config.json`: type, defaults, and pure helpers. Loading from disk lives in
 * `src/store/config.ts`; this file has no I/O so the extension and the daemon share it.
 */

import * as Schema from "effect/Schema";
import { AttachmentLimits, DEFAULT_ATTACHMENT_LIMITS } from "./attachments.ts";
import { ENV } from "./env.ts";
import {
	type ModelRef,
	THINKING_LEVELS,
	THREAD_KINDS,
	ThinkingLevel,
	ThreadModelChoice,
	type ThreadModelPolicy,
} from "./model.ts";
import { PiMcpConfig, readPiMcpConfig } from "./pi-mcp.ts";
import { MutableStruct } from "./schema.ts";
import { SoundChoice } from "./settings.ts";
import { parseThreadModelChoice } from "./thread-models.ts";
import { VIDEO_VOICE_DEFAULTS, VOICE_NAME_RE } from "./video.ts";

export const CACHE_RETENTIONS = ["long", "short", "default"] as const;
export const CacheRetention = Schema.Literals(CACHE_RETENTIONS).annotate({ identifier: "CacheRetention" });
export type CacheRetention = typeof CacheRetention.Type;

/** What a `compaction.<role>` section may override. */
export const CompactionRoleFile = MutableStruct({
	enabled: Schema.optionalKey(Schema.Boolean),
	model: Schema.optionalKey(Schema.String),
	/** Prompt tokens at which the background summary starts. */
	startTokens: Schema.optionalKey(Schema.Finite),
	/** Prompt tokens at which the held summary replaces the old history. */
	swapTokens: Schema.optionalKey(Schema.Finite),
	keepRecentTokens: Schema.optionalKey(Schema.Finite),
	minGrowthTokens: Schema.optionalKey(Schema.Finite),
	/** Agent only: compact after this many idle minutes (0 off). Under the cache TTL. */
	idleCompactMinutes: Schema.optionalKey(Schema.Finite),
	/** Agent only: the idle compaction needs a context of at least this many tokens. */
	idleCompactMinTokens: Schema.optionalKey(Schema.Finite),
}).annotate({ identifier: "CompactionRoleFile" });
export interface CompactionRoleFile extends Schema.Schema.Type<typeof CompactionRoleFile> {}

export const CompactionConfigFile = MutableStruct({
	/** Off: Helm never compacts; Pi's own compaction (near the model's context window) still does. */
	enabled: Schema.optionalKey(Schema.Boolean),
	/** Model of the background summary, "provider/id". The session's model when it cannot be found. */
	model: Schema.optionalKey(Schema.String),
	/** Recent conversation kept verbatim after a compaction (about). */
	keepRecentTokens: Schema.optionalKey(Schema.Finite),
	/**
	 * Prompt tokens a session must grow after a compaction before Helm summarises or swaps again
	 * (against back-to-back compactions when little was freed). Pi's own compaction is not held back.
	 */
	minGrowthTokens: Schema.optionalKey(Schema.Finite),
	/** Failed background summaries after which Helm falls back to Pi's own compaction. */
	maxFailures: Schema.optionalKey(Schema.Finite),
	/** How long a compaction Pi starts itself waits for a summary still being written. */
	waitSeconds: Schema.optionalKey(Schema.Finite),
	agent: Schema.optionalKey(CompactionRoleFile),
	thread: Schema.optionalKey(CompactionRoleFile),
	dispatch: Schema.optionalKey(CompactionRoleFile),
}).annotate({ identifier: "CompactionConfigFile" });
export interface CompactionConfigFile extends Schema.Schema.Type<typeof CompactionConfigFile> {}

/** Deprecated: how a helmd before first-class pauses restarted (`PendingRestart.mode`). */
export const RESTART_MODES = ["drain", "idle"] as const;
export const RestartMode = Schema.Literals(RESTART_MODES).annotate({ identifier: "RestartMode" });
export type RestartMode = typeof RestartMode.Type;

/** The config file as written by the user: every field optional, models as "provider/id" strings. */
export const HelmConfigFile = MutableStruct({
	models: Schema.optionalKey(
		MutableStruct({
			dispatch: Schema.optionalKey(Schema.String),
			agent: Schema.optionalKey(Schema.String),
			thread: Schema.optionalKey(
				MutableStruct({
					coding: Schema.optionalKey(Schema.String),
					simple: Schema.optionalKey(Schema.String),
					trivial: Schema.optionalKey(Schema.String),
				}),
			),
			/**
			 * The models agents may pick for threads (`src/protocol/thread-models.ts`), each
			 * `{ "model": "provider/id", "maxThinking"?: level, "goodFor"?: "one line", "price"?: { input,
			 * output, cacheRead?, cacheWrite? } }` (USD per MTok; used when Pi's model registry has no price),
			 * or just "provider/id[:maxThinking]". The `thread` kind models are always allowed. An agent's own
			 * list (`helm agent set --allow`) replaces this one for it. Default: Opus, Sonnet and Haiku.
			 */
			threadAllowed: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.Unknown))),
			/** Default thinking level of each thread kind (`agent set --coding p/id:level` overrides it for an agent). */
			threadThinking: Schema.optionalKey(
				MutableStruct({
					coding: Schema.optionalKey(Schema.String),
					simple: Schema.optionalKey(Schema.String),
					trivial: Schema.optionalKey(Schema.String),
				}),
			),
			/** Orchestrator's thinking level; read by the launcher only. Unset: Pi's default or the session's. */
			dispatchThinking: Schema.optionalKey(Schema.String),
			/**
			 * Model that answers UI questions from the Helm app (Ask mode) in a short read-only session
			 * instead of the agent's own conversation, "provider/id". Default
			 * `anthropic/claude-sonnet-5-6`.
			 */
			question: Schema.optionalKey(Schema.String),
			/** Thinking level of `question`. Default `low`. */
			questionThinking: Schema.optionalKey(Schema.String),
			/**
			 * Model that summarizes in a few words what each running thread is doing, for the activity
			 * box (thinking off, at most once a minute per thread, only when its steps changed).
			 * Default `anthropic/claude-haiku-5-5`; `null` turns the summaries off.
			 */
			activity: Schema.optionalKey(Schema.NullOr(Schema.String)),
		}),
	),
	router: Schema.optionalKey(
		MutableStruct({
			classifiers: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
			minConfidence: Schema.optionalKey(Schema.Finite),
			minMargin: Schema.optionalKey(Schema.Finite),
			timeoutMs: Schema.optionalKey(Schema.Finite),
			/** How many recent corrections are passed to the classifier as examples. */
			maxCorrections: Schema.optionalKey(Schema.Finite),
			/**
			 * Auto-split: when two or more agents each score at least this, the Orchestrator model is asked
			 * whether the message holds separate requests for them. Only checked for a message that
			 * escalates anyway, so it adds no model call. Default 0.3 (the runner-up agent in real
			 * routing logs stayed at or below 0.18); 0 turns it off; above 0.5 it can never fire.
			 */
			splitMinScore: Schema.optionalKey(Schema.Finite),
			/**
			 * Which router decides an unaddressed message (docs/proposals/dispatch-routing.md, phase 1):
			 * - `hybrid` (default): helmd's one-call router (`routing.suggest`) decides; when it names
			 *   no agent (`unclear`, a request for Orchestrator itself, an error, a timeout) the message goes
			 *   to the Orchestrator agent. The classifier is not called. No sticky guessing.
			 * - `current`: the classifier, escalating to the Orchestrator model;
			 * - `shadow`: as `current`, and the one-call router also runs and logs what it would have
			 *   done (`helm routing report` compares);
			 * - `direct`: the one-call router decides; `unclear` goes to the agent you last wrote to
			 *   (within `stickyMinutes`, marked guessed), else you pick.
			 */
			mode: Schema.optionalKey(Schema.String),
			/** Model of the one-call router, "provider/id". Default: `models.dispatch`. */
			model: Schema.optionalKey(Schema.String),
			/** How long the one-call router may take (Pi start included) before it counts as failed. Default 8000. */
			suggestTimeoutMs: Schema.optionalKey(Schema.Finite),
			/** An `unclear` message goes to the agent you last wrote to within this many minutes. Default 30. */
			stickyMinutes: Schema.optionalKey(Schema.Finite),
		}),
	),
	limits: Schema.optionalKey(
		MutableStruct({
			maxRunningThreads: Schema.optionalKey(Schema.Finite),
			maxThreadsPerAgent: Schema.optionalKey(Schema.Finite),
			idleStopSeconds: Schema.optionalKey(Schema.Finite),
			/** A run longer than this is aborted and the thread set to `error`. Default 180. */
			turnTimeoutMinutes: Schema.optionalKey(Schema.Finite),
			/** Silence from a running child after which helmd checks that it still answers. Default 10. */
			stallMinutes: Schema.optionalKey(Schema.Finite),
			/** A thread tool call running this long is reported to its agent (once). 0: never. Default 20. */
			toolCallAlertMinutes: Schema.optionalKey(Schema.Finite),
			/** Kill processes a thread's shell commands left running when its turn ends (servers stay until archive). Default true. */
			reapLeftovers: Schema.optionalKey(Schema.Boolean),
			/**
			 * An idle agent's `[helm]` notifications (thread reports, handoffs, command results) wait this
			 * long after the latest one for more, then wake it once for all of them. Questions and
			 * failures from threads, and the user's messages, never wait. 0: off. Default 60.
			 */
			wakeWindowSeconds: Schema.optionalKey(Schema.Finite),
			/** The longest a notification waits in that window (from the first one). Default 120. */
			wakeWindowMaxSeconds: Schema.optionalKey(Schema.Finite),
			/**
			 * A work thread with no activity this long is quiet (docs/DESIGN.md "Quiet threads"); the
			 * app's sidebar uses the same window for an agent's Quiet state. Default 120.
			 */
			quietAfterMinutes: Schema.optionalKey(Schema.Finite),
			/**
			 * helmd sends a quiet thread one status check and raises a needs-you item when it does not
			 * answer (docs/DESIGN.md "Quiet threads"). An agent's `limits.statusChecks` overrides it. Default true.
			 */
			statusChecks: Schema.optionalKey(Schema.Boolean),
		}),
	),
	digest: Schema.optionalKey(
		MutableStruct({
			widgetLines: Schema.optionalKey(Schema.Finite),
		}),
	),
	/** Images a user message may carry to an agent (DESIGN.md "Images"). */
	attachments: Schema.optionalKey(
		MutableStruct({
			/** Images per message. Default 8. */
			maxImages: Schema.optionalKey(Schema.Finite),
			/** Bytes of one image. Default 10 MiB. */
			maxImageBytes: Schema.optionalKey(Schema.Finite),
			/** Bytes of all images of one message. Default 24 MiB. */
			maxTotalBytes: Schema.optionalKey(Schema.Finite),
		}),
	),
	/** Published artifacts (DESIGN.md "Artifacts"). */
	artifacts: Schema.optionalKey(
		MutableStruct({
			/** Bytes of one video version (`kind: "video"`). Default 500 MiB. */
			maxVideoBytes: Schema.optionalKey(Schema.Finite),
		}),
	),
	/** Corte films (DESIGN.md "Corte films"). */
	video: Schema.optionalKey(
		MutableStruct({
			/**
			 * The voice films are narrated with: a voice set up with `helm video voice add <name>`
			 * (`~/.helm/voices/<name>/`), or `kokoro` (Kokoro am_michael). Default `me`, the user's clone;
			 * Kokoro narrates while it is not set up or its engine is missing.
			 */
			voice: Schema.optionalKey(Schema.String),
			/** Takes the cloned voice makes of each line, the best kept (1 to 12). Default 3. */
			takes: Schema.optionalKey(Schema.Finite),
		}),
	),
	pi: Schema.optionalKey(
		MutableStruct({
			/** Command used to start Pi children. Default "pi" (resolved on PATH). `HELM_PI_BIN` overrides. */
			command: Schema.optionalKey(Schema.String),
			/** Extra arguments appended to the command line of every Pi helm starts (dispatch and children). */
			extraArgs: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
			/** Arguments for agent children only, after `extraArgs` (e.g. `["--no-mcp"]`). */
			agentArgs: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
			/** Arguments for thread children only, after `extraArgs`. */
			threadArgs: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
			/**
			 * Tools thread children leave out (names or `*` patterns, passed to Pi as `--exclude-tools`), to
			 * keep their fixed prompt small. Default {@link DEFAULT_THREAD_EXCLUDE_TOOLS}; `[]` keeps every tool.
			 */
			threadExcludeTools: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
			/**
			 * Skills thread children leave out of their prompt (names or `*` patterns). Default
			 * {@link DEFAULT_THREAD_EXCLUDE_SKILLS}; `[]` keeps every skill.
			 */
			threadExcludeSkills: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
			/**
			 * When set, the only skills thread children keep in their prompt (names or `*` patterns),
			 * before `threadExcludeSkills`. Unset (the default) keeps every skill.
			 */
			threadSkills: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
			/**
			 * Tools agent children leave out (names or `*` patterns, passed to Pi as `--exclude-tools`).
			 * Default {@link DEFAULT_AGENT_EXCLUDE_TOOLS}; `[]` keeps every tool.
			 */
			agentExcludeTools: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
			/**
			 * Helm-wide MCP server changes over the user's Pi `mcp.json`, for every agent, thread and
			 * Orchestrator (before each agent's own `pi.mcp`), e.g. `{ "disable": ["sesh"] }`
			 * (`src/protocol/pi-mcp.ts`, docs/guide.md "MCP servers per agent").
			 */
			mcp: Schema.optionalKey(PiMcpConfig),
			/**
			 * Anthropic prompt-cache retention per role, passed to Pi as `PI_CACHE_RETENTION`: "long" is the
			 * 1-hour cache (writes cost 2x base input instead of 1.25x), "short" Pi's 5-minute cache,
			 * "default" leaves the variable alone. Defaults: agent and dispatch "long", thread "default".
			 */
			cacheRetention: Schema.optionalKey(
				MutableStruct({
					agent: Schema.optionalKey(CacheRetention),
					thread: Schema.optionalKey(CacheRetention),
					dispatch: Schema.optionalKey(CacheRetention),
				}),
			),
		}),
	),
	/** Helm's background compaction of agent, thread and Orchestrator sessions (docs/guide.md "Compaction"). */
	compaction: Schema.optionalKey(CompactionConfigFile),
	/** Each agent's rolling "Recent work" summary (docs/guide.md "Recent work"). */
	recentWork: Schema.optionalKey(
		MutableStruct({
			/** Off: helmd still keeps the work log, but writes no summaries. Default true. */
			enabled: Schema.optionalKey(Schema.Boolean),
			/** Model of the summary, "provider/id". Default: `compaction.model`. */
			model: Schema.optionalKey(Schema.String),
			/** At most one automatic summary per agent this often. Default 30. */
			minIntervalMinutes: Schema.optionalKey(Schema.Finite),
			/** Pieces of work kept in the summary; older ones fold into "earlier". Default 12. */
			maxEntries: Schema.optionalKey(Schema.Finite),
		}),
	),
	/** Where the user's projects live. */
	projects: Schema.optionalKey(
		MutableStruct({
			/**
			 * Projects root: a bare or relative `projectDir` ("shell", "work/shell") of a new agent
			 * resolves under it. Default: unset, which means `~/Code` when that directory exists.
			 */
			root: Schema.optionalKey(Schema.String),
		}),
	),
	/** The Helm app's display preferences. */
	app: Schema.optionalKey(
		MutableStruct({
			/** Agent avatars: "pixel" (default, a 16×16 pixel character), "letters", or the legacy "dithered" (drawn as "pixel"). */
			avatars: Schema.optionalKey(Schema.String),
			/** Sidebar agent order: "recent" (default, latest activity first) or "name". */
			agentSort: Schema.optionalKey(Schema.String),
			/** Desktop notifications the app does not post: kinds by name, or "all" for the master switch. */
			notificationsOff: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
			/** Sound effects in the app: on (default) or off. */
			sounds: Schema.optionalKey(Schema.Boolean),
			/** Their volume: "low", "medium" (default) or "high". */
			soundVolume: Schema.optionalKey(Schema.String),
			/**
			 * Per-event sounds, by event key ("sent", "answered", "run", "reply", "needsYou",
			 * "commandOk", "commandFailed", "panel"). An event not listed plays its default.
			 */
			soundMap: Schema.optionalKey(Schema.Record(Schema.String, Schema.mutableKey(SoundChoice))),
		}),
	),
	/** Cloudflare, for the Orchestrator classifier (Workers AI). */
	cloudflare: Schema.optionalKey(
		MutableStruct({
			/**
			 * OAuth login (`helm cloudflare login`), used instead of an API key when present. The Client ID
			 * is that of an OAuth client the user creates in the Cloudflare dashboard (docs/guide.md,
			 * "Cloudflare login"); `HELM_CLOUDFLARE_CLIENT_ID` overrides it.
			 */
			oauth: Schema.optionalKey(
				MutableStruct({
					clientId: Schema.optionalKey(Schema.String),
					/** Scopes to request. Default: account-settings.read, ai.read, ai.write, offline_access. */
					scopes: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
					/** The loopback redirect URL registered on the client. Default http://localhost:8971/oauth/callback. */
					redirectUri: Schema.optionalKey(Schema.String),
				}),
			),
		}),
	),
	/** Live reload of a Helm that runs from a git checkout (docs/guide.md "Live reload"). */
	dev: Schema.optionalKey(
		MutableStruct({
			/** Watch the checkout and pick up new commits on `branch`. Default true; no effect from an npm install. */
			liveReload: Schema.optionalKey(Schema.Boolean),
			/** The branch to follow. Default "main". Nothing happens while the checkout is on another branch. */
			branch: Schema.optionalKey(Schema.String),
			/** A new commit must stay put this long (no further commits, no merge in progress) before it applies. Default 5. */
			settleSeconds: Schema.optionalKey(Schema.Finite),
			/** Rebuild and install the Helm app when blood/ changed (only when it is installed). Default true. */
			appInstall: Schema.optionalKey(Schema.Boolean),
			/** Shell command that builds and installs the app, run in the checkout. Default "mise run app:install". */
			appInstallCommand: Schema.optionalKey(Schema.String),
			/** Shell command run when package.json or package-lock.json changed. Default "npm install --no-save --no-audit --no-fund". */
			installCommand: Schema.optionalKey(Schema.String),
		}),
	),
	/**
	 * Auto-update (docs/DESIGN.md "Auto-update"): a Helm that runs from a git checkout fetches
	 * `origin` and fast-forwards `dev.branch` when it is strictly behind and clean; live reload
	 * applies the new commits.
	 */
	autoUpdate: Schema.optionalKey(
		MutableStruct({
			/** Default true. */
			enabled: Schema.optionalKey(Schema.Boolean),
			/** How often to fetch. Default 15 (at least 1). */
			intervalMinutes: Schema.optionalKey(Schema.Finite),
		}),
	),
}).annotate({ identifier: "HelmConfigFile" });
export interface HelmConfigFile extends Schema.Schema.Type<typeof HelmConfigFile> {}

export const CompactionRoleConfig = MutableStruct({
	enabled: Schema.optionalKey(Schema.Boolean),
	model: Schema.optionalKey(Schema.String),
	startTokens: Schema.Finite,
	swapTokens: Schema.Finite,
	keepRecentTokens: Schema.optionalKey(Schema.Finite),
	minGrowthTokens: Schema.optionalKey(Schema.Finite),
	idleCompactMinutes: Schema.Finite,
	idleCompactMinTokens: Schema.Finite,
}).annotate({ identifier: "CompactionRoleConfig" });
export interface CompactionRoleConfig extends Schema.Schema.Type<typeof CompactionRoleConfig> {}

export const CompactionConfig = MutableStruct({
	enabled: Schema.Boolean,
	model: Schema.String,
	keepRecentTokens: Schema.Finite,
	minGrowthTokens: Schema.Finite,
	maxFailures: Schema.Finite,
	waitSeconds: Schema.Finite,
	agent: CompactionRoleConfig,
	thread: CompactionRoleConfig,
	dispatch: CompactionRoleConfig,
}).annotate({ identifier: "CompactionConfig" });
export interface CompactionConfig extends Schema.Schema.Type<typeof CompactionConfig> {}

/** The compaction settings of one role: the shared values with the role's overrides applied. */
export const CompactionSettings = MutableStruct({
	enabled: Schema.Boolean,
	model: Schema.String,
	startTokens: Schema.Finite,
	swapTokens: Schema.Finite,
	keepRecentTokens: Schema.Finite,
	/** Growth after a compaction before Helm compacts again. */
	minGrowthTokens: Schema.Finite,
	maxFailures: Schema.Finite,
	waitMs: Schema.Finite,
	/** Idle minutes before helmd compacts the thread's session (0: never). Agents only. */
	idleCompactMinutes: Schema.Finite,
	/** Context floor for the idle compaction. */
	idleCompactMinTokens: Schema.Finite,
}).annotate({ identifier: "CompactionSettings" });
export interface CompactionSettings extends Schema.Schema.Type<typeof CompactionSettings> {}

/** `router.mode`: see `HelmConfigFile.router.mode`. */
export const ROUTER_MODES = ["current", "shadow", "direct", "hybrid"] as const;
export const RouterMode = Schema.Literals(ROUTER_MODES).annotate({ identifier: "RouterMode" });
export type RouterMode = typeof RouterMode.Type;

export const COMPACTION_ROLES = ["agent", "thread", "dispatch"] as const;
export const CompactionRole = Schema.Literals(COMPACTION_ROLES).annotate({ identifier: "CompactionRole" });
export type CompactionRole = typeof CompactionRole.Type;

/** The resolved config: defaults applied. */
export const HelmConfig = MutableStruct({
	models: MutableStruct({
		dispatch: Schema.String,
		agent: Schema.String,
		thread: MutableStruct({
			coding: Schema.String,
			simple: Schema.String,
			trivial: Schema.String,
		}),
		/** The global thread model allowlist (see `HelmConfigFile.models.threadAllowed`). */
		threadAllowed: Schema.mutable(Schema.Array(ThreadModelChoice)),
		/** Default thinking by thread kind (see `HelmConfigFile.models.threadThinking`). */
		threadThinking: MutableStruct({ coding: ThinkingLevel, simple: ThinkingLevel, trivial: ThinkingLevel }),
		dispatchThinking: Schema.optionalKey(ThinkingLevel),
		/** UI questions (see `HelmConfigFile.models.question`). */
		question: Schema.String,
		questionThinking: ThinkingLevel,
		/** Activity summaries (see `HelmConfigFile.models.activity`); empty: off. */
		activity: Schema.String,
	}),
	router: MutableStruct({
		classifiers: Schema.mutable(Schema.Array(Schema.String)),
		minConfidence: Schema.Finite,
		minMargin: Schema.Finite,
		timeoutMs: Schema.Finite,
		maxCorrections: Schema.Finite,
		splitMinScore: Schema.Finite,
		mode: RouterMode,
		/** Empty: `models.dispatch`. */
		model: Schema.String,
		suggestTimeoutMs: Schema.Finite,
		stickyMinutes: Schema.Finite,
	}),
	limits: MutableStruct({
		maxRunningThreads: Schema.Finite,
		maxThreadsPerAgent: Schema.Finite,
		idleStopSeconds: Schema.Finite,
		turnTimeoutMinutes: Schema.Finite,
		stallMinutes: Schema.Finite,
		toolCallAlertMinutes: Schema.Finite,
		reapLeftovers: Schema.Boolean,
		wakeWindowSeconds: Schema.Finite,
		wakeWindowMaxSeconds: Schema.Finite,
		quietAfterMinutes: Schema.Finite,
		statusChecks: Schema.Boolean,
	}),
	digest: MutableStruct({
		widgetLines: Schema.Finite,
	}),
	attachments: AttachmentLimits,
	artifacts: MutableStruct({
		maxVideoBytes: Schema.Finite,
	}),
	video: MutableStruct({
		voice: Schema.String,
		takes: Schema.Finite,
	}),
	/**
	 * `extraArgs` go to every Pi helm starts (dispatch and children); `agentArgs` and `threadArgs`
	 * (WP7) only to agent or thread children, after `extraArgs`.
	 */
	pi: MutableStruct({
		command: Schema.String,
		extraArgs: Schema.mutable(Schema.Array(Schema.String)),
		agentArgs: Schema.mutable(Schema.Array(Schema.String)),
		threadArgs: Schema.mutable(Schema.Array(Schema.String)),
		threadExcludeTools: Schema.mutable(Schema.Array(Schema.String)),
		threadExcludeSkills: Schema.mutable(Schema.Array(Schema.String)),
		threadSkills: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
		/** Always set by `resolveConfig`; optional so older readers stay valid. */
		agentExcludeTools: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
		/** `{}`: no Helm-wide change. */
		mcp: PiMcpConfig,
		cacheRetention: Schema.Record(Schema.Literals(["agent", "thread", "dispatch"]), Schema.mutableKey(CacheRetention)),
	}),
	compaction: CompactionConfig,
	/** `model` empty: `compaction.model`. */
	recentWork: MutableStruct({
		enabled: Schema.Boolean,
		model: Schema.String,
		minIntervalMinutes: Schema.Finite,
		maxEntries: Schema.Finite,
	}),
	/** `root` empty: unset (see `HelmConfigFile.projects.root`). */
	projects: MutableStruct({
		root: Schema.String,
	}),
	/** See `HelmConfigFile.app`. */
	app: MutableStruct({
		avatars: Schema.String,
		agentSort: Schema.String,
		notificationsOff: Schema.mutable(Schema.Array(Schema.String)),
		sounds: Schema.Boolean,
		soundVolume: Schema.String,
		soundMap: Schema.Record(Schema.String, Schema.mutableKey(SoundChoice)),
	}),
	/** Empty `clientId`/`redirectUri`/`scopes`: the built-in defaults (see `HelmConfigFile.cloudflare`). */
	cloudflare: MutableStruct({
		oauth: MutableStruct({
			clientId: Schema.String,
			scopes: Schema.mutable(Schema.Array(Schema.String)),
			redirectUri: Schema.String,
		}),
	}),
	dev: MutableStruct({
		liveReload: Schema.Boolean,
		branch: Schema.String,
		settleSeconds: Schema.Finite,
		appInstall: Schema.Boolean,
		appInstallCommand: Schema.String,
		installCommand: Schema.String,
	}),
	/** See `HelmConfigFile.autoUpdate`. */
	autoUpdate: MutableStruct({
		enabled: Schema.Boolean,
		intervalMinutes: Schema.Finite,
	}),
}).annotate({ identifier: "HelmConfig" });
export interface HelmConfig extends Schema.Schema.Type<typeof HelmConfig> {}

/**
 * Tools thread leave out by default. Across 81 thread sessions (May 2026), `todo` and `lens_diagnostics`
 * (3.4k and 2.7k characters of schema) were used in about one session in seven, and context-mode's
 * maintenance tools never (they are for the user asking about context-mode itself). Names that no
 * loaded extension registers match nothing.
 */
export const DEFAULT_THREAD_EXCLUDE_TOOLS: readonly string[] = [
	"todo",
	"lens_diagnostics",
	"ctx_stats",
	"ctx_doctor",
	"ctx_upgrade",
	"ctx_purge",
	// Dec 2026, 427 thread sessions: ctx_batch was called in 1, ctx_index in 7.
	"ctx_batch",
	"ctx_index",
];

/**
 * Tools agents leave out by default. Across 16 agent sessions (Dec 2026), `todo` was used in one,
 * `lens_diagnostics`, `ctx_batch`, `ctx_index` and context-mode's maintenance tools in none (about 3.5k
 * tokens of schema on every request).
 */
export const DEFAULT_AGENT_EXCLUDE_TOOLS: readonly string[] = DEFAULT_THREAD_EXCLUDE_TOOLS;

/**
 * Skills thread leave out by default: pi-lens's skills lean on its tools, which thread leave out or
 * have inactive (`lens_diagnostics`, `lsp_navigation`, `ast_grep_*`), and no thread read them.
 */
export const DEFAULT_THREAD_EXCLUDE_SKILLS: readonly string[] = ["pi-lens-*"];

export const DEFAULT_CONFIG: HelmConfig = {
	models: {
		dispatch: "anthropic/claude-sonnet-5-6",
		agent: "anthropic/claude-opus-5-6",
		question: "anthropic/claude-sonnet-5-6",
		questionThinking: "low",
		activity: "anthropic/claude-haiku-5-5",
		thread: {
			coding: "anthropic/claude-opus-5-6",
			simple: "anthropic/claude-sonnet-5-6",
			trivial: "anthropic/claude-haiku-5-5",
		},
		threadThinking: { coding: "medium", simple: "low", trivial: "off" },
		// Prices (USD per MTok, Anthropic's list prices) are a fallback for a Pi whose registry does not
		// know the model yet (Pi 1.10.0 and older know neither 5.6 model without a models.json entry);
		// the registry's price wins where it has one (`threadChoicesWithPrices`).
		threadAllowed: [
			{
				model: { provider: "anthropic", id: "claude-opus-5-6" },
				goodFor: "hard debugging, design with real tradeoffs, large or risky changes",
				price: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
			},
			{
				model: { provider: "anthropic", id: "claude-sonnet-5-6" },
				goodFor: "most coding, reviews, analysis, research, docs",
				price: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
			},
			{
				model: { provider: "anthropic", id: "claude-haiku-5-5" },
				goodFor: "lookups, renames, formatting, mechanical edits, running one command",
			},
		],
	},
	router: {
		classifiers: ["cloudflare-workers-ai/@cf/cloudflare/clef-flash", "cloudflare-workers-ai/@cf/cloudflare/clef"],
		minConfidence: 0.7,
		minMargin: 0.2,
		timeoutMs: 3000,
		maxCorrections: 10,
		splitMinScore: 0.3,
		mode: "hybrid",
		model: "",
		suggestTimeoutMs: 8000,
		stickyMinutes: 30,
	},
	limits: {
		maxRunningThreads: 6,
		maxThreadsPerAgent: 12,
		idleStopSeconds: 300,
		turnTimeoutMinutes: 180,
		stallMinutes: 10,
		toolCallAlertMinutes: 20,
		reapLeftovers: true,
		wakeWindowSeconds: 60,
		wakeWindowMaxSeconds: 120,
		quietAfterMinutes: 120,
		statusChecks: true,
	},
	digest: { widgetLines: 6 },
	attachments: { ...DEFAULT_ATTACHMENT_LIMITS },
	artifacts: { maxVideoBytes: 500 * 1024 * 1024 },
	video: { ...VIDEO_VOICE_DEFAULTS },
	pi: {
		command: "pi",
		extraArgs: [],
		agentArgs: [],
		threadArgs: [],
		threadExcludeTools: [...DEFAULT_THREAD_EXCLUDE_TOOLS],
		threadExcludeSkills: [...DEFAULT_THREAD_EXCLUDE_SKILLS],
		agentExcludeTools: [...DEFAULT_AGENT_EXCLUDE_TOOLS],
		mcp: {},
		cacheRetention: { agent: "long", thread: "default", dispatch: "long" },
	},
	compaction: {
		enabled: true,
		model: "anthropic/claude-haiku-5-5",
		// 15k verbatim since summaries went thin (pointers into the history; agents were at 25k): replay
		// of 5 agent sessions, 25k → 15k: post-swap context median 58k → 50k, 10% more turns between
		// compactions, ~4% less prompt-cache cost per 100 turns (docs/DESIGN.md "Compaction").
		// Orchestrator has no history tools, so it keeps 25k.
		keepRecentTokens: 15_000,
		minGrowthTokens: 40_000,
		maxFailures: 2,
		waitSeconds: 60,
		agent: { startTokens: 120_000, swapTokens: 160_000, idleCompactMinutes: 50, idleCompactMinTokens: 60_000 },
		thread: {
			startTokens: 110_000,
			swapTokens: 140_000,
			keepRecentTokens: 15_000,
			idleCompactMinutes: 0,
			idleCompactMinTokens: 60_000,
		},
		dispatch: {
			startTokens: 120_000,
			swapTokens: 160_000,
			keepRecentTokens: 25_000,
			idleCompactMinutes: 0,
			idleCompactMinTokens: 60_000,
		},
	},
	recentWork: { enabled: true, model: "", minIntervalMinutes: 30, maxEntries: 12 },
	projects: { root: "" },
	app: {
		avatars: "pixel",
		agentSort: "recent",
		notificationsOff: [],
		sounds: true,
		soundVolume: "medium",
		soundMap: {},
	},
	cloudflare: { oauth: { clientId: "", scopes: [], redirectUri: "" } },
	dev: {
		liveReload: true,
		branch: "main",
		settleSeconds: 5,
		appInstall: true,
		appInstallCommand: "mise run app:install",
		// --no-save: install what package.json and the lock file say without rewriting either (the
		// user's checkout may hold an uncommitted package-lock.json).
		installCommand: "npm install --no-save --no-audit --no-fund",
	},
	autoUpdate: { enabled: true, intervalMinutes: 15 },
};

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Config keys from before Orchestrator was renamed (it was "the bridge"), as [section path, legacy key,
 * current key]. `resolveConfig` reads a legacy key when the current one is absent; the file is
 * never rewritten.
 */
export const LEGACY_CONFIG_KEYS: ReadonlyArray<readonly [section: readonly string[], legacy: string, current: string]> =
	[
		[["models"], "bridge", "dispatch"],
		[["models"], "bridgeThinking", "dispatchThinking"],
		[["pi", "cacheRetention"], "bridge", "dispatch"],
		[["compaction"], "bridge", "dispatch"],
		// captains became agents and crew threads became threads (docs/design/agents-rename.md)
		[["models"], "captain", "agent"],
		[["models"], "crew", "thread"],
		[["models"], "crewAllowed", "threadAllowed"],
		[["limits"], "maxCrewPerCaptain", "maxThreadsPerAgent"],
		[["pi"], "captainArgs", "agentArgs"],
		[["pi"], "crewArgs", "threadArgs"],
		[["pi"], "crewExcludeTools", "threadExcludeTools"],
		[["pi"], "crewExcludeSkills", "threadExcludeSkills"],
		[["pi", "cacheRetention"], "captain", "agent"],
		[["pi", "cacheRetention"], "crew", "thread"],
		[["compaction"], "captain", "agent"],
		[["compaction"], "crew", "thread"],
	];

/**
 * A copy of a parsed config file with each legacy key (`LEGACY_CONFIG_KEYS`) under its current
 * name. When both are set the current one wins and the legacy one is reported. The input is not
 * changed.
 */
export function withLegacyConfigKeys(file: Record<string, unknown>, warnings: string[] = []): Record<string, unknown> {
	const out = structuredClone(file);
	for (const [sectionPath, legacy, current] of LEGACY_CONFIG_KEYS) {
		let section: unknown = out;
		for (const key of sectionPath) section = isRecord(section) ? section[key] : undefined;
		if (!isRecord(section) || !Object.hasOwn(section, legacy)) continue;
		const where = sectionPath.join(".");
		if (Object.hasOwn(section, current)) {
			warnings.push(`config.json: ignoring ${where}.${legacy} (the old name of ${where}.${current}, which is set)`);
		} else {
			section[current] = section[legacy];
		}
		delete section[legacy];
	}
	return out;
}

/**
 * Apply defaults to a parsed config file. Fields of the wrong type are ignored (and reported
 * in `warnings`) rather than failing, so a typo never stops helmd.
 */
export function resolveConfig(input: unknown): { config: HelmConfig; warnings: string[] } {
	const warnings: string[] = [];
	const config = structuredClone(DEFAULT_CONFIG);
	if (input === undefined || input === null) return { config, warnings };
	if (!isRecord(input)) {
		warnings.push("config.json: expected an object; using defaults");
		return { config, warnings };
	}
	const file = withLegacyConfigKeys(input, warnings);

	const take = <T>(path: string, value: unknown, check: (v: unknown) => v is T, apply: (v: T) => void): void => {
		if (value === undefined) return;
		if (check(value)) apply(value);
		else warnings.push(`config.json: ignoring ${path} (wrong type or out of range)`);
	};
	const isString = (v: unknown): v is string => typeof v === "string" && v.length > 0;
	const isModel = (v: unknown): v is string => isString(v) && parseModelRef(v) !== undefined;
	const isNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
	const isPositive = (v: unknown): v is number => isNumber(v) && v > 0;
	const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every(isString);
	const isAtLeastOne = (v: unknown): v is number => isNumber(v) && v >= 1;
	const isThinking = (v: unknown): v is ThinkingLevel => THINKING_LEVELS.includes(v as ThinkingLevel);
	// A misspelled key would otherwise be ignored without a word.
	const unknownKeys = (where: string, value: Record<string, unknown>, known: readonly string[]): void => {
		for (const key of Object.keys(value))
			if (!known.includes(key)) warnings.push(`config.json: unknown key ${where ? `${where}.` : ""}${key} (ignored)`);
	};
	// Keys a Helm before first-class pauses read (the draining restart): ignored without a warning.
	unknownKeys("", file, [...Object.keys(DEFAULT_CONFIG), "daemon"]);
	const section = (name: string): Record<string, unknown> | undefined => {
		const value = file[name];
		if (value === undefined) return undefined;
		if (isRecord(value)) {
			const known = Object.keys(DEFAULT_CONFIG[name as keyof HelmConfig]);
			const retired = name === "models" ? ["dispatchThinking"] : name === "dev" ? ["quietSeconds", "restartMode"] : [];
			unknownKeys(name, value, [...known, ...retired]);
			return value;
		}
		warnings.push(`config.json: ignoring ${name} (expected an object)`);
		return undefined;
	};

	const models = section("models");
	if (models) {
		take("models.dispatch", models.dispatch, isModel, (v) => {
			config.models.dispatch = v;
		});
		take("models.agent", models.agent, isModel, (v) => {
			config.models.agent = v;
		});
		take("models.question", models.question, isModel, (v) => {
			config.models.question = v;
		});
		take("models.questionThinking", models.questionThinking, isThinking, (v) => {
			config.models.questionThinking = v;
		});
		if (models.activity === null) config.models.activity = "";
		else
			take("models.activity", models.activity, isModel, (v) => {
				config.models.activity = v;
			});
		if (models.dispatchThinking !== undefined) {
			if (isThinking(models.dispatchThinking)) config.models.dispatchThinking = models.dispatchThinking;
			else
				warnings.push(
					`config.json: ignoring models.dispatchThinking (one of ${THINKING_LEVELS.join(", ")}; got ${JSON.stringify(models.dispatchThinking)})`,
				);
		}
		if (isRecord(models.thread)) {
			const workThread = models.thread;
			unknownKeys("models.thread", workThread, ["coding", "simple", "trivial"]);
			take("models.thread.coding", workThread.coding, isModel, (v) => {
				config.models.thread.coding = v;
			});
			take("models.thread.simple", workThread.simple, isModel, (v) => {
				config.models.thread.simple = v;
			});
			take("models.thread.trivial", workThread.trivial, isModel, (v) => {
				config.models.thread.trivial = v;
			});
		} else if (models.thread !== undefined) warnings.push("config.json: ignoring models.thread (expected an object)");
		if (isRecord(models.threadThinking)) {
			const levels = models.threadThinking;
			unknownKeys("models.threadThinking", levels, THREAD_KINDS);
			for (const kind of THREAD_KINDS)
				take(`models.threadThinking.${kind}`, levels[kind], isThinking, (v) => {
					config.models.threadThinking[kind] = v;
				});
		} else if (models.threadThinking !== undefined)
			warnings.push("config.json: ignoring models.threadThinking (expected an object)");
		if (Array.isArray(models.threadAllowed)) {
			const list: ThreadModelChoice[] = [];
			models.threadAllowed.forEach((value, i) => {
				const entry = parseThreadModelChoice(value);
				if (typeof entry === "string") warnings.push(`config.json: ignoring models.threadAllowed[${i}] (${entry})`);
				else list.push(entry);
			});
			config.models.threadAllowed = list;
		} else if (models.threadAllowed !== undefined)
			warnings.push("config.json: ignoring models.threadAllowed (expected a list)");
	}

	const router = section("router");
	if (router) {
		take("router.classifiers", router.classifiers, isStringArray, (v) => {
			config.router.classifiers = v;
		});
		take("router.minConfidence", router.minConfidence, isNumber, (v) => {
			config.router.minConfidence = v;
		});
		take("router.minMargin", router.minMargin, isNumber, (v) => {
			config.router.minMargin = v;
		});
		take("router.timeoutMs", router.timeoutMs, isNumber, (v) => {
			config.router.timeoutMs = v;
		});
		take("router.maxCorrections", router.maxCorrections, isNumber, (v) => {
			config.router.maxCorrections = v;
		});
		take("router.splitMinScore", router.splitMinScore, isNumber, (v) => {
			config.router.splitMinScore = v;
		});
		take(
			"router.mode",
			router.mode,
			(v): v is RouterMode => ROUTER_MODES.includes(v as RouterMode),
			(v) => {
				config.router.mode = v;
			},
		);
		take("router.model", router.model, isModel, (v) => {
			config.router.model = v;
		});
		take("router.suggestTimeoutMs", router.suggestTimeoutMs, isPositive, (v) => {
			config.router.suggestTimeoutMs = v;
		});
		take("router.stickyMinutes", router.stickyMinutes, isNumber, (v) => {
			config.router.stickyMinutes = v;
		});
	}

	const limits = section("limits");
	if (limits) {
		// Below 1 would stop all work (or all thread) without saying why.
		take("limits.maxRunningThreads", limits.maxRunningThreads, isAtLeastOne, (v) => {
			config.limits.maxRunningThreads = v;
		});
		take("limits.maxThreadsPerAgent", limits.maxThreadsPerAgent, isAtLeastOne, (v) => {
			config.limits.maxThreadsPerAgent = v;
		});
		take("limits.idleStopSeconds", limits.idleStopSeconds, isNumber, (v) => {
			config.limits.idleStopSeconds = v;
		});
		take("limits.turnTimeoutMinutes", limits.turnTimeoutMinutes, isPositive, (v) => {
			config.limits.turnTimeoutMinutes = v;
		});
		take("limits.stallMinutes", limits.stallMinutes, isPositive, (v) => {
			config.limits.stallMinutes = v;
		});
		take("limits.toolCallAlertMinutes", limits.toolCallAlertMinutes, isNumber, (v) => {
			config.limits.toolCallAlertMinutes = v;
		});
		take("limits.wakeWindowSeconds", limits.wakeWindowSeconds, isNumber, (v) => {
			config.limits.wakeWindowSeconds = v;
		});
		take("limits.wakeWindowMaxSeconds", limits.wakeWindowMaxSeconds, isNumber, (v) => {
			config.limits.wakeWindowMaxSeconds = v;
		});
		take(
			"limits.reapLeftovers",
			limits.reapLeftovers,
			(v: unknown): v is boolean => typeof v === "boolean",
			(v) => {
				config.limits.reapLeftovers = v;
			},
		);
		take("limits.quietAfterMinutes", limits.quietAfterMinutes, isPositive, (v) => {
			config.limits.quietAfterMinutes = v;
		});
		take(
			"limits.statusChecks",
			limits.statusChecks,
			(v: unknown): v is boolean => typeof v === "boolean",
			(v) => {
				config.limits.statusChecks = v;
			},
		);
	}

	const digest = section("digest");
	if (digest) {
		take("digest.widgetLines", digest.widgetLines, isNumber, (v) => {
			config.digest.widgetLines = v;
		});
	}

	const attachments = section("attachments");
	if (attachments) {
		take("attachments.maxImages", attachments.maxImages, isAtLeastOne, (v) => {
			config.attachments.maxImages = Math.floor(v);
		});
		take("attachments.maxImageBytes", attachments.maxImageBytes, isAtLeastOne, (v) => {
			config.attachments.maxImageBytes = Math.floor(v);
		});
		take("attachments.maxTotalBytes", attachments.maxTotalBytes, isAtLeastOne, (v) => {
			config.attachments.maxTotalBytes = Math.floor(v);
		});
	}

	const artifacts = section("artifacts");
	if (artifacts) {
		take("artifacts.maxVideoBytes", artifacts.maxVideoBytes, isAtLeastOne, (v) => {
			config.artifacts.maxVideoBytes = Math.floor(v);
		});
	}

	const video = section("video");
	if (video) {
		take(
			"video.voice",
			video.voice,
			(v): v is string => isString(v) && VOICE_NAME_RE.test(v),
			(v) => {
				config.video.voice = v;
			},
		);
		take(
			"video.takes",
			video.takes,
			(v): v is number => isAtLeastOne(v) && v <= 12,
			(v) => {
				config.video.takes = Math.floor(v);
			},
		);
	}

	const pi = section("pi");
	if (pi) {
		take("pi.command", pi.command, isString, (v) => {
			config.pi.command = v;
		});
		take("pi.extraArgs", pi.extraArgs, isStringArray, (v) => {
			config.pi.extraArgs = v;
		});
		take("pi.agentArgs", pi.agentArgs, isStringArray, (v) => {
			config.pi.agentArgs = v;
		});
		take("pi.threadArgs", pi.threadArgs, isStringArray, (v) => {
			config.pi.threadArgs = v;
		});
		take("pi.threadExcludeTools", pi.threadExcludeTools, isStringArray, (v) => {
			config.pi.threadExcludeTools = v;
		});
		take("pi.threadExcludeSkills", pi.threadExcludeSkills, isStringArray, (v) => {
			config.pi.threadExcludeSkills = v;
		});
		take("pi.threadSkills", pi.threadSkills, isStringArray, (v) => {
			config.pi.threadSkills = v;
		});
		take("pi.agentExcludeTools", pi.agentExcludeTools, isStringArray, (v) => {
			config.pi.agentExcludeTools = v;
		});
		if (pi.mcp !== undefined) {
			const read = readPiMcpConfig(pi.mcp, "pi.mcp");
			config.pi.mcp = read.config;
			for (const w of read.warnings) warnings.push(`config.json: ${w}`);
		}
		const retention = pi.cacheRetention;
		if (isRecord(retention)) {
			unknownKeys("pi.cacheRetention", retention, ["agent", "thread", "dispatch"]);
			for (const role of ["agent", "thread", "dispatch"] as const) {
				take(
					`pi.cacheRetention.${role}`,
					retention[role],
					(v): v is CacheRetention => (CACHE_RETENTIONS as readonly unknown[]).includes(v),
					(v) => {
						config.pi.cacheRetention[role] = v;
					},
				);
			}
		} else if (retention !== undefined) warnings.push("config.json: ignoring pi.cacheRetention (expected an object)");
	}

	const compaction = section("compaction");
	if (compaction) {
		const isBoolean = (v: unknown): v is boolean => typeof v === "boolean";
		const c = config.compaction;
		take("compaction.enabled", compaction.enabled, isBoolean, (v) => {
			c.enabled = v;
		});
		take("compaction.model", compaction.model, isModel, (v) => {
			c.model = v;
		});
		take("compaction.keepRecentTokens", compaction.keepRecentTokens, isAtLeastOne, (v) => {
			c.keepRecentTokens = Math.floor(v);
		});
		take("compaction.minGrowthTokens", compaction.minGrowthTokens, isNumber, (v) => {
			c.minGrowthTokens = Math.max(0, Math.floor(v));
		});
		take("compaction.maxFailures", compaction.maxFailures, isAtLeastOne, (v) => {
			c.maxFailures = Math.floor(v);
		});
		take("compaction.waitSeconds", compaction.waitSeconds, isNumber, (v) => {
			c.waitSeconds = v;
		});
		for (const role of COMPACTION_ROLES) {
			const value = compaction[role];
			if (value === undefined) continue;
			const where = `compaction.${role}`;
			if (!isRecord(value)) {
				warnings.push(`config.json: ignoring ${where} (expected an object)`);
				continue;
			}
			unknownKeys(where, value, [
				"enabled",
				"model",
				"startTokens",
				"swapTokens",
				"keepRecentTokens",
				"minGrowthTokens",
				"idleCompactMinutes",
				"idleCompactMinTokens",
			]);
			const r = c[role];
			take(`${where}.enabled`, value.enabled, isBoolean, (v) => {
				r.enabled = v;
			});
			take(`${where}.model`, value.model, isModel, (v) => {
				r.model = v;
			});
			take(`${where}.startTokens`, value.startTokens, isAtLeastOne, (v) => {
				r.startTokens = Math.floor(v);
			});
			take(`${where}.swapTokens`, value.swapTokens, isAtLeastOne, (v) => {
				r.swapTokens = Math.floor(v);
			});
			take(`${where}.keepRecentTokens`, value.keepRecentTokens, isAtLeastOne, (v) => {
				r.keepRecentTokens = Math.floor(v);
			});
			take(`${where}.minGrowthTokens`, value.minGrowthTokens, isNumber, (v) => {
				r.minGrowthTokens = Math.max(0, Math.floor(v));
			});
			take(`${where}.idleCompactMinutes`, value.idleCompactMinutes, isNumber, (v) => {
				r.idleCompactMinutes = Math.max(0, v);
			});
			take(`${where}.idleCompactMinTokens`, value.idleCompactMinTokens, isAtLeastOne, (v) => {
				r.idleCompactMinTokens = Math.floor(v);
			});
			if (r.startTokens > r.swapTokens) {
				warnings.push(
					`config.json: ${where}.startTokens (${r.startTokens}) is above swapTokens (${r.swapTokens}); starting at swapTokens`,
				);
				r.startTokens = r.swapTokens;
			}
		}
	}

	const recentWork = section("recentWork");
	if (recentWork) {
		const r = config.recentWork;
		take(
			"recentWork.enabled",
			recentWork.enabled,
			(v): v is boolean => typeof v === "boolean",
			(v) => {
				r.enabled = v;
			},
		);
		take("recentWork.model", recentWork.model, isModel, (v) => {
			r.model = v;
		});
		take("recentWork.minIntervalMinutes", recentWork.minIntervalMinutes, isNumber, (v) => {
			r.minIntervalMinutes = v;
		});
		take("recentWork.maxEntries", recentWork.maxEntries, isAtLeastOne, (v) => {
			r.maxEntries = Math.min(50, Math.floor(v));
		});
	}

	const projects = section("projects");
	if (projects) {
		take("projects.root", projects.root, isString, (v) => {
			config.projects.root = v.trim();
		});
	}

	const app = section("app");
	if (app) {
		take(
			"app.avatars",
			app.avatars,
			(v): v is string => v === "pixel" || v === "dithered" || v === "letters",
			(v) => {
				config.app.avatars = v;
			},
		);
		take(
			"app.agentSort",
			app.agentSort,
			(v): v is string => v === "recent" || v === "name",
			(v) => {
				config.app.agentSort = v;
			},
		);
		take("app.notificationsOff", app.notificationsOff, isStringArray, (v) => {
			config.app.notificationsOff = [...v];
		});
		take(
			"app.sounds",
			app.sounds,
			(v): v is boolean => typeof v === "boolean",
			(v) => {
				config.app.sounds = v;
			},
		);
		take(
			"app.soundVolume",
			app.soundVolume,
			(v): v is string => v === "low" || v === "medium" || v === "high",
			(v) => {
				config.app.soundVolume = v;
			},
		);
		take(
			"app.soundMap",
			app.soundMap,
			(v): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v),
			(v) => {
				config.app.soundMap = cleanSoundMap(v);
			},
		);
	}

	const cloudflare = section("cloudflare");
	if (cloudflare) {
		const oauth = cloudflare.oauth;
		if (isRecord(oauth)) {
			unknownKeys("cloudflare.oauth", oauth, Object.keys(DEFAULT_CONFIG.cloudflare.oauth));
			take("cloudflare.oauth.clientId", oauth.clientId, isString, (v) => {
				config.cloudflare.oauth.clientId = v.trim();
			});
			take("cloudflare.oauth.scopes", oauth.scopes, isStringArray, (v) => {
				config.cloudflare.oauth.scopes = v.map((s) => s.trim()).filter(Boolean);
			});
			take(
				"cloudflare.oauth.redirectUri",
				oauth.redirectUri,
				(v): v is string => isString(v) && /^http:\/\/(localhost|127\.0\.0\.1|\[::1\]):\d+\//u.test(v),
				(v) => {
					config.cloudflare.oauth.redirectUri = v;
				},
			);
		} else if (oauth !== undefined) warnings.push("config.json: ignoring cloudflare.oauth (expected an object)");
	}

	const dev = section("dev");
	if (dev) {
		const isBoolean = (v: unknown): v is boolean => typeof v === "boolean";
		take("dev.liveReload", dev.liveReload, isBoolean, (v) => {
			config.dev.liveReload = v;
		});
		take("dev.branch", dev.branch, isString, (v) => {
			config.dev.branch = v;
		});
		take("dev.settleSeconds", dev.settleSeconds, isNumber, (v) => {
			config.dev.settleSeconds = v;
		});
		take("dev.appInstall", dev.appInstall, isBoolean, (v) => {
			config.dev.appInstall = v;
		});
		take("dev.appInstallCommand", dev.appInstallCommand, isString, (v) => {
			config.dev.appInstallCommand = v;
		});
		take("dev.installCommand", dev.installCommand, isString, (v) => {
			config.dev.installCommand = v;
		});
	}

	const autoUpdate = section("autoUpdate");
	if (autoUpdate) {
		take(
			"autoUpdate.enabled",
			autoUpdate.enabled,
			(v): v is boolean => typeof v === "boolean",
			(v) => {
				config.autoUpdate.enabled = v;
			},
		);
		take("autoUpdate.intervalMinutes", autoUpdate.intervalMinutes, isAtLeastOne, (v) => {
			config.autoUpdate.intervalMinutes = v;
		});
	}

	return { config, warnings };
}

/**
 * Parse "provider/id" into a ModelRef. The id may itself contain slashes
 * ("cloudflare-workers-ai/@cf/cloudflare/clef" → provider "cloudflare-workers-ai").
 */
export function parseModelRef(value: string): ModelRef | undefined {
	const slash = value.indexOf("/");
	if (slash <= 0 || slash === value.length - 1) return undefined;
	return { provider: value.slice(0, slash), id: value.slice(slash + 1) };
}

/** Format a ModelRef as "provider/id" (the form `pi --model` accepts). */
export function formatModelRef(ref: ModelRef): string {
	return `${ref.provider}/${ref.id}`;
}

/** Parse, throwing on a malformed reference. Use for values that passed `resolveConfig`. */
export function mustParseModelRef(value: string): ModelRef {
	const ref = parseModelRef(value);
	if (!ref) throw new Error(`Invalid model reference "${value}" (expected "provider/id")`);
	return ref;
}

/** The compaction settings of one role (`compaction` with the role's section applied). */
export function compactionSettings(config: HelmConfig, role: CompactionRole): CompactionSettings {
	const c = config.compaction ?? DEFAULT_CONFIG.compaction;
	const r = c[role] ?? DEFAULT_CONFIG.compaction[role];
	const keepRecentTokens = r.keepRecentTokens ?? c.keepRecentTokens;
	return {
		enabled: r.enabled ?? c.enabled,
		model: r.model ?? c.model,
		startTokens: Math.min(r.startTokens, r.swapTokens),
		swapTokens: r.swapTokens,
		keepRecentTokens,
		minGrowthTokens: r.minGrowthTokens ?? c.minGrowthTokens ?? DEFAULT_CONFIG.compaction.minGrowthTokens,
		maxFailures: c.maxFailures,
		waitMs: c.waitSeconds * 1000,
		idleCompactMinutes: r.idleCompactMinutes ?? DEFAULT_CONFIG.compaction[role].idleCompactMinutes,
		idleCompactMinTokens: r.idleCompactMinTokens ?? DEFAULT_CONFIG.compaction[role].idleCompactMinTokens,
	};
}

/** `PI_CACHE_RETENTION` for a role's Pi process (empty for "default": Pi's own choice stands). */
export function cacheRetentionEnv(config: HelmConfig, role: "agent" | "thread" | "dispatch"): Record<string, string> {
	const value = config.pi.cacheRetention?.[role] ?? DEFAULT_CONFIG.pi.cacheRetention[role] ?? "default";
	return value === "default" ? {} : { [ENV.cacheRetention]: value };
}

/** Pi arguments that leave `pi.threadExcludeTools` out of a thread child (none when the list is empty). */
export function threadExcludeToolArgs(config: HelmConfig): string[] {
	const names = (config.pi.threadExcludeTools ?? DEFAULT_THREAD_EXCLUDE_TOOLS).map((n) => n.trim()).filter(Boolean);
	return names.length > 0 ? ["--exclude-tools", names.join(",")] : [];
}

/** Pi arguments that leave `pi.agentExcludeTools` out of an agent child (none when the list is empty). */
export function agentExcludeToolArgs(config: HelmConfig): string[] {
	const names = (config.pi.agentExcludeTools ?? DEFAULT_AGENT_EXCLUDE_TOOLS).map((n) => n.trim()).filter(Boolean);
	return names.length > 0 ? ["--exclude-tools", names.join(",")] : [];
}

/** Whether `name` matches one of `patterns` (exact names, `*` matches any characters). */
export function matchesNamePattern(name: string, patterns: readonly string[]): boolean {
	return patterns.some((pattern) => {
		if (!pattern.includes("*")) return pattern === name;
		const escaped = pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"));
		return new RegExp(`^${escaped.join(".*")}$`).test(name);
	});
}

/** The thread model policy from config. */
export function threadModelPolicy(config: HelmConfig): ThreadModelPolicy {
	return {
		coding: mustParseModelRef(config.models.thread.coding),
		simple: mustParseModelRef(config.models.thread.simple),
		trivial: mustParseModelRef(config.models.thread.trivial),
	};
}

/** One commit a pending restart would load: short hash and subject line. */
export const PendingCommit = MutableStruct({
	hash: Schema.String,
	subject: Schema.String,
}).annotate({ identifier: "PendingCommit" });
export interface PendingCommit extends Schema.Schema.Type<typeof PendingCommit> {}

/** The new code a live-reload restart waits to load (the running code's commit to the new HEAD). */
export const PendingChanges = MutableStruct({
	/** Full hashes: the code helmd runs and the new HEAD. */
	from: Schema.String,
	to: Schema.String,
	/** Newest first, at most `MAX_PENDING_COMMITS`. */
	commits: Schema.mutable(Schema.Array(PendingCommit)),
	/** Commits in the range beyond `commits`. */
	moreCommits: Schema.optionalKey(Schema.Finite),
	/** Changed files that need the helmd restart (the classifier's daemon side), at most `MAX_PENDING_FILES`. */
	files: Schema.mutable(Schema.Array(Schema.String)),
	moreFiles: Schema.optionalKey(Schema.Finite),
}).annotate({ identifier: "PendingChanges" });
export interface PendingChanges extends Schema.Schema.Type<typeof PendingChanges> {}
export const MAX_PENDING_COMMITS = 8;
export const MAX_PENDING_FILES = 12;

/**
 * A restart helmd was asked for and has not done yet (`daemon.restart`, live reload). Timeline
 * (docs/DESIGN.md "Restart"): `scheduled` (until `at`) → `pausing` (every running thread pauses at
 * its next step boundary; no new turns start) → helmd restarts, then resumes the threads it paused.
 * `waiting`, `draining` and `mode` come only from a helmd before first-class pauses.
 */
export const PendingRestart = MutableStruct({
	reason: Schema.String,
	/** ISO 8601: when the restart was asked for. */
	since: Schema.String,
	/** What still runs (thread ids, "dispatch", "agent:<id>"; an id may end in " (tool call)" or " (turn running)"): the restart waits for each to reach its boundary. */
	waitingFor: Schema.mutable(Schema.Array(Schema.String)),
	/** Phase `pausing`: how many threads the restart has paused (or is pausing) so far. */
	pausing: Schema.optionalKey(Schema.Finite),
	/** Deprecated: from a helmd before first-class pauses. */
	mode: Schema.optionalKey(RestartMode),
	/** Absent from a helmd before drain: `waiting`. */
	phase: Schema.optionalKey(Schema.Literals(["scheduled", "waiting", "draining", "pausing"])),
	/** ISO 8601: a scheduled restart (`at`) begins then. */
	at: Schema.optionalKey(Schema.String),
	/** ISO 8601, phase `pausing`: the safety timeout, after which threads still running are stopped. */
	deadline: Schema.optionalKey(Schema.String),
	/** Live reload: the new code it waits to load. */
	changes: Schema.optionalKey(PendingChanges),
}).annotate({ identifier: "PendingRestart" });
export interface PendingRestart extends Schema.Schema.Type<typeof PendingRestart> {}

/**
 * `app.soundMap` as stored, keeping only well-formed entries: a `sound` string (at most 200
 * characters), a finite `volume` in 0..2 and a boolean `enabled`. A malformed entry is dropped (its event plays the
 * default), not an error.
 */
export function cleanSoundMap(input: Record<string, unknown>): Record<string, SoundChoice> {
	const out: Record<string, SoundChoice> = {};
	for (const [event, raw] of Object.entries(input)) {
		if (!raw || typeof raw !== "object" || Array.isArray(raw) || event.length > 64) continue;
		const r = raw as Record<string, unknown>;
		const choice: SoundChoice = {};
		if (typeof r.sound === "string" && r.sound.length > 0 && r.sound.length <= 200) choice.sound = r.sound;
		if (typeof r.volume === "number" && Number.isFinite(r.volume) && r.volume >= 0 && r.volume <= 2)
			choice.volume = r.volume;
		if (typeof r.enabled === "boolean") choice.enabled = r.enabled;
		if (Object.keys(choice).length > 0) out[event] = choice;
	}
	return out;
}
