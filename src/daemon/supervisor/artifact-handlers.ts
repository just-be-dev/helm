/**
 * `artifact.*` and `output.*` (docs/DESIGN.md "Artifacts"): published artifacts and the files a
 * agent's threads produced. Part of the supervisor plugin because a thread's artifacts are
 * listed in its next report to the agent.
 */

import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import {
	ARTIFACT_LIMITS,
	ARTIFACT_REPLY_USER,
	type Artifact,
	type ArtifactComment,
	type ArtifactCommentTarget,
	type ArtifactLinkBase,
	type ArtifactVersion,
	artifactLink,
	isArtifactId,
	isArtifactTextKind,
	type OutputFile,
} from "../../protocol/artifacts.ts";
import type { ImageRef } from "../../protocol/attachments.ts";
import { ErrorCode, forbidden, HelmError, invalidParams, notFound } from "../../protocol/errors.ts";
import type { Agent, Thread } from "../../protocol/model.ts";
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
	decisionStanding,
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
	artifactImagesDir,
	artifactPreviewPaths,
	artifactVersionPath,
	isDocumentImageName,
	legacyReports,
	listArtifacts,
	publishArtifact,
	readArtifact,
	readArtifactText,
	readOutputs,
	type VideoInput,
	withFileState,
	withPreview,
	withPreviews,
} from "../../store/artifacts.ts";
import { storeImages } from "../../store/attachments.ts";
import type { DaemonContext } from "../context.ts";
import { imageProblem } from "../image-check.ts";
import { actsHere } from "../lease/gate.ts";
import type { HandlerContext } from "../registry.ts";
import { applyChanges } from "../review/plugin.ts";
import { sendReviewComments, sendReviewFollowUp, sendReviewQuestion } from "../review/service.ts";
import { remoteDrive, type RemoteDrive } from "../transfer/gate.ts";
import { collectImages, ImageKeeper } from "./artifact-images.ts";
import { documentImageKey, driveLinkPath, linkBaseFor, rebaseOnDrive, resolveArtifactLink } from "./artifact-links.ts";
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
import {
	DEFAULT_VIDEO_TOOLS,
	isInlineManifest,
	makePoster,
	parseManifest,
	probeVideo,
	readManifest,
	readTranscriptFile,
	type VideoTools,
} from "./video.ts";

