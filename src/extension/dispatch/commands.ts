/**
 * Dispatch slash commands (`DISPATCH_COMMANDS`): /captain, /to, /reroute, /helm-doctor, /costs, /recent. Output goes
 * to `ctx.ui.notify` (shown in the chat, not persisted, not in the model's context): it answers a
 * question the user just asked. Routed messages still go into the thread as `helm-routed`.
 */

import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import type { HelmClient } from "../../client/index.ts";
import {
	CAPTAIN_SETTINGS_USAGE,
	type CaptainSettingsInput,
	captainSettingsPatch,
	describeCaptainSettings,
} from "../../protocol/captain-settings.ts";
import { findProfile } from "../../protocol/profiles.ts";
import { parseModelRef } from "../../protocol/config.ts";
import { ErrorCode, isHelmError } from "../../protocol/errors.ts";
import type { CaptainCreateParams, RoutingCorrectResult } from "../../protocol/methods.ts";
import type { DeliveryMode } from "../../protocol/model.ts";
import { formatSubscriptionLimits, formatUsageSummary, isUsageRange, USAGE_RANGES } from "../../protocol/usage.ts";
import { formatWorkSummary } from "../../protocol/work.ts";
import { DISPATCH_COMMANDS, type HelmRoutedDetails } from "../shared/messages.ts";
import { PiRegistryClassifier } from "./classifier.ts";
import type { Dispatch, SendRequest } from "./dispatch.ts";
import { extractImagePaths } from "./images.ts";
import type { UserMessagePart } from "./state.ts";

const [CAPTAIN, TO, REROUTE, DOCTOR, COSTS, RECENT] = DISPATCH_COMMANDS;
const CAPTAIN_SUBCOMMANDS = ["new", "list", "show", "set", "rename", "archive", "unarchive", "delete"] as const;

function say(ctx: ExtensionCommandContext, text: string, level: "info" | "warning" | "error" = "info"): void {
	if (ctx.hasUI) ctx.ui.notify(text, level);
	else process.stderr.write(`${text}\n`);
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Split off the first argument, which may be quoted. */
export function splitFirst(args: string): { first: string; rest: string } {
	const trimmed = args.trim();
	const quoted = /^(?:"([^"]*)"|'([^']*)')\s*/u.exec(trimmed);
	if (quoted) return { first: quoted[1] ?? quoted[2] ?? "", rest: trimmed.slice(quoted[0].length).trim() };
	const space = trimmed.search(/\s/u);
	return space < 0
		? { first: trimmed, rest: "" }
		: { first: trimmed.slice(0, space), rest: trimmed.slice(space).trim() };
}

/** `!queue` / `!steer` / `!interrupt` at the start of a /to message. */
export function takeMode(text: string): { mode: DeliveryMode; text: string } {
	const m = /^!(queue|steer|interrupt)(?=\s|$)\s*/iu.exec(text);
	if (!m) return { mode: "queue", text };
	return { mode: m[1]!.toLowerCase() as DeliveryMode, text: text.slice(m[0].length) };
}

/** `/captain new Name: purpose --alias x --dir ~/code/x`. */
export function parseCaptainNew(args: string): {
	name?: string;
	purpose?: string;
	alias?: string;
	projectDir?: string;
	profile?: string;
} {
	let rest = args;
	const out: { name?: string; purpose?: string; alias?: string; projectDir?: string; profile?: string } = {};
	// `--charter`: the deprecated spelling of --profile (profiles were called charters).
	for (const flag of ["alias", "dir", "profile", "charter"] as const) {
		const m = new RegExp(`--${flag}\\s+(?:"([^"]+)"|(\\S+))`, "u").exec(rest);
		if (!m) continue;
		const value = m[1] ?? m[2] ?? "";
		if (flag === "alias") out.alias = value.replace(/^@/u, "");
		else if (flag === "profile" || flag === "charter") out.profile ??= value;
		else out.projectDir = value;
		rest = rest.replace(m[0], " ");
	}
	rest = rest.trim();
	const colon = rest.indexOf(":");
	const name = (colon >= 0 ? rest.slice(0, colon) : rest).trim();
	const purpose = colon >= 0 ? rest.slice(colon + 1).trim() : "";
	if (name) out.name = name;
	if (purpose) out.purpose = purpose;
	return out;
}

