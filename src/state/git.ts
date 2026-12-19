/**
 * The state repo over plain `git` (portable agents design §6): `~/.helm` is the working checkout of
 * one private repo, `main` is the one branch, `origin` the shared remote (a bare repo over SSH, or
 * GitHub). `helm state init/clone/status/sync` (src/cli/state.ts) call the functions here.
 *
 * Rules that hold for every commit made here: `.gitignore`/`.gitattributes` are rewritten first
 * (src/state/ignore.ts), every staged path is checked with `isNeverTracked` (a login or machine-local
 * file is taken out of the index, never committed), commits are never signed (no prompt from a
 * daemon), the sparse set follows profile policy (src/state/sparse.ts) after every merge, and the
 * merge drivers `.gitattributes` names (src/state/merge-drivers.ts) are registered before any merge.
 *
 * Runtime: Node built-ins only. Git runs without a shell, with prompts off and a timeout.
 */

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { Machine } from "../protocol/machine.ts";
import { withoutGitRepoEnv } from "../protocol/env.ts";
import { readMachine } from "../store/machine.ts";
import { isNeverTracked, writeIgnoreFiles } from "./ignore.ts";
import { STATE_BRANCH, STATE_REMOTE, writeMachineRecord } from "./layout.ts";
import { mergeDriverConfig } from "./merge-drivers.ts";
import { type Exclusions, type PolicyFiles, policyExclusions, policyFilesOnDisk, sparsePatterns } from "./sparse.ts";

const LOCAL_TIMEOUT_MS = 60_000;
export const NETWORK_TIMEOUT_MS = 180_000;
/** Push attempts when another machine pushed between our fetch and push. */
const PUSH_ATTEMPTS = 3;
const REMOTE_MAIN = `${STATE_REMOTE}/${STATE_BRANCH}`;

/** A state operation that cannot go on; the message says what to do. */
export class StateError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "StateError";
	}
}

export interface StateContext {
	/** The checkout: Helm's home (`~/.helm`). */
	home: string;
	env: NodeJS.ProcessEnv;
	/** This machine (`machine.json`). */
	machine: Machine;
}

export interface GitResult {
	code: number;
	stdout: Buffer;
	stderr: string;
}

export interface RunOptions {
	stdin?: string;
	timeoutMs?: number;
	/** Return a failed result instead of throwing. */
	allowFail?: boolean;
}

/** Run git in the state repo (no shell, prompts off, a timeout). Throws a `StateError` on failure unless `allowFail`. */
export function runGit(ctx: StateContext, args: string[], options: RunOptions = {}): Promise<GitResult> {
	return new Promise((resolve, reject) => {
		const child = spawn("git", args, {
			cwd: ctx.home,
			env: {
				...withoutGitRepoEnv(ctx.env),
				GIT_TERMINAL_PROMPT: "0",
				// Merge commits use the default message instead of opening an editor.
				GIT_MERGE_AUTOEDIT: "no",
				LC_ALL: "C",
			},
			stdio: ["pipe", "pipe", "pipe"],
		});
		const out: Buffer[] = [];
		const err: Buffer[] = [];
		child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
		child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
		const timer = setTimeout(() => child.kill("SIGTERM"), options.timeoutMs ?? LOCAL_TIMEOUT_MS);
		child.on("error", (error) => {
			clearTimeout(timer);
			reject(
				new StateError(
					(error as NodeJS.ErrnoException).code === "ENOENT" ? "git is not installed (or not on PATH)" : error.message,
				),
			);
		});
		child.on("close", (code, signal) => {
			clearTimeout(timer);
			const result = { code: code ?? 1, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString("utf8") };
			if (result.code === 0 || options.allowFail) return resolve(result);
			const why = signal ? `killed (${signal}) after the timeout` : result.stderr.trim() || `exit ${result.code}`;
			reject(new StateError(`git ${args.join(" ")}: ${why}`));
		});
		child.stdin.on("error", () => {});
		child.stdin.end(options.stdin ?? "");
	});
}

const run = runGit;

async function text(ctx: StateContext, args: string[], options: RunOptions = {}): Promise<string> {
	return (await run(ctx, args, options)).stdout.toString("utf8").trim();
}

