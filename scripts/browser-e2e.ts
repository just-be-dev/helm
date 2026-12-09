/**
 * End-to-end smoke test of the browser extension, with no paid model calls and nothing outside a
 * temp dir: a test helmd on a FakePiWorld (agent "Site" owning a temp project dir), a dev server
 * started from that dir, Chrome for Testing (headless) with the unpacked extension and the native
 * host registered in its temp profile, and helmd's hosted Orchestrator played by a stand-in for the
 * Orchestrator extension (test/browser/fake-dispatch.ts) that routes to the matched agent. It opens
 * the page and the side panel (as a tab), checks the panel shows the dev server's agent as a hint
 * ("Looks like: Acme site"), picks an element with the mouse, sends a message, checks that it reached
 * Orchestrator as the user's message with the `[browser]` block and the hint, and waits for the
 * routing label and the agent's reply in the panel. Then it types `@d`, picks Docs from the
 * completion list with the keyboard and sends: Orchestrator routes it to Docs by the mention. Last, it
 * rebuilds the extension in place (a new build id) and checks both update paths: "Reload now" in the
 * open panel (the draft survives, the "updated" note shows), and a reload on its own once the panel
 * closes. The extension is loaded with Extensions.loadUnpacked in Developer mode, as in the user's
 * Chrome: an extension from --load-extension does not come back from chrome.runtime.reload().
 * Screenshots go to the out dir.
 *
 *   node scripts/browser-e2e.ts [--chrome path] [--out dir] [--headed] [--keep]
 */