/** `/captain rename <captain> <new name…> [--alias a]`; `--alias ""` (or `-`) removes the alias. */
export function parseCaptainRename(args: string): { ref: string; name: string; alias?: string | null } {
	const { first: ref, rest } = splitFirst(args);
	let text = rest;
	let alias: string | null | undefined;
	const m = /(?:^|\s)--alias(?:\s+|=)(?:"([^"]*)"|'([^']*)'|(\S+))/u.exec(text);
	if (m) {
		const value = (m[1] ?? m[2] ?? m[3] ?? "").replace(/^@/u, "");
		alias = value === "" || value === "-" ? null : value;
		text = text.replace(m[0], " ");
	}
	const name = text
		.trim()
		.replace(/^(?:"([^"]*)"|'([^']*)')$/u, (_, a, b) => a ?? b)
		.trim();
	return alias === undefined ? { ref, name } : { ref, name, alias };
}

const SETTING_FLAGS: Record<string, keyof CaptainSettingsInput> = {
	"--model": "model",
	"--thinking": "thinking",
	"--coding": "coding",
	"--simple": "simple",
	"--trivial": "trivial",
	"--max-crew": "maxCrew",
	"--profile": "profile",
	/** Deprecated spelling of --profile (profiles were called charters). */
	"--charter": "profile",
	"--allow": "allow",
	"--disallow": "disallow",
	"--allowed": "allowed",
};

/** `/captain set <captain> --model a/b --thinking low …`. Throws on an unknown flag or a missing value. */
export function parseCaptainSet(args: string): { ref: string; input: CaptainSettingsInput } {
	const { first: ref, rest } = splitFirst(args);
	const words = rest.split(/\s+/u).filter(Boolean);
	const input: CaptainSettingsInput = {};
	for (let i = 0; i < words.length; i++) {
		const [flag, inline] = words[i]!.split("=", 2) as [string, string | undefined];
		const key = SETTING_FLAGS[flag];
		if (!key) throw new Error(`unknown option ${flag}`);
		const value = inline ?? words[++i];
		if (value === undefined || value.startsWith("--")) throw new Error(`${flag} needs a value`);
		input[key] = value;
	}
	return { ref, input };
}

function captainCompletions(dispatch: Dispatch, prefix: string): AutocompleteItem[] | null {
	const p = prefix.toLowerCase();
	const items = [...dispatch.state.captains.values()]
		.filter((c) => !c.archived)
		.flatMap((c) => [c.id, ...(c.alias ? [c.alias] : [])].map((v) => ({ value: v, label: v, description: c.name })))
		.filter((i) => i.value.toLowerCase().startsWith(p));
	return items.length > 0 ? items : null;
}

