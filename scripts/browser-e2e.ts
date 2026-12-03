/**
 * End-to-end smoke test of the browser extension, with no paid model calls and nothing outside a
 * temp dir: a test helmd on a FakePiWorld (captain "Site" owning a temp project dir), a dev server
 * started from that dir, Chrome for Testing (headless) with the unpacked extension and the native
 * host registered in its temp profile, and helmd's hosted Dispatch played by a stand-in for the
 * Dispatch extension (test/browser/fake-dispatch.ts) that routes to the matched captain. It opens
 * the page and the side panel (as a tab), checks the panel shows the dev server's captain as a hint
 * ("Looks like: Acme site"), picks an element with the mouse, sends a message, checks that it reached
 * Dispatch as the user's message with the `[browser]` block and the hint, and waits for the
 * routing label and the captain's reply in the panel. Screenshots go to the out dir.
 *
 *   node scripts/browser-e2e.ts [--chrome path] [--out dir] [--headed] [--keep]
 */

import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { EXTENSION_ID, NATIVE_HOST_NAME } from "../src/browser/messages.ts";
import { hostEntryPath, hostManifest, wrapperScript } from "../src/cli/browser.ts";
import { dispatchHostPlugin } from "../src/daemon/dispatch-host/index.ts";
import { FakePiWorld } from "../src/pi-child/fake.ts";
import { fakeDispatch } from "../test/browser/fake-dispatch.ts";
import { tempHome, waitFor } from "../test/helpers.ts";
import { boot } from "../test/supervisor/harness.ts";
import { buildExtension } from "./browser-build.ts";

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const option = (name: string) => {
	const i = args.indexOf(name);
	return i >= 0 ? args[i + 1] : undefined;
};

/** Chrome for Testing or Chromium: branded Chrome ignores --load-extension since 137. */
function findChrome(): string {
	const explicit = option("--chrome") ?? process.env.HELM_E2E_CHROME;
	if (explicit) return explicit;
	const roots = [
		join(homedir(), ".cache", "puppeteer", "chrome"),
		join(homedir(), "Library", "Caches", "ms-playwright"),
	];
	for (const root of roots) {
		if (!existsSync(root)) continue;
		for (const version of readdirSync(root).sort().reverse()) {
			for (const sub of ["chrome-mac-arm64", "chrome-mac-x64", "chrome-mac"]) {
				for (const app of ["Google Chrome for Testing.app", "Chromium.app"]) {
					const name = app.replace(".app", "");
					const bin = join(root, version, sub, app, "Contents", "MacOS", name);
					if (existsSync(bin)) return bin;
				}
			}
			const linux = join(root, version, "chrome-linux64", "chrome");
			if (existsSync(linux)) return linux;
		}
	}
	throw new Error("no Chrome for Testing found: npx @puppeteer/browsers install chrome@stable, or pass --chrome");
}

// --- a minimal CDP client (Node's global WebSocket) ---

type CdpMessage = {
	id?: number;
	method?: string;
	params?: Record<string, unknown>;
	sessionId?: string;
	result?: Record<string, unknown>;
	error?: { message: string };
};

class Cdp {
	private nextId = 1;
	private readonly pending = new Map<
		number,
		{ resolve: (r: Record<string, unknown>) => void; reject: (e: Error) => void }
	>();
	private readonly listeners: Array<(m: CdpMessage) => void> = [];
	private readonly ws: WebSocket;
	private constructor(ws: WebSocket) {
		this.ws = ws;
		ws.addEventListener("message", (e) => {
			const m = JSON.parse(String(e.data)) as CdpMessage;
			if (m.id !== undefined) {
				const p = this.pending.get(m.id);
				this.pending.delete(m.id);
				if (m.error) p?.reject(new Error(m.error.message));
				else p?.resolve(m.result ?? {});
			} else for (const l of this.listeners) l(m);
		});
	}
	static async connect(url: string): Promise<Cdp> {
		const ws = new WebSocket(url);
		await new Promise((res, rej) => {
			ws.addEventListener("open", res, { once: true });
			ws.addEventListener("error", rej, { once: true });
		});
		return new Cdp(ws);
	}
	send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Record<string, unknown>> {
		const id = this.nextId++;
		return new Promise((resolve, reject) => {
			this.pending.set(id, { resolve, reject });
			this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
		});
	}
	on(listener: (m: CdpMessage) => void): void {
		this.listeners.push(listener);
	}
	close(): void {
		this.ws.close();
	}
}