import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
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
	readonly targetId: string;
	constructor(cdp: Cdp, sessionId: string, targetId = "") {
		this.cdp = cdp;
		this.sessionId = sessionId;
		this.targetId = targetId;
	}
	/** Close the tab (from the browser session: the tab's own session may never answer). */
	async close(): Promise<void> {
		await this.cdp.send("Target.closeTarget", { targetId: this.targetId }).catch(() => undefined);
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
	const tab = new Tab(cdp, String(sessionId), String(targetId));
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
<dialog id="cal"><h2>Calendar settings</h2><button id="cal-save">Save calendar</button></dialog>
<div id="pop" popover="manual"><button id="pop-ok">Popover OK</button></div>
<shadow-modal id="sm"></shadow-modal>
<script>console.error("Failed to load /api/plan: 500")</script>
<script>
customElements.define("shadow-modal", class extends HTMLElement {
	open() {
		const root = this.attachShadow({ mode: "open" });
		root.innerHTML = '<div style="position:fixed;inset:0;background:rgba(0,0,0,.4);z-index:999"><div style="background:#fff;margin:120px auto;width:300px;padding:20px"><button class="confirm">Shadow confirm</button></div></div>';
	}
});
</script>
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
	// "cli": helmd's hosted Orchestrator does not start beside a terminal Orchestrator.
	const h = await boot(home, { world, clientRole: "cli", plugins: [dispatchHostPlugin({ extensionPath: null })] });
	const dispatch = fakeDispatch(h.client, {
		agentReply: () => "Done: the Save button is now the brand violet (#6d5dfc) and bold, in src/Form.tsx.",
	});
	world.respond = (input) => dispatch.respond(input);
	try {
		const projectDir = join(home, "acme-site");
		mkdirSync(projectDir);
		writeFileSync(join(projectDir, "index.html"), TEST_PAGE);
		await h.client.request("agent.create", { name: "Acme site", purpose: "the Acme web app", projectDir });
		await h.client.request("agent.create", { name: "Docs", purpose: "the docs site" });
		const site = (await h.client.request("agent.list", {})).agents
			.map((c) => c.agent)
			.find((c) => c.name === "Acme site");
		assert.ok(site, "agent created");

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
				// Loaded below with Extensions.loadUnpacked, like "Load unpacked": an extension from
				// --load-extension does not come back from chrome.runtime.reload().
				"--enable-unsafe-extension-debugging",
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
		const chromeLog = join(out, "chrome.log");
		writeFileSync(chromeLog, "");
		chromeProc.stderr?.on("data", (d: Buffer) => appendFileSync(chromeLog, d));
		const portFile = join(profile, "DevToolsActivePort");
		await waitFor(() => existsSync(portFile) && readFileSync(portFile, "utf8").includes("\n"), 20_000);
		const [port, path] = readFileSync(portFile, "utf8").trim().split("\n");
		cdp = await Cdp.connect(`ws://127.0.0.1:${port}${path}`);
		const loaded = await cdp.send("Extensions.loadUnpacked", { path: extDir });
		assert.equal(loaded.id, EXTENSION_ID, "the extension's id (fixed by its key)");
		// Developer mode on, as in the user's Chrome (needed to load unpacked): without it Chrome
		// disables an unpacked extension when it reloads itself.
		const extensionsPage = await openTab(cdp, "chrome://extensions/", 800, 600);
		await extensionsPage.until("!!chrome.developerPrivate", "chrome://extensions");
		await extensionsPage.eval("chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true })");
		await extensionsPage.close();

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
		assert.equal(await panel.eval<number>("document.querySelectorAll('select').length"), 0, "no agent picker");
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

		// Orchestrator got it as the user's message, and its router sent it to the hinted agent.
		await waitFor(() => dispatch.routed.length > 0, 10_000);
		const text = dispatch.routed[0]?.text ?? "";
		assert.equal(dispatch.routed[0]?.agentId, site.id, "routed by the hint");
		assert.ok(text.startsWith("The save button looks disabled. Make it the brand violet and bold.\n\n"), text);
		assert.ok(text.includes("\n[browser] Sent from the Helm browser extension, about this page:\n"), text);
		assert.ok(text.includes(`- URL: ${pageUrl}`), text);
		assert.ok(text.includes(`- Origin: ${pageUrl.slice(0, -1)}`), text);
		assert.ok(
			/- Matched agent \(hint\): Acme site \[acme-site\], by dev server cwd \S*\/acme-site \(port \d+\)/.test(text),
			text,
		);
		assert.ok(text.includes("1. `#save`"), text);
		assert.ok(text.includes('text: "Save changes"'), text);
		assert.ok(text.includes("Failed to load /api/plan: 500"), text);
		const message = await h.event("agent.message", (e) => e.agentId === site.id && /save button/.test(e.text ?? ""));
		assert.equal(message.text, text, "the agent gets the whole message");
		console.log(`Orchestrator received:\n${text}\n`);

		await panel.until("document.querySelectorAll('.msg.agent').length > 0", "the agent's reply in the panel", 20_000);
		await panel.until("document.querySelectorAll('.msg.pending').length === 0", "the sent message to settle");
		await panel.until(
			"document.querySelector('.msg.user .route')?.textContent === '→ Acme site'",
			"the routing label",
			10_000,
		);
		await panel.screenshot(join(out, "panel-after-reply.png"));

		await modalStep(page, panel, out);
		await commentStep(page, panel, dispatch, site.id, out);
		await mentionStep(panel, dispatch, h, out);
		await reloadStep(cdp, panel, extDir, out);
		console.log(`ok: browser extension E2E passed (screenshots in ${out})`);
	} finally {
		cdp?.close();
		// Wait for the processes to go (up to 5 s): Chrome writes its profile while it exits.
		await Promise.all(
			children.map(
				(c) =>
					new Promise<void>((done) => {
						if (c.exitCode !== null || c.signalCode !== null) return done();
						c.once("exit", () => done());
						setTimeout(done, 5000).unref();
						c.kill();
					}),
			),
		);
		// Chrome's helper processes may keep its stderr open after it exits.
		for (const c of children) c.stderr?.destroy();
		await h.close();
		if (flag("--keep")) console.log(`kept ${home}`);
		else cleanup();
	}
}

/**
 * Pick inside top-layer and shadow-DOM modals: a `<dialog>` opened with showModal(), a popover and a
 * modal in a shadow root. Each pick must land on the element inside (not the page under it), the
 * dialog must stay open, and the picker's UI must be in the top layer above it.
 */