export function registerDispatchCommands(pi: ExtensionAPI, dispatch: Dispatch): void {
	pi.registerCommand(CAPTAIN, {
		description:
			"Captains: new | list | show <captain> | set <captain> --model … | rename <captain> <new name> [--alias a] | archive | unarchive | delete <captain>",
		getArgumentCompletions(prefix) {
			const { first, rest } = splitFirst(prefix);
			if (!prefix.includes(" ")) {
				const items = CAPTAIN_SUBCOMMANDS.filter((s) => s.startsWith(first)).map((s) => ({ value: s, label: s }));
				return items.length > 0 ? items : null;
			}
			const captains = captainCompletions(dispatch, rest);
			return captains?.map((c) => ({ ...c, value: `${first} ${c.value}` })) ?? null;
		},
		async handler(args, ctx) {
			dispatch.bind(ctx);
			const { first, rest } = splitFirst(args);
			const sub = first.toLowerCase() || "list";
			try {
				if (sub === "new") return await captainNew(dispatch, ctx, rest);
				if (sub === "list") return await captainList(dispatch, ctx, rest === "--all" || rest === "all");
				if (sub === "show") return await captainShow(dispatch, ctx, rest);
				if (sub === "set") return await captainSet(dispatch, ctx, rest);
				if (sub === "rename") return await captainRename(dispatch, ctx, rest);
				if (sub === "archive" || sub === "unarchive" || sub === "delete")
					return await captainLifecycle(dispatch, ctx, sub, rest);
				say(ctx, `Unknown subcommand "${sub}". Use: /captain ${CAPTAIN_SUBCOMMANDS.join(" | ")}`, "warning");
			} catch (error) {
				say(ctx, `/captain ${sub} failed: ${errorText(error)}`, "error");
			}
		},
	});

	pi.registerCommand(TO, {
		description:
			"Send a message to a captain (created when none has that name): /to <captain> [!steer|!interrupt] <message>",
		getArgumentCompletions: (prefix) => (prefix.includes(" ") ? null : captainCompletions(dispatch, prefix)),
		async handler(args, ctx) {
			dispatch.bind(ctx);
			dispatch.clearPendingQuestion();
			const { first, rest } = splitFirst(args);
			const { mode, text: typed } = takeMode(rest);
			// Pi hands a command only its text: images come as file paths in it (pasted or dragged in
			// the terminal, or appended by helmd for the Helm app).
			const attached = extractImagePaths(typed, { cwd: ctx.cwd, limits: dispatch.helmConfig().attachments });
			const text = attached.text;
			if (!first || (!text.trim() && attached.images.length === 0))
				return say(ctx, "Usage: /to <captain> [!steer|!interrupt] <message>", "warning");
			try {
				const target = await dispatch.resolveCaptain(first);
				const message = {
					text: text.trim(),
					mode,
					messageId: `m-${randomUUID()}`,
					step: "command",
					note: "/to",
					...(attached.images.length > 0 ? { images: attached.images } : {}),
				} as const;
				if (!target.ok) {
					if (target.ambiguous) return say(ctx, target.error, "warning");
					// No captain by that name: create it, with this message as its first.
					await dispatch.createCaptainFor(first, message);
					return;
				}
				await dispatch.sendToCaptain({ ...message, captainId: target.captain.captain.id });
			} catch (error) {
				say(ctx, `Not sent: ${errorText(error)}. Your message: ${text.trim()}`, "error");
				ctx.ui.setEditorText(`/to ${args}`);
			}
		},
	});

	pi.registerCommand(REROUTE, {
		description:
			"Move your last message to another captain (created when none has that name) and record the correction: /reroute <captain>, or /reroute <part> <captain> for one part of a split message",
		getArgumentCompletions: (prefix) => captainCompletions(dispatch, prefix),
		async handler(args, ctx) {
			dispatch.bind(ctx);
			const parsed = parseRerouteArgs(args);
			if (!parsed) return say(ctx, "Usage: /reroute <captain>, or /reroute <part> <captain>", "warning");
			try {
				if (parsed.part !== undefined) await reroutePart(dispatch, ctx, parsed.part, parsed.ref);
				else await reroute(dispatch, ctx, parsed.ref);
			} catch (error) {
				say(ctx, `/reroute failed: ${errorText(error)}`, "error");
			}
		},
	});

	pi.registerCommand(DOCTOR, {
		description: "Check Helm: connection, daemon, router config, classifier in use (--live makes one classifier call)",
		async handler(args, ctx) {
			dispatch.bind(ctx);
			say(ctx, await doctorReport(dispatch, ctx, args.includes("--live")));
		},
	});

	pi.registerCommand(COSTS, {
		description: "What the spend went to: by role, model, captain and thread (today | 7d | 30d | all; default 7d)",
		getArgumentCompletions(prefix) {
			const items = USAGE_RANGES.filter((r) => r.startsWith(prefix.trim())).map((r) => ({ value: r, label: r }));
			return items.length > 0 ? items : null;
		},
		async handler(args, ctx) {
			dispatch.bind(ctx);
			const range = args.trim() || "7d";
			if (!isUsageRange(range)) return say(ctx, `Usage: /costs [${USAGE_RANGES.join(" | ")}]`, "warning");
			try {
				const client = await dispatch.client();
				const summary = await client.request("usage.summary", { range, topThreads: 5 });
				const limits = await client.request("usage.limits", {}).catch(() => undefined);
				const allowance = limits ? formatSubscriptionLimits(limits) : "";
				say(
					ctx,
					`${formatUsageSummary(summary, { captains: 3, threads: 5, trend: false })}${allowance ? `\n${allowance}` : ""}`.trimEnd(),
				);
			} catch (error) {
				say(ctx, `/costs failed: ${errorText(error)}`, "error");
			}
		},
	});

	pi.registerCommand(RECENT, {
		description:
			"A captain's rolling summary of recent work, with the request behind each piece (--update: fold in new work now)",
		getArgumentCompletions: (prefix) => (prefix.includes(" ") ? null : captainCompletions(dispatch, prefix)),
		async handler(args, ctx) {
			dispatch.bind(ctx);
			const words = args.trim().split(/\s+/u).filter(Boolean);
			const update = words.includes("--update");
			const ref = words.filter((w) => w !== "--update").join(" ");
			if (!ref) return say(ctx, "Usage: /recent <captain> [--update]", "warning");
			try {
				const target = await dispatch.resolveCaptain(ref, { includeArchived: true });
				if (!target.ok) return say(ctx, target.error, "warning");
				const captain = target.captain.captain;
				const client = await dispatch.client();
				const started = update ? await client.request("work.summarize", { captainId: captain.id }) : undefined;
				const result = await client.request("work.recent", { captainId: captain.id, context: true });
				let note: string | undefined;
				if (started?.started) note = "A new summary is being written; run /recent again in a minute.";
				else if (started?.reason) note = `No new summary: ${started.reason}.`;
				say(
					ctx,
					formatWorkSummary(result, {
						title: `Recent work: ${captain.name}`,
						context: true,
						...(note ? { note } : {}),
					}).trimEnd(),
				);
			} catch (error) {
				say(ctx, `/recent failed: ${errorText(error)}`, "error");
			}
		},
	});
}

