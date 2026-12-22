#!/usr/bin/env node

/**
 * The `helm` command. `bin/helm` runs this file (from src/ in a checkout, dist/ when installed).
 *
 *   helm                         open Orchestrator (start helmd if needed, run pi as Orchestrator)
 *   helm -- <pi args>            open Orchestrator with extra pi arguments
 *   helm status [--all] [--json]
 *   helm digest [agent] [--json]
 *   helm needs [--json]
 *   helm answer <item> [--option label] [text…|-] [--json]
 *   helm handoff --from <agent> --to <agent> [--title t] <about…|-> [--json]
 *   helm send <agent> <message…|-> [--mode queue|steer|interrupt] [--wait [--timeout s]] [--json]
 *   helm agents [--all] [--json]
 *   helm agent set <agent> [--model p/id] [--thinking l] [--coding p/id[:thinking]] [--simple …] [--trivial …] [--max-threads n|default]
 *       [--allow p/id[:maxThinking],…] [--disallow p/id,…] [--allowed p/id[:maxThinking],…|default]
 *   helm agent set <agent> --profile <id>
 *   helm agent set <agent> --purpose "…"
 *   helm agent show <agent> [--effective] [--json]
 *   helm agent mcp <agent> [--disable x,…] [--enable x,…] [--inherit x,…] [--only a,b|all] [--reset] [--json]
 *   helm agent rename <agent> <new name…> [--alias a] [--json]
 *   helm agent recent <agent> [--context] [--update] [--json]
 *   helm agent links <agent> [add <url> [--label l] [--env e] [--note n] | remove <label|url>] [--json]
 *   helm profile list|new|edit|rm|login|default …
 *   helm worktrees [agent] [--remove | --prune-build] [--json]
 *   helm threads [agent] [--state s,…] [--all] [--json]
 *   helm thread pause|resume <thread> | --all [--json]
 *   helm tasks [agent] [--all] [--json]
 *   helm task <id> [--json]
 *   helm open <thread>
 *   helm daemon start|stop|restart|status|logs [-n N] [-f] [--at T] [--cancel] [--json]
 *   helm daemon install-service [--now] [--json]
 *   helm cloudflare login|status|account|logout [--account id|name] [--client-id id] [--no-browser] [--json]
 *   helm browser install|uninstall|status [--json]
 *   helm network retry [thread] [--json]
 *   helm state init [--remote url] | clone <url> [--force] | status | sync [--json]
 *   helm machines [list] | rename <name…> | purge <machine> [--json]
 *   helm send <path> <machine> | inbox [--all] | accept <id> [--replace] | dismiss <id> [--json]
 *   helm agent handover <agent> --to <machine> [--interrupt] [--timeout s] [--json]
 *   helm agent acquire <agent> [--force] [--json]
 *   helm lease [status] [agent] [--no-fetch] [--json]
 *   helm lease claim [--all | <agent>…] [--json]
 *   helm profile policy <profile> [--allow m,… | --local-only | --any] [--json]
 *   helm secrets [status] | list [provider] [--scope s] | test <ref> [--json]
 *   helm config providers [list] | set <provider> <runs-through> | unset <provider> [--json]
 *   helm doctor [--fix] [--json]
 *   helm update [--check] [--json]
 */

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { AGENT_SETTINGS_USAGE } from "../protocol/agent-settings.ts";
import { HelmError } from "../protocol/errors.ts";
import type { DeploymentInput } from "../protocol/model.ts";
import { helmVersion } from "../protocol/version.ts";
import { appCommand } from "./app.ts";
import { artifactCommand } from "./artifact.ts";
import { VIDEO_VOICE_USAGE, videoCommand } from "./video.ts";
import { COMPUTER_USAGE, computerCommand } from "./computer.ts";
import { BROWSER_USAGE, browserCommand } from "./browser.ts";
import { cloudflareCommand } from "./cloudflare.ts";
import {
	agentLinksCommand,
	agentMcpCommand,
	agentRecentCommand,
	agentRenameCommand,
	agentSetCommand,
	agentShowCommand,
	agentsCommand,
	answerCommand,
	costsCommand,
	digestCommand,
	dispatchCommand,
	handoffCommand,
	helmMcpCommand,
	historyCommand,
	needsCommand,
	networkCommand,
	sendCommand,
	statusCommand,
	taskCommand,
	tasksCommand,
	threadPauseCommand,
	threadsCommand,
	worktreesCommand,
	pruneBuildCommand,
} from "./commands.ts";
import { configCommand } from "./config-providers.ts";
import { daemonLogs, daemonRestart, daemonStart, daemonStatus, daemonStop, parseRestartAt } from "./daemon.ts";
import { openDispatch } from "./dispatch.ts";
import { doctorCommand } from "./doctor.ts";
import { ACQUIRE_USAGE, acquireCommand, HANDOVER_USAGE, handoverCommand, leaseCommand } from "./handover.ts";
import { CliError, type CliIO, processIO } from "./io.ts";
import { machinesCommand } from "./machines.ts";
import { acceptCommand, dismissCommand, inboxCommand, isTransferSend, sendFileCommand } from "./transfer.ts";
import { UPDATE_USAGE, updateCommand } from "./update.ts";
import { openCommand } from "./open.ts";
import { profileCommand } from "./profiles.ts";
import { reviewCommand } from "./review.ts";
import { routingCommand } from "./routing.ts";
import { secretsCommand } from "./secrets.ts";
import { stateCommand } from "./state.ts";
import { installService } from "./systemd.ts";