async function modalStep(page: Tab, panel: Tab, out: string) {
	const cases = [
		{
			open: "document.getElementById('cal').showModal()",
			find: "document.getElementById('cal-save')",
			selector: "#cal-save",
			text: "Save calendar",
		},
		{
			open: "document.getElementById('pop').showPopover()",
			find: "document.getElementById('pop-ok')",
			selector: "#pop-ok",
			text: "Popover OK",
		},
		{
			open: "document.getElementById('sm').open()",
			find: "document.getElementById('sm').shadowRoot.querySelector('.confirm')",
			selector: "#sm >>> ",
			text: "Shadow confirm",
		},
	];
	for (const [i, c] of cases.entries()) {
		await page.eval(c.open);
		await panel.eval("document.getElementById('pick').click()");
		await page.until("!!document.querySelector('helm-picker')", "the picker");
		if (i === 0) {
			assert.ok(
				await page.eval<boolean>("document.querySelector('helm-picker').matches(':popover-open')"),
				"picker UI in the top layer",
			);
			assert.ok(
				await page.eval<boolean>("!!document.querySelector('#cal > helm-picker')"),
				"picker UI inside the modal",
			);
		}
		const p = await page.eval<{ x: number; y: number }>(
			`(() => { const r = ${c.find}.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`,
		);
		await page.mouse("mouseMoved", p.x, p.y);
		await page.mouse("mousePressed", p.x, p.y);
		await page.mouse("mouseReleased", p.x, p.y);
		if (i === 0) await page.screenshot(join(out, "picker-dialog.png"));
		await page.send("Input.dispatchKeyEvent", {
			type: "keyDown",
			key: "Enter",
			code: "Enter",
			windowsVirtualKeyCode: 13,
		});
		await page.until("!document.querySelector('helm-picker')", "the picker to close");
		await panel.until(`document.querySelectorAll('#picked .pill').length === ${i + 1}`, `the pick in case ${i + 1}`);
		const title = await panel.eval<string>("[...document.querySelectorAll('#picked .pill')].at(-1).title");
		assert.ok(title.startsWith(c.selector) && title.endsWith(`\n${c.text}`), `case ${i + 1}: ${title}`);
		console.log(`modal pick ${i + 1}: ${title.replace("\n", " | ")}`);
		if (i === 0) {
			assert.ok(await page.eval<boolean>("document.getElementById('cal').open"), "the dialog stayed open");
			await page.eval("document.getElementById('cal').close()");
		}
		if (i === 1) await page.eval("document.getElementById('pop').hidePopover()");
	}
	await page.eval("document.getElementById('sm').remove()");
	await panel.eval(
		"document.querySelectorAll('#picked .pill button').forEach(() => document.querySelector('#picked .pill button')?.click())",
	);
	await panel.until("document.querySelectorAll('#picked .pill').length === 0", "the picks to clear");
}

type Harness = Awaited<ReturnType<typeof boot>>;

/**
 * Highlight text on the page: the comment bubble opens; a letter starts the comment, Enter sends it
 * through the panel, with the highlighted text in the block, and the bubble says "Sent" and closes.
 * A selection inside a text field gets no bubble.
 */
async function commentStep(
	page: Tab,
	panel: Tab,
	dispatch: ReturnType<typeof fakeDispatch>,
	siteId: string,
	out: string,
) {
	await page.send("Page.bringToFront");
	const shiftUp = () =>
		page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Shift", code: "ShiftLeft", windowsVirtualKeyCode: 16 });
	// The panel injects the page script when it loads the tab; wait until a selection gets a bubble.
	const start = Date.now();
	for (;;) {
		await page.eval("(getSelection().selectAllChildren(document.querySelector('h1')), true)");
		await shiftUp();
		if (
			await page.eval<boolean>("new Promise((r) => setTimeout(() => r(!!document.querySelector('helm-comment')), 200))")
		)
			break;
		if (Date.now() - start > 10_000) throw new Error("timed out waiting for the comment bubble");
	}
	assert.equal(
		await page.eval<boolean>("document.querySelector('helm-comment').matches(':popover-open')"),
		true,
		"bubble in the top layer",
	);
	await page.screenshot(join(out, "comment-bubble.png"));
	await key(page, "R", "KeyR", 82);
	await page.send("Input.insertText", { text: "Rename this to Your account" });
	const before = dispatch.routed.length;
	await key(page, "Enter", "Enter", 13);
	await waitFor(() => dispatch.routed.length > before, 10_000);
	const sent = dispatch.routed[before];
	assert.ok(sent?.text.startsWith("Rename this to Your account\n\n[browser]"), sent?.text);
	assert.ok(
		sent?.text.includes('Text they highlighted (their comment is about it):\n   "Account settings"'),
		sent?.text,
	);
	assert.equal(sent?.agentId, siteId, "routed by the page's hint, like Send");
	await page.until("!document.querySelector('helm-comment')", "the bubble to close after Sent");
	await panel.until(
		"[...document.querySelectorAll('.msg.user')].at(-1)?.textContent.includes('Rename this to Your account')",
		"the comment in the panel's feed",
	);
	// Text fields keep their own selection: no bubble.
	await page.eval("(document.getElementById('name').focus(), document.getElementById('name').select(), true)");
	await shiftUp();
	assert.equal(
		await page.eval<boolean>("new Promise((r) => setTimeout(() => r(!!document.querySelector('helm-comment')), 300))"),
		false,
		"no bubble in an input",
	);
	console.log("ok: a comment on highlighted text reached Orchestrator");
}