async function captainNew(dispatch: Dispatch, ctx: ExtensionCommandContext, args: string): Promise<void> {
	const parsed = parseCaptainNew(args);
	if (ctx.hasUI) {
		parsed.name ??= (await ctx.ui.input("Captain name", "e.g. Board"))?.trim() || undefined;
		if (!parsed.name) return say(ctx, "Cancelled.");
		parsed.purpose ??=
			(await ctx.ui.input(`What does ${parsed.name} own?`, "One or two sentences"))?.trim() || undefined;
		if (!parsed.purpose) return say(ctx, "Cancelled: a captain needs a purpose.");
		if (parsed.projectDir === undefined && !args.trim()) {
			const dir = (await ctx.ui.input("Project directory (optional)", "absolute path, or leave empty"))?.trim();
			if (dir) parsed.projectDir = dir;
		}
	}
	if (!parsed.name || !parsed.purpose)
		return say(ctx, "Usage: /captain new <name>: <purpose> [--alias a] [--dir /path] [--profile id]", "warning");
	const client = await dispatch.client();
	const params: CaptainCreateParams = { name: parsed.name, purpose: parsed.purpose };
	if (parsed.alias) params.alias = parsed.alias;
	if (parsed.projectDir) params.projectDir = parsed.projectDir;
	try {
		Object.assign(params, await dispatch.chooseProfile({ name: parsed.name, purpose: parsed.purpose }, parsed.profile));
	} catch (error) {
		return say(ctx, `Not created: ${errorText(error)}`, "warning");
	}
	const { captain, projectDirCreated } = await client.request("captain.create", params);
	dispatch.state.upsertCaptain({
		id: captain.id,
		name: captain.name,
		needsYou: [],
		...(captain.alias ? { alias: captain.alias } : {}),
	});
	const profile = captain.profile
		? ` It uses the ${captain.profile} profile (${captain.profileChoice?.reason ?? "chosen"}); change it with /captain set ${captain.id} --profile <id>.`
		: "";
	say(
		ctx,
		`Created captain ${captain.name} (id ${captain.id}${captain.alias ? `, @${captain.alias}` : ""}). ${projectDirCreated ? ` Created ${captain.projectDir}.` : ""} Address it with @${captain.alias ?? captain.id}.${profile}`,
	);
}