export const USAGE = `helm: one thread for many agents, built on Pi.

Usage:
  helm                          open Orchestrator (starts helmd if needed)
  helm -- <pi args>             open Orchestrator with extra pi arguments
  helm status [--all]           daemon, counts, usage, and every agent's headline
  helm digest [agent]           the global digest, or one agent's
  helm costs [agent]            what the spend went to: by role, model, agent, thread, day
       [--range today|7d|30d|all] (default 7d)
       [--profile id]           only the calls made on that profile's login, and its limits
  helm history search <query…>  search every agent's and thread's past conversations
       [--agent a|all] [--thread id] [--kind user,assistant,…] [--since 7d] [--until t] [--limit n]
  helm history read <ref>       the conversation around a search hit [--before n] [--after n]
  helm history stats|rebuild    the index's size and progress / rebuild it from the sessions
  helm needs                    what agents need from you (open needs-you items, with ids)
  helm answer <item> [text…]    answer a needs-you item ("-" reads stdin); the agent gets it
       [--option <label>]       pick one of the item's options (with or without text)
  helm send <agent> <text…>     send a message to an agent as the user ("-" reads stdin);
                                creates the agent when none matches
       [--mode queue|steer|interrupt] [--wait] [--timeout <seconds>]
  helm handoff --from <agent> --to <agent> <about…>
                                ask one agent to hand what it knows about <about> to another
                                (written to the receiver's Drive handoffs/ and delivered; "-" reads stdin)
       [--title "…"]            a title to suggest
  helm agents [--all]           list agents with their models and limits
  helm agent set <agent>      change an agent's settings:
       [--model p/id] [--thinking level] [--coding p/id[:thinking]] [--simple …] [--trivial …] [--max-threads n|default]
       [--allow p/id[:maxThinking],…] [--disallow p/id,…] [--allowed p/id[:maxThinking],…|default]
       (the thread model allowlist: models and max thinking its agent may pick for threads)
       [--purpose "…"]          what it owns (shown under its name in the app; the router reads it)
       [--profile id]           the profile it uses (whose credentials it and its threads use)
  helm agent show <agent>       its settings [--effective: also the MCP servers its Pi gets, and from where]
  helm agent mcp <agent>        change its MCP servers (over yours and config.json's pi.mcp; its threads too):
       [--disable x,…] [--enable x,…] [--inherit x,…] (drop its own setting) [--only a,b|all] [--reset]
  helm mcp                      the Helm-wide MCP servers (config.json pi.mcp; every agent, thread and
                                Orchestrator): [--disable x,…] [--enable x,…] [--inherit x,…] (back to your
                                mcp.json) [--reset] (drop the whole layer)
  helm agent rename <agent> <new name…>
                                a new display name; its id, Drive and threads stay, and the old
                                name and alias still reach it [--alias a] (--alias "" removes it)
  helm agent recent <agent>     its rolling summary of recent work, newest first
       [--context]              quote the request and thread brief behind each piece of work
       [--update]               fold in new work now instead of waiting for the next summary
  helm agent links <agent>      where its project is live (shown in the app and the digest)
       add <url> [--label prod] [--env "Cloudflare Workers"] [--note "…"]
                                set a link; the same label replaces the old one
       remove <label|url>       drop a link
  helm profile [list]           profiles: named sets of Pi credentials (API keys, subscription logins)
  helm profile new <name>       add one [--description "what it is for"] [--id id] [--default]
  helm profile edit <profile>   [--name n] [--description "…"] [--api-key provider (key on stdin)] [--clear provider]
  helm profile login <profile> [provider]
                                log it into a subscription with Pi's own login (default anthropic)
  helm profile default|rm <profile>
  helm profile policy <profile> which machines may run its agents [--allow m1,m2 | --local-only | --any]
  helm threads [agent]          list threads [--state idle,running,…] [--all]
  helm thread pause|resume <thread> | --all
                                pause running threads after their current step (messages wait) /
                                resume paused ones
  helm tasks [agent]            tasks by phase: needs attention, running, ready, blocked [--all: done too]
  helm task <id>                one task: brief, dependencies both ways, its thread
  helm worktrees [agent]        thread worktrees: merged? uncommitted changes? [--all]
       [--remove]               remove the finished ones (never forced; branches only if merged)
       [--prune-build]          delete the build output (Cargo target/) of archived threads' worktrees
  helm open <thread>            take over a thread's session in an interactive pi
  helm review <thread>          a thread's guided review: the guide (author or flat), groups, state
  helm artifact list <agent>    published artifacts (videos: duration, fps, size, codec, scenes)
  helm artifact show <agent> <id> [version]
                                one version: file, facts (video: poster, scenes) or the text
  helm video voice [list]       the voice films are narrated with, and the voices set up
  helm video voice add <name> --reference <clip.wav> --text "<what it says>"|@<file>
       [--replace]              set up a cloned voice (OmniVoice) from a 10–20 s clip
  helm computer status          computer use: cua-driver's install and macOS grants, who has the screen
  helm computer enable|disable <agent>   give an agent's threads the cua-driver tools (each use asks you)
  helm computer stop            end the screen lease and run cua-driver revoke --all
  helm daemon start|stop|status|logs [-n <lines>] [-f] [--force]
  helm daemon install-service [--now]   systemd user unit for helmd (Linux)
  helm daemon restart [--at <+10m|14:30|ISO>] [--cancel]
                                restart helmd on the code on disk: running threads pause at their
                                next step, helmd restarts, they resume. --at: later.
  helm cloudflare login         log the Orchestrator classifier in to Cloudflare (OAuth, instead of an API key)
       [--account id|name] [--client-id id] [--no-browser] [--timeout <seconds>]
  helm cloudflare status|logout the login and how the classifier authenticates / remove (and revoke) it
  helm cloudflare account [id|name]
                                list the login's accounts, or choose the one the classifier uses
  helm browser install          set up the browser extension: register its native host with Chrome
                                (and other Chromium browsers), build it, print how to load it
  helm browser uninstall|status remove the native host registration / show it
  helm routing report           how the one-call router (router.mode shadow/direct) compares with
       [--range today|7d|30d|all] what routing did: agreement, unclear, latency, cost (default 7d)
  helm network retry [thread]   offline? check the network now and resume what waits for it
  helm state init [--remote url]
                                make ~/.helm a git state repo in place, so agents can move between machines
  helm state clone <url>        join an existing state repo on another machine [--force: helmd running]
  helm state status|sync        where it stands / commit, merge the remote's changes, push
  helm machines [list]          machines Helm knows of (this one, lease holders, profile policies)
  helm machines rename <name>   rename this machine (its id stays) / purge <machine>: forget another
  helm send <path> <machine>    offer a file or directory to another machine (peer to peer; a path with a /;
                                a directory under ~/.helm/voices/ goes as a voice)
  helm inbox [--all]            offers waiting here (--all: every transfer, both ways)
  helm accept <id> [--replace]  fetch an offer (voices land in ~/.helm/voices/, the rest in ~/.helm/inbox/)
  helm dismiss <id>             reject an offer
  helm agent handover <agent> --to <machine>
                                release an agent here for another machine [--interrupt] [--timeout s]
  helm agent acquire <agent>    take an agent on this machine (asks a live holder to hand it over) [--force: its holder's lease expired]
  helm lease [status] [agent]   which machine runs which agent [--no-fetch]
  helm lease claim [--all | <agent>…]
                                take the free leases of agents this machine runs (no handover)
  helm secrets [status]         secret providers here / list [provider] [--scope s] / test <ref>
  helm config providers         this machine's model provider map (set anthropic pi-sub-anthropic | unset anthropic)
  helm doctor                   check pi, node, helmd, models, and classifier credentials
                                (--fix: install what Helm installs itself, e.g. corte for videos)
  helm update [--check]         fast-forward the checkout Helm runs from to origin/main now (live reload
                                applies it); --check: fetch and say where it stands, no pull
  helm app                      open the Helm app (native window; mise run app:install puts it in ~/Applications)
  helm orchestrator status|stop the Orchestrator that helmd hosts for the Helm app (stop hands it to the terminal)

Read commands take --json and do not start helmd. helm send takes its options before or after
the message; put "--" before a message with words that start with "-".
Environment: HELM_HOME (default ~/.helm), HELM_PI_BIN, HELM_NODE.
`;

