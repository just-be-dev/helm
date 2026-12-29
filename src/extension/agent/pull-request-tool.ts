/**
 * `pull_request`, shared by agents and threads (docs/DESIGN.md "Pull requests"): register every
 * pull request you open, so it shows as a chip in the Helm app and helmd raises a needs-you card
 * when it gets review comments or is ready to merge.
 */

import { Type } from "typebox";
import type { PullRequestInput } from "../../protocol/model.ts";
import { formatPullRequests } from "./format.ts";
import { type ClientSource, callHelm, defineHelmTool, stringEnum, textResult } from "./tool-kit.ts";

export const PULL_REQUEST_TOOL_NAME = "pull_request";

export function pullRequestTool(ctx: { client: ClientSource; agentId?: () => Promise<string> }) {
	return defineHelmTool({
		name: PULL_REQUEST_TOOL_NAME,
		label: "Pull request",
		description: `Register every GitHub pull request you open (right after \`gh pr create\`), or \`remove\` one Helm should stop tracking. Helm shows it as a chip in the app, polls GitHub for its review, CI and merge state, and puts a card in front of the user when it gets review comments or is approved and ready to merge; merged and closed PRs move to done and the agent gets a note; failing CI wakes the agent once per commit. \`set\`: \`url\` (https://github.com/<owner>/<name>/pull/<n>), optional \`threadId\` (a thread registers itself by default), \`taskId\`, one-line \`note\`. \`remove\`: the URL or owner/name#n.`,
		parameters: Type.Object({
			action: stringEnum(["set", "remove"] as const),
			url: Type.String({ description: "The PR's URL, or owner/name#number for remove." }),
			threadId: Type.Optional(Type.String({ description: "For set: the thread whose work it is." })),
			taskId: Type.Optional(Type.String({ description: "For set: the task it belongs to." })),
			note: Type.Optional(Type.String({ description: "For set: one line, e.g. what it changes." })),
		}),
		async execute(_id, params) {
			const agentId = ctx.agentId ? await ctx.agentId() : undefined;
			const base = agentId ? { agentId } : {};
			if (params.action === "set") {
				const set: PullRequestInput = { url: params.url.trim() };
				if (params.threadId?.trim()) set.threadId = params.threadId.trim();
				if (params.taskId?.trim()) set.taskId = params.taskId.trim();
				if (params.note?.trim()) set.note = params.note.trim();
				const result = await callHelm(ctx.client, "digest.pullRequest", { ...base, set });
				const p = result.pullRequest;
				return textResult(
					`Registered ${p ? `${p.repo}#${p.number}` : set.url}; Helm checks it on GitHub within a minute.\n${formatPullRequests(result.digest.pullRequests)}`,
					result,
				);
			}
			const ref = params.url.trim();
			const result = await callHelm(ctx.client, "digest.pullRequest", { ...base, remove: ref });
			const head = result.removed ? `Stopped tracking ${ref}.` : `No tracked pull request is ${ref}.`;
			return textResult(`${head}\n${formatPullRequests(result.digest.pullRequests)}`, result);
		},
	});
}
