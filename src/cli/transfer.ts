/**
 * Files between the user's machines (docs/DESIGN.md "Machine-to-machine transfer"):
 *
 *   helm send <path> <machine>   offer a file or directory to another machine (a directory under
 *                                ~/.helm/voices/ goes as a voice)
 *   helm inbox [--all]           offers to this machine (open ones; --all: every transfer, both ways)
 *   helm accept <id> [--replace] fetch an offer (a voice that exists here needs --replace)
 *   helm dismiss <id>            reject an offer
 *
 * `helm send` also sends messages to agents: it is a transfer when its first argument is a path
 * that exists and either contains a `/` or is followed by exactly one word (the machine).
 */

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { formatLocalTime } from "../protocol/time.ts";
import { formatBytes, type TransferEntry, type TransferOffer } from "../protocol/transfer.ts";
import { type CliIO, printJson } from "./io.ts";
import { withClient } from "./machines.ts";

/** Whether `helm send <args>` means a file transfer rather than a message to an agent. */
export function isTransferSend(args: string[], cwd = process.cwd()): boolean {
	const positional = args.filter((a) => !a.startsWith("-"));
	if (positional.length !== 2 || args.some((a) => a.startsWith("-") && a !== "--json")) return false;
	const [path] = positional as [string, string];
	if (!existsSync(resolve(cwd, path))) return false;
	return path.includes("/") || path === "." || path === "..";
}

export async function sendFileCommand(io: CliIO, path: string, to: string, options: { json?: boolean } = {}) {
	const abs = resolve(process.cwd(), path);
	const result = await withClient(io, (client) => client.request("transfer.send", { path: abs, to }));
	if (options.json) {
		printJson(io, result);
		return 0;
	}
	const o = result.offer;
	io.stdout(`Offered ${describe(o)} to ${o.to} (${result.id}). It shows up there with: helm inbox\n`);
	return 0;
}

export async function inboxCommand(io: CliIO, options: { json?: boolean; all?: boolean } = {}) {
	const result = await withClient(io, (client) =>
		client.request("transfer.list", options.all ? {} : { direction: "in" }),
	);
	const transfers = options.all
		? result.transfers
		: result.transfers.filter(
				(t) => t.offer.status === "offered" || t.offer.status === "failed" || t.offer.status === "accepted",
			);
	if (options.json) {
		printJson(io, { ...result, transfers });
		return 0;
	}
	if (result.sidecar && result.sidecar !== "ready") io.stdout(`helm-iroh: ${result.sidecar}\n`);
	if (transfers.length === 0) {
		io.stdout(options.all ? "No transfers.\n" : "Nothing waiting. (--all shows past and outgoing transfers)\n");
		return 0;
	}
	for (const t of transfers) io.stdout(`${formatEntry(t)}\n`);
	return 0;
}

export async function acceptCommand(io: CliIO, id: string, options: { json?: boolean; replace?: boolean } = {}) {
	const result = await withClient(io, (client) =>
		client.request("transfer.accept", { id, ...(options.replace ? { replace: true } : {}) }),
	);
	if (options.json) {
		printJson(io, result);
		return 0;
	}
	io.stdout(`Fetching ${describe(result.offer)}; helm inbox --all shows when it lands.\n`);
	return 0;
}

export async function dismissCommand(io: CliIO, id: string, options: { json?: boolean } = {}) {
	const result = await withClient(io, (client) => client.request("transfer.reject", { id }));
	if (options.json) {
		printJson(io, result);
		return 0;
	}
	io.stdout(`Dismissed ${describe(result.offer)}.\n`);
	return 0;
}

function describe(o: TransferOffer): string {
	const what = o.kind === "voice" ? `voice ${o.name}` : o.name;
	const count = o.files.length === 1 ? "1 file" : `${o.files.length} files`;
	return `${what} (${count}, ${formatBytes(o.size)})`;
}

export function formatEntry(t: TransferEntry): string {
	const o = t.offer;
	const peer = t.direction === "in" ? `from ${o.fromName ?? o.from}` : `to ${o.to}`;
	const lines = [`${o.id}  ${o.status.padEnd(8)}  ${describe(o)} ${peer}`];
	if (o.landedAt) lines.push(`  in ${formatLocalTime(o.landedAt)}`);
	if (o.error) lines.push(`  error: ${o.error}`);
	if (t.direction === "in" && o.status === "offered") lines.push(`  helm accept ${o.id}`);
	return lines.join("\n");
}