const MCP_USAGE =
	"helm agent mcp <agent> [--disable x,…] [--enable x,…] [--inherit x,…] [--only a,b|all] [--reset] [--json]";

const RENAME_USAGE = 'helm agent rename <agent> <new name…> [--alias a | --alias ""] [--json]';

const OPTIONS = {
	json: { type: "boolean" },
	all: { type: "boolean" },
	help: { type: "boolean", short: "h" },
	version: { type: "boolean", short: "v" },
	mode: { type: "string" },
	wait: { type: "boolean" },
	timeout: { type: "string" },
	state: { type: "string" },
	lines: { type: "string", short: "n" },
	follow: { type: "boolean", short: "f" },
	force: { type: "boolean" },
	"when-idle": { type: "boolean" },
	drain: { type: "boolean" },
	at: { type: "string" },
	cancel: { type: "boolean" },
	now: { type: "boolean" },
	purpose: { type: "string" },
	model: { type: "string" },
	thinking: { type: "string" },
	coding: { type: "string" },
	simple: { type: "string" },
	trivial: { type: "string" },
	"max-threads": { type: "string" },
	/** Old spelling of --max-threads (from before the agents rename); not in the usage. */
	"max-crew": { type: "string" },
	allow: { type: "string" },
	disallow: { type: "string" },
	allowed: { type: "string" },
	remove: { type: "boolean" },
	"prune-build": { type: "boolean" },
	option: { type: "string" },
	range: { type: "string" },
	context: { type: "boolean" },
	update: { type: "boolean" },
	profile: { type: "string" },
	/** Deprecated spelling of --profile (profiles were called charters); not in the usage. */
	charter: { type: "string" },
	name: { type: "string" },
	description: { type: "string" },
	id: { type: "string" },
	default: { type: "boolean" },
	"api-key": { type: "string" },
	clear: { type: "string" },
	account: { type: "string" },
	alias: { type: "string" },
	"client-id": { type: "string" },
	"no-browser": { type: "boolean" },
	label: { type: "string" },
	env: { type: "string" },
	note: { type: "string" },
	agent: { type: "string" },
	/** Old spelling of --agent (from before the agents rename); not in the usage. */
	captain: { type: "string" },
	thread: { type: "string" },
	kind: { type: "string" },
	since: { type: "string" },
	until: { type: "string" },
	limit: { type: "string" },
	before: { type: "string" },
	after: { type: "string" },
	disable: { type: "string", multiple: true },
	enable: { type: "string", multiple: true },
	inherit: { type: "string", multiple: true },
	only: { type: "string" },
	reset: { type: "boolean" },
	effective: { type: "boolean" },
	from: { type: "string" },
	to: { type: "string" },
	title: { type: "string" },
	remote: { type: "string" },
	"local-only": { type: "boolean" },
	any: { type: "boolean" },
	interrupt: { type: "boolean" },
	scope: { type: "string" },
	"no-fetch": { type: "boolean" },
	check: { type: "boolean" },
	fix: { type: "boolean" },
	reference: { type: "string" },
	text: { type: "string" },
	replace: { type: "boolean" },
} as const;

