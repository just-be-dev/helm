/**
 * `artifact.*` and `output.*` (docs/DESIGN.md "Artifacts"): published artifacts and the files a
 * captain's threads produced. Part of the supervisor plugin because a crew thread's artifacts are
 * listed in its next report to the captain.
 */

import { randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import {
	ARTIFACT_LIMITS,
	ARTIFACT_REPLY_USER,
	type Artifact,
	type ArtifactComment,
	type ArtifactCommentTarget,
	type ArtifactVersion,
	artifactLink,
	isArtifactId,
	type OutputFile,
} from "../../protocol/artifacts.ts";
import { ErrorCode, forbidden, HelmError, invalidParams, notFound } from "../../protocol/errors.ts";
import type { Captain, Thread } from "../../protocol/model.ts";
import {
	addReply,
	checkReplyText,
	deleteComment,
	draftsToSend,
	markSent,
	openQuestion,
	readComments,
	resolveProposal,
	saveComment,
} from "../../store/artifact-comments.ts";
import {
	cancelDecisions,
	cancelledNow,
	decide,
	decisionSummary,
	draftAnswers,
	latestBlocks,
	markAnswersSent,
	openBlocks,
	openNow,
	readAnswers,
	reopenDecisions,
	withStale,
} from "../../store/artifact-decisions.ts";
import {
	addOutput,
	artifactPreviewPaths,
	artifactVersionPath,
	legacyReports,
	listArtifacts,
	publishArtifact,
	readArtifact,
	readArtifactText,
	readOutputs,
	withFileState,
	withPreview,
	withPreviews,
} from "../../store/artifacts.ts";
import type { DaemonContext } from "../context.ts";
import type { HandlerContext } from "../registry.ts";
import { syncDecisionItem } from "./decision-digest.ts";
import type { Digests } from "./digests.ts";
import type { SupervisorHandlers } from "./handlers.ts";
import { type HtmlPreviewRenderer, HtmlPreviews } from "./html-preview.ts";
import {
	artifactCommentsMessage,
	artifactDecisionsMessage,
	artifactFollowUpMessage,
	artifactPlanCancelledMessage,
	artifactPlanReopenedMessage,
} from "./messages.ts";
import { Mutex } from "./mutex.ts";
import type { Supervisor } from "./supervisor.ts";

export function registerArtifactHandlers(
	ctx: DaemonContext,
	sup: Supervisor,
	send: Pick<SupervisorHandlers, "sendAsUser">,
	renderPreview: HtmlPreviewRenderer | null = null,
	digests?: Digests,
): () => void {
	const store = ctx.store;
	const reg = ctx.handlers;
	const previews = renderPreview ? new HtmlPreviews(renderPreview) : undefined;

	/** Render an HTML version's preview unless it exists or failed; `artifact.preview` follows. */
	const wantPreview = (captainId: string, artifact: Artifact, version: ArtifactVersion | undefined): void => {
		if (!previews || version?.kind !== "html") return;
		const htmlPath = artifactVersionPath(store.captainPaths(captainId), artifact, version);
		const { png, failed } = artifactPreviewPaths(htmlPath);
		previews.request({
			htmlPath,
			pngPath: png,
			failedPath: failed,
			done: (ok) => {
				if (!ok) ctx.log.warn(`no preview for artifact ${artifact.id} v${version.version}`);
				ctx.publish({
					type: "artifact.preview",
					captainId,
					artifactId: artifact.id,
					version: version.version,
					...(ok ? { preview: png } : { failed: true }),
				});
			},
		});
	};

	const captainOrThrow = (id: string): Captain => {
		const captain = store.getCaptain(id);
		if (!captain) throw notFound(`captain ${id}`);
		return captain;
	};

	/** The caller's own captain (captain, crew), or the named one (cli, dispatch). */
	const readable = (h: HandlerContext, captainId: string | undefined): Captain => {
		const { role } = h.conn;
		if (role === "captain" || role === "crew") {
			if (captainId !== undefined && captainId !== h.conn.captainId)
				throw forbidden(`a ${role} may only read its own captain`);
			return captainOrThrow(h.conn.captainId as string);
		}
		if (typeof captainId !== "string" || !captainId) throw invalidParams("captainId is required");
		return captainOrThrow(captainId);
	};

	/** The thread a publish or declaration is made by: an agent's own, or (cli) the named one. */
	const actingThread = (h: HandlerContext, captainId: string | undefined, threadId: string | undefined): Thread => {
		const { role } = h.conn;
		if (role === "captain" || role === "crew") {
			if (captainId !== undefined && captainId !== h.conn.captainId)
				throw forbidden(`a ${role} may only publish for its own captain`);
			if (threadId !== undefined && threadId !== h.conn.threadId)
				throw forbidden(`a ${role} may only act as its own thread`);
			const thread = store.getThread(h.conn.threadId as string);
			if (!thread) throw notFound(`thread ${h.conn.threadId}`);
			return thread;
		}
		if (threadId) {
			const thread = store.getThread(threadId);
			if (!thread) throw notFound(`thread ${threadId}`);
			if (captainId && thread.captainId !== captainId)
				throw invalidParams(`thread ${threadId} is not captain ${captainId}'s`);
			return thread;
		}
		const captain = readable(h, captainId);
		const thread = store.getThread(captain.threadId);
		if (!thread) throw notFound(`thread ${captain.threadId}`);
		return thread;
	};

	/** An absolute path of an existing regular file, at most `max` bytes. */
	const regularFile = (value: unknown, max?: number): { path: string; size: number } => {
		if (typeof value !== "string" || !isAbsolute(value)) throw invalidParams("path must be an absolute file path");
		let size: number;
		try {
			const st = statSync(value);
			if (!st.isFile()) throw invalidParams(`${value} is not a regular file`);
			size = st.size;
		} catch (error) {
			if (error instanceof HelmError) throw error;
			throw notFound(`file ${value}`);
		}
		if (max !== undefined && size > max)
			throw new HelmError(ErrorCode.LimitReached, `${value} is ${size} bytes; at most ${max}`);
		return { path: value, size };
	};

	/** Keep the document's decisions needs-you item in line (a digest failure never fails the call). */
	const syncDecisions = (artifact: Artifact, opts: { by?: string; messageId?: string } = {}): void => {
		if (!digests) return;
		try {
			const cp = store.captainPaths(artifact.captainId);
			const cancelled = cancelledNow(cp, artifact);
			syncDecisionItem(digests, artifact, openNow(cp, artifact), { ...opts, ...(cancelled ? { cancelled } : {}) });
		} catch (error) {
			ctx.log.error(`could not update the decisions item of artifact ${artifact.id}`, error);
		}
	};

	const outputOfArtifact = (captain: Captain, artifact: Artifact, threadId: string): OutputFile => {
		const latest = artifact.versions[artifact.versions.length - 1];
		if (!latest) throw new Error(`artifact ${artifact.id} has no versions`);
		return {
			path: artifactVersionPath(store.captainPaths(captain.id), artifact, latest),
			threadId,
			kind: "artifact",
			title: artifact.title,
			artifactId: artifact.id,
			version: artifact.version,
			time: latest.createdAt,
		};
	};

	reg.register("artifact.publish", (params, h) => {
		const thread = actingThread(h, params.captainId, params.threadId);
		const captain = captainOrThrow(thread.captainId);
		const cp = store.captainPaths(captain.id);
		if (params.body !== undefined && params.path !== undefined) throw invalidParams("give body or path, not both");
		let bytes: Uint8Array | undefined;
		if (params.path !== undefined) {
			const max = params.kind === "image" ? ARTIFACT_LIMITS.maxImageBytes : ARTIFACT_LIMITS.maxTextBytes;
			bytes = readFileSync(regularFile(params.path, max).path);
		} else if (params.body !== undefined && typeof params.body !== "string") {
			throw invalidParams("body must be a string");
		}
		if (params.kind === "image" && bytes === undefined)
			throw invalidParams("an image artifact needs path (the image file)");
		const published = publishArtifact(cp, {
			captainId: captain.id,
			threadId: thread.id,
			...(params.id !== undefined ? { id: params.id } : {}),
			title: params.title,
			kind: params.kind,
			...(typeof params.body === "string" ? { text: params.body } : {}),
			...(bytes ? { bytes } : {}),
			...(params.note !== undefined ? { note: params.note } : {}),
			...(params.decisionsNeedYou === false ? { decisionsNeedYou: false } : {}),
		});
		const link = artifactLink(captain.id, published.artifact.id);
		addOutput(cp, outputOfArtifact(captain, published.artifact, thread.id));
		if (thread.role === "crew") sup.noteArtifact(thread.id, published.artifact.title, link, published.version.version);
		const canRender = previews !== undefined;
		const artifact = withPreviews(cp, published.artifact, canRender);
		const version = withPreview(cp, published.artifact, published.version, canRender);
		ctx.publish({ type: "artifact.published", captainId: captain.id, threadId: thread.id, artifact, version, link });
		wantPreview(captain.id, published.artifact, published.version);
		const blocks = published.version.decisions ?? [];
		const answers = readAnswers(cp, published.artifact.id);
		syncDecisions(published.artifact);
		if (blocks.length === 0 && answers.length === 0) return { artifact, version, link };
		return { artifact, version, link, decisions: decisionSummary(blocks, answers) };
	});

	reg.register("artifact.list", (params, h) => {
		const captain = readable(h, params.captainId);
		let artifacts = listArtifacts(store.captainPaths(captain.id));
		if (params.threadId) artifacts = artifacts.filter((a) => a.versions.some((v) => v.threadId === params.threadId));
		// Pages published before previews existed get theirs now (in the background, one at a time).
		for (const a of artifacts) for (const v of a.versions) wantPreview(captain.id, a, v);
		const cp = store.captainPaths(captain.id);
		return { artifacts: artifacts.map((a) => withPreviews(cp, a, previews !== undefined)) };
	});

	reg.register("artifact.get", (params, h) => {
		const captain = readable(h, params.captainId);
		if (!isArtifactId(params.id)) throw invalidParams("id is not an artifact id");
		const cp = store.captainPaths(captain.id);
		const artifact = readArtifact(cp, params.id);
		if (!artifact) throw notFound(`artifact ${params.id}`);
		const version =
			params.version === undefined
				? artifact.versions[artifact.versions.length - 1]
				: artifact.versions.find((v) => v.version === params.version);
		if (!version) throw notFound(`version ${params.version} of artifact ${params.id}`);
		const text = readArtifactText(cp, artifact, version);
		wantPreview(captain.id, artifact, version);
		return {
			artifact: withPreviews(cp, artifact, previews !== undefined),
			version: withPreview(cp, artifact, version, previews !== undefined),
			path: artifactVersionPath(cp, artifact, version),
			...(text !== undefined ? { text } : {}),
		};
	});

	// ------------------------------------------------------------ comments (the user's)

	/** One lock for every artifact's comments: a send and an edit never interleave. */
	const commentsLock = new Mutex();

	const commentedArtifact = (params: {
		captainId?: unknown;
		id?: unknown;
	}): { captain: Captain; artifact: Artifact } => {
		if (typeof params.captainId !== "string" || !params.captainId) throw invalidParams("captainId is required");
		const captain = captainOrThrow(params.captainId);
		if (!isArtifactId(params.id)) throw invalidParams("id is not an artifact id");
		const artifact = readArtifact(store.captainPaths(captain.id), params.id);
		if (!artifact) throw notFound(`artifact ${params.id}`);
		return { captain, artifact };
	};

	reg.register("artifact.comments", (params) => {
		const { captain, artifact } = commentedArtifact(params);
		return { comments: readComments(store.captainPaths(captain.id), artifact.id) };
	});

	reg.register("artifact.saveComment", (params) =>
		commentsLock.run(() => {
			const { captain, artifact } = commentedArtifact(params);
			const cp = store.captainPaths(captain.id);
			const textOf = (n: number): string | undefined => {
				const version = artifact.versions.find((v) => v.version === n);
				return version && version.kind === "markdown" ? readArtifactText(cp, artifact, version) : undefined;
			};
			return { comment: saveComment(cp, artifact, params.comment, textOf) };
		}),
	);

	reg.register("artifact.deleteComment", (params) =>
		commentsLock.run(() => {
			const { captain, artifact } = commentedArtifact(params);
			if (typeof params.commentId !== "string") throw invalidParams("commentId is required");
			return { deleted: deleteComment(store.captainPaths(captain.id), artifact.id, params.commentId) };
		}),
	);

	/**
	 * Where comments on the artifact go: the thread that published the latest version; its captain
	 * when that thread is archived or gone.
	 */
	const commentRoute = (
		captain: Captain,
		artifact: Artifact,
	): { target: Thread; to: ArtifactCommentTarget; fallbackFrom?: Pick<Thread, "id" | "name"> } => {
		const publisherId = artifact.versions[artifact.versions.length - 1]?.threadId ?? artifact.threadId;
		const publisher = store.getThread(publisherId);
		const live = publisher && publisher.state !== "archived" && publisher.captainId === captain.id;
		const target = live ? publisher : store.getThread(captain.threadId);
		if (!target) throw notFound(`thread ${captain.threadId}`);
		const to: ArtifactCommentTarget = { threadId: target.id, captainId: captain.id };
		if (publisherId === target.id) return { target, to };
		to.fallbackFrom = publisherId;
		return { target, to, fallbackFrom: { id: publisherId, name: publisher?.name ?? publisherId } };
	};

	/** A question changed (answered or followed up): the app shows it at once. */
	const publishComment = (captainId: string, artifactId: string, comment: ArtifactComment, threadId?: string): void => {
		ctx.publish({
			type: "artifact.comment",
			captainId,
			artifactId,
			comment,
			...(threadId ? { threadId } : {}),
		});
	};

	reg.register("artifact.decisions", (params, h) => {
		const captain = readable(h, params.captainId);
		if (!isArtifactId(params.id)) throw invalidParams("id is not an artifact id");
		const cp = store.captainPaths(captain.id);
		const artifact = readArtifact(cp, params.id);
		if (!artifact) throw notFound(`artifact ${params.id}`);
		const { blocks } = latestBlocks(artifact);
		const answers = readAnswers(cp, artifact.id);
		const cancelled = cancelledNow(cp, artifact);
		return {
			version: artifact.version,
			blocks,
			answers: withStale(answers, blocks),
			open: openNow(cp, artifact).map((b) => b.id),
			...(cancelled ? { cancelled } : {}),
		};
	});

	reg.register("artifact.decide", (params) =>
		commentsLock.run(() => {
			const { captain, artifact } = commentedArtifact(params);
			const cp = store.captainPaths(captain.id);
			const answer = decide(cp, artifact, params);
			const open = openNow(cp, artifact);
			ctx.publish({
				type: "artifact.decision",
				captainId: captain.id,
				artifactId: artifact.id,
				blockId: params.blockId,
				...(answer ? { answer } : {}),
				open: open.length,
			});
			return answer ? { answer } : {};
		}),
	);

	reg.register("artifact.sendComments", (params, h) =>
		commentsLock.run(async () => {
			const { captain, artifact } = commentedArtifact(params);
			const cp = store.captainPaths(captain.id);
			const drafts = draftsToSend(cp, artifact.id, params.commentIds);
			const withDecisions = params.includeDecisions ?? params.commentIds === undefined;
			const answers = withDecisions ? draftAnswers(cp, artifact) : [];
			if (drafts.length === 0 && answers.length === 0)
				throw invalidParams(withDecisions ? "no draft comments or decisions to send" : "no draft comments to send");
			const { target, to, fallbackFrom } = commentRoute(captain, artifact);
			const { blocks } = latestBlocks(artifact);
			let text: string;
			if (answers.length > 0) {
				// The open blocks once these are sent: the drafts count as delivered.
				const after = readAnswers(cp, artifact.id).map((a) =>
					answers.some((d) => d.blockId === a.blockId) ? { ...a, state: "sent" as const, previous: undefined } : a,
				);
				const open = openBlocks(blocks, after).map((b) => b.id);
				text = artifactDecisionsMessage({
					artifact,
					blocks,
					answers,
					open,
					comments: drafts,
					...(fallbackFrom ? { fallbackFrom } : {}),
				});
			} else {
				text = artifactCommentsMessage({ artifact, comments: drafts, ...(fallbackFrom ? { fallbackFrom } : {}) });
			}
			// One id per set of comments: a retry of the same send is recognized by the captain's dedup.
			const messageId = `artifact-comments-${artifact.id}-${randomUUID()}`;
			const delivery = await send.sendAsUser(target, text, messageId);
			const sent =
				drafts.length > 0
					? markSent(
							cp,
							artifact.id,
							drafts.map((c) => c.id),
							to,
						)
					: [];
			if (answers.length === 0) return { sent, to, delivery, messageId };
			const decided = markAnswersSent(
				cp,
				artifact.id,
				answers.map((a) => a.blockId),
				to,
			);
			const stillOpen = openNow(cp, artifact);
			for (const answer of decided)
				ctx.publish({
					type: "artifact.decision",
					captainId: captain.id,
					artifactId: artifact.id,
					blockId: answer.blockId,
					answer,
					open: stillOpen.length,
				});
			syncDecisions(artifact, { by: h.conn.clientName ?? "", messageId });
			return { sent, decisions: decided, to, delivery, messageId };
		}),
	);

	reg.register("artifact.cancelDecisions", (params, h) =>
		commentsLock.run(async () => {
			const { captain, artifact } = commentedArtifact(params);
			const cp = store.captainPaths(captain.id);
			const { cancelled, discarded } = cancelDecisions(cp, artifact, params);
			const { target, to, fallbackFrom } = commentRoute(captain, artifact);
			const text = artifactPlanCancelledMessage({
				artifact,
				blocks: latestBlocks(artifact).blocks,
				open: cancelled.blockIds,
				...(cancelled.reason ? { reason: cancelled.reason } : {}),
				...(fallbackFrom ? { fallbackFrom } : {}),
			});
			const messageId = `artifact-plan-cancelled-${artifact.id}-${randomUUID()}`;
			// Cancelled before the message goes: a failed delivery leaves the plan cancelled, and the
			// error says so (the user can reopen and cancel again to resend).
			ctx.publish({ type: "artifact.plan", captainId: captain.id, artifactId: artifact.id, cancelled, open: 0 });
			syncDecisions(artifact, { by: h.conn.clientName ?? "", messageId });
			const delivery = await send.sendAsUser(target, text, messageId);
			return { cancelled, discarded, to, delivery, messageId };
		}),
	);

	reg.register("artifact.reopenDecisions", (params) =>
		commentsLock.run(async () => {
			const { captain, artifact } = commentedArtifact(params);
			const cp = store.captainPaths(captain.id);
			reopenDecisions(cp, artifact);
			const open = openNow(cp, artifact).map((b) => b.id);
			ctx.publish({ type: "artifact.plan", captainId: captain.id, artifactId: artifact.id, open: open.length });
			syncDecisions(artifact);
			const { target, to, fallbackFrom } = commentRoute(captain, artifact);
			const text = artifactPlanReopenedMessage({ artifact, open, ...(fallbackFrom ? { fallbackFrom } : {}) });
			const messageId = `artifact-plan-reopened-${artifact.id}-${randomUUID()}`;
			const delivery = await send.sendAsUser(target, text, messageId);
			return { open, to, delivery, messageId };
		}),
	);

	reg.register("artifact.followUp", (params) =>
		commentsLock.run(async () => {
			const { captain, artifact } = commentedArtifact(params);
			const cp = store.captainPaths(captain.id);
			const question = openQuestion(cp, artifact.id, params.commentId);
			const text = checkReplyText(params.text);
			const { target, to, fallbackFrom } = commentRoute(captain, artifact);
			const replies = [...(question.replies ?? []), { id: "", author: ARTIFACT_REPLY_USER, text, at: "" }];
			const message = artifactFollowUpMessage({
				artifact,
				comment: { ...question, replies },
				nameOf: (id) => store.getThread(id)?.name ?? id,
				...(fallbackFrom ? { fallbackFrom } : {}),
			});
			const messageId = `artifact-follow-up-${artifact.id}-${randomUUID()}`;
			const delivery = await send.sendAsUser(target, message, messageId);
			const { comment, reply } = addReply(cp, artifact.id, question.id, {
				author: ARTIFACT_REPLY_USER,
				text,
				sentTo: to,
			});
			publishComment(captain.id, artifact.id, comment);
			return { comment, reply, to, delivery, messageId };
		}),
	);

	reg.register("artifact.reply", (params, h) =>
		commentsLock.run(() => {
			const thread = actingThread(h, params.captainId, undefined);
			const captain = captainOrThrow(thread.captainId);
			if (!isArtifactId(params.id)) throw invalidParams("id is not an artifact id");
			const cp = store.captainPaths(captain.id);
			const artifact = readArtifact(cp, params.id);
			if (!artifact) throw notFound(`artifact ${params.id}`);
			const { comment, reply } = addReply(cp, artifact.id, String(params.commentId ?? ""), {
				author: thread.id,
				text: params.text,
				...(params.proposal !== undefined ? { proposal: params.proposal } : {}),
			});
			publishComment(captain.id, artifact.id, comment, thread.id);
			return { comment, reply };
		}),
	);

	reg.register("artifact.resolveProposal", (params) =>
		commentsLock.run(() => {
			const { captain, artifact } = commentedArtifact(params);
			const result = resolveProposal(store.captainPaths(captain.id), artifact, params);
			publishComment(captain.id, artifact.id, result.comment);
			return result;
		}),
	);

	reg.register("output.add", (params, h) => {
		const fromChild = h.conn.role === "captain" || h.conn.role === "crew";
		if (!fromChild && !params.threadId) throw invalidParams("threadId is required");
		const thread = actingThread(h, undefined, params.threadId);
		const { path } = regularFile(params.path);
		const title =
			typeof params.title === "string" && params.title.trim() ? params.title.trim().slice(0, 200) : undefined;
		const file = addOutput(store.captainPaths(thread.captainId), {
			path,
			threadId: thread.id,
			kind: "file",
			...(title ? { title } : {}),
			time: new Date().toISOString(),
		});
		ctx.publish({ type: "output.added", captainId: thread.captainId, threadId: thread.id, file });
		return { file };
	});

	reg.register("output.list", (params, h) => {
		const captain = readable(h, params.captainId);
		const cp = store.captainPaths(captain.id);
		const indexed = readOutputs(cp);
		const all = [...indexed, ...legacyReports(cp, new Set(indexed.map((f) => f.path)))];
		const files = params.threadId ? all.filter((f) => f.threadId === params.threadId) : all;
		files.sort((a, b) => (a.time < b.time ? 1 : a.time > b.time ? -1 : 0));
		return { files: withFileState(files) };
	});

	return () => previews?.dispose();
}

/** crew.report wrote a report: index it as the thread's output. */
export function indexReport(ctx: DaemonContext, thread: Thread, title: string, path: string): void {
	const file = addOutput(ctx.store.captainPaths(thread.captainId), {
		path,
		threadId: thread.id,
		kind: "report",
		title,
		time: new Date().toISOString(),
	});
	ctx.publish({ type: "output.added", captainId: thread.captainId, threadId: thread.id, file });
}