async function captainRename(dispatch: Dispatch, ctx: ExtensionCommandContext, args: string): Promise<void> {
	const usage = 'Usage: /captain rename <captain> <new name> [--alias a] (--alias "" removes it)';
	const parsed = parseCaptainRename(args);
	if (!parsed.ref) return say(ctx, usage, "warning");
	const target = await dispatch.resolveCaptain(parsed.ref, { includeArchived: true });
	if (!target.ok) return say(ctx, target.error, "warning");
	const before = target.captain.captain;
	let name = parsed.name;
	if (!name && ctx.hasUI) name = (await ctx.ui.input(`New name for ${before.name}`, before.name))?.trim() ?? "";
	if (!name) return say(ctx, usage, "warning");
	const client = await dispatch.client();
	const { captain, changed } = await client.request("captain.rename", {
		captainId: before.id,
		name,
		...(parsed.alias !== undefined ? { alias: parsed.alias } : {}),
	});
	dispatch.state.upsertCaptain({
		id: captain.id,
		name: captain.name,
		needsYou: dispatch.state.captains.get(captain.id)?.needsYou ?? [],
		...(captain.alias ? { alias: captain.alias } : {}),
	});
	if (!changed) return say(ctx, `${captain.name} already has that name.`);
	const former = captain.formerAliases?.length
		? ` ${captain.formerAliases.map((a) => `@${a}`).join(", ")} still reach it.`
		: "";
	say(
		ctx,
		`Renamed ${before.name} to ${captain.name}${captain.alias ? ` (@${captain.alias})` : ""}. Its id (${captain.id}), Drive and threads stay.${former}`,
	);
}

async function captainList(dispatch: Dispatch, ctx: ExtensionCommandContext, all: boolean): Promise<void> {
	const infos = await dispatch.listCaptains(all);
	if (infos.length === 0) return say(ctx, "No captains yet. Create one with /captain new, or just say what you need.");
	const lines = infos.map((i) => {
		const c = i.captain;
		const alias = c.alias ? ` @${c.alias}` : "";
		const archived = c.state === "archived" ? " [archived]" : "";
		const needs = i.digest.needsYou.length ? ` · needs you: ${i.digest.needsYou.length}` : "";
		const head = i.digest.headline ? ` · ${i.digest.headline}` : "";
		return `${c.name} (${c.id}${alias})${archived} · ${i.thread.state} · crew ${i.crew.running}/${i.crew.total}${needs}${head}`;
	});
	say(ctx, lines.join("\n"));
}

async function captainShow(dispatch: Dispatch, ctx: ExtensionCommandContext, ref: string): Promise<void> {
	if (!ref) return say(ctx, "Usage: /captain show <captain>", "warning");
	const target = await dispatch.resolveCaptain(ref, { includeArchived: true });
	if (!target.ok) return say(ctx, target.error, "warning");
	const client = await dispatch.client();
	const info = await client.request("captain.get", { captainId: target.captain.captain.id });
	const c = info.captain;
	const lines = [
		`${c.name} (${c.id}${c.alias ? `, @${c.alias}` : ""}) · ${c.state}`,
		`Purpose: ${c.purpose}`,
		`Project: ${c.projectDir ?? "(none)"}`,
		...describeCaptainSettings(c, dispatch.helmConfig().limits.maxCrewPerCaptain),
		`Thread ${info.thread.id}: ${info.thread.state}`,
		`Headline: ${info.digest.headline || "(none)"}`,
		...info.digest.needsYou.map((i) => `Needs you: ${i.text}`),
		...info.digest.inProgress.map((i) => `In progress: ${i.text}`),
		...info.crewThreads.map((t) => `Crew ${t.id} (${t.name}): ${t.state}`),
		`Drive: ${info.drivePath}`,
	];
	say(ctx, lines.join("\n"));
}

/** Check models against Pi's catalog and credentials, as Dispatch sees them. */
function checkModels(ctx: ExtensionCommandContext, models: string[]): string | undefined {
	const registry = ctx.modelRegistry as Partial<ExtensionCommandContext["modelRegistry"]> | undefined;
	if (!registry?.find) return undefined;
	for (const name of models) {
		const ref = parseModelRef(name);
		const model = ref ? registry.find(ref.provider, ref.id) : undefined;
		if (!model) return `${name} is not a model Pi knows (pi --list-models lists them)`;
		if (registry.hasConfiguredAuth && !registry.hasConfiguredAuth(model))
			return `${name}: Pi has no credentials for ${ref?.provider} (pi auth login)`;
	}
	return undefined;
}

/** A profile id from an id or name (`findProfile`); throws listing the profiles when none matches. */
export async function resolveProfileId(client: Pick<HelmClient, "request">, ref: string): Promise<string> {
	const { profiles } = await client.request("profile.list", {});
	const found = findProfile(profiles, ref);
	if (!found) throw new Error(`no profile "${ref}" (profiles: ${profiles.map((c) => c.id).join(", ")})`);
	return found.id;
}