type OptionName = keyof typeof OPTIONS;
const COMMON: OptionName[] = ["json", "help", "version"];
/** Which options each command takes; anything else is an error rather than silently ignored. */
const COMMAND_OPTIONS: Record<string, OptionName[]> = {
	status: ["all"],
	digest: [],
	costs: ["range", "profile"],
	history: ["agent", "captain", "thread", "kind", "since", "until", "limit", "before", "after"],
	needs: [],
	answer: ["option"],
	handoff: ["from", "to", "title"],
	agents: ["all"],
	agent: [
		"alias",
		"purpose",
		"model",
		"thinking",
		"coding",
		"simple",
		"trivial",
		"max-threads",
		"max-crew",
		"profile",
		"charter",
		"allow",
		"disallow",
		"allowed",
		"context",
		"update",
		"label",
		"env",
		"note",
		"disable",
		"enable",
		"inherit",
		"only",
		"reset",
		"effective",
		"to",
		"interrupt",
		"timeout",
		"force",
	],
	profile: ["name", "description", "id", "default", "api-key", "clear", "allow", "local-only", "any"],
	machines: [],
	inbox: ["all"],
	accept: ["replace"],
	dismiss: [],
	lease: ["no-fetch", "all"],
	secrets: ["scope"],
	threads: ["state", "all"],
	thread: ["all"],
	tasks: ["all"],
	task: [],
	open: [],
	review: [],
	artifact: [],
	video: ["reference", "text", "replace"],
	daemon: ["timeout", "lines", "follow", "force", "when-idle", "drain", "at", "cancel", "now"],
	doctor: ["fix"],
	update: ["check"],
	network: [],
	routing: ["range"],
	cloudflare: ["account", "client-id", "no-browser", "timeout"],
	state: ["remote", "force"],
	worktrees: ["remove", "all", "prune-build"],
	orchestrator: [],
	mcp: ["disable", "enable", "inherit", "reset"],
	app: [],
	browser: [],
};

/** Command names from before a rename, still accepted and not listed in the usage: old name → current. */
const COMMAND_ALIASES: Readonly<Record<string, string>> = {
	bridge: "orchestrator",
	dispatch: "orchestrator",
	charter: "profile",
	captain: "agent",
	captains: "agents",
};

/** Aliases from the agents rename: they still work, with a one-line note on stderr. */
const RENAMED_COMMANDS: ReadonlySet<string> = new Set(["captain", "captains"]);
const RENAMED_OPTIONS: Readonly<Record<string, string>> = { captain: "agent", "max-crew": "max-threads" };

function checkOptions(command: string, values: Record<string, unknown>): void {
	const allowed = COMMAND_OPTIONS[command];
	if (!allowed) return;
	for (const [name, value] of Object.entries(values)) {
		if (value === undefined || COMMON.includes(name as OptionName)) continue;
		if (!allowed.includes(name as OptionName))
			throw new CliError(`helm ${command} does not take --${name}\n\n${USAGE}`);
	}
}

/** Options `helm send` takes, and whether each has a value. */
const SEND_OPTIONS: Record<string, { name: "mode" | "wait" | "timeout" | "json" | "help"; value: boolean }> = {
	"--mode": { name: "mode", value: true },
	"--wait": { name: "wait", value: false },
	"--timeout": { name: "timeout", value: true },
	"--json": { name: "json", value: false },
	"--help": { name: "help", value: false },
	"-h": { name: "help", value: false },
};