/** `-z` output split into its entries. */
function nulList(buf: Buffer): string[] {
	return buf
		.toString("utf8")
		.split("\0")
		.filter((s) => s.length > 0);
}

export function isStateRepo(home: string): boolean {
	return existsSync(join(home, ".git"));
}

function requireRepo(ctx: StateContext): void {
	if (!isStateRepo(ctx.home)) {
		throw new StateError(
			`${ctx.home} is not a state repo yet: run \`helm state init\` (first machine) or \`helm state clone <remote>\`.`,
		);
	}
}

async function revExists(ctx: StateContext, rev: string): Promise<boolean> {
	return (await run(ctx, ["rev-parse", "--verify", "--quiet", `${rev}^{commit}`], { allowFail: true })).code === 0;
}

export async function remoteUrl(ctx: StateContext): Promise<string | undefined> {
	const result = await run(ctx, ["remote", "get-url", STATE_REMOTE], { allowFail: true });
	return result.code === 0 ? result.stdout.toString("utf8").trim() : undefined;
}

/** `-c` flags for commits and merges: never signed; an identity when git has none configured. */
export async function commitConfig(ctx: StateContext): Promise<string[]> {
	const flags = ["-c", "commit.gpgsign=false"];
	const email = await run(ctx, ["config", "user.email"], { allowFail: true });
	if (email.code !== 0 || email.stdout.toString("utf8").trim() === "") {
		flags.push("-c", "user.name=Helm", "-c", `user.email=helm@${ctx.machine.id}`);
	}
	return flags;
}

/**
 * Register the merge drivers `.gitattributes` names (per-id JSON, JSONL by entry) in the repo's
 * config. Rewritten on init, clone and every sync, so the command follows Helm when it moves.
 * Without it git falls back to its line merge, which conflicts instead of losing anything.
 */
async function configureMergeDrivers(ctx: StateContext): Promise<void> {
	for (const [key, value] of mergeDriverConfig(ctx.env)) {
		const current = await run(ctx, ["config", "--local", "--get", key], { allowFail: true });
		if (current.code === 0 && current.stdout.toString("utf8").trim() === value) continue;
		await run(ctx, ["config", "--local", key, value]);
	}
}

// ---- policy and the sparse set -------------------------------------------------------------

/** The policy files of commit `rev` (agent.json of each agent, the profile definitions). */
async function policyFilesAt(ctx: StateContext, rev: string): Promise<PolicyFiles> {
	const agentDirs = nulList((await run(ctx, ["ls-tree", "-z", "--name-only", rev, "agents/"])).stdout);
	const profileFiles = nulList((await run(ctx, ["ls-tree", "-z", "--name-only", rev, "profiles/"])).stdout).filter(
		(p) => p.endsWith(".json") && !p.endsWith(".private.json"),
	);
	const paths = [...agentDirs.map((d) => `${d}/agent.json`), ...profileFiles];
	const contents = await catFiles(ctx, rev, paths);
	const agents = new Map<string, string | undefined>();
	for (const dir of agentDirs) agents.set(dir.slice("agents/".length), contents.get(`${dir}/agent.json`));
	const profiles = new Map<string, string>();
	for (const path of profileFiles) {
		const body = contents.get(path);
		if (body !== undefined) profiles.set(path.slice("profiles/".length), body);
	}
	return { agents, profiles };
}

/** Blob contents of `rev:path` for each path (missing ones left out), in one `git cat-file --batch`. */
async function catFiles(ctx: StateContext, rev: string, paths: string[]): Promise<Map<string, string>> {
	const out = new Map<string, string>();
	if (paths.length === 0) return out;
	const { stdout } = await run(ctx, ["cat-file", "--batch"], { stdin: paths.map((p) => `${rev}:${p}\n`).join("") });
	let at = 0;
	for (const path of paths) {
		const eol = stdout.indexOf(0x0a, at);
		if (eol < 0) break;
		const header = stdout.subarray(at, eol).toString("utf8");
		at = eol + 1;
		const parts = header.split(" ");
		if (parts.length !== 3 || parts[2] === "missing") continue;
		const size = Number(parts[2]);
		if (parts[1] === "blob") out.set(path, stdout.subarray(at, at + size).toString("utf8"));
		at += size + 1;
	}
	return out;
}

