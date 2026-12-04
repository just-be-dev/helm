#!/usr/bin/env node
/**
 * The `helm` command. `bin/helm` runs this file (from src/ in a checkout, dist/ when installed).
 *
 *   helm                         open Dispatch (start helmd if needed, run pi as Dispatch)
 *   helm -- <pi args>            open Dispatch with extra pi arguments
 *   helm status [--all] [--json]
 *   helm digest [captain] [--json]
 *   helm needs [--json]
 *   helm answer <item> [--option label] [text…|-] [--json]
 *   helm send <captain> <message…|-> [--mode queue|steer|interrupt] [--wait [--timeout s]] [--json]
 *   helm captains [--all] [--json]
 *   helm captain set <captain> [--model p/id] [--thinking l] [--coding p/id] [--simple p/id] [--trivial p/id] [--max-crew n|default]
 *       [--allow p/id[:maxThinking],…] [--disallow p/id,…] [--allowed p/id[:maxThinking],…|default]
 *   helm captain set <captain> --profile <id>
 *   helm captain rename <captain> <new name…> [--alias a] [--json]
 *   helm captain recent <captain> [--context] [--update] [--json]
 *   helm captain links <captain> [add <url> [--label l] [--env e] [--note n] | remove <label|url>] [--json]
 *   helm profile list|new|edit|rm|login|default …
 *   helm worktrees [captain] [--remove] [--json]
 *   helm threads [captain] [--state s,…] [--all] [--json]
 *   helm tasks [captain] [--all] [--json]
 *   helm task <id> [--json]
 *   helm open <thread>
 *   helm daemon start|stop|restart|status|logs [-n N] [-f] [--drain] [--when-idle] [--at T] [--cancel] [--json]
 *   helm cloudflare login|status|account|logout [--account id|name] [--client-id id] [--no-browser] [--json]
 *   helm browser install|uninstall|status [--json]
 *   helm network retry [thread] [--json]
 *   helm doctor [--json]
 */

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { CAPTAIN_SETTINGS_USAGE } from "../protocol/captain-settings.ts";
import { HelmError } from "../protocol/errors.ts";
import type { DeploymentInput } from "../protocol/model.ts";
import { helmVersion } from "../protocol/version.ts";
import { appCommand } from "./app.ts";
import { BROWSER_USAGE, browserCommand } from "./browser.ts";
import { profileCommand } from "./profiles.ts";
import { cloudflareCommand } from "./cloudflare.ts";
import {
	answerCommand,
	captainLinksCommand,
	captainRecentCommand,
	captainRenameCommand,
	captainSetCommand,
	captainsCommand,
	costsCommand,
	digestCommand,
	dispatchCommand,
	historyCommand,
	needsCommand,
	networkCommand,
	sendCommand,
	statusCommand,
	taskCommand,
	tasksCommand,
	threadsCommand,
	worktreesCommand,
} from "./commands.ts";
import { daemonLogs, daemonRestart, daemonStart, daemonStatus, daemonStop, parseRestartAt } from "./daemon.ts";
import { openDispatch } from "./dispatch.ts";
import { doctorCommand } from "./doctor.ts";
import { CliError, type CliIO, processIO } from "./io.ts";
import { openCommand } from "./open.ts";
import { routingCommand } from "./routing.ts";