interface SendArgs {
	ref: string | undefined;
	words: string[];
	options: { mode?: string; wait?: boolean; timeout?: string; json?: boolean; help?: boolean };
}

/**
 * `helm send` arguments. Options go before the message, or after all of it; the message itself is
 * never searched for options, so "fix the -n 5 case" is not cut short. A word that looks like an
 * option in the middle of the message is an error (with the fix), not a silent change. After
 * "--" everything is message text.
 */
export function parseSendArgs(args: string[]): SendArgs {
	const out: SendArgs = { ref: undefined, words: [], options: {} };
	const looksLikeOption = (w: string): boolean => w.startsWith("-") && w !== "-" && w !== "--";
	/** Read options starting at i; returns the index after them, or -1 if a word there is not one. */
	const readOptions = (i: number, until: number, into: SendArgs["options"]): number => {
		while (i < until && looksLikeOption(args[i]!)) {
			const [flag, inline] = args[i]!.split("=", 2) as [string, string | undefined];
			const spec = SEND_OPTIONS[flag];
			if (!spec) return -1;
			if (spec.value) {
				const value = inline ?? args[i + 1];
				if (value === undefined || (inline === undefined && i + 1 >= until)) return -1;
				(into as Record<string, unknown>)[spec.name] = value;
				i += inline === undefined ? 2 : 1;
			} else {
				(into as Record<string, unknown>)[spec.name] = true;
				i += 1;
			}
		}
		return i;
	};
	const fail = (word: string): never => {
		throw new CliError(
			`helm send: "${word}" looks like an option. Put options before the message, and "--" before a message with words that start with "-":\n  helm send <agent> [--mode m] [--wait] -- <message…>\nor pipe it: echo "<message>" | helm send <agent> -`,
		);
	};
	let i = 0;
	const lead = (): void => {
		const next = readOptions(i, args.length, out.options);
		if (next < 0) fail(args[i]!);
		i = next;
	};
	lead();
	if (args[i] === "--") {
		out.ref = args[i + 1];
		out.words = args.slice(i + 2);
		return out;
	}
	out.ref = args[i++];
	lead();
	if (args[i] === "--") {
		out.words = args.slice(i + 1);
		return out;
	}
	// The message runs to the end, or up to trailing options that are all valid.
	for (let j = i; j < args.length; j++) {
		if (args[j] === "--") fail("--");
		if (!looksLikeOption(args[j]!)) continue;
		const trailing: SendArgs["options"] = {};
		if (readOptions(j, args.length, trailing) !== args.length) fail(args[j]!);
		Object.assign(out.options, trailing);
		out.words = args.slice(i, j);
		return out;
	}
	out.words = args.slice(i);
	return out;
}

function positiveNumber(value: string | undefined, name: string, fallback: number): number {
	if (value === undefined) return fallback;
	const n = Number(value);
	if (!Number.isFinite(n) || n <= 0) throw new CliError(`${name} must be a positive number`);
	return n;
}

function expectArgs(rest: string[], max: number, usage: string): void {
	if (rest.length > max) throw new CliError(`too many arguments\nusage: ${usage}`);
}

function daemonCommand(
	io: CliIO,
	action: string | undefined,
	values: {
		timeout?: string | undefined;
		lines?: string | undefined;
		follow?: boolean | undefined;
		force?: boolean | undefined;
		/** Hidden: accepted from older scripts and ignored. */
		"when-idle"?: boolean | undefined;
		/** Hidden: accepted from older scripts and ignored. */
		drain?: boolean | undefined;
		at?: string | undefined;
		cancel?: boolean | undefined;
		now?: boolean | undefined;
	},
	json: boolean,
): Promise<number> {
	if (action === "start") return daemonStart(io, { json });
	if (action === "restart")
		return daemonRestart(io, {
			json,
			...(values.at !== undefined ? { at: parseRestartAt(values.at) } : {}),
			cancel: values.cancel === true,
			timeoutSeconds: positiveNumber(values.timeout, "--timeout", 60),
		});
	if (action === "stop")
		return daemonStop(io, {
			json,
			timeoutSeconds: positiveNumber(values.timeout, "--timeout", 30),
			force: values.force === true,
		});
	if (action === "status") return daemonStatus(io, { json });
	if (action === "logs") {
		return daemonLogs(io, { lines: positiveNumber(values.lines, "--lines", 50), follow: values.follow === true });
	}
	if (action === "install-service") return installService(io, { json, enable: values.now === true });
	throw new CliError("usage: helm daemon start|stop|restart|status|logs|install-service");
}

const LINKS_USAGE =
	'usage: helm agent links <agent> [add <url> [--label l] [--env e] [--note "…"] | remove <label|url>] [--json]';

