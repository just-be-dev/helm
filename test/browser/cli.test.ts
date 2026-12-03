/** `helm browser install|uninstall|status`: native host manifests and the wrapper, in a temp HOME. */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { EXTENSION_ID, NATIVE_HOST_NAME } from "../../src/browser/messages.ts";
import {
	browserInstall,
	browserStatus,
	browserUninstall,
	hostManifestPath,
	wrapperScript,
} from "../../src/cli/browser.ts";
import type { CliIO } from "../../src/cli/io.ts";
import { tempHome } from "../helpers.ts";

describe("helm browser", () => {
	let home: string;
	let cleanup: () => void;
	let io: CliIO;
	const support = () => join(home, "Library", "Application Support");

	beforeEach(() => {
		({ home, cleanup } = tempHome());
		io = {
			env: { HOME: home, HELM_HOME: join(home, "helm"), PATH: process.env.PATH },
			stdout: () => {},
			stderr: () => {},
			readStdin: async () => "",
		};
	});
	afterEach(() => cleanup());

	it("registers the host with Chrome always and other browsers only when present", async () => {
		mkdirSync(join(support(), "BraveSoftware", "Brave-Browser"), { recursive: true });
		const r = await browserInstall(io, { platform: "darwin", build: false });
		assert.deepEqual(
			r.manifests.map((m) => m.browser),
			["Google Chrome", "Brave"],
		);
		const chrome = hostManifestPath(join(support(), "Google", "Chrome"));
		const manifest = JSON.parse(readFileSync(chrome, "utf8"));
		assert.equal(manifest.name, NATIVE_HOST_NAME);
		assert.equal(manifest.type, "stdio");
		assert.equal(manifest.path, join(home, "helm", "browser", "native-host"));
		assert.deepEqual(manifest.allowed_origins, [`chrome-extension://${EXTENSION_ID}/`]);
		assert.ok(statSync(manifest.path).mode & 0o100, "wrapper is executable");
		const wrapper = readFileSync(manifest.path, "utf8");
		assert.ok(wrapper.includes(`export HELM_HOME='${join(home, "helm")}'`));
		assert.match(wrapper, /^unset HELM_ROLE HELM_TOKEN HELM_THREAD_ID HELM_CAPTAIN_ID HELM_SOCKET$/m);
		assert.equal(browserStatus(io, { platform: "darwin" }).manifests.length, 2);

		const { removed } = browserUninstall(io, { platform: "darwin" });
		assert.equal(removed.length, 3);
		assert.ok(!existsSync(chrome));
		assert.ok(!existsSync(join(home, "helm", "browser")));
	});

	it("quotes paths in the wrapper", () => {
		const s = wrapperScript({ node: "/n o/node", entry: "/it's/main.ts", env: { HELM_HOME: "/h" } });
		assert.ok(s.includes("NODE='/n o/node'"));
		assert.ok(s.includes(`exec "$NODE" '/it'\\''s/main.ts' "$@"`));
	});
});