class Tab {
	private readonly cdp: Cdp;
	readonly sessionId: string;
	constructor(cdp: Cdp, sessionId: string) {
		this.cdp = cdp;
		this.sessionId = sessionId;
	}
	send(method: string, params: Record<string, unknown> = {}) {
		return this.cdp.send(method, params, this.sessionId);
	}
	async eval<T>(expression: string): Promise<T> {
		const r = await this.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
		const details = r.exceptionDetails as { exception?: { description?: string }; text?: string } | undefined;
		if (details) throw new Error(`${expression}: ${details.exception?.description ?? details.text}`);
		return (r.result as { value: T }).value;
	}
	async until<T>(expression: string, what: string, timeoutMs = 15_000): Promise<T> {
		const start = Date.now();
		for (;;) {
			const v = await this.eval<T>(expression).catch(() => undefined);
			if (v) return v;
			if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
			await new Promise((r) => setTimeout(r, 100));
		}
	}
	async screenshot(path: string): Promise<void> {
		const r = await this.send("Page.captureScreenshot", { format: "png" });
		writeFileSync(path, Buffer.from(String(r.data), "base64"));
		console.log(`screenshot: ${path}`);
	}
	async mouse(type: "mouseMoved" | "mousePressed" | "mouseReleased", x: number, y: number): Promise<void> {
		await this.send("Input.dispatchMouseEvent", {
			type,
			x,
			y,
			button: type === "mouseMoved" ? "none" : "left",
			clickCount: 1,
		});
	}
}

async function openTab(cdp: Cdp, url: string, width: number, height: number): Promise<Tab> {
	const { targetId } = await cdp.send("Target.createTarget", { url, newWindow: true, width, height });
	const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
	const tab = new Tab(cdp, String(sessionId));
	await tab.send("Page.enable");
	await tab.send("Runtime.enable");
	await tab.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 2, mobile: false });
	return tab;
}