async function captainSet(dispatch: Dispatch, ctx: ExtensionCommandContext, args: string): Promise<void> {
	const usage = `Usage: /captain set <captain> ${CAPTAIN_SETTINGS_USAGE}`;
	let parsed: ReturnType<typeof parseCaptainSet>;
	let change: ReturnType<typeof captainSettingsPatch>;
	try {
		parsed = parseCaptainSet(args);
		if (!parsed.ref) return say(ctx, usage, "warning");
		if (parsed.input.profile !== undefined)
			parsed.input.profile = await resolveProfileId(await dispatch.client(), parsed.input.profile);
		change = captainSettingsPatch(parsed.input);
	} catch (error) {
		return say(ctx, `${errorText(error)}\n${usage}`, "warning");
	}
	const target = await dispatch.resolveCaptain(parsed.ref, { includeArchived: true });
	if (!target.ok) return say(ctx, target.error, "warning");
	const problem = checkModels(ctx, change.models);
	if (problem) return say(ctx, `Not changed: ${problem}.`, "warning");
	const client = await dispatch.client();
	const { captain, projectDirCreated } = await client.request("captain.update", {
		captainId: target.captain.captain.id,
		patch: change.patch,
	});
	say(
		ctx,
		[
			`Updated ${captain.name}:${projectDirCreated ? ` (created ${captain.projectDir})` : ""}`,
			...describeCaptainSettings(captain, dispatch.helmConfig().limits.maxCrewPerCaptain).map((l) => `  ${l}`),
			"Its own model and thinking apply from its next run; crew models apply to crew threads started from now on.",
		].join("\n"),
	);
}

async function captainLifecycle(
	dispatch: Dispatch,
	ctx: ExtensionCommandContext,
	sub: "archive" | "unarchive" | "delete",
	args: string,
): Promise<void> {
	const { first: ref, rest } = splitFirst(args);
	if (!ref) return say(ctx, `Usage: /captain ${sub} <captain>`, "warning");
	const target = await dispatch.resolveCaptain(ref, { includeArchived: true });
	if (!target.ok) return say(ctx, target.error, "warning");
	const id = target.captain.captain.id;
	const name = target.captain.captain.name;
	const client = await dispatch.client();
	if (sub === "archive") {
		await client.request("captain.archive", { captainId: id });
		return say(ctx, `Archived ${name}.`);
	}
	if (sub === "unarchive") {
		await client.request("captain.unarchive", { captainId: id });
		return say(ctx, `Unarchived ${name}.`);
	}
	const confirmed = rest.includes("--yes")
		? true
		: ctx.hasUI
			? await ctx.ui.confirm(
					`Delete ${name}?`,
					`Its threads stop, and its Drive, thread records and sessions move to ~/.helm/deleted/ (restore by hand only). ${rest.includes("--worktrees") ? "Crew worktrees without uncommitted work are removed; " : "Crew worktrees stay; "}branches are never deleted.`,
				)
			: false;
	if (!confirmed) return say(ctx, ctx.hasUI ? "Not deleted." : `Add --yes to delete ${name}.`);
	const deleted = await client.request("captain.delete", {
		captainId: id,
		removeWorktrees: rest.includes("--worktrees"),
	});
	dispatch.state.captains.delete(id);
	const kept = deleted.keptWorktrees ?? [];
	if (kept.length === 0) return say(ctx, `Deleted ${name}.`);
	say(
		ctx,
		`Deleted ${name}. Kept ${kept.length === 1 ? "a worktree" : `${kept.length} worktrees`} with uncommitted or untracked work: ${kept.join(", ")}`,
		"warning",
	);
}

/** The delivery mode helmd used for a resend, if its `routing.correct` result says (WP7 protocol additions). */
export function correctedMode(result: RoutingCorrectResult): DeliveryMode | undefined {
	const r: RoutingCorrectResult & { mode?: unknown; send?: { mode?: unknown } } = result;
	for (const value of [r.mode, r.send?.mode]) {
		if (value === "queue" || value === "steer" || value === "interrupt") return value;
	}
	return undefined;
}

/** `/reroute <captain>` or `/reroute <part> <captain>` (part: 1-based, of a split message). */
export function parseRerouteArgs(args: string): { ref: string; part?: number } | undefined {
	const trimmed = args.trim();
	const m = /^#?(\d+)\s+(\S.*)$/u.exec(trimmed);
	if (m) return { part: Number(m[1]), ref: m[2]!.trim() };
	return trimmed ? { ref: trimmed } : undefined;
}