export const USAGE = `helm: one thread for many agents, built on Pi.

Usage:
  helm                          open Dispatch (starts helmd if needed)
  helm -- <pi args>             open Dispatch with extra pi arguments
  helm status [--all]           daemon, counts, usage, and every captain's headline
  helm digest [captain]         the global digest, or one captain's
  helm costs [captain]          what the spend went to: by role, model, captain, thread, day
       [--range today|7d|30d|all] (default 7d)
  helm history search <query…>  search every captain's and crew thread's past conversations
       [--captain c|all] [--thread id] [--kind user,assistant,…] [--since 7d] [--until t] [--limit n]
  helm history read <ref>       the conversation around a search hit [--before n] [--after n]
  helm history stats|rebuild    the index's size and progress / rebuild it from the sessions
  helm needs                    what captains need from you (open needs-you items, with ids)
  helm answer <item> [text…]    answer a needs-you item ("-" reads stdin); the captain gets it
       [--option <label>]       pick one of the item's options (with or without text)
  helm send <captain> <text…>   send a message to a captain as the user ("-" reads stdin);
                                creates the captain when none matches
       [--mode queue|steer|interrupt] [--wait] [--timeout <seconds>]
  helm captains [--all]         list captains with their models and limits
  helm captain set <captain>    change a captain's settings:
       [--model p/id] [--thinking level] [--coding p/id] [--simple p/id] [--trivial p/id] [--max-crew n|default]
       [--allow p/id[:maxThinking],…] [--disallow p/id,…] [--allowed p/id[:maxThinking],…|default]
       (the crew model allowlist: models and max thinking its captain may pick for crew)
       [--profile id]           the profile it uses (whose credentials it and its crew use)
  helm captain rename <captain> <new name…>
                                a new display name; its id, Drive and threads stay, and the old
                                name and alias still reach it [--alias a] (--alias "" removes it)
  helm captain recent <captain> its rolling summary of recent work, newest first
       [--context]              quote the request and crew brief behind each piece of work
       [--update]               fold in new work now instead of waiting for the next summary
  helm captain links <captain>  where its project is live (shown in the app and the digest)
       add <url> [--label prod] [--env "Cloudflare Workers"] [--note "…"]
                                set a link; the same label replaces the old one
       remove <label|url>       drop a link
  helm profile [list]           profiles: named sets of Pi credentials (API keys, subscription logins)
  helm profile new <name>       add one [--description "what it is for"] [--id id] [--default]
  helm profile edit <profile>   [--name n] [--description "…"] [--api-key provider (key on stdin)] [--clear provider]
  helm profile login <profile> [provider]
                                log it into a subscription with Pi's own login (default anthropic)
  helm profile default|rm <profile>
  helm threads [captain]        list threads [--state idle,running,…] [--all]
  helm tasks [captain]          tasks by phase: needs attention, running, ready, blocked [--all: done too]
  helm task <id>                one task: brief, dependencies both ways, its thread
  helm worktrees [captain]      crew worktrees: merged? uncommitted changes? [--all]
       [--remove]               remove the finished ones (never forced; branches only if merged)
  helm open <thread>            take over a thread's session in an interactive pi
  helm daemon start|stop|status|logs [-n <lines>] [-f] [--force]
  helm daemon restart [--drain | --when-idle] [--at <+10m|14:30|ISO>] [--cancel]
                                restart helmd on the code on disk (now: running turns are cut
                                short). --drain: no new turns, running ones finish or pause after
                                daemon.restartGraceMinutes and resume after it. --when-idle: once
                                nothing runs. --at: later (draining unless --when-idle).
  helm cloudflare login         log the Dispatch classifier in to Cloudflare (OAuth, instead of an API key)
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
  helm doctor                   check pi, node, helmd, models, and classifier credentials
  helm app                      open the Helm app (native window; mise run app:install puts it in ~/Applications)
  helm dispatch status|stop     the Dispatch that helmd hosts for the Helm app (stop hands it to the terminal)

Read commands take --json and do not start helmd. helm send takes its options before or after
the message; put "--" before a message with words that start with "-".
Environment: HELM_HOME (default ~/.helm), HELM_PI_BIN, HELM_NODE.
`;

