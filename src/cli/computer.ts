/**
 * `helm computer`: computer use through cua-driver (docs/DESIGN.md "Computer use").
 * - `status`: cua-driver's install and macOS grants, who holds the screen, which agents have it.
 * - `enable <agent>` / `disable <agent>`: add or remove the `computer` MCP server for an agent.
 * - `stop`: end the screen lease and run `cua-driver revoke --all` (the app's Stop chip).
 */

import type { ComputerStatusResult } from "../protocol/computer.ts";
import { resolveAgent } from "./commands.ts";
import { type CliIO, CliError, connectCli, printJson } from "./io.ts";

export const COMPUTER_USAGE = "helm computer status | enable <agent> | disable <agent> | stop [--json]";

function hhmm(iso: string): string {
	return new Date(iso).toTimeString().slice(0, 5);
}

export function formatComputerStatus(s: ComputerStatusResult): string {
	const lines: string[] = [];
	const d = s.driver;
	if (d) {
		if (!d.installed) lines.push(`cua-driver: not installed (Helm is tested with ${s.pinnedVersion})`);
		else {
			lines.push(`cua-driver: ${d.version ?? "installed"} at ${d.path}`);
			const grant = (v: boolean | undefined) => (v === undefined ? "unknown" : v ? "granted" : "missing");
			if (d.accessibility !== undefined || d.screenRecording !== undefined)
				lines.push(`  Accessibility: ${grant(d.accessibility)}, Screen Recording: ${grant(d.screenRecording)}`);
		}
		lines.push(d.ready ? "  ready" : `  not ready: ${d.problem ?? "unknown"}`);
		if (!d.ready) {
			lines.push("  set up (you run it once):");
			const setup = d.installed && d.path ? `${d.path} permissions grant` : s.installCommand;
			for (const l of setup.split("\n")) lines.push(`    ${l}`);
		}
	}
	lines.push(
		s.lease
			? `Screen: ${s.lease.threadName ?? s.lease.threadId} (${s.lease.threadId}) until ${hhmm(s.lease.expiresAt)}`
			: "Screen: free",
	);
	for (const p of s.pending) lines.push(`  waiting for your approval: ${p.threadId} (item ${p.itemId})`);
	lines.push(
		`Enabled for: ${s.enabledFor.length > 0 ? s.enabledFor.join(", ") : "no agent (helm computer enable <agent>)"}`,
	);
	return `${lines.join("\n")}\n`;
}

export async function computerCommand(
	io: CliIO,
	action: string | undefined,
	args: string[],
	opts: { json: boolean },
): Promise<number> {
	const client = await connectCli(io);
	try {
		switch (action ?? "status") {
			case "status": {
				if (args.length > 0) throw new CliError(`usage: ${COMPUTER_USAGE}`);
				const status = await client.request("computer.status", { driver: true });
				if (opts.json) printJson(io, status);
				else io.stdout(formatComputerStatus(status));
				return status.driver?.ready === false ? 1 : 0;
			}
			case "enable":
			case "disable": {
				const [ref, ...extra] = args;
				if (!ref || extra.length > 0) throw new CliError(`usage: ${COMPUTER_USAGE}`);
				const { agents } = await client.request("agent.list", {});
				const agent = resolveAgent(agents, ref).agent;
				const r = await client.request("computer.enable", { agentId: agent.id, enabled: action === "enable" });
				if (opts.json) printJson(io, r);
				else if (r.enabled) {
					io.stdout(
						`Computer use is on for ${agent.id}: its threads get the \`computer\` tools from their next run. Each use still asks you first.\n`,
					);
					if (!r.driver.ready)
						io.stdout(
							`cua-driver is not ready (${r.driver.problem ?? "?"}); \`helm computer status\` shows the setup.\n`,
						);
				} else io.stdout(`Computer use is off for ${agent.id}.\n`);
				return 0;
			}
			case "stop": {
				if (args.length > 0) throw new CliError(`usage: ${COMPUTER_USAGE}`);
				const r = await client.request("computer.stop", {});
				if (opts.json) printJson(io, r);
				else {
					io.stdout(r.lease ? `Stopped ${r.lease.threadId}'s computer use.\n` : "No thread was using the computer.\n");
					io.stdout(r.revoked ? "cua-driver: sessions revoked.\n" : `cua-driver: revoke failed (${r.error ?? "?"}).\n`);
				}
				return 0;
			}
			default:
				throw new CliError(`usage: ${COMPUTER_USAGE}`);
		}
	} finally {
		await client.close();
	}
}
