/**
 * Dev tool, not a test: rewrites the first few Helm compactions of real sessions as thin summaries
 * with the configured cheap model, next to the summaries the session actually got, so the two can
 * be compared (size, content, pointers). A Pi extension with one command; run it in print mode so
 * the only model calls are the summaries:
 *
 *   THIN_SAMPLE_OUT=/tmp/thin THIN_SAMPLE_COUNT=3 THIN_SAMPLE_MODEL=pi-sub-anthropic/claude-haiku-4-5 \
 *   THIN_SAMPLE_FILES=~/.helm/agents/helm/sessions/helm-14.jsonl,... \
 *     pi --no-extensions -e ~/.pi/agent/extensions/pi-sub-anthropic -e test/compaction/thin-sample.ts \
 *        --no-session -p /thin-sample
 *
 * Session files are read only. Each compaction `k` is redone from the same input it had: the
 * messages from compaction `k-1`'s kept entry up to compaction `k`'s, on top of the thin summary of
 * `k-1` (update mode). Writes `<out>/<thread>-<k>.{old,thin}.md` and `<out>/summary.json`.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { stripHelmBlocks, summaryTokens } from "../../src/extension/compaction/prompt.ts";
import { type SummaryContext, summarizeWithModel } from "../../src/extension/compaction/summarize.ts";

interface Entry {
	type: string;
	id: string;
	firstKeptEntryId?: string;
	summary?: string;
	details?: { helm?: unknown };
	message?: { role?: string };
}

export default function (pi: ExtensionAPI) {
	pi.registerCommand("thin-sample", {
		description: "rewrite real compactions as thin summaries",
		handler: async (_args, ctx) => {
			const out = process.env.THIN_SAMPLE_OUT ?? "/tmp/thin-sample";
			const count = Number(process.env.THIN_SAMPLE_COUNT ?? 3);
			const model = process.env.THIN_SAMPLE_MODEL ?? "pi-sub-anthropic/claude-haiku-4-5";
			const files = (process.env.THIN_SAMPLE_FILES ?? "").split(",").filter(Boolean);
			mkdirSync(out, { recursive: true });
			const results: unknown[] = [];
			for (const file of files) {
				const thread = basename(file, ".jsonl");
				const role = thread.endsWith("-agent") ? "agent" : "thread";
				const entries = readFileSync(file, "utf8")
					.split("\n")
					.filter(Boolean)
					.map((l) => JSON.parse(l) as Entry);
				const index = new Map(entries.map((e, i) => [e.id, i]));
				const compactions = entries.filter((e) => e.type === "compaction" && e.firstKeptEntryId);
				let start = 0;
				let previous: string | undefined;
				for (let k = 0; k < Math.min(count, compactions.length); k++) {
					const c = compactions[k]!;
					const end = index.get(c.firstKeptEntryId!) ?? -1;
					const slice = entries.slice(start, end).filter((e) => e.type === "message" && e.message?.role !== "system");
					const started = Date.now();
					// SAFETY: the command context is Pi's ExtensionContext (model, modelRegistry).
					const sctx = ctx as unknown as SummaryContext;
					const raw: string[] = [];
					const recording: SummaryContext = {
						model: sctx.model,
						modelRegistry: {
							find: (provider, id) => sctx.modelRegistry.find(provider, id),
							hasConfiguredAuth: (m) => sctx.modelRegistry.hasConfiguredAuth(m),
							complete: async (m, context, options) => {
								const reply = await sctx.modelRegistry.complete(m, context, options);
								raw.push(reply.content.map((b) => (b.type === "text" ? b.text : "")).join(""));
								return reply;
							},
						},
					};
					const result = await summarizeWithModel(recording, {
						role,
						model,
						messages: slice.map((e) => e.message),
						entryIds: slice.map((e) => e.id),
						historyThreadId: thread,
						...(previous ? { previousSummary: previous } : {}),
						signal: new AbortController().signal,
					});
					const old = stripHelmBlocks(c.summary ?? "");
					writeFileSync(join(out, `${thread}-${k + 1}.old.md`), `${old}\n`);
					writeFileSync(join(out, `${thread}-${k + 1}.thin.md`), `${result.summary}\n`);
					writeFileSync(join(out, `${thread}-${k + 1}.raw.md`), `${raw.join("\n\n=====\n\n")}\n`);
					const usage = result.usage as { input?: number; output?: number } | undefined;
					results.push({
						thread,
						k: k + 1,
						messages: slice.length,
						oldTokens: summaryTokens(old),
						thinTokens: summaryTokens(result.summary),
						input: usage?.input,
						output: usage?.output,
						ms: Date.now() - started,
						model: result.model,
					});
					writeFileSync(join(out, "summary.json"), `${JSON.stringify(results, null, 2)}\n`);
					previous = result.summary;
					start = end;
				}
			}
			ctx.ui.notify(`thin-sample: ${results.length} summaries in ${out}`, "info");
		},
	});
}