const RENAME_USAGE = 'helm captain rename <captain> <new name…> [--alias a | --alias ""] [--json]';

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
	model: { type: "string" },
	thinking: { type: "string" },
	coding: { type: "string" },
	simple: { type: "string" },
	trivial: { type: "string" },
	"max-crew": { type: "string" },
	allow: { type: "string" },
	disallow: { type: "string" },
	allowed: { type: "string" },
	remove: { type: "boolean" },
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
	captain: { type: "string" },
	thread: { type: "string" },
	kind: { type: "string" },
	since: { type: "string" },
	until: { type: "string" },
	limit: { type: "string" },
	before: { type: "string" },
	after: { type: "string" },
} as const;

type OptionName = keyof typeof OPTIONS;
const COMMON: OptionName[] = ["json", "help", "version"];
/** Which options each command takes; anything else is an error rather than silently ignored. */
const COMMAND_OPTIONS: Record<string, OptionName[]> = {
	status: ["all"],
	digest: [],
	costs: ["range"],
	history: ["captain", "thread", "kind", "since", "until", "limit", "before", "after"],
	needs: [],
	answer: ["option"],
	captains: ["all"],
	captain: [
		"alias",
		"model",
		"thinking",
		"coding",
		"simple",
		"trivial",
		"max-crew",
		"profile",
		"charter",
		"context",
		"update",
		"label",
		"env",
		"note",
	],
	profile: ["name", "description", "id", "default", "api-key", "clear"],
	threads: ["state", "all"],
	tasks: ["all"],
	task: [],
	open: [],
	daemon: ["timeout", "lines", "follow", "force", "when-idle", "drain", "at", "cancel"],
	doctor: [],
	network: [],
	routing: ["range"],
	cloudflare: ["account", "client-id", "no-browser", "timeout"],
	worktrees: ["remove", "all"],
	dispatch: [],
	app: [],
	browser: [],
};

