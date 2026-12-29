/**
 * UI questions from the Helm app (Ask mode, `blood/markup.blood` `message`, `ask.blood` follow-ups) are
 * answered in a short, separate, read-only Pi session on `models.question` instead of the agent's
 * own conversation (DESIGN.md "UI questions"). The answer is published as the agent's
 * `agent.reply` with `inReplyTo` = the message id, so Orchestrator's feed, the answer card at the
 * pin and Follow up work as for any reply. A follow-up runs in a new session: its text already
 * carries the earlier question and answer (the reply marker's context), which is cheaper than
 * keeping a session alive.
 */

import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ImageRef } from "../../protocol/attachments.ts";
import { formatModelRef, parseModelRef } from "../../protocol/config.ts";
import { ENV } from "../../protocol/env.ts";
import type { Agent } from "../../protocol/model.ts";
import { loadImages } from "../../store/attachments.ts";
import { profileChildEnv } from "../../store/profiles.ts";
import type { DaemonContext } from "../context.ts";
import { profileHasLogin, SideModelFallback } from "../side-models.ts";
import { errorMessage, settleWithin, withTimeout } from "./util.ts";

/** Pure questions only: a message that also asks for changes goes to the agent. */
const QUESTION = /(^|\n)UI question (from|follow-up from) the Helm app\b/;

export function isUiQuestion(text: string): boolean {
	return QUESTION.test(text);
}

/** The only tools a question session has. Never bash: a UI question must not run commands. */
export const QUESTION_TOOLS: readonly string[] = ["read", "grep", "find", "ls"];

/**
 * Read-only tools, nothing else from the user's Pi setup. Passed after `pi.extraArgs`, so they win.
 *
 * Extensions stay on (like the Recent-work one-shot call): a provider can come from an extension
 * (`pi-sub-anthropic`), and with `--no-extensions` Pi does not know its models. `--tools` is an
 * allowlist over every tool, extension tools included, and `HELM_ROLE` is cleared so Helm's own
 * extension registers nothing.
 */
export const QUESTION_PI_ARGS: readonly string[] = [
	"--tools",
	QUESTION_TOOLS.join(","),
	"--exclude-tools",
	"bash,edit,write",
	"--no-skills",
	"--no-context-files",
	"--no-prompt-templates",
	"--no-themes",
	"--no-mcp",
];

/** Hard limit per question, Pi's start included; the child is stopped when it is reached. */
export const QUESTION_TIMEOUT_MS = 5 * 60_000;

export function questionSystemPrompt(agent: Agent, cwd: string): string {
	return [
		`You answer a user's question about Helm's own UI on behalf of the agent "${agent.name}" (${agent.id}), whose purpose is: ${agent.purpose}`,
		`The project checkout is ${cwd}, your working directory. You can read it (read, grep, find, ls) but not change it; never suggest you changed anything.`,
		"Answer briefly and concretely (a few sentences or a short list): what the element is, what it does, and where in the code it lives when that helps. Read the code when you are not sure.",
		"Your reply is shown at the pin the user placed in the Helm app.",
	].join("\n");
}

export interface QuestionRun {
	agent: Agent;
	/** The agent's main thread (the reply is published as it). */
	threadId: string;
	cwd: string;
	text: string;
	messageId: string;
	images?: ImageRef[];
}

const fallbacks = new WeakMap<DaemonContext, SideModelFallback>();

/** One per daemon, so "no credentials" is remembered and warned about once, not per question. */
function fallbackFor(ctx: DaemonContext): SideModelFallback {
	let f = fallbacks.get(ctx);
	if (!f) {
		f = new SideModelFallback({ warn: (m) => ctx.log.warn(m) });
		fallbacks.set(ctx, f);
	}
	return f;
}

/** Answer in the background; always ends with an `agent.reply` (the answer or the error). */
export function answerUiQuestion(ctx: DaemonContext, q: QuestionRun, timeoutMs = QUESTION_TIMEOUT_MS): Promise<void> {
	return runQuestion(ctx, q, timeoutMs).then(
		(r) => publish(ctx, q, r.text, undefined, r.costUsd),
		(error) => publish(ctx, q, "", errorMessage(error), 0),
	);
}

function publish(ctx: DaemonContext, q: QuestionRun, text: string, error: string | undefined, cost: number): void {
	const config = ctx.config();
	ctx.log.info(
		`ui question ${q.messageId} for ${q.agent.id} on ${config.models.question}: ${error ? `failed (${error})` : `answered ($${cost.toFixed(4)})`}`,
	);
	const event: Parameters<DaemonContext["publish"]>[0] = {
		type: "agent.reply",
		agentId: q.agent.id,
		threadId: q.threadId,
		text: error ? `Could not answer the UI question: ${error}` : text,
		inReplyToUser: true,
		inReplyTo: q.messageId,
		needsYouChanged: false,
	};
	if (error) event.error = error;
	ctx.publish(event);
}

async function runQuestion(
	ctx: DaemonContext,
	q: QuestionRun,
	timeoutMs: number,
): Promise<{ text: string; costUsd: number }> {
	const config = ctx.config();
	if (!parseModelRef(config.models.question))
		throw new Error(`models.question "${config.models.question}" is not "provider/id"`);
	const profile = q.agent.profile ?? "main";
	return fallbackFor(ctx).run(
		"models.question",
		profile,
		config.models.question,
		[q.agent.model ? formatModelRef(q.agent.model) : undefined],
		(m) => runQuestionOn(ctx, q, timeoutMs, m),
		profileHasLogin(ctx, q.agent.profile),
	);
}

async function runQuestionOn(
	ctx: DaemonContext,
	q: QuestionRun,
	timeoutMs: number,
	modelRef: string,
): Promise<{ text: string; costUsd: number }> {
	const config = ctx.config();
	const model = parseModelRef(modelRef);
	if (!model) throw new Error(`"${modelRef}" is not "provider/id"`);
	const piBin = process.env[ENV.piBin];
	const sessionFile = join(
		tmpdir(),
		`helm-question-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.jsonl`,
	);
	const child = ctx.piChildFactory({
		sessionFile,
		cwd: q.cwd,
		model,
		thinking: config.models.questionThinking,
		env: { [ENV.role]: "", ...profileChildEnv(ctx.paths, q.agent.profile) },
		command: piBin && piBin.length > 0 ? piBin : config.pi.command,
		extraArgs: [...config.pi.extraArgs, ...QUESTION_PI_ARGS],
		appendSystemPrompt: [questionSystemPrompt(q.agent, q.cwd)],
		name: `Helm question (${q.agent.name})`,
	});
	const answer = async (): Promise<{ text: string; costUsd: number }> => {
		await child.start();
		const images = q.images?.length ? loadImages(ctx.paths.attachments, q.images).images : [];
		await child.prompt(q.text, undefined, images);
		const run = await child.waitForSettled(timeoutMs);
		if (!run) throw new Error("the question model did not answer in time");
		if (run.stopReason === "error" || run.aborted)
			throw new Error(run.errorMessage ?? (run.aborted ? "aborted" : "the model failed"));
		return { text: run.text, costUsd: run.usage.costUsd };
	};
	try {
		return await withTimeout(answer(), timeoutMs, `no answer within ${Math.round(timeoutMs / 1000)} s`);
	} finally {
		await settleWithin(
			child.stop({ timeoutMs: 2000 }).catch(() => undefined),
			5000,
		);
		rmSync(sessionFile, { force: true });
	}
}
