/**
 * `artifact.*` and `output.*` (docs/DESIGN.md "Artifacts"): published artifacts and the files a
 * captain's threads produced. Part of the supervisor plugin because a crew thread's artifacts are
 * listed in its next report to the captain.
 */

import { readFileSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import {
	ARTIFACT_LIMITS,
	type Artifact,
	artifactLink,
	isArtifactId,
	type OutputFile,
} from "../../protocol/artifacts.ts";
import { ErrorCode, forbidden, HelmError, invalidParams, notFound } from "../../protocol/errors.ts";
import type { Captain, Thread } from "../../protocol/model.ts";
import {
	addOutput,
	artifactVersionPath,
	legacyReports,
	listArtifacts,
	publishArtifact,
	readArtifact,
	readArtifactText,
	readOutputs,
	withFileState,
} from "../../store/artifacts.ts";
import type { DaemonContext } from "../context.ts";
import type { HandlerContext } from "../registry.ts";
import type { Supervisor } from "./supervisor.ts";

export function registerArtifactHandlers(ctx: DaemonContext, sup: Supervisor): void {
	const store = ctx.store;
	const reg = ctx.handlers;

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
		});
		const link = artifactLink(captain.id, published.artifact.id);
		addOutput(cp, outputOfArtifact(captain, published.artifact, thread.id));
		if (thread.role === "crew") sup.noteArtifact(thread.id, published.artifact.title, link, published.version.version);
		ctx.publish({
			type: "artifact.published",
			captainId: captain.id,
			threadId: thread.id,
			artifact: published.artifact,
			version: published.version,
			link,
		});
		return { artifact: published.artifact, version: published.version, link };
	});

	reg.register("artifact.list", (params, h) => {
		const captain = readable(h, params.captainId);
		let artifacts = listArtifacts(store.captainPaths(captain.id));
		if (params.threadId) artifacts = artifacts.filter((a) => a.versions.some((v) => v.threadId === params.threadId));
		return { artifacts };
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
		return {
			artifact,
			version,
			path: artifactVersionPath(cp, artifact, version),
			...(text !== undefined ? { text } : {}),
		};
	});

	reg.register("output.add", (params, h) => {
		const agent = h.conn.role === "captain" || h.conn.role === "crew";
		if (!agent && !params.threadId) throw invalidParams("threadId is required");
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