const TEST_PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><title>Acme · Settings</title>
<style>
body{font:15px/1.5 -apple-system,BlinkMacSystemFont,sans-serif;margin:0;background:#f6f7fb;color:#1f2330}
header{background:#1f2330;color:#fff;padding:14px 28px;font-weight:700}
main{max-width:560px;margin:32px auto;background:#fff;border-radius:12px;padding:24px 28px;box-shadow:0 2px 12px rgba(0,0,0,.06)}
h1{font-size:22px;margin:0 0 16px} label{display:block;margin:12px 0 4px;color:#555}
input{width:100%;padding:8px 10px;border:1px solid #ccd;border-radius:6px;font:inherit;box-sizing:border-box}
.actions{margin-top:20px;display:flex;gap:10px}
.btn{padding:9px 18px;border-radius:8px;border:0;font:inherit;cursor:pointer}
.btn.primary{background:#e5e7eb;color:#9ca3af}
.btn.ghost{background:none;color:#555}
</style></head>
<body><header>Acme</header>
<main><h1>Account settings</h1>
<label for="name">Display name</label><input id="name" value="Ada Lovelace">
<label for="email">Email</label><input id="email" value="ada@example.com">
<div class="actions"><button id="save" class="btn primary">Save changes</button><button class="btn ghost" data-testid="cancel">Cancel</button></div>
</main>
<script>console.error("Failed to load /api/plan: 500")</script>
</body></html>`;

function startPageServer(dir: string): Promise<{ port: number; child: ChildProcess }> {
	const code = `const http=require("node:http"),fs=require("node:fs");
const s=http.createServer((q,r)=>{r.setHeader("content-type","text/html");r.end(fs.readFileSync("index.html"))});
s.listen(0,"127.0.0.1",()=>console.log(s.address().port));`;
	const child = spawn(process.execPath, ["-e", code], { cwd: dir, stdio: ["ignore", "pipe", "inherit"] });
	return new Promise((res, rej) => {
		child.stdout?.once("data", (d: Buffer) => res({ port: Number(d.toString().trim()), child }));
		child.once("error", rej);
	});
}

async function main(): Promise<void> {
	const out = resolve(option("--out") ?? join(tmpdir(), "helm-browser-e2e"));
	mkdirSync(out, { recursive: true });
	const chrome = findChrome();
	const { home, cleanup } = tempHome("hbe-");
	const children: ChildProcess[] = [];
	let cdp: Cdp | undefined;
	const world = new FakePiWorld();
	// "cli": helmd's hosted Dispatch does not start beside a terminal Dispatch.
	const h = await boot(home, { world, clientRole: "cli", plugins: [dispatchHostPlugin({ extensionPath: null })] });
	const dispatch = fakeDispatch(h.client, {
		captainReply: () => "Done: the Save button is now the brand violet (#6d5dfc) and bold, in src/Form.tsx.",
	});
	world.respond = (input) => dispatch.respond(input);
	try {
		const projectDir = join(home, "acme-site");
		mkdirSync(projectDir);
		writeFileSync(join(projectDir, "index.html"), TEST_PAGE);
		await h.client.request("captain.create", { name: "Acme site", purpose: "the Acme web app", projectDir });
		await h.client.request("captain.create", { name: "Docs", purpose: "the docs site" });
		const site = (await h.client.request("captain.list", {})).captains
			.map((c) => c.captain)
			.find((c) => c.name === "Acme site");
		assert.ok(site, "captain created");

		const server = await startPageServer(projectDir);
		children.push(server.child);
		const pageUrl = `http://localhost:${server.port}/`;

		const extDir = await buildExtension(join(home, "extension"));
		const profile = join(home, "chrome-profile");
		const wrapper = join(home, "browser", "native-host");
		mkdirSync(join(home, "browser"), { recursive: true });
		writeFileSync(wrapper, wrapperScript({ node: process.execPath, entry: hostEntryPath(), env: { HELM_HOME: home } }));
		chmodSync(wrapper, 0o755);
		// Chrome reads user-level native host manifests from <user-data-dir>/NativeMessagingHosts.
		mkdirSync(join(profile, "NativeMessagingHosts"), { recursive: true });
		writeFileSync(
			join(profile, "NativeMessagingHosts", `${NATIVE_HOST_NAME}.json`),
			JSON.stringify(hostManifest(wrapper)),
		);

		const chromeProc = spawn(
			chrome,
			[
				...(flag("--headed") ? [] : ["--headless=new"]),
				`--user-data-dir=${profile}`,
				`--load-extension=${extDir}`,
				`--disable-extensions-except=${extDir}`,
				"--remote-debugging-port=0",
				"--no-first-run",
				"--no-default-browser-check",
				"--disable-search-engine-choice-screen",
				"about:blank",
			],
			{
				stdio: ["ignore", "ignore", "pipe"],
				// No HELM_* from this process: the host must reach the test helmd only.
				env: Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("HELM_"))),
			},
		);
		children.push(chromeProc);
		const portFile = join(profile, "DevToolsActivePort");
		await waitFor(() => existsSync(portFile) && readFileSync(portFile, "utf8").includes("\n"), 20_000);
		const [port, path] = readFileSync(portFile, "utf8").trim().split("\n");
		cdp = await Cdp.connect(`ws://127.0.0.1:${port}${path}`);

		const page = await openTab(cdp, pageUrl, 1100, 720);
		await page.until("document.readyState === 'complete'", "the test page");
		const panel = await openTab(cdp, `chrome-extension://${EXTENSION_ID}/sidepanel.html`, 400, 720);
		console.log("waiting for the panel to connect and match…");
		await panel.until("document.getElementById('status').textContent === 'connected'", "the native host to connect");
		await panel
			.until("document.getElementById('match-line').textContent.startsWith('Looks like: Acme site')", "the match hint")
			.catch(async (error) => {
				const state = await panel.eval<string>(
					"[document.getElementById('match-line').textContent, document.getElementById('error').textContent, document.body.innerText.slice(0, 400)].join(' | ')",
				);
				throw new Error(`${(error as Error).message}; panel: ${state}`);
			});
		assert.equal(await panel.eval<number>("document.querySelectorAll('select').length"), 0, "no captain picker");
		console.log(`match: ${await panel.eval<string>("document.getElementById('match-line').textContent")}`);

		// Pick the Save button, hover the Cancel button for the screenshot, then press Enter.
		await panel.eval("document.getElementById('pick').click()");
		await page.until("!!document.querySelector('helm-picker')", "the picker");
		const box = await page.eval<{ x: number; y: number }>(
			"(() => { const r = document.getElementById('save').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()",
		);
		await page.mouse("mouseMoved", box.x, box.y);
		await page.mouse("mousePressed", box.x, box.y);
		await page.mouse("mouseReleased", box.x, box.y);
		const cancel = await page.eval<{ x: number; y: number }>(
			"(() => { const r = document.querySelector('[data-testid=cancel]').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()",
		);
		await page.mouse("mouseMoved", cancel.x, cancel.y);
		await page.screenshot(join(out, "picker.png"));
		await page.send("Input.dispatchKeyEvent", {
			type: "keyDown",
			key: "Enter",
			code: "Enter",
			windowsVirtualKeyCode: 13,
		});
		await page.until("!document.querySelector('helm-picker')", "the picker to close");
		await panel.until("document.querySelectorAll('#picked .pill').length === 1", "the picked element in the panel");
		await panel.eval(
			"document.getElementById('input').value = 'The save button looks disabled. Make it the brand violet and bold.'",
		);
		await panel.screenshot(join(out, "panel-before-send.png"));
		await panel.eval("document.getElementById('send').click()");

		// Dispatch got it as the user's message, and its router sent it to the hinted captain.
		await waitFor(() => dispatch.routed.length > 0, 10_000);
		const text = dispatch.routed[0]?.text ?? "";
		assert.equal(dispatch.routed[0]?.captainId, site.id, "routed by the hint");
		assert.ok(text.startsWith("The save button looks disabled. Make it the brand violet and bold.\n\n"), text);
		assert.ok(text.includes("\n[browser] Sent from the Helm browser extension, about this page:\n"), text);
		assert.ok(text.includes(`- URL: ${pageUrl}`), text);
		assert.ok(text.includes(`- Origin: ${pageUrl.slice(0, -1)}`), text);
		assert.ok(
			/- Matched captain \(hint\): Acme site \[acme-site\], by dev server cwd \S*\/acme-site \(port \d+\)/.test(text),
			text,
		);
		assert.ok(text.includes("1. `#save`"), text);
		assert.ok(text.includes('text: "Save changes"'), text);
		assert.ok(text.includes("Failed to load /api/plan: 500"), text);
		const message = await h.event(
			"captain.message",
			(e) => e.captainId === site.id && /save button/.test(e.text ?? ""),
		);
		assert.equal(message.text, text, "the captain gets the whole message");
		console.log(`Dispatch received:\n${text}\n`);

		await panel.until(
			"document.querySelectorAll('.msg.captain').length > 0",
			"the captain's reply in the panel",
			20_000,
		);
		await panel.until("document.querySelectorAll('.msg.pending').length === 0", "the sent message to settle");
		await panel.until(
			"document.querySelector('.msg.user .route')?.textContent === '→ Acme site'",
			"the routing label",
			10_000,
		);
		await panel.screenshot(join(out, "panel-after-reply.png"));
		console.log(`ok: browser extension E2E passed (screenshots in ${out})`);
	} finally {
		cdp?.close();
		for (const c of children) c.kill();
		await h.close();
		if (flag("--keep")) console.log(`kept ${home}`);
		else cleanup();
	}
}

await main();