/** What this machine may not hold, from commit `rev` (or the files on disk when there is no commit). */
export async function exclusionsAt(ctx: StateContext, rev = "HEAD"): Promise<Exclusions> {
	const files = (await revExists(ctx, rev)) ? await policyFilesAt(ctx, rev) : policyFilesOnDisk(ctx.home);
	return policyExclusions(files, ctx.machine.id);
}

/**
 * Write the sparse set for `exclusions` and, when there is a commit to apply it to, update the
 * working tree (excluded paths that are tracked and clean leave this machine's disk).
 */
async function applySparse(ctx: StateContext, exclusions: Exclusions, update: boolean): Promise<void> {
	await run(ctx, ["config", "core.sparseCheckout", "true"]);
	await run(ctx, ["config", "core.sparseCheckoutCone", "false"]);
	const rel = await text(ctx, ["rev-parse", "--git-path", "info/sparse-checkout"]);
	const file = isAbsolute(rel) ? rel : join(ctx.home, rel);
	mkdirSync(join(file, ".."), { recursive: true });
	writeFileSync(file, `${sparsePatterns(exclusions).join("\n")}\n`);
	if (update && (await revExists(ctx, "HEAD"))) await run(ctx, ["sparse-checkout", "reapply"], { allowFail: true });
}

// ---- commits ------------------------------------------------------------------------------

export interface CommitResult {
	/** Files in the commit (0: nothing to commit). */
	files: number;
	/** Paths taken out of the index because they must never be tracked. */
	untracked: string[];
}

/**
 * This machine as `machine.json` has it now: helmd adds fields after start (the transfer sidecar's
 * node id), and a context made earlier must not write the record back without them.
 */
function currentMachine(ctx: StateContext): Machine {
	try {
		const now = readMachine(join(ctx.home, "machine.json"));
		if (now?.id === ctx.machine.id) return now;
	} catch {
		// An unreadable machine.json: the context's copy.
	}
	return ctx.machine;
}

/** Stage everything `.gitignore` and the sparse set allow, drop never-tracked paths, commit. */
async function commitAll(ctx: StateContext, message: string): Promise<CommitResult> {
	writeIgnoreFiles(ctx.home);
	writeMachineRecord(ctx.home, currentMachine(ctx));
	// Not --sparse: files under paths this machine may not hold (outside the sparse set) stay out.
	// git still adds the rest but exits 1 with an advice about them; that is the expected case.
	const add = await run(ctx, ["-c", "advice.updateSparsePath=false", "add", "--all", "--", "."], {
		allowFail: true,
		timeoutMs: NETWORK_TIMEOUT_MS,
	});
	if (add.code !== 0 && !/outside of your sparse-checkout definition/.test(add.stderr)) {
		throw new StateError(`git add: ${add.stderr.trim() || `exit ${add.code}`}`);
	}
	const tracked = nulList((await run(ctx, ["ls-files", "-z", "--cached"])).stdout);
	const untracked = tracked.filter(isNeverTracked);
	if (untracked.length > 0) {
		await run(ctx, ["rm", "--cached", "--quiet", "--ignore-unmatch", "--pathspec-from-file=-", "--pathspec-file-nul"], {
			stdin: `${untracked.join("\0")}\0`,
		});
	}
	const staged = nulList((await run(ctx, ["diff", "--cached", "--name-only", "-z"])).stdout);
	if (staged.length === 0 && (await revExists(ctx, "HEAD"))) return { files: 0, untracked };
	const config = await commitConfig(ctx);
	await run(ctx, [...config, "commit", "--quiet", "--no-verify", "--allow-empty", "-m", message]);
	return { files: staged.length, untracked };
}

// ---- init / clone / status / sync ----------------------------------------------------------

export interface InitResult {
	/** False when `home` was already a state repo (init then refreshes the layout files and remote). */
	created: boolean;
	commit: CommitResult;
	remote?: string;
	exclusions: Exclusions;
}

