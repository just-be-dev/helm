import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	capReadText,
	READ_MAX_CHARS,
	registerToolEconomy,
	resolveToolPath,
	unchangedChars,
	writeNudge,
} from "../../src/extension/tool-economy/index.ts";

const lines = (n: number, width = 60) =>
	Array.from({ length: n }, (_, i) => `line ${i + 1} `.padEnd(width, "x")).join("\n");

describe("read cap", () => {
	it("leaves a read under the cap alone", () => {
		assert.equal(capReadText(lines(10), undefined), undefined);
	});

	it("cuts at a line boundary and says where to continue", () => {
		const out = capReadText(lines(1000), undefined);
		assert.ok(out);
		assert.ok(out.length <= READ_MAX_CHARS, `${out.length}`);
		const m = /\[Showing lines 1-(\d+): Helm caps one read at 16 KB\. Use offset=(\d+) to continue/.exec(out);
		assert.ok(m, out.slice(-200));
		const end = Number(m[1]);
		assert.equal(Number(m[2]), end + 1);
		assert.ok(out.includes(`line ${end} `) && !out.includes(`line ${end + 1} `), "the last kept line is whole");
	});

	it("counts from the read's offset and keeps Pi's total line count", () => {
		const text = `${lines(1000)}\n\n[Showing lines 50-1049 of 3000. Use offset=1050 to continue.]`;
		const out = capReadText(text, 50);
		assert.ok(out);
		assert.match(out, /\[Showing lines 50-\d+ of 3000: Helm caps/);
		assert.ok(!out.includes("offset=1050"), "Pi's notice is replaced");
		const tail = capReadText(`${lines(1000)}\n\n[7 more lines in file. Use offset=1001 to continue.]`, undefined);
		assert.ok(tail && !tail.includes("7 more lines"));
	});

	it("never hides a first line longer than the cap", () => {
		assert.equal(capReadText("y".repeat(READ_MAX_CHARS * 2), undefined), undefined);
	});
});

describe("write nudge", () => {
	it("counts repeated lines once each, ignoring blank lines", () => {
		assert.equal(unchangedChars("a\na\n\nb", "a\na\na\n\nc"), 4);
	});

	it("nudges a rewrite that repeats most of an existing file", () => {
		const old = lines(100);
		const next = old.replace("line 50 ", "line fifty ");
		assert.match(writeNudge(old, next) ?? "", /Change existing files with `edit`/);
	});

	it("stays quiet for small files and real rewrites", () => {
		assert.equal(writeNudge("short\nfile", "short\nfile\nmore"), undefined);
		assert.equal(writeNudge(lines(100), lines(100, 70)), undefined, "every line changed");
	});

	it("resolves tool paths like the tools do", () => {
		assert.equal(resolveToolPath("a/b.ts", "/w"), "/w/a/b.ts");
		assert.equal(resolveToolPath("@/x", "/w"), "/x");
		assert.ok(resolveToolPath("~/f", "/w").endsWith("/f") && !resolveToolPath("~/f", "/w").startsWith("~"));
	});
});

describe("registerToolEconomy", () => {
	type Handler = (event: Record<string, unknown>, ctx: { cwd: string }) => unknown;
	const setup = () => {
		const handlers = new Map<string, Handler>();
		// SAFETY: registerToolEconomy only calls pi.on(name, handler).
		const pi = { on: (name: string, h: Handler) => handlers.set(name, h) } as unknown as Parameters<
			typeof registerToolEconomy
		>[0];
		registerToolEconomy(pi);
		return handlers;
	};

	it("caps a long read result and leaves errors and images alone", async () => {
		const h = setup();
		const result = h.get("tool_result");
		assert.ok(result);
		const read = (content: unknown[], isError = false) =>
			result({ toolName: "read", toolCallId: "r", input: { path: "f" }, content, isError }, { cwd: "/" });
		const out = (await read([{ type: "text", text: lines(1000) }])) as { content: { text: string }[] };
		assert.match(out.content[0]?.text ?? "", /Use offset=\d+ to continue/);
		assert.equal(await read([{ type: "text", text: lines(1000) }], true), undefined);
		assert.equal(await read([{ type: "image", data: "x", mimeType: "image/png" }]), undefined);
		assert.equal(await read([{ type: "text", text: "short" }]), undefined);
	});

	it("appends the nudge to a write that rewrote an existing file", async () => {
		const dir = mkdtempSync(join(tmpdir(), "helm-econ-"));
		try {
			const old = lines(100);
			writeFileSync(join(dir, "big.ts"), old);
			const h = setup();
			const call = h.get("tool_call");
			const result = h.get("tool_result");
			assert.ok(call && result);
			const next = old.replace("line 3 ", "line three ");
			const input = { path: "big.ts", content: next };
			await call({ toolName: "write", toolCallId: "w1", input }, { cwd: dir });
			writeFileSync(join(dir, "big.ts"), next); // the write itself
			const out = (await result(
				{ toolName: "write", toolCallId: "w1", input, content: [{ type: "text", text: "ok" }], isError: false },
				{ cwd: dir },
			)) as { content: { text: string }[] };
			assert.equal(out.content[0]?.text, "ok");
			assert.match(out.content[1]?.text ?? "", /\[Helm: this write replaced an existing file/);
			// A new file gets no note.
			const fresh = { path: "new.ts", content: next };
			await call({ toolName: "write", toolCallId: "w2", input: fresh }, { cwd: dir });
			const none = await result(
				{ toolName: "write", toolCallId: "w2", input: fresh, content: [{ type: "text", text: "ok" }], isError: false },
				{ cwd: dir },
			);
			assert.equal(none, undefined);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