function partList(parts: readonly UserMessagePart[], dispatch: Dispatch): string {
	return parts.map((p) => `${p.index} → ${dispatch.state.captainName(p.captainId)}`).join(", ");
}

/** Move one part of the last (split) message to another captain: helmd frames it again for it. */
async function reroutePart(
	dispatch: Dispatch,
	ctx: ExtensionCommandContext,
	index: number,
	ref: string,
): Promise<void> {
	const last = dispatch.state.lastUserMessage;
	if (!last) return say(ctx, "There is no message of yours to move.", "warning");
	const parts = last.parts ?? [];
	if (parts.length === 0) return say(ctx, "Your last message was not split; use /reroute <captain>.", "warning");
	const part = parts.find((p) => p.index === index);
	if (!part)
		return say(ctx, `Your last message has parts ${partList(parts, dispatch)}; there is no part ${index}.`, "warning");
	const target = await dispatch.resolveCaptain(ref);
	if (!target.ok && target.ambiguous) return say(ctx, target.error, "warning");
	const to = target.ok ? target.captain.captain : await dispatch.createCaptainFor(ref);
	if (part.captainId === to.id) return say(ctx, `Part ${index} already went to ${to.name}.`);
	const fromName = dispatch.state.captainName(part.captainId);
	const client = await dispatch.client();
	const result = await client.request("routing.correct", {
		messageId: last.messageId,
		toCaptainId: to.id,
		resend: true,
		part: index,
	});
	const mode = correctedMode(result) ?? last.mode ?? "queue";
	dispatch.state.setPart(last.messageId, { ...part, captainId: to.id });
	const details: HelmRoutedDetails = {
		messageId: last.messageId,
		text: part.segment,
		captainId: to.id,
		captainName: to.name,
		step: "command",
		delivery: mode,
		rerouted: true,
		reroutedFrom: fromName,
		split: { index, count: part.count },
	};
	if (dispatch.state.noteRoutedShown(last.messageId, `${to.id}#${index}`)) dispatch.emitter.routed(details);
	const outcome = result.send?.delivery ? ` (${result.send.delivery})` : "";
	const told = result.fromNotified ? `; ${fromName} was told to drop that part.` : ".";
	say(ctx, `Moved part ${index} to ${to.name}${outcome}${told} The correction is recorded for the router.`);
}

async function reroute(dispatch: Dispatch, ctx: ExtensionCommandContext, ref: string): Promise<void> {
	const last = dispatch.state.lastUserMessage;
	if (!last) return say(ctx, "There is no message of yours to move.", "warning");
	if (last.parts?.length) {
		return say(
			ctx,
			`Your last message was split (${partList(last.parts, dispatch)}): say which part to move, e.g. /reroute ${last.parts.at(-1)!.index} ${ref}.`,
			"warning",
		);
	}
	const target = await dispatch.resolveCaptain(ref);
	if (!target.ok && target.ambiguous) return say(ctx, target.error, "warning");
	// No captain by that name: create it (setup note only); the message moves to it below.
	const to = target.ok ? target.captain.captain : await dispatch.createCaptainFor(ref);
	const toId = to.id;
	const toName = to.name;
	if (last.routedTo === toId) return say(ctx, `Your last message already went to ${toName}.`);
	const client = await dispatch.client();
	const from = last.routedTo;
	const fromName = from ? dispatch.state.captainName(from) : undefined;
	try {
		const result = await client.request("routing.correct", {
			messageId: last.messageId,
			toCaptainId: toId,
			resend: true,
		});
		// helmd resends with the mode the message was first sent with; show the one it used.
		const mode = correctedMode(result) ?? last.mode ?? "queue";
		const messageId = result.send?.messageId ?? last.messageId;
		dispatch.state.markRouted(last.messageId, toId, mode);
		// The message is already in the thread: the item is a routing line with a short quote.
		const details: HelmRoutedDetails = {
			messageId,
			text: last.text,
			captainId: toId,
			captainName: toName,
			step: "command",
			delivery: mode,
			rerouted: true,
		};
		if (fromName) details.reroutedFrom = fromName;
		const images = result.send?.images ?? last.images?.map((i) => i.ref);
		if (images?.length) details.images = images;
		if (dispatch.state.noteRoutedShown(messageId, toId)) dispatch.emitter.routed(details);
		const outcome = result.send?.delivery ? ` (${result.send.delivery})` : "";
		// helmd tells the original captain that the message moved (WP7 protocol additions).
		const told = fromName && result.fromNotified ? `; ${fromName} was told to drop it.` : ".";
		say(ctx, `Moved to ${toName}${outcome}${told} The correction is recorded for the router.`);
	} catch (error) {
		if (!isHelmError(error, ErrorCode.NotImplemented) && !isHelmError(error, ErrorCode.MethodNotFound)) throw error;
		// helmd without routing.correct: resend ourselves; the correction cannot be recorded.
		const req: SendRequest = {
			captainId: toId,
			text: last.text,
			mode: last.mode ?? "queue",
			messageId: last.messageId,
			step: "command",
			note: `reroute${from ? ` from ${from}` : ""} (routing.correct unavailable)`,
			rerouted: true,
		};
		if (last.images?.length) req.images = last.images;
		if (from) req.reroutedFrom = from;
		await dispatch.sendToCaptain(req);
		say(
			ctx,
			`Moved to ${toName} (helmd could not record the correction${fromName ? `, and ${fromName} was not told` : ""}).`,
			"warning",
		);
	}
}