/** Make `home` a state repo in place (no data moves): `git init`, layout files, first commit. */
export async function stateInit(ctx: StateContext, options: { remote?: string } = {}): Promise<InitResult> {
	mkdirSync(ctx.home, { recursive: true });
	const created = !isStateRepo(ctx.home);
	if (created) await run(ctx, ["init", "--quiet", `--initial-branch=${STATE_BRANCH}`]);
	writeIgnoreFiles(ctx.home);
	await configureMergeDrivers(ctx);
	const exclusions = await exclusionsAt(ctx);
	await applySparse(ctx, exclusions, false);
	const commit = await commitAll(ctx, `helm state init on ${ctx.machine.id}`);
	if (options.remote !== undefined) await setRemote(ctx, options.remote);
	const remote = await remoteUrl(ctx);
	return { created, commit, ...(remote !== undefined ? { remote } : {}), exclusions };
}

async function setRemote(ctx: StateContext, url: string): Promise<void> {
	const current = await remoteUrl(ctx);
	if (current === url) return;
	await run(
		ctx,
		current === undefined ? ["remote", "add", STATE_REMOTE, url] : ["remote", "set-url", STATE_REMOTE, url],
	);
}

export interface CloneResult {
	remote: string;
	/** True when the remote had no commits yet (the first `helm state sync` pushes this machine's state). */
	empty: boolean;
	exclusions: Exclusions;
}

/**
 * Join an existing state repo: `home` becomes a checkout of `remote` with this machine's sparse
 * set. Files already in `home` stay; git refuses (and nothing changes) when one would be overwritten.
 */
export async function stateClone(ctx: StateContext, remote: string): Promise<CloneResult> {
	if (isStateRepo(ctx.home)) throw new StateError(`${ctx.home} is already a state repo (see \`helm state status\`).`);
	mkdirSync(ctx.home, { recursive: true });
	await run(ctx, ["init", "--quiet", `--initial-branch=${STATE_BRANCH}`]);
	try {
		await configureMergeDrivers(ctx);
		await run(ctx, ["remote", "add", STATE_REMOTE, remote]);
		await run(ctx, ["fetch", "--quiet", STATE_REMOTE], { timeoutMs: NETWORK_TIMEOUT_MS });
		const empty = !(await revExists(ctx, REMOTE_MAIN));
		const exclusions = await exclusionsAt(ctx, empty ? "HEAD" : REMOTE_MAIN);
		await applySparse(ctx, exclusions, false);
		if (empty) writeIgnoreFiles(ctx.home);
		else {
			const checkout = await run(ctx, ["checkout", "--quiet", "-B", STATE_BRANCH, "--track", REMOTE_MAIN], {
				allowFail: true,
				timeoutMs: NETWORK_TIMEOUT_MS,
			});
			if (checkout.code !== 0) {
				throw new StateError(
					`cannot check out ${remote} over ${ctx.home}: ${checkout.stderr.trim()}\nMove those files away and run \`helm state clone\` again.`,
				);
			}
		}
		return { remote, empty, exclusions };
	} catch (error) {
		// Leave home as it was: no half-made repo that blocks the next attempt.
		rmSync(join(ctx.home, ".git"), { recursive: true, force: true });
		throw error;
	}
}

export interface StateStatus {
	initialized: boolean;
	home: string;
	machine: string;
	branch?: string;
	remote?: string;
	/** Commits here not on the remote, and there not here, as of the last fetch. */
	ahead?: number;
	behind?: number;
	/** Paths with changes not yet committed (what the next sync commits). */
	changes: string[];
	exclusions?: Exclusions;
}

/** Where the state repo stands, without touching the network. */
export async function stateStatus(ctx: StateContext): Promise<StateStatus> {
	const base: StateStatus = { initialized: false, home: ctx.home, machine: ctx.machine.id, changes: [] };
	if (!isStateRepo(ctx.home)) return base;
	const branch = await text(ctx, ["symbolic-ref", "--short", "-q", "HEAD"], { allowFail: true });
	const remote = await remoteUrl(ctx);
	const status: StateStatus = {
		...base,
		initialized: true,
		...(branch ? { branch } : {}),
		...(remote !== undefined ? { remote } : {}),
	};
	if (remote !== undefined && (await revExists(ctx, "HEAD"))) {
		if (await revExists(ctx, REMOTE_MAIN)) {
			const counts = await text(ctx, ["rev-list", "--left-right", "--count", `HEAD...${REMOTE_MAIN}`]);
			const [ahead, behind] = counts.split(/\s+/).map(Number);
			status.ahead = ahead ?? 0;
			status.behind = behind ?? 0;
		} else {
			status.ahead = Number(await text(ctx, ["rev-list", "--count", "HEAD"]));
			status.behind = 0;
		}
	}
	const porcelain = nulList((await run(ctx, ["status", "--porcelain", "-z", "--untracked-files=all"])).stdout);
	status.changes = porcelain.filter((e) => e.length > 3 && e[2] === " ").map((e) => e.slice(3));
	status.exclusions = await exclusionsAt(ctx);
	return status;
}