/** `helm agent links <agent> [add <url> | remove <label|url>]`. */
function agentLinks(
	io: CliIO,
	ref: string | undefined,
	args: string[],
	values: { label?: string | undefined; env?: string | undefined; note?: string | undefined },
	json: boolean,
): Promise<number> {
	const [sub, target, ...more] = args;
	if (!ref || more.length > 0) throw new CliError(LINKS_USAGE);
	if (sub === undefined) return agentLinksCommand(io, ref, { json });
	if (sub === "remove" && target) return agentLinksCommand(io, ref, { json, remove: target });
	if (sub !== "add" || !target) throw new CliError(LINKS_USAGE);
	const set: DeploymentInput = { url: target };
	if (values.label !== undefined) set.label = values.label;
	if (values.env !== undefined) set.env = values.env;
	if (values.note !== undefined) set.note = values.note;
	return agentLinksCommand(io, ref, { json, set });
}

export async function runCli(argv: string[], io: CliIO): Promise<number> {
	// `helm -- <pi args>`: everything after -- goes to pi.
	const dashDash = argv.indexOf("--");
	if (dashDash === 0) return openDispatch(io, argv.slice(1));
	if (argv[0] === "send" && isTransferSend(argv.slice(1))) {
		const [path, to] = argv.slice(1).filter((a) => !a.startsWith("-")) as [string, string];
		return sendFileCommand(io, path, to, { json: argv.includes("--json") });
	}
	if (argv[0] === "send") return send(io, argv.slice(1));

	let parsed: ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>>;
	try {
		parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
	} catch (error) {
		throw new CliError(`${(error as Error).message}\n\n${USAGE}`);
	}
	const { values, positionals } = parsed;
	const json = values.json === true;
	const all = values.all === true;
	if (values.version) {
		io.stdout(`${helmVersion()}\n`);
		return 0;
	}
	const [given, ...rest] = positionals;
	const command = given !== undefined && Object.hasOwn(COMMAND_ALIASES, given) ? COMMAND_ALIASES[given] : given;
	if (given !== undefined && RENAMED_COMMANDS.has(given))
		io.stderr(`helm: "helm ${given}" is now "helm ${command}" (the old name goes away in a later release)\n`);
	for (const [old, now] of Object.entries(RENAMED_OPTIONS)) {
		const v = values as Record<string, unknown>;
		if (v[old] === undefined) continue;
		io.stderr(`helm: --${old} is now --${now} (the old name goes away in a later release)\n`);
		v[now] ??= v[old];
	}
	if (values.help || command === "help") {
		io.stdout(USAGE);
		return 0;
	}
	if (command) checkOptions(command, values);

	switch (command) {
		case undefined:
			return openDispatch(io, []);
		case "status":
			expectArgs(rest, 0, "helm status [--all] [--json]");
			return statusCommand(io, { json, all });
		case "digest":
			expectArgs(rest, 1, "helm digest [agent] [--json]");
			return digestCommand(io, rest[0], { json });
		case "costs":
			expectArgs(rest, 1, "helm costs [agent] [--range today|7d|30d|all] [--profile id] [--json]");
			return costsCommand(io, rest[0], { json, range: values.range, profile: values.profile });
		case "history":
			return historyCommand(io, rest, {
				json,
				agent: values.agent,
				thread: values.thread,
				kind: values.kind,
				since: values.since,
				until: values.until,
				limit: values.limit,
				before: values.before,
				after: values.after,
			});
		case "needs":
			expectArgs(rest, 0, "helm needs [--json]");
			return needsCommand(io, { json });
		case "answer": {
			const [itemId, ...words] = rest;
			const usage = 'helm answer <item> [--option "<label>"] [text…|-]';
			if (!itemId || (words.length === 0 && !values.option)) throw new CliError(`usage: ${usage}`);
			const text = words.length === 1 && words[0] === "-" ? await io.readStdin() : words.join(" ");
			return answerCommand(io, itemId, text, { json, option: values.option });
		}
		case "handoff": {
			const usage = 'helm handoff --from <agent> --to <agent> [--title "…"] <about…|->';
			if (!values.from || !values.to || rest.length === 0) throw new CliError(`usage: ${usage}`);
			const about = rest.length === 1 && rest[0] === "-" ? await io.readStdin() : rest.join(" ");
			if (!about.trim()) throw new CliError(`usage: ${usage}`);
			return handoffCommand(io, { from: values.from, to: values.to, about, title: values.title, json });
		}
		case "agents":
			expectArgs(rest, 0, "helm agents [--all] [--json]");
			return agentsCommand(io, { json, all });
		case "threads":
			expectArgs(rest, 1, "helm threads [agent] [--state s,…] [--all] [--json]");
			return threadsCommand(io, rest[0], { json, all, states: values.state });
		case "thread": {
			const [action, ref, ...extra] = rest;
			if ((action !== "pause" && action !== "resume") || extra.length > 0 || (!ref && !all) || (ref && all))
				throw new CliError("usage: helm thread pause|resume <thread> | --all [--json]");
			return threadPauseCommand(io, action, ref, { json, all });
		}
		case "tasks":
			expectArgs(rest, 1, "helm tasks [agent] [--all] [--json]");
			return tasksCommand(io, rest[0], { json, all });
		case "task": {
			expectArgs(rest, 1, "helm task <id> [--json]");
			const [taskId] = rest;
			if (!taskId) throw new CliError("usage: helm task <id> [--json]");
			return taskCommand(io, taskId, { json });
		}
		case "agent": {
			const [action, ref, ...extra] = rest;
			if (action === "recent") {
				if (!ref || extra.length > 0)
					throw new CliError("usage: helm agent recent <agent> [--context] [--update] [--json]");
				return agentRecentCommand(io, ref, {
					json,
					context: values.context === true,
					update: values.update === true,
				});
			}
			if (action === "links") return agentLinks(io, ref, extra, values, json);
			if (action === "mcp") {
				if (!ref || extra.length > 0) throw new CliError(`usage: ${MCP_USAGE}`);
				return agentMcpCommand(io, ref, {
					json,
					disable: values.disable,
					enable: values.enable,
					inherit: values.inherit,
					only: values.only,
					reset: values.reset === true,
				});
			}
			if (action === "show") {
				if (!ref || extra.length > 0) throw new CliError("usage: helm agent show <agent> [--effective] [--json]");
				return agentShowCommand(io, ref, { json, effective: values.effective === true });
			}
			if (action === "handover") {
				if (!ref || extra.length > 0 || !values.to) throw new CliError(`usage: ${HANDOVER_USAGE}`);
				return handoverCommand(io, ref, {
					json,
					to: values.to,
					interrupt: values.interrupt === true,
					...(values.timeout !== undefined ? { timeoutSeconds: positiveNumber(values.timeout, "--timeout", 90) } : {}),
				});
			}
			if (action === "acquire") {
				if (!ref || extra.length > 0) throw new CliError(`usage: ${ACQUIRE_USAGE}`);
				return acquireCommand(io, ref, { json, force: values.force === true });
			}
			for (const option of ["to", "interrupt", "timeout", "force"] as const)
				if (values[option] !== undefined)
					throw new CliError(`--${option} is for helm agent handover / acquire\nusage: ${HANDOVER_USAGE}`);
			for (const option of ["disable", "enable", "inherit", "only", "reset", "effective"] as const)
				if (values[option] !== undefined)
					throw new CliError(`--${option} is for helm agent mcp / show\nusage: ${MCP_USAGE}`);
			if (action === "rename") {
				if (!ref || extra.length === 0) throw new CliError(`usage: ${RENAME_USAGE}`);
				return agentRenameCommand(io, ref, extra.join(" "), { json, alias: values.alias });
			}
			if (values.alias !== undefined) throw new CliError(`--alias is for helm agent rename\nusage: ${RENAME_USAGE}`);
			const usage = `helm agent set <agent> ${AGENT_SETTINGS_USAGE}\n       ${RENAME_USAGE}\n       helm agent recent <agent> [--context] [--update] [--json]\n       helm agent links <agent> [add <url> | remove <label|url>]`;
			if (action !== "set" || !ref || extra.length > 0) throw new CliError(`usage: ${usage}`);
			return agentSetCommand(io, ref, {
				json,
				input: {
					purpose: values.purpose,
					model: values.model,
					thinking: values.thinking,
					coding: values.coding,
					simple: values.simple,
					trivial: values.trivial,
					maxThreads: values["max-threads"],
					profile: values.profile ?? values.charter,
					allow: values.allow,
					disallow: values.disallow,
					allowed: values.allowed,
				},
			});
		}
		case "profile": {
			const [action, ...args] = rest;
			return profileCommand(io, action, args, {
				json,
				name: values.name,
				description: values.description,
				id: values.id,
				makeDefault: values.default,
				apiKey: values["api-key"],
				clear: values.clear,
				allow: values.allow,
				localOnly: values["local-only"],
				any: values.any,
			});
		}
		case "machines": {
			const [action, ...args] = rest;
			return machinesCommand(io, action, args, { json });
		}
		case "inbox":
			expectArgs(rest, 0, "helm inbox [--all] [--json]");
			return inboxCommand(io, { json, all });
		case "accept":
			if (rest.length !== 1) throw new CliError("usage: helm accept <transfer id> [--replace] [--json]");
			return acceptCommand(io, rest[0] as string, { json, replace: values.replace === true });
		case "dismiss":
			if (rest.length !== 1) throw new CliError("usage: helm dismiss <transfer id> [--json]");
			return dismissCommand(io, rest[0] as string, { json });
		case "lease":
			return leaseCommand(io, rest, { json, noFetch: values["no-fetch"] === true, all: values.all === true });
		case "secrets": {
			const [action, ...args] = rest;
			return secretsCommand(io, action, args, { json, scope: values.scope });
		}
		case "worktrees":
			expectArgs(rest, 1, "helm worktrees [agent] [--remove | --prune-build] [--all] [--json]");
			if (values["prune-build"] === true) {
				if (values.remove === true) throw new CliError("use --remove or --prune-build, not both");
				return pruneBuildCommand(io, rest[0], { json });
			}
			return worktreesCommand(io, rest[0], { json, all, remove: values.remove === true });
		case "open": {
			const [threadId] = rest;
			if (!threadId) throw new CliError("usage: helm open <thread>");
			expectArgs(rest, 1, "helm open <thread>");
			return openCommand(io, threadId);
		}
		case "review": {
			expectArgs(rest, 1, "helm review <thread> [--json]");
			const [threadId] = rest;
			if (!threadId) throw new CliError("usage: helm review <thread> [--json]");
			return reviewCommand(io, threadId, { json });
		}
		case "artifact": {
			expectArgs(rest, 4, "helm artifact list <agent> | helm artifact show <agent> <id> [version]");
			const [sub, ...args] = rest;
			return artifactCommand(io, sub, args, { json });
		}
		case "video":
			expectArgs(rest, 3, VIDEO_VOICE_USAGE);
			return videoCommand(io, rest, {
				json,
				...(values.reference !== undefined ? { reference: values.reference } : {}),
				...(values.text !== undefined ? { text: values.text } : {}),
				replace: values.replace === true,
			});
		case "daemon":
			expectArgs(rest, 1, "helm daemon start|stop|restart|status|logs|install-service [--now]");
			return daemonCommand(io, rest[0], values, json);
		case "mcp":
			expectArgs(rest, 0, "helm mcp [--disable x,…] [--enable x,…] [--inherit x,…] [--reset] [--json]");
			return helmMcpCommand(io, {
				json,
				disable: values.disable,
				enable: values.enable,
				inherit: values.inherit,
				reset: values.reset === true,
			});
		case "app":
			expectArgs(rest, 0, "helm app");
			return appCommand(io);
		case "orchestrator":
			expectArgs(rest, 1, "helm orchestrator status|stop");
			return dispatchCommand(io, rest[0], { json });
		case "cloudflare": {
			const [action, ...args] = rest;
			return cloudflareCommand(io, action, args, {
				json,
				...(values.account !== undefined ? { account: values.account } : {}),
				...(values["client-id"] !== undefined ? { clientId: values["client-id"] } : {}),
				noBrowser: values["no-browser"] === true,
				timeoutSeconds: positiveNumber(values.timeout, "--timeout", 300),
			});
		}
		case "computer": {
			expectArgs(rest, 2, COMPUTER_USAGE);
			const [action, ...args] = rest;
			return computerCommand(io, action, args, { json });
		}
		case "browser":
			expectArgs(rest, 1, BROWSER_USAGE);
			return browserCommand(io, rest[0], { json });
		case "routing":
			expectArgs(rest, 1, "helm routing report [--range today|7d|30d|all] [--json]");
			return routingCommand(io, rest[0], { json, range: values.range });
		case "update":
			expectArgs(rest, 0, UPDATE_USAGE);
			return updateCommand(io, { check: values.check === true, json });
		case "network":
			expectArgs(rest, 2, "helm network retry [thread] [--json]");
			return networkCommand(io, rest[0], rest[1], { json });
		case "state": {
			const [action, ...args] = rest;
			return stateCommand(io, action, args, {
				json,
				force: values.force === true,
				...(values.remote !== undefined ? { remote: values.remote } : {}),
			});
		}
		case "config":
			return configCommand(io, rest, { json });
		case "doctor":
			expectArgs(rest, 0, "helm doctor [--fix] [--json]");
			return doctorCommand(io, { json, fix: values.fix === true });
		default:
			throw new CliError(`unknown command "${command}"\n\n${USAGE}`);
	}
}

