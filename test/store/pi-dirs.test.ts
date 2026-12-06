import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { helmPaths } from "../../src/store/paths.ts";
import {
	dispatchPiInput,
	gcPiDirs,
	leasePiDir,
	PI_DIR_MARKER,
	piChildEnv,
	planChildPiDir,
	userPiAgentDir,
} from "../../src/store/pi-dirs.ts";
import { tempHome } from "../helpers.ts";

describe("generated Pi agent directories", () => {
	let home: string;
	let cleanup: () => void;
	let userDir: string;
	let env: NodeJS.ProcessEnv;

	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-pidir-"));
		userDir = join(home, "pi-agent");
		mkdirSync(join(userDir, "extensions"), { recursive: true });
		writeFileSync(join(userDir, "auth.json"), "{}");
		writeFileSync(join(userDir, "mcp-auth.json"), "{}");
		writeFileSync(join(userDir, "settings.json"), "{}");
		writeFileSync(
			join(userDir, "mcp.json"),
			JSON.stringify({ mcpServers: { sesh: { command: "seshd" }, linear: { url: "https://l/mcp" } } }),
		);
		env = { PI_CODING_AGENT_DIR: userDir };
	});
	afterEach(() => cleanup());

	it("no layer that changes anything: Pi's own directory, nothing written", () => {
		const paths = helmPaths(home, env);
		const result = piChildEnv(paths, { helm: {}, agent: { disable: [] }, env });
		assert.deepEqual(result.env, {});
		assert.equal(result.dir, undefined);
		assert.equal(existsSync(join(home, "pi-dirs")), false);
	});

	it("writes the merged mcp.json, links everything else, and the same config gives the same dir", () => {
		const paths = helmPaths(home, env);
		const result = piChildEnv(paths, { helm: { disable: ["sesh"] }, env });
		const dir = result.dir as string;
		assert.equal(result.env.PI_CODING_AGENT_DIR, dir);
		const mcp = JSON.parse(readFileSync(join(dir, "mcp.json"), "utf8"));
		assert.equal(mcp.mcpServers.sesh.enabled, false);
		assert.equal(lstatSync(join(dir, "mcp.json")).isSymbolicLink(), false);
		for (const name of ["auth.json", "mcp-auth.json", "settings.json", "extensions"]) {
			assert.equal(lstatSync(join(dir, name)).isSymbolicLink(), true, name);
			assert.equal(readlinkSync(join(dir, name)), join(userDir, name));
		}
		assert.equal(JSON.parse(readFileSync(join(dir, PI_DIR_MARKER), "utf8")).base, userDir);
		// trust.json does not exist yet: a dangling link, so Pi's first write lands in the user's dir.
		assert.equal(readlinkSync(join(dir, "trust.json")), join(userDir, "trust.json"));
		writeFileSync(join(dir, "trust.json"), "{}");
		assert.equal(readFileSync(join(userDir, "trust.json"), "utf8"), "{}");
		assert.equal(piChildEnv(paths, { helm: { disable: ["sesh"] }, env }).dir, dir, "content-addressed");
		const other = piChildEnv(paths, { helm: { disable: ["sesh"] }, agent: { disable: ["linear"] }, env }).dir;
		assert.notEqual(other, dir);
		assert.equal(planChildPiDir(paths, dispatchPiInput({ disable: ["sesh"] }, env)).dir, dir, "Dispatch shares it");
	});

	it("a helmd started inside a generated directory layers over the user's base, not over it", () => {
		const paths = helmPaths(home, env);
		const dir = piChildEnv(paths, { helm: { disable: ["sesh"] }, env }).dir as string;
		assert.equal(userPiAgentDir({ PI_CODING_AGENT_DIR: dir }), userDir);
		const nested = { PI_CODING_AGENT_DIR: dir };
		assert.equal(planChildPiDir(paths, { helm: { disable: ["sesh"] }, env: nested }).dir, dir);
	});

	it("a broken user mcp.json is left to Pi: no overlay, a warning", () => {
		writeFileSync(join(userDir, "mcp.json"), "{nope");
		const result = piChildEnv(helmPaths(home, env), { helm: { disable: ["sesh"] }, env });
		assert.equal(result.dir, undefined);
		assert.match(result.warnings[0] ?? "", /cannot be parsed/);
	});

	it("gc keeps kept, leased and recent directories and removes the rest", () => {
		const paths = helmPaths(home, env);
		const a = piChildEnv(paths, { helm: { disable: ["sesh"] }, env }).dir as string;
		const b = piChildEnv(paths, { helm: { disable: ["linear"] }, env }).dir as string;
		const c = piChildEnv(paths, { agent: { only: [] }, env }).dir as string;
		const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
		for (const d of [a, b, c]) utimesSync(d, old, old);
		assert.deepEqual(gcPiDirs(paths, { graceMs: 60_000 * 60 * 25 * 365 }), [], "within grace");
		const release = leasePiDir(b);
		const removed = gcPiDirs(paths, { keep: new Set([a]) });
		assert.deepEqual(removed, [c]);
		assert.equal(existsSync(join(userDir, "auth.json")), true, "links removed, not their targets");
		release();
		assert.deepEqual(gcPiDirs(paths, { keep: new Set([a]) }), [b]);
	});
});