export interface SyncResult {
	commit: CommitResult;
	/** Commits merged from the remote. */
	pulled: number;
	/** Commits pushed to the remote. */
	pushed: number;
	/** False when there is no remote (`helm state init --remote <url>` adds one). */
	remote: boolean;
	exclusions: Exclusions;
}

/**
 * Commit local changes, merge the remote's (JSON per id, JSONL by entry), push. Retries when another machine
 * pushed in between. A conflict aborts the merge and fails, naming the files; nothing is lost.
 */
export async function stateSync(ctx: StateContext, options: { message?: string } = {}): Promise<SyncResult> {
	requireRepo(ctx);
	await configureMergeDrivers(ctx);
	const commit = await commitAll(ctx, options.message ?? `helm state sync from ${ctx.machine.id}`);
	const hasRemote = (await remoteUrl(ctx)) !== undefined;
	let pulled = 0;
	let pushed = 0;
	if (hasRemote) {
		for (let attempt = 1; ; attempt++) {
			await run(ctx, ["fetch", "--quiet", STATE_REMOTE], { timeoutMs: NETWORK_TIMEOUT_MS });
			const remoteHas = await revExists(ctx, REMOTE_MAIN);
			if (remoteHas) pulled += await mergeRemote(ctx);
			await applySparse(ctx, await exclusionsAt(ctx), true);
			const ahead = Number(await text(ctx, ["rev-list", "--count", remoteHas ? `${REMOTE_MAIN}..HEAD` : "HEAD"]));
			if (ahead === 0) break;
			const push = await run(ctx, ["push", "--quiet", STATE_REMOTE, `HEAD:refs/heads/${STATE_BRANCH}`], {
				allowFail: true,
				timeoutMs: NETWORK_TIMEOUT_MS,
			});
			if (push.code === 0) {
				pushed = ahead;
				if (!remoteHas) await run(ctx, ["branch", "--quiet", `--set-upstream-to=${REMOTE_MAIN}`], { allowFail: true });
				break;
			}
			const rejected = /rejected|fetch first|non-fast-forward/i.test(push.stderr);
			if (!rejected || attempt >= PUSH_ATTEMPTS) {
				throw new StateError(`push to ${STATE_REMOTE} failed: ${push.stderr.trim()}`);
			}
		}
	} else {
		await applySparse(ctx, await exclusionsAt(ctx), true);
	}
	return { commit, pulled, pushed, remote: hasRemote, exclusions: await exclusionsAt(ctx) };
}

/** Merge `origin/main` into HEAD. Returns the number of commits it brought in. */
async function mergeRemote(ctx: StateContext): Promise<number> {
	const behind = Number(await text(ctx, ["rev-list", "--count", `HEAD..${REMOTE_MAIN}`]));
	if (behind === 0) return 0;
	const config = await commitConfig(ctx);
	const merge = await run(ctx, [...config, "merge", "--quiet", "--no-edit", "--no-verify", REMOTE_MAIN], {
		allowFail: true,
		timeoutMs: NETWORK_TIMEOUT_MS,
	});
	if (merge.code === 0) return behind;
	const conflicted = nulList(
		(await run(ctx, ["diff", "--name-only", "--diff-filter=U", "-z"], { allowFail: true })).stdout,
	);
	await run(ctx, ["merge", "--abort"], { allowFail: true });
	if (conflicted.length > 0) {
		throw new StateError(
			`the remote changed the same files as this machine; merge stopped, nothing lost:\n  ${conflicted.join("\n  ")}`,
		);
	}
	throw new StateError(`merging ${REMOTE_MAIN} failed: ${merge.stderr.trim()}`);
}