async function send(io: CliIO, args: string[]): Promise<number> {
	const { ref, words, options } = parseSendArgs(args);
	if (options.help) {
		io.stdout(USAGE);
		return 0;
	}
	if (!ref || words.length === 0) throw new CliError("usage: helm send <agent> [--mode m] [--wait] <message…|->");
	const text = words.length === 1 && words[0] === "-" ? await io.readStdin() : words.join(" ");
	return sendCommand(io, ref, text, {
		json: options.json === true,
		mode: options.mode,
		wait: options.wait === true,
		timeoutSeconds: positiveNumber(options.timeout, "--timeout", 600),
	});
}

/** Run with process I/O and exit with the command's code. */
export async function main(argv = process.argv.slice(2)): Promise<void> {
	const io = processIO();
	let code: number;
	try {
		code = await runCli(argv, io);
	} catch (error) {
		if (error instanceof CliError) {
			io.stderr(`helm: ${error.message}\n`);
			code = error.exitCode;
		} else if (error instanceof HelmError) {
			io.stderr(`helm: ${error.message}\n`);
			code = 1;
		} else {
			io.stderr(`helm: ${(error as Error).stack ?? String(error)}\n`);
			code = 1;
		}
	}
	process.exitCode = code;
	// Do not wait for stray handles (a reconnecting client, a log watcher): the command is done.
	setImmediate(() => process.exit(code));
}

function isEntryPoint(): boolean {
	const script = process.argv[1];
	if (!script) return false;
	try {
		return realpathSync(script) === realpathSync(fileURLToPath(import.meta.url));
	} catch {
		return false;
	}
}

if (isEntryPoint()) void main();