async function key(tab: Tab, key: string, code = key, keyCode = 0): Promise<void> {
	await tab.send("Input.dispatchKeyEvent", { type: "keyDown", key, code, windowsVirtualKeyCode: keyCode });
	await tab.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: keyCode });
}

/** Type `@`, pick Docs from the list with the keyboard, send: Orchestrator routes it to Docs by the mention. */
async function mentionStep(panel: Tab, dispatch: ReturnType<typeof fakeDispatch>, h: Harness, out: string) {
	const docs = (await h.client.request("agent.list", {})).agents.find((c) => c.agent.name === "Docs")?.agent;
	assert.ok(docs);
	await panel.send("Page.bringToFront");
	await panel.eval("document.getElementById('input').focus()");
	await panel.send("Input.insertText", { text: "@" });
	await panel.until("document.querySelectorAll('#mentions .mention').length === 2", "the agent list after @");
	const all = await panel.eval<string[]>(
		"[...document.querySelectorAll('#mentions .mention')].map((e) => e.dataset.handle)",
	);
	assert.deepEqual([...all].sort(), ["acme-site", "docs"], "every agent after a bare @");
	await panel.send("Input.insertText", { text: "d" });
	await panel.until(
		"document.querySelector('#mentions .mention.active')?.dataset.handle === 'docs'",
		"Docs first for @d",
	);
	await panel.screenshot(join(out, "panel-mention-list.png"));
	// ↓ then ↑ comes back to the first row; Tab inserts it.
	await key(panel, "ArrowDown", "ArrowDown", 40);
	await key(panel, "ArrowUp", "ArrowUp", 38);
	await key(panel, "Tab", "Tab", 9);
	await panel.until("document.getElementById('input').value === '@docs '", "the inserted mention");
	assert.equal(await panel.eval<boolean>("document.getElementById('mentions').hidden"), true, "the list closed");
	await panel.send("Input.insertText", { text: "add the new pricing page to the docs" });
	await panel.until("document.getElementById('address').textContent === '→ Docs'", "the address hint");
	await panel.screenshot(join(out, "panel-mention-addressed.png"));
	const before = dispatch.routed.length;
	await key(panel, "Enter", "Enter", 13);
	await waitFor(() => dispatch.routed.length > before, 10_000);
	const sent = dispatch.routed[before];
	assert.ok(sent?.text.startsWith("@docs add the new pricing page to the docs\n\n[browser]"), sent?.text);
	assert.equal(sent?.agentId, docs.id, "routed by the mention, not the page's agent");
	await panel.until(
		"[...document.querySelectorAll('.msg.user')].at(-1)?.querySelector('.route')?.textContent === '→ Docs'",
		"→ Docs",
		10_000,
	);
	console.log("ok: @docs reached Orchestrator and went to Docs");
}

async function workerId(cdp: Cdp): Promise<string | undefined> {
	const url = `chrome-extension://${EXTENSION_ID}/background.js`;
	const { targetInfos } = (await cdp.send("Target.getTargets")) as {
		targetInfos: Array<{ targetId: string; type: string; url: string }>;
	};
	return targetInfos.find((i) => i.type === "service_worker" && i.url === url)?.targetId;
}