export function registerArtifactHandlers(
	ctx: DaemonContext,
	sup: Supervisor,
	send: Pick<SupervisorHandlers, "sendAsUser">,
	renderPreview: HtmlPreviewRenderer | null = null,
	digests?: Digests,
	videoTools: VideoTools = DEFAULT_VIDEO_TOOLS,
): () => void {
	const store = ctx.store;
	const reg = ctx.handlers;
	const previews = renderPreview ? new HtmlPreviews(renderPreview) : undefined;

	/** Render an HTML version's preview unless it exists or failed; `artifact.preview` follows. */
	const wantPreview = (agentId: string, artifact: Artifact, version: ArtifactVersion | undefined): void => {
		if (!previews || version?.kind !== "html") return;
		const htmlPath = artifactVersionPath(store.agentPaths(agentId), artifact, version);
		const { png, failed } = artifactPreviewPaths(htmlPath);
		previews.request({
			htmlPath,
			pngPath: png,
			failedPath: failed,
			done: (ok) => {
				if (!ok) ctx.log.warn(`no preview for artifact ${artifact.id} v${version.version}`);
				ctx.publish({
					type: "artifact.preview",
					agentId,
					artifactId: artifact.id,
					version: version.version,
					...(ok ? { preview: png } : { failed: true }),
				});
			},
		});
	};

	const agentOrThrow = (id: string): Agent => {
		const agent = store.getAgent(id);
		if (!agent) throw notFound(`agent ${id}`);
		return agent;
	};

	/** The caller's own agent (agent, thread), or the named one (cli, dispatch). */
	const readable = (h: HandlerContext, agentId: string | undefined): Agent => {
		const { role } = h.conn;
		if (role === "agent" || role === "thread") {
			if (agentId !== undefined && agentId !== h.conn.agentId) throw forbidden(`a ${role} may only read its own agent`);
			return agentOrThrow(h.conn.agentId as string);
		}
		if (typeof agentId !== "string" || !agentId) throw invalidParams("agentId is required");
		return agentOrThrow(agentId);
	};

	/** The thread a publish or declaration is made by: an agent's own, or (cli) the named one. */
	const actingThread = (h: HandlerContext, agentId: string | undefined, threadId: string | undefined): Thread => {
		const { role } = h.conn;
		if (role === "agent" || role === "thread") {
			if (agentId !== undefined && agentId !== h.conn.agentId)
				throw forbidden(`a ${role} may only publish for its own agent`);
			if (threadId !== undefined && threadId !== h.conn.threadId)
				throw forbidden(`a ${role} may only act as its own thread`);
			const thread = store.getThread(h.conn.threadId as string);
			if (!thread) throw notFound(`thread ${h.conn.threadId}`);
			return thread;
		}
		if (threadId) {
			const thread = store.getThread(threadId);
			if (!thread) throw notFound(`thread ${threadId}`);
			if (agentId && thread.agentId !== agentId) throw invalidParams(`thread ${threadId} is not agent ${agentId}'s`);
			return thread;
		}
		const agent = readable(h, agentId);
		const thread = store.getThread(agent.threadId);
		if (!thread) throw notFound(`thread ${agent.threadId}`);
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
			const cp = store.agentPaths(artifact.agentId);
			const cancelled = cancelledNow(cp, artifact);
			syncDecisionItem(digests, artifact, openNow(cp, artifact), { ...opts, ...(cancelled ? { cancelled } : {}) });
		} catch (error) {
			ctx.log.error(`could not update the decisions item of artifact ${artifact.id}`, error);
		}
	};

	const outputOfArtifact = (agent: Agent, artifact: Artifact, threadId: string): OutputFile => {
		const latest = artifact.versions[artifact.versions.length - 1];
		if (!latest) throw new Error(`artifact ${artifact.id} has no versions`);
		return {
			path: artifactVersionPath(store.agentPaths(agent.id), artifact, latest),
			threadId,
			kind: "artifact",
			title: artifact.title,
			artifactId: artifact.id,
			version: artifact.version,
			time: latest.createdAt,
		};
	};

	/** A video's facts, scenes and poster (made with ffmpeg into a temp file when none is given). */
	const prepareVideo = async (
		params: { path: string; poster?: unknown; manifest?: unknown; transcript?: unknown },
		warnings: string[],
	): Promise<{ input: VideoInput; cleanup: () => void }> => {
		const tools = videoTools;
		const input: VideoInput = { source: params.path, maxBytes: ctx.config().artifacts.maxVideoBytes };
		let cleanup = () => {};
		if (statSync(params.path).size > input.maxBytes) return { input, cleanup }; // the store refuses it
		const probed = await probeVideo(tools, params.path);
		input.info = probed.info;
		if (probed.warning) warnings.push(probed.warning);
		if (params.manifest !== undefined) {
			const m = isInlineManifest(params.manifest)
				? parseManifest(params.manifest)
				: readManifest(regularFile(params.manifest).path);
			if (m.warning) warnings.push(m.warning);
			if (m.transcriptWarning) warnings.push(m.transcriptWarning);
			if (m.scenes) input.scenes = m.scenes;
			if (m.transcript) input.transcript = m.transcript;
		}
		if (params.transcript !== undefined) {
			const t = readTranscriptFile(regularFile(params.transcript).path, input.scenes);
			if (t.warning) warnings.push(t.warning);
			else if (input.transcript) warnings.push("transcript file ignored: the manifest has a transcript");
			else if (t.segments) input.transcript = t.segments;
		}
		if (params.poster !== undefined) {
			input.poster = regularFile(params.poster, ARTIFACT_LIMITS.maxPosterBytes).path;
			const problem = await imageProblem(readFileSync(input.poster));
			if (problem) throw invalidParams(`the app cannot show this poster: ${problem}. Nothing was published`);
		} else {
			const dir = mkdtempSync(join(tmpdir(), "helm-poster-"));
			cleanup = () => rmSync(dir, { recursive: true, force: true });
			const out = join(dir, "poster.jpg");
			const d = probed.info.durationSeconds;
			const at = d !== undefined ? Math.min(1, d / 2) : 0;
			if (await makePoster(tools, params.path, out, at)) input.poster = out;
			else warnings.push("no poster: ffmpeg is not available or failed (pass poster to give one)");
		}
		return { input, cleanup };
	};

	reg.register("artifact.publish", async (params, h) => {
		const thread = actingThread(h, params.agentId, params.threadId);
		const agent = agentOrThrow(thread.agentId);
		const cp = store.agentPaths(agent.id);
		if (params.body !== undefined && params.path !== undefined) throw invalidParams("give body or path, not both");
		let bytes: Uint8Array | undefined;
		let source: string | undefined;
		const warnings: string[] = [];
		let video: { input: VideoInput; cleanup: () => void } | undefined;
		if (
			params.kind !== "video" &&
			(params.poster !== undefined || params.manifest !== undefined || params.transcript !== undefined)
		)
			throw invalidParams("poster, manifest and transcript go with kind video");
		if (params.kind === "video") {
			if (params.path === undefined) throw invalidParams("a video artifact needs path (the mp4 file)");
			if (params.body !== undefined) throw invalidParams("a video artifact takes path, not body");
			source = regularFile(params.path).path;
			video = await prepareVideo({ ...params, path: source }, warnings);
		} else if (params.path !== undefined) {
			const max = params.kind === "image" ? ARTIFACT_LIMITS.maxImageBytes : ARTIFACT_LIMITS.maxTextBytes;
			source = regularFile(params.path, max).path;
			bytes = readFileSync(source);
		} else if (params.body !== undefined && typeof params.body !== "string") {
			throw invalidParams("body must be a string");
		}
		if (params.kind === "image" && bytes === undefined)
			throw invalidParams("an image artifact needs path (the image file)");
		if (params.kind === "image" && bytes) {
			const problem = await imageProblem(bytes);
			if (problem) throw invalidParams(`the app cannot show this image: ${problem}. Nothing was published`);
		}
		const linkBase = linkBaseFor(thread, source);
		const text = typeof params.body === "string" ? params.body : bytes && Buffer.from(bytes).toString("utf8");
		const images = params.kind === "markdown" && text ? await collectImages(text, linkBase) : undefined;
		if (images) warnings.push(...images.problems);
		let published: ReturnType<typeof publishArtifact>;
		try {
			published = publishArtifact(cp, {
				agentId: agent.id,
				threadId: thread.id,
				...(params.id !== undefined ? { id: params.id } : {}),
				title: params.title,
				kind: params.kind,
				...(typeof params.body === "string" ? { text: params.body } : {}),
				...(bytes ? { bytes } : {}),
				...(params.note !== undefined ? { note: params.note } : {}),
				...(params.decisionsNeedYou === false ? { decisionsNeedYou: false } : {}),
				linkBase,
				...(images ? { images } : {}),
				...(video ? { video: video.input } : {}),
			});
		} finally {
			video?.cleanup();
		}
		const link = artifactLink(agent.id, published.artifact.id);
		addOutput(cp, outputOfArtifact(agent, published.artifact, thread.id));
		if (thread.role === "thread")
			sup.noteArtifact(thread.id, published.artifact.title, link, published.version.version);
		const canRender = previews !== undefined;
		const artifact = withPreviews(cp, published.artifact, canRender);
		const version = withPreview(cp, published.artifact, published.version, canRender);
		ctx.publish({ type: "artifact.published", agentId: agent.id, threadId: thread.id, artifact, version, link });
		wantPreview(agent.id, published.artifact, published.version);
		const blocks = published.version.decisions ?? [];
		const answers = readAnswers(cp, published.artifact.id);
		syncDecisions(published.artifact);
		const extra = warnings.length > 0 ? { warnings } : {};
		if (blocks.length === 0 && answers.length === 0) return { artifact, version, link, ...extra };
		return { artifact, version, link, decisions: decisionSummary(blocks, answers), ...extra };
	});

	reg.register("artifact.list", (params, h) => {
		const agent = readable(h, params.agentId);
		let artifacts = listArtifacts(store.agentPaths(agent.id));
		if (params.threadId) artifacts = artifacts.filter((a) => a.versions.some((v) => v.threadId === params.threadId));
		// Pages published before previews existed get theirs now (in the background, one at a time).
		for (const a of artifacts) for (const v of a.versions) wantPreview(agent.id, a, v);
		const cp = store.agentPaths(agent.id);
		return { artifacts: artifacts.map((a) => withPreviews(cp, a, previews !== undefined)) };
	});

	/** The base a version's links start from; undefined when it recorded none and its thread is gone. */
	const baseOf = (agentId: string, version: ArtifactVersion): ArtifactLinkBase | undefined => {
		// Published before helmd recorded a base: the publishing thread's cwd and worktree.
		const thread = version.linkBase ? undefined : store.getThread(version.threadId);
		const base = version.linkBase ?? (thread && linkBaseFor(thread));
		if (!base || remoteOf(agentId) || existsSync(base.root)) return base;
		// An agent that moved here: a base inside its Drive is now in this machine's copy.
		return rebaseOnDrive(base, agentId, store.agentPaths(agentId).drive) ?? base;
	};

	/** Copies the images of documents published before helmd kept them, while they still exist. */
	const keeper = new ImageKeeper({
		paths: (agentId) => store.agentPaths(agentId),
		actsHere: (agentId) => actsHere(ctx, agentId),
		baseOf,
		log: ctx.log,
	});
	const offStarted = ctx.onEvent((event) => {
		if (event.type !== "daemon.started") return;
		for (const agent of store.listAgents({ includeArchived: true })) keeper.want(agent.id);
	});

	/** Remote Drive reads (`transfer.fetch`) when `agentId`'s Drive lives on another machine. */
	const remoteOf = (agentId: string): RemoteDrive | undefined => {
		const drive = remoteDrive(ctx);
		return drive?.holder(agentId) ? drive : undefined;
	};

	const pickVersion = (artifact: Artifact, version: number | undefined): ArtifactVersion | undefined =>
		version === undefined
			? artifact.versions[artifact.versions.length - 1]
			: artifact.versions.find((v) => v.version === version);

	/**
	 * The artifact and version asked for. The state repo carries a Drive to the other machines only
	 * on a sync, so when the agent runs elsewhere and this copy lacks the artifact or the version,
	 * the holder's `artifact.json` is fetched (`transfer.fetch`).
	 */
	const findVersion = async (
		agentId: string,
		id: string,
		wanted: number | undefined,
	): Promise<{ artifact: Artifact; version: ArtifactVersion }> => {
		let artifact = readArtifact(store.agentPaths(agentId), id);
		const drive = remoteOf(agentId);
		if (drive && (!artifact || !pickVersion(artifact, wanted))) {
			try {
				const path = await drive.fetch(agentId, `artifacts/${id}/artifact.json`);
				const fetched = JSON.parse(readFileSync(path, "utf8")) as Artifact;
				if (fetched?.id === id && Array.isArray(fetched.versions)) artifact = fetched;
			} catch (error) {
				if (!artifact) throw error;
			}
		}
		if (!artifact) throw notFound(`artifact ${id}`);
		const version = pickVersion(artifact, wanted);
		if (!version) throw notFound(`version ${wanted} of artifact ${id}`);
		return { artifact, version };
	};

	reg.register("artifact.get", async (params, h) => {
		const agent = readable(h, params.agentId);
		if (!isArtifactId(params.id)) throw invalidParams("id is not an artifact id");
		const cp = store.agentPaths(agent.id);
		const { artifact, version } = await findVersion(agent.id, params.id, params.version);
		let path = artifactVersionPath(cp, artifact, version);
		let text = readArtifactText(cp, artifact, version);
		const drive = existsSync(path) ? undefined : remoteOf(agent.id);
		if (drive) {
			// Not synced here yet: the holder's copy (a local cached path, so the app reads it as ever).
			path = await drive.fetch(agent.id, `artifacts/${artifact.id}/${version.file}`);
			if (isArtifactTextKind(version.kind)) text = readFileSync(path, "utf8");
		} else {
			wantPreview(agent.id, artifact, version);
			keeper.want(agent.id, artifact.id);
		}
		return {
			artifact: withPreviews(cp, artifact, previews !== undefined),
			version: withPreview(cp, artifact, version, previews !== undefined),
			path,
			...(text !== undefined ? { text } : {}),
		};
	});

	/** The version's own copy of the image `href` names (the holder's, when the agent runs elsewhere). */
	const keptImage = async (
		agentId: string,
		id: string,
		version: ArtifactVersion,
		href: string,
		drive: RemoteDrive | undefined,
	): Promise<string | undefined> => {
		const key = documentImageKey(href);
		const name = version.images && Object.hasOwn(version.images, key) ? version.images[key] : undefined;
		if (!name || !isDocumentImageName(name)) return undefined;
		const dir = artifactImagesDir(store.agentPaths(agentId), id);
		try {
			return resolveArtifactLink({ dir, root: dir, from: "file" }, name).path;
		} catch (error) {
			if (!(error instanceof HelmError) || error.code !== ErrorCode.NotFound) throw error;
		}
		if (!drive) return undefined;
		try {
			return await drive.fetch(agentId, `artifacts/${id}/images/${name}`);
		} catch (error) {
			if (error instanceof HelmError && error.code === ErrorCode.NotFound) return undefined;
			throw error;
		}
	};

	reg.register("artifact.resolveLink", async (params, h) => {
		const agent = readable(h, params.agentId);
		if (!isArtifactId(params.id)) throw invalidParams("id is not an artifact id");
		if (typeof params.href !== "string") throw invalidParams("href must be a string");
		const { version } = await findVersion(agent.id, params.id, params.version);
		const drive = remoteOf(agent.id);
		const kept = await keptImage(agent.id, params.id, version, params.href, drive);
		if (kept) return { path: kept, kind: "file" as const };
		const base = baseOf(agent.id, version);
		if (!base) throw notFound(`thread ${version.threadId}, which published version ${version.version},`);
		const localDrive = store.agentPaths(agent.id).drive;
		// The agent runs elsewhere, so the base names the holder's paths. Inside its Drive: this
		// machine's copy, else the holder's file (`transfer.fetch`). Anything else (a worktree) only
		// resolves where the same path exists here.
		const rebased = drive ? rebaseOnDrive(base, agent.id, localDrive) : undefined;
		if (!drive || !rebased) return resolveArtifactLink(base, params.href);
		try {
			return resolveArtifactLink(rebased, params.href);
		} catch (error) {
			if (!(error instanceof HelmError) || error.code !== ErrorCode.NotFound) throw error;
			const rel = driveLinkPath(rebased, localDrive, params.href);
			if (!rel) throw error;
			return { path: await drive.fetch(agent.id, rel), kind: "file" as const };
		}
	});

	// ------------------------------------------------------------ comments (the user's)

	/** One lock for every artifact's comments: a send and an edit never interleave. */
	const commentsLock = new Mutex();

	const commentedArtifact = (params: { agentId?: unknown; id?: unknown }): { agent: Agent; artifact: Artifact } => {
		if (typeof params.agentId !== "string" || !params.agentId) throw invalidParams("agentId is required");
		const agent = agentOrThrow(params.agentId);
		if (!isArtifactId(params.id)) throw invalidParams("id is not an artifact id");
		const artifact = readArtifact(store.agentPaths(agent.id), params.id);
		if (!artifact) throw notFound(`artifact ${params.id}`);
		return { agent, artifact };
	};

	reg.register("artifact.comments", (params) => {
		const { agent, artifact } = commentedArtifact(params);
		return { comments: readComments(store.agentPaths(agent.id), artifact.id) };
	});

	reg.register("artifact.saveComment", (params) =>
		commentsLock.run(() => {
			const { agent, artifact } = commentedArtifact(params);
			const cp = store.agentPaths(agent.id);
			const textOf = (n: number): string | undefined => {
				const version = artifact.versions.find((v) => v.version === n);
				return version && version.kind === "markdown" ? readArtifactText(cp, artifact, version) : undefined;
			};
			const storeSnapshot = (raw: unknown): ImageRef => {
				const [ref] = storeImages(ctx.paths.attachments, [raw], { ...ctx.config().attachments, maxImages: 1 });
				if (!ref) throw invalidParams("comment image is empty");
				return ref;
			};
			return { comment: saveComment(cp, artifact, params.comment, textOf, new Date(), storeSnapshot) };
		}),
	);

	reg.register("artifact.deleteComment", (params) =>
		commentsLock.run(() => {
			const { agent, artifact } = commentedArtifact(params);
			if (typeof params.commentId !== "string") throw invalidParams("commentId is required");
			return { deleted: deleteComment(store.agentPaths(agent.id), artifact.id, params.commentId) };
		}),
	);

	/**
	 * Where comments on the artifact go: the thread that published the latest version; its agent
	 * when that thread is archived or gone.
	 */
	const commentRoute = (
		agent: Agent,
		artifact: Artifact,
	): { target: Thread; to: ArtifactCommentTarget; fallbackFrom?: Pick<Thread, "id" | "name"> } => {
		const publisherId = artifact.versions[artifact.versions.length - 1]?.threadId ?? artifact.threadId;
		const publisher = store.getThread(publisherId);
		const live = publisher && publisher.state !== "archived" && publisher.agentId === agent.id;
		const target = live ? publisher : store.getThread(agent.threadId);
		if (!target) throw notFound(`thread ${agent.threadId}`);
		const to: ArtifactCommentTarget = { threadId: target.id, agentId: agent.id };
		if (publisherId === target.id) return { target, to };
		to.fallbackFrom = publisherId;
		return { target, to, fallbackFrom: { id: publisherId, name: publisher?.name ?? publisherId } };
	};

	/** A question changed (answered or followed up): the app shows it at once. */
	const publishComment = (agentId: string, artifactId: string, comment: ArtifactComment, threadId?: string): void => {
		ctx.publish({
			type: "artifact.comment",
			agentId,
			artifactId,
			comment,
			...(threadId ? { threadId } : {}),
		});
	};

	reg.register("artifact.decisions", (params, h) => {
		const agent = readable(h, params.agentId);
		if (!isArtifactId(params.id)) throw invalidParams("id is not an artifact id");
		const cp = store.agentPaths(agent.id);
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
			const { agent, artifact } = commentedArtifact(params);
			const cp = store.agentPaths(agent.id);
			const answer = decide(cp, artifact, params);
			const open = openNow(cp, artifact);
			ctx.publish({
				type: "artifact.decision",
				agentId: agent.id,
				artifactId: artifact.id,
				blockId: params.blockId,
				...(answer ? { answer } : {}),
				open: open.length,
			});
			return answer ? { answer } : {};
		}),
	);

	// The user's follow-up on a review comment: sent as the user, like the review comments above.
	reg.register("review.followUp", (params, h) =>
		sendReviewFollowUp(ctx, {
			...(params.agentId !== undefined ? { agentId: params.agentId } : {}),
			threadId: params.threadId,
			commentId: params.commentId,
			text: params.text,
			...(params.guideHead !== undefined ? { guideHead: params.guideHead } : {}),
			conn: h.conn,
			sendAsUser: send.sendAsUser,
		}),
	);

	// The user's question on a review, sent now without a verdict, as the user like the above.
	reg.register("review.ask", (params, h) =>
		sendReviewQuestion(ctx, {
			...(params.agentId !== undefined ? { agentId: params.agentId } : {}),
			threadId: params.threadId,
			comment: params.comment,
			...(params.head !== undefined ? { head: params.head } : {}),
			conn: h.conn,
			apply: (state, guide, hunkIds, at) =>
				applyChanges(state, { comment: params.comment }, guide, hunkIds, at, (raw) =>
					storeImages(ctx.paths.attachments, raw, ctx.config().attachments),
				),
			sendAsUser: send.sendAsUser,
		}),
	);

	reg.register("artifact.sendComments", async (params, h) => {
		// A review target (guided review): the drafts are the thread's review comments.
		if (params.review === true) {
			const agent = agentOrThrow(params.agentId);
			const r = await sendReviewComments(ctx, {
				agentId: agent.id,
				threadId: params.id,
				...(params.commentIds ? { commentIds: params.commentIds } : {}),
				sendAsUser: send.sendAsUser,
			});
			return { sent: [], ...r };
		}
		return commentsLock.run(async () => {
			const { agent, artifact } = commentedArtifact(params);
			const cp = store.agentPaths(agent.id);
			const drafts = draftsToSend(cp, artifact.id, params.commentIds);
			const withDecisions = params.includeDecisions ?? params.commentIds === undefined;
			const answers = withDecisions ? draftAnswers(cp, artifact) : [];
			if (drafts.length === 0 && answers.length === 0)
				throw invalidParams(withDecisions ? "no draft comments or decisions to send" : "no draft comments to send");
			const { target, to, fallbackFrom } = commentRoute(agent, artifact);
			const { blocks } = latestBlocks(artifact);
			const standing = (blockId: string) => decisionStanding(cp, artifact, blockId);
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
					standing: (blockId) => {
						const a = answers.find((x) => x.blockId === blockId);
						return a ? { state: "answered", answer: a } : standing(blockId);
					},
					...(fallbackFrom ? { fallbackFrom } : {}),
				});
			} else {
				text = artifactCommentsMessage({
					artifact,
					comments: drafts,
					standing,
					...(fallbackFrom ? { fallbackFrom } : {}),
				});
			}
			// One id per set of comments: a retry of the same send is recognized by the agent's dedup.
			const messageId = `artifact-comments-${artifact.id}-${randomUUID()}`;
			const snapshots = drafts.flatMap((c) => [c.video?.snapshot, c.image?.crop].filter((x) => x !== undefined));
			const delivery = await send.sendAsUser(target, text, messageId, snapshots);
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
					agentId: agent.id,
					artifactId: artifact.id,
					blockId: answer.blockId,
					answer,
					open: stillOpen.length,
				});
			syncDecisions(artifact, { by: h.conn.clientName ?? "", messageId });
			return { sent, decisions: decided, to, delivery, messageId };
		});
	});

	reg.register("artifact.cancelDecisions", (params, h) =>
		commentsLock.run(async () => {
			const { agent, artifact } = commentedArtifact(params);
			const cp = store.agentPaths(agent.id);
			const { cancelled, discarded } = cancelDecisions(cp, artifact, params);
			const { target, to, fallbackFrom } = commentRoute(agent, artifact);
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
			ctx.publish({ type: "artifact.plan", agentId: agent.id, artifactId: artifact.id, cancelled, open: 0 });
			syncDecisions(artifact, { by: h.conn.clientName ?? "", messageId });
			const delivery = await send.sendAsUser(target, text, messageId);
			return { cancelled, discarded, to, delivery, messageId };
		}),
	);

	reg.register("artifact.reopenDecisions", (params) =>
		commentsLock.run(async () => {
			const { agent, artifact } = commentedArtifact(params);
			const cp = store.agentPaths(agent.id);
			reopenDecisions(cp, artifact);
			const open = openNow(cp, artifact).map((b) => b.id);
			ctx.publish({ type: "artifact.plan", agentId: agent.id, artifactId: artifact.id, open: open.length });
			syncDecisions(artifact);
			const { target, to, fallbackFrom } = commentRoute(agent, artifact);
			const text = artifactPlanReopenedMessage({ artifact, open, ...(fallbackFrom ? { fallbackFrom } : {}) });
			const messageId = `artifact-plan-reopened-${artifact.id}-${randomUUID()}`;
			const delivery = await send.sendAsUser(target, text, messageId);
			return { open, to, delivery, messageId };
		}),
	);

	reg.register("artifact.followUp", (params) =>
		commentsLock.run(async () => {
			const { agent, artifact } = commentedArtifact(params);
			const cp = store.agentPaths(agent.id);
			const question = openQuestion(cp, artifact.id, params.commentId);
			const text = checkReplyText(params.text);
			const { target, to, fallbackFrom } = commentRoute(agent, artifact);
			const replies = [...(question.replies ?? []), { id: "", author: ARTIFACT_REPLY_USER, text, at: "" }];
			const message = artifactFollowUpMessage({
				artifact,
				comment: { ...question, replies },
				standing: (blockId) => decisionStanding(cp, artifact, blockId),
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
			publishComment(agent.id, artifact.id, comment);
			return { comment, reply, to, delivery, messageId };
		}),
	);

	reg.register("artifact.reply", (params, h) =>
		commentsLock.run(() => {
			const thread = actingThread(h, params.agentId, undefined);
			const agent = agentOrThrow(thread.agentId);
			if (!isArtifactId(params.id)) throw invalidParams("id is not an artifact id");
			const cp = store.agentPaths(agent.id);
			const artifact = readArtifact(cp, params.id);
			if (!artifact) throw notFound(`artifact ${params.id}`);
			const { comment, reply } = addReply(cp, artifact.id, String(params.commentId ?? ""), {
				author: thread.id,
				text: params.text,
				...(params.proposal !== undefined ? { proposal: params.proposal } : {}),
			});
			publishComment(agent.id, artifact.id, comment, thread.id);
			return { comment, reply };
		}),
	);

	reg.register("artifact.resolveProposal", (params) =>
		commentsLock.run(() => {
			const { agent, artifact } = commentedArtifact(params);
			const result = resolveProposal(store.agentPaths(agent.id), artifact, params);
			publishComment(agent.id, artifact.id, result.comment);
			return result;
		}),
	);

	reg.register("output.add", (params, h) => {
		const fromChild = h.conn.role === "agent" || h.conn.role === "thread";
		if (!fromChild && !params.threadId) throw invalidParams("threadId is required");
		const thread = actingThread(h, undefined, params.threadId);
		const { path } = regularFile(params.path);
		const title =
			typeof params.title === "string" && params.title.trim() ? params.title.trim().slice(0, 200) : undefined;
		const file = addOutput(store.agentPaths(thread.agentId), {
			path,
			threadId: thread.id,
			kind: "file",
			...(title ? { title } : {}),
			time: new Date().toISOString(),
		});
		ctx.publish({ type: "output.added", agentId: thread.agentId, threadId: thread.id, file });
		return { file };
	});

	reg.register("output.list", (params, h) => {
		const agent = readable(h, params.agentId);
		const cp = store.agentPaths(agent.id);
		const indexed = readOutputs(cp);
		const all = [...indexed, ...legacyReports(cp, new Set(indexed.map((f) => f.path)))];
		const files = params.threadId ? all.filter((f) => f.threadId === params.threadId) : all;
		files.sort((a, b) => (a.time < b.time ? 1 : a.time > b.time ? -1 : 0));
		return { files: withFileState(files) };
	});

	return () => {
		offStarted();
		keeper.dispose();
		previews?.dispose();
	};
}

/** thread.report wrote a report: index it as the thread's output. */
export function indexReport(ctx: DaemonContext, thread: Thread, title: string, path: string): void {
	const file = addOutput(ctx.store.agentPaths(thread.agentId), {
		path,
		threadId: thread.id,
		kind: "report",
		title,
		time: new Date().toISOString(),
	});
	ctx.publish({ type: "output.added", agentId: thread.agentId, threadId: thread.id, file });
}
