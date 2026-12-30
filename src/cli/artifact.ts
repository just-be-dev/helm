/** `helm artifact list <agent>` and `helm artifact show <agent> <id>`: published artifacts, videos included. */

import type { Artifact, ArtifactGetResult, ArtifactVersion } from "../protocol/artifacts.ts";
import { formatLocalTime } from "../protocol/time.ts";
import { resolveAgent } from "./commands.ts";
import { CliError, type CliIO, connectCli, printJson } from "./io.ts";

function mib(bytes: number): string {
	return bytes >= 1024 * 1024
		? `${(bytes / 1024 / 1024).toFixed(1)} MiB`
		: `${Math.max(1, Math.round(bytes / 1024))} KiB`;
}

/** `0:42.5 · 30 fps · 1920x1080 · h264 · 3 scenes`, or "" for other kinds. */
export function videoFacts(v: ArtifactVersion): string {
	const info = v.video;
	if (v.kind !== "video" || !info) return "";
	const parts: string[] = [];
	if (info.durationSeconds !== undefined) {
		const s = info.durationSeconds;
		parts.push(`${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, "0")}`);
	}
	if (info.fps !== undefined) parts.push(`${info.fps} fps`);
	if (info.width !== undefined && info.height !== undefined) parts.push(`${info.width}x${info.height}`);
	if (info.codec) parts.push(info.codec);
	if (info.scenes?.length) parts.push(`${info.scenes.length} scene${info.scenes.length === 1 ? "" : "s"}`);
	if (info.transcript?.length)
		parts.push(`${info.transcript.length} transcript line${info.transcript.length === 1 ? "" : "s"}`);
	return parts.join(" · ");
}

export function formatArtifactList(artifacts: readonly Artifact[]): string {
	if (artifacts.length === 0) return "No artifacts.";
	return artifacts
		.map((a) => {
			const latest = a.versions[a.versions.length - 1];
			const facts = latest ? [mib(latest.bytes), videoFacts(latest)].filter(Boolean).join(" · ") : "";
			return `${a.id}  ${a.kind}  v${a.version}  ${a.title}${facts ? `  (${facts})` : ""}  ${formatLocalTime(a.updatedAt)}`;
		})
		.join("\n");
}

export function formatArtifact(r: ArtifactGetResult, dir: string): string {
	const v = r.version;
	const lines = [
		`${r.artifact.title}`,
		`${r.artifact.id} · ${v.kind} · v${v.version} of ${r.artifact.version} · ${mib(v.bytes)} · ${v.mimeType} · by ${v.threadId} · ${formatLocalTime(v.createdAt)}`,
		`file: ${r.path}`,
	];
	if (v.note) lines.push(`note: ${v.note}`);
	if (v.kind === "video") {
		const facts = videoFacts(v);
		lines.push(facts ? `video: ${facts}` : "video: no probe facts (ffprobe was not available)");
		if (v.video?.poster) lines.push(`poster: ${dir}/${v.video.poster}`);
		for (const s of v.video?.scenes ?? []) {
			const src = s.source ? `  ${s.source.file}${s.source.line ? `:${s.source.line}` : ""}` : "";
			lines.push(`  scene ${s.id}  ${s.start}s–${s.end}s  ${s.name}${src}`);
		}
		if (v.video?.transcript?.length) lines.push("transcript:");
		for (const t of v.video?.transcript ?? []) {
			const tags = [t.kind, t.scene, t.speaker].filter(Boolean).join(", ");
			lines.push(`  ${t.start}s–${t.end}s${tags ? `  (${tags})` : ""}  ${t.text}`);
		}
	} else if (r.text !== undefined) lines.push("", r.text);
	return lines.join("\n");
}

export async function artifactCommand(
	io: CliIO,
	sub: string | undefined,
	args: string[],
	opts: { json: boolean },
): Promise<number> {
	const usage = "usage: helm artifact list <agent> | helm artifact show <agent> <id> [version] [--json]";
	if (sub !== "list" && sub !== "show") throw new CliError(usage);
	const [agentRef, id, versionArg] = args;
	if (!agentRef || (sub === "show" && !id)) throw new CliError(usage);
	const client = await connectCli(io);
	try {
		const { agents } = await client.request("agent.list", { includeArchived: true });
		const agentId = resolveAgent(agents, agentRef).agent.id;
		if (sub === "list") {
			const result = await client.request("artifact.list", { agentId });
			if (opts.json) printJson(io, result);
			else io.stdout(formatArtifactList(result.artifacts));
			return 0;
		}
		let version: number | undefined;
		if (versionArg !== undefined) {
			version = Number(versionArg.replace(/^v/, ""));
			if (!Number.isInteger(version) || version < 1) throw new CliError("version must be a number (2 or v2)");
		}
		const result = await client.request("artifact.get", {
			agentId,
			id: id as string,
			...(version !== undefined ? { version } : {}),
		});
		if (opts.json) printJson(io, result);
		else io.stdout(formatArtifact(result, result.path.replace(/\/[^/]+$/, "")));
		return 0;
	} finally {
		await client.close();
	}
}