/** Command names from before a rename, still accepted and not listed in the usage: old name → current. */
const COMMAND_ALIASES: Readonly<Record<string, string>> = { bridge: "dispatch", charter: "profile" };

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
			`helm send: "${word}" looks like an option. Put options before the message, and "--" before a message with words that start with "-":\n  helm send <captain> [--mode m] [--wait] -- <message…>\nor pipe it: echo "<message>" | helm send <captain> -`,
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
		"when-idle"?: boolean | undefined;
		drain?: boolean | undefined;
		at?: string | undefined;
		cancel?: boolean | undefined;
	},
	json: boolean,
): Promise<number> {
	if (action === "start") return daemonStart(io, { json });
	if (action === "restart")
		return daemonRestart(io, {
			json,
			whenIdle: values["when-idle"] === true,
			drain: values.drain === true,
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
	throw new CliError("usage: helm daemon start|stop|restart|status|logs");
}

const LINKS_USAGE =
	'usage: helm captain links <captain> [add <url> [--label l] [--env e] [--note "…"] | remove <label|url>] [--json]';

/** `helm captain links <captain> [add <url> | remove <label|url>]`. */
function captainLinks(
	io: CliIO,
	ref: string | undefined,
	args: string[],
	values: { label?: string | undefined; env?: string | undefined; note?: string | undefined },
	json: boolean,
): Promise<number> {
	const [sub, target, ...more] = args;
	if (!ref || more.length > 0) throw new CliError(LINKS_USAGE);
	if (sub === undefined) return captainLinksCommand(io, ref, { json });
	if (sub === "remove" && target) return captainLinksCommand(io, ref, { json, remove: target });
	if (sub !== "add" || !target) throw new CliError(LINKS_USAGE);
	const set: DeploymentInput = { url: target };
	if (values.label !== undefined) set.label = values.label;
	if (values.env !== undefined) set.env = values.env;
	if (values.note !== undefined) set.note = values.note;
	return captainLinksCommand(io, ref, { json, set });
}

export async function runCli(argv: string[], io: CliIO): Promise<number> {
	// `helm -- <pi args>`: everything after -- goes to pi.
	const dashDash = argv.indexOf("--");
	if (dashDash === 0) return openDispatch(io, argv.slice(1));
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
			expectArgs(rest, 1, "helm digest [captain] [--json]");
			return digestCommand(io, rest[0], { json });
		case "costs":
			expectArgs(rest, 1, "helm costs [captain] [--range today|7d|30d|all] [--json]");
			return costsCommand(io, rest[0], { json, range: values.range });
		case "history":
			return historyCommand(io, rest, {
				json,
				captain: values.captain,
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
		case "captains":
			expectArgs(rest, 0, "helm captains [--all] [--json]");
			return captainsCommand(io, { json, all });
		case "threads":
			expectArgs(rest, 1, "helm threads [captain] [--state s,…] [--all] [--json]");
			return threadsCommand(io, rest[0], { json, all, states: values.state });
		case "tasks":
			expectArgs(rest, 1, "helm tasks [captain] [--all] [--json]");
			return tasksCommand(io, rest[0], { json, all });
		case "task": {
			expectArgs(rest, 1, "helm task <id> [--json]");
			const [taskId] = rest;
			if (!taskId) throw new CliError("usage: helm task <id> [--json]");
			return taskCommand(io, taskId, { json });
		}
		case "captain": {
			const [action, ref, ...extra] = rest;
			if (action === "recent") {
				if (!ref || extra.length > 0)
					throw new CliError("usage: helm captain recent <captain> [--context] [--update] [--json]");
				return captainRecentCommand(io, ref, {
					json,
					context: values.context === true,
					update: values.update === true,
				});
			}
			if (action === "links") return captainLinks(io, ref, extra, values, json);
			if (action === "rename") {
				if (!ref || extra.length === 0) throw new CliError(`usage: ${RENAME_USAGE}`);
				return captainRenameCommand(io, ref, extra.join(" "), { json, alias: values.alias });
			}
			if (values.alias !== undefined) throw new CliError(`--alias is for helm captain rename\nusage: ${RENAME_USAGE}`);
			const usage = `helm captain set <captain> ${CAPTAIN_SETTINGS_USAGE}\n       ${RENAME_USAGE}\n       helm captain recent <captain> [--context] [--update] [--json]\n       helm captain links <captain> [add <url> | remove <label|url>]`;
			if (action !== "set" || !ref || extra.length > 0) throw new CliError(`usage: ${usage}`);
			return captainSetCommand(io, ref, {
				json,
				input: {
					model: values.model,
					thinking: values.thinking,
					coding: values.coding,
					simple: values.simple,
					trivial: values.trivial,
					maxCrew: values["max-crew"],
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
			});
		}
		case "worktrees":
			expectArgs(rest, 1, "helm worktrees [captain] [--remove] [--all] [--json]");
			return worktreesCommand(io, rest[0], { json, all, remove: values.remove === true });
		case "open": {
			const [threadId] = rest;
			if (!threadId) throw new CliError("usage: helm open <thread>");
			expectArgs(rest, 1, "helm open <thread>");
			return openCommand(io, threadId);
		}
		case "daemon":
			expectArgs(rest, 1, "helm daemon start|stop|restart|status|logs");
			return daemonCommand(io, rest[0], values, json);
		case "app":
			expectArgs(rest, 0, "helm app");
			return appCommand(io);
		case "dispatch":
			expectArgs(rest, 1, "helm dispatch status|stop");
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
		case "browser":
			expectArgs(rest, 1, BROWSER_USAGE);
			return browserCommand(io, rest[0], { json });
		case "routing":
			expectArgs(rest, 1, "helm routing report [--range today|7d|30d|all] [--json]");
			return routingCommand(io, rest[0], { json, range: values.range });
		case "network":
			expectArgs(rest, 2, "helm network retry [thread] [--json]");
			return networkCommand(io, rest[0], rest[1], { json });
		case "doctor":
			expectArgs(rest, 0, "helm doctor [--json]");
			return doctorCommand(io, { json });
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
	if (!ref || words.length === 0) throw new CliError("usage: helm send <captain> [--mode m] [--wait] <message…|->");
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