async function workerTarget(cdp: Cdp): Promise<Tab> {
	const targetId = await workerId(cdp);
	assert.ok(targetId, "the extension's service worker");
	const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
	const tab = new Tab(cdp, String(sessionId));
	await tab.send("Runtime.enable");
	return tab;
}

/** The extension reloaded: its service worker runs build `id`. */
async function workerRuns(cdp: Cdp, id: string): Promise<void> {
	let seen = "";
	for (const deadline = Date.now() + 15_000; Date.now() < deadline; ) {
		// A worker that is shutting down may never answer: give each try a second.
		seen = await Promise.race([
			workerTarget(cdp).then((w) => w.eval<string>("'(' + globalThis.helmBuildId + ')'")),
			new Promise<string>((r) => setTimeout(() => r("no answer"), 1000)),
		]).catch((e: Error) => e.message);
		if (seen.includes(`(${id})`)) return;
		await new Promise((r) => setTimeout(r, 200));
	}
	const { targetInfos } = (await cdp.send("Target.getTargets")) as {
		targetInfos: Array<{ type: string; url: string }>;
	};
	throw new Error(
		`the extension did not reload to ${id} (worker: ${seen}; targets: ${targetInfos.map((t) => `${t.type} ${t.url}`).join(", ")})`,
	);
}

const buildId = (dir: string) =>
	(JSON.parse(readFileSync(join(dir, "build.json"), "utf8")) as { buildId: string }).buildId;

/**
 * A new build on disk (another build id): with the panel open the extension offers "Reload now" and
 * keeps the draft through the reload; with the panel closed it reloads by itself.
 */
async function reloadStep(cdp: Cdp, panel: Tab, extDir: string, out: string) {
	const first = buildId(extDir);
	assert.equal(await panel.eval<string>("document.documentElement.dataset.build"), first);
	await buildExtension(extDir, { salt: "e2e-reload-1" });
	const second = buildId(extDir);
	assert.notEqual(second, first);
	await panel.eval("document.getElementById('input').focus()");
	await panel.send("Input.insertText", { text: "a draft that survives the update" });
	await (await workerTarget(cdp)).eval("helmCheckForUpdate()");
	await panel.until("document.getElementById('notice-action').textContent === 'Reload now'", "the update notice");
	await panel.screenshot(join(out, "panel-update-ready.png"));
	await panel.eval("document.getElementById('notice-action').click()");
	await workerRuns(cdp, second);

	const reopen = async (what: string) => {
		for (const deadline = Date.now() + 15_000; ; ) {
			const p = await openTab(cdp, `chrome-extension://${EXTENSION_ID}/sidepanel.html`, 400, 720);
			const build = await p
				.until<string>("!!chrome.storage && document.documentElement.dataset.build", "the panel", 3000)
				.catch(() => undefined);
			if (build === what) return p;
			await p.close();
			if (Date.now() > deadline) throw new Error(`the extension did not reload to ${what} (panel shows ${build})`);
			await new Promise((r) => setTimeout(r, 500));
		}
	};
	const updated = await reopen(second);
	await updated
		.until("document.getElementById('input').value === 'a draft that survives the update'", "the draft")
		.catch(async (error) => {
			const seen = await updated.eval<string>(
				"chrome.storage.local.get(null).then((s) => JSON.stringify(s) + ' | input: ' + document.getElementById('input').value)",
			);
			throw new Error(`${(error as Error).message}; ${seen}`);
		});
	await updated.until(
		`document.getElementById('notice-text').textContent.includes('${first} → ${second}')`,
		"the updated note",
	);
	await updated.screenshot(join(out, "panel-updated.png"));
	console.log(`ok: reloaded ${first} → ${second} from the panel`);

	// Closing the panel lets the worker reload on its own.
	await buildExtension(extDir, { salt: "e2e-reload-2" });
	const third = buildId(extDir);
	console.log("closing the panel");
	await updated.close();
	await workerRuns(cdp, third);
	const last = await reopen(third);
	await last.close();
	console.log(`ok: reloaded ${second} → ${third} once the panel closed`);
}

await main();
