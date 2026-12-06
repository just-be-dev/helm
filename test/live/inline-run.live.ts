/**
 * The inline command runner end to end (DESIGN.md "Proposed commands", "Inline runs"): a helmd
 * with fake Pi children, an agent proposing a command that prints colours and reads a password,
 * and the real Helm app (`app/target/release/helm-app`, headless, connected with
 * `HELM_APP_CONNECT=1`) clicking Run, typing the password into the card's terminal and pressing
 * Enter. The agent must get the "[helm] The user ran …" note with the output cleaned of escape
 * codes, and never the password. No model calls; skipped when the app is not built
 * (`mise run app:build`).
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import { tempHome, testEnv, waitFor } from "../helpers.ts";
import { boot } from "../supervisor/harness.ts";

const APP = join(import.meta.dirname, "../../app/target/release/helm-app");
const PASSWORD = "hunter2-s3cret";

describe("inline command runner", { skip: existsSync(APP) ? false : "app not built (mise run app:build)" }, () => {
	it("runs a proposed command in the app and tells the agent, without the password", async () => {
		// A short home: macOS's tmpdir (/var/folders/…/T) makes the run's
		// `<home>/run/commands/<id>-<hex>/pty.sock` longer than a Unix socket path may be (104 bytes).
		const { home, cleanup } = tempHome("helm-inline-", process.platform === "win32" ? undefined : "/tmp");
		const world = new FakePiWorld();
		const h = await boot(home, { world, clientRole: "cli", plugin: { commandPollMs: 50 } });
		try {
			await h.client.request("agent.create", { name: "Board", purpose: "p", firstMessage: "hi" });
			await waitFor(() => h.supervisor.thread("board-agent").state === "idle");
			const agent = await h.child("agent", "board-agent");
			const project = join(home, "project");
			mkdirSync(project);
			const command = [
				"printf '\\033[1;32mgreen and bold\\033[0m\\n'",
				'read -rs -p "Password: " pw; echo',
				// biome-ignore lint/suspicious/noTemplateCurlyInString: a shell parameter expansion
				'echo "got ${#pw} chars"',
				"exit 3",
			].join("\n");
			const { item } = await agent.request("command.propose", {
				command,
				why: "Check the inline runner",
				cwd: project,
				shell: "bash",
			});

			const at = 10;
			const script = [
				{ t: 2.5, type: "tap", key: `need-board-${item.id}-run` },
				{ t: 5.0, type: "type", text: PASSWORD },
				{ t: 6.0, type: "key", name: "Enter" },
			];
			const scriptPath = join(home, "script.json");
			writeFileSync(scriptPath, JSON.stringify(script));
			// HELM_INLINE_OUT keeps the app's last frame and element tree (a screenshot of the run).
			const keep = process.env.HELM_INLINE_OUT ?? home;
			mkdirSync(keep, { recursive: true });
			const snap = join(keep, "inline-run.png");
			const tree = join(keep, "inline-run-tree.json");
			const env = { ...testEnv(home), HELM_APP_CONNECT: "1", HELM_APP_RELOAD: "0" };
			const args = ["--realtime", "--script", scriptPath, "--snap", snap, "--tree", tree, "--at", String(at)];
			const out: string[] = [];
			const code = await new Promise<number | null>((resolve) => {
				const p = spawn(APP, args, { env, stdio: ["ignore", "pipe", "pipe"] });
				p.stdout.on("data", (d) => out.push(String(d)));
				p.stderr.on("data", (d) => out.push(String(d)));
				p.on("exit", resolve);
			});
			assert.equal(code, 0, out.join(""));

			const note = await waitFor(
				() =>
					world
						.live()
						.flatMap((c) => c.received.map((r) => r.text))
						.find((t) => t.startsWith("[helm] The user ran your proposed command")),
				5000,
			);
			process.stderr.write(`${note}\n`);
			assert.match(note, /in the Helm app, in .*: exit 3\./);
			assert.match(note, /green and bold/);
			assert.match(note, /^Password:$/m);
			assert.match(note, new RegExp(`got ${PASSWORD.length} chars`));
			assert.ok(!note.includes("\u001b"), "escape codes are cleaned");
			assert.ok(!note.includes(PASSWORD), "the password never reaches the agent");
			const shown = readFileSync(tree, "utf8");
			assert.ok(!shown.includes(PASSWORD), "the password is not on screen either");
		} finally {
			await h.close();
			cleanup();
		}
	});
});
