/**
 * The captains → agents / crew → threads codemod (scripts/rename-agents.ts) and the grep guard
 * that keeps the old words from coming back (docs/design/agents-rename.md, stage 6 turns it on).
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { describe, it } from "node:test";
import { lex, mapIdent, mapPath, mapWord, transform } from "../../scripts/rename-agents.ts";

describe("rename codemod: words", () => {
	it("maps captain to agent, case-preserving, in every identifier style", () => {
		const cases: Record<string, string> = {
			captain: "agent",
			captains: "agents",
			Captain: "Agent",
			CAPTAIN: "AGENT",
			captainId: "agentId",
			CaptainInfo: "AgentInfo",
			HELM_CAPTAIN_ID: "HELM_AGENT_ID",
			captain_id: "agent_id",
			askCaptain: "askAgent",
			"board-captain": "board-agent",
			"captain.list": "agent.list",
			"./captain-names.ts": "./agent-names.ts",
		};
		for (const [from, to] of Object.entries(cases)) assert.equal(mapWord(from), to, from);
	});

	it("maps crew to thread and never makes threadThread", () => {
		const cases: Record<string, string> = {
			crew: "thread",
			Crew: "Thread",
			crewModels: "threadModels",
			CrewModelPolicy: "ThreadModelPolicy",
			"crew.ask": "thread.ask",
			crewThread: "workThread",
			crewThreads: "workThreads",
			crew_threads: "work_threads",
			CrewThread: "Thread",
			maxCrewPerCaptain: "maxThreadsPerAgent",
			"CREW.md": "THREADS.md",
		};
		for (const [from, to] of Object.entries(cases)) assert.equal(mapWord(from), to, from);
	});

	it("leaves words that only contain the letters alone", () => {
		for (const w of ["screw", "crewed", "Screwdriver", "agent", "thread", "constructor", "toString"])
			assert.equal(mapWord(w), w);
	});

	it("renames a crew variable to workThread but a crew property to thread", () => {
		assert.equal(mapIdent("crew"), "workThread");
		assert.equal(
			transform("const crew = config.models.crew; f({ crew: 1 }, a ? crew : b);", "ts"),
			"const workThread = config.models.thread; f({ thread: 1 }, a ? workThread : b);",
		);
	});

	it("moves paths segment by segment", () => {
		assert.equal(mapPath("src/extension/crew/tools.ts"), "src/extension/thread/tools.ts");
		assert.equal(mapPath("app/src/captain_settings.rs"), "app/src/agent_settings.rs");
	});
});

describe("rename codemod: tokens", () => {
	it("lexes back to the same source", () => {
		const src = 'const a = `x${b ? "c" : `d${e}`}f`; // captain\nconst r = /captain\\//u; /* crew */ x / 2;';
		assert.equal(
			lex(src, "ts")
				.map((s) => s.text)
				.join(""),
			src,
		);
	});

	it("renames identifiers and wire strings, not prose or tool names", () => {
		const src = [
			'const captainId = "captain";',
			'call("captain.list", { role: "crew" });',
			'const msg = "the captain uses crew_start and captainId";',
			"const tool = `ask_captain`;",
			"const id = `${x}-captain`;",
			"const re = /captain/u;",
			"// a captain and its crew",
		].join("\n");
		assert.equal(
			transform(src, "ts"),
			[
				'const agentId = "agent";',
				'call("agent.list", { role: "thread" });',
				'const msg = "the captain uses crew_start and agentId";',
				"const tool = `ask_captain`;",
				"const id = `${x}-agent`;",
				"const re = /captain/u;",
				"// an agent and its crew",
			].join("\n"),
		);
	});

	it("handles Rust strings, raw strings, lifetimes and inline format args", () => {
		const src =
			'fn f<\'a>(captain_id: &\'a str) -> String { format!("{captain_id} for the captain", ) + r#"{"captainId":1}"# }';
		assert.equal(
			transform(src, "rust"),
			'fn f<\'a>(agent_id: &\'a str) -> String { format!("{agent_id} for the captain", ) + r#"{"agentId":1}"# }',
		);
	});
});

/** Files that may say "captain" or "crew" after the rename: the compatibility code and the rename's own notes. */
const GUARD_ALLOW = [
	/^docs\/design\/agents-rename\.md$/,
	/^scripts\/rename-agents\.ts$/,
	/^test\/rename\//,
	/^src\/store\/migrate-agents\.ts$/,
	/^src\/protocol\/legacy\.ts$/,
	/^test\/store\/migrate-agents\.test\.ts$/,
	/^test\/protocol\/legacy\.test\.ts$/,
	/^test\/fixtures\/(legacy-home|protocol-v1)\//,
];

describe("rename guard", () => {
	it("no captain outside the allow-list", { skip: "turned on in stage 6 of docs/design/agents-rename.md" }, () => {
		const out = execFileSync("git", ["grep", "-il", "captain", "--", "src", "test", "app/src", "scripts", "docs"], {
			encoding: "utf8",
		});
		const offenders = out
			.split("\n")
			.filter(Boolean)
			.filter((f) => !GUARD_ALLOW.some((re) => re.test(f)));
		assert.deepEqual(offenders, []);
	});
});