export async function doctorReport(dispatch: Dispatch, ctx: ExtensionCommandContext, live: boolean): Promise<string> {
	const lines: string[] = ["Helm doctor"];
	lines.push(`mode: ${ctx.mode} · HELM_HOME ${dispatch.helm.paths.home}`);
	try {
		const client = await dispatch.client();
		const hello = client.hello;
		lines.push(`connection: ${client.status} · socket ${hello.daemon.socket}`);
		const status = await client.request("status", {});
		lines.push(
			`helmd ${status.daemon.version} pid ${status.daemon.pid} · up ${status.daemon.uptimeSeconds}s · events head ${status.headSeq}`,
			`captains ${status.counts.captains} · threads ${status.counts.threads} · running ${status.counts.running} · processes ${status.counts.processes}`,
		);
		const { config, warnings } = await client.request("config.get", {});
		lines.push(
			`router: minConfidence ${config.router.minConfidence} · minMargin ${config.router.minMargin} · splitMinScore ${config.router.splitMinScore} · timeout ${config.router.timeoutMs} ms`,
		);
		for (const w of warnings) lines.push(`config warning: ${w}`);
		await dispatch.refreshConfig();
	} catch (error) {
		lines.push(`helmd: NOT CONNECTED (${errorText(error)})`);
	}
	lines.push(`dispatch: events cursor ${dispatch.state.cursor}`);

	dispatch.resetClassifier();
	const classifier = dispatch.classifier(ctx);
	const description = await classifier.describe?.();
	if (description?.model) {
		lines.push(`classifier: ${description.model} via ${description.endpoint ?? "?"}`);
		if (description.auth) lines.push(`classifier auth: ${description.auth}`);
	} else {
		lines.push("classifier: none available; messages without an @address go to the Dispatch model");
	}
	for (const t of description?.tried ?? []) lines.push(`  ${t.model}: ${t.status}`);
	if (live && description?.model) {
		const started = Date.now();
		const scores = await classifier.classify(
			{
				message: "yes, merge it",
				now: Date.now(),
				captains: [
					{ id: "board", name: "Board", purpose: "The board web app", needsYou: ["Merge PR #41?"] },
					{ id: "docs", name: "Docs", purpose: "User documentation", needsYou: [] },
				],
				lastSpeaker: { captainId: "board", at: Date.now() - 60_000, text: "Tests pass. Merge PR #41?", asked: true },
				recent: [],
				corrections: [],
			},
			AbortSignal.timeout(15_000),
		);
		lines.push(
			scores
				? `live call: ${scores.model} answered in ${Date.now() - started} ms: ${Object.entries(scores.probabilities)
						.map(([k, v]) => `${k} ${v.toFixed(2)}`)
						.join(", ")}`
				: `live call failed: ${classifier.lastError ?? "unknown error"}`,
		);
	} else if (!live && description?.model) {
		lines.push("(/helm-doctor --live makes one classifier call)");
	}
	if (classifier instanceof PiRegistryClassifier && classifier.lastError)
		lines.push(`last classifier error: ${classifier.lastError}`);
	return lines.join("\n");
}
