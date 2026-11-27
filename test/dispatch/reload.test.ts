import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { interpretEvent } from "../../src/extension/dispatch/events.ts";
import {
	announcesNewCode,
	DispatchReloader,
	LOADED_AT,
	RELOAD_COMMAND,
	RELOAD_STATUS_KEY,
	reloadDecision,
} from "../../src/extension/dispatch/reload.ts";
import { DispatchState } from "../../src/extension/dispatch/state.ts";
import type { DevReloadEvent } from "../../src/protocol/events.ts";

function reloadEvent(fields: Partial<DevReloadEvent> = {}): DevReloadEvent {
	return {
		type: "dev.reload",
		seq: 7,
		time: new Date(LOADED_AT + 1000).toISOString(),
		phase: "ready",
		from: "a".repeat(40),
		to: "b".repeat(40),
		parts: { daemon: false, extension: true, app: false, deps: false },
		text: "new code",
		...fields,
	};
}

/** Just what the reloader touches: commands, sendUserMessage, and a context with an editor. */
function fakePi() {
	const sent: { text: string; options: unknown }[] = [];
	const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
	const status = new Map<string, string | undefined>();
	const world = { idle: true, editor: "", reloads: 0 };
	const api = {
		registerCommand: (name: string, options: { handler: (args: string, ctx: unknown) => Promise<void> }) =>
			commands.set(name, options),
		sendUserMessage: (text: string, options: unknown) => sent.push({ text, options }),
	};
	const ctx = {
		hasUI: true,
		isIdle: () => world.idle,
		reload: async () => {
			world.reloads++;
		},
		ui: {
			getEditorText: () => world.editor,
			setStatus: (key: string, text: string | undefined) => status.set(key, text),
		},
	};
	return {
		// SAFETY: the reloader only calls registerCommand and sendUserMessage.
		api: api as unknown as ExtensionAPI,
		// SAFETY: the reloader reads only hasUI, isIdle, ui.getEditorText and ui.setStatus.
		ctx: ctx as unknown as ExtensionContext,
		sent,
		commands,
		status,
		world,
	};
}

describe("dispatch live reload", () => {
	it("decides: reload when idle with an empty editor; wait while busy or typing; never in the hosted Dispatch", () => {
		const base = { hosted: false, hasUI: true, idle: true, editorText: "" };
		assert.equal(reloadDecision(base), "reload");
		assert.equal(reloadDecision({ ...base, editorText: "  \n" }), "reload");
		assert.equal(reloadDecision({ ...base, idle: false }), "busy");
		assert.equal(reloadDecision({ ...base, editorText: "half a thought" }), "typing");
		assert.equal(reloadDecision({ ...base, hasUI: false }), "no-ui");
		assert.equal(reloadDecision({ ...base, hosted: true }), "hosted");
	});

	it("only reacts to newer extension code being ready", () => {
		assert.equal(announcesNewCode(reloadEvent()), true);
		assert.equal(announcesNewCode(reloadEvent({ time: new Date(LOADED_AT - 1000).toISOString() })), false);
		assert.equal(announcesNewCode(reloadEvent({ phase: "restart_pending" })), false);
		assert.equal(
			announcesNewCode(reloadEvent({ parts: { daemon: true, extension: false, app: true, deps: false } })),
			false,
		);
	});

	it("waits for the editor to empty, then runs /helm-reload, which reloads Pi", async () => {
		const pi = fakePi();
		const reloader = new DispatchReloader(pi.api, { ctx: () => pi.ctx, hosted: false });
		reloader.register();
		try {
			pi.world.editor = "half typed";
			reloader.onEvent(reloadEvent());
			assert.equal(reloader.isPending, true);
			assert.deepEqual(pi.sent, []);
			assert.match(pi.status.get(RELOAD_STATUS_KEY) ?? "", /editor is empty/);
			pi.world.editor = "";
			pi.world.idle = false;
			assert.equal(reloader.tryReload(), "busy");
			pi.world.idle = true;
			assert.equal(reloader.tryReload(), "reload");
			assert.deepEqual(pi.sent, [{ text: `/${RELOAD_COMMAND}`, options: { expandPromptTemplates: true } }]);
			assert.equal(pi.status.get(RELOAD_STATUS_KEY), undefined);
			assert.equal(reloader.isPending, false);
			await pi.commands.get(RELOAD_COMMAND)?.handler("", pi.ctx);
			assert.equal(pi.world.reloads, 1);
		} finally {
			reloader.stop();
		}
	});

	it("does not reload the hosted Dispatch (helmd restarts that one)", () => {
		const pi = fakePi();
		const reloader = new DispatchReloader(pi.api, { ctx: () => pi.ctx, hosted: true });
		reloader.onEvent(reloadEvent());
		assert.equal(reloader.isPending, false);
		assert.deepEqual(pi.sent, []);
	});

	it("shows failed installs and builds as warnings, and nothing for the other phases", () => {
		const state = new DispatchState();
		const failed = interpretEvent(
			reloadEvent({ phase: "app_failed", text: "The app did not build", error: "error[E0425]" }),
			state,
		);
		assert.equal(failed.length, 1);
		assert.equal(failed[0]?.type, "notice");
		assert.match(failed[0]?.details.text ?? "", /did not build[\s\S]*E0425/);
		assert.deepEqual(interpretEvent(reloadEvent({ phase: "restart_pending", seq: 8 }), state), []);
		assert.deepEqual(interpretEvent(reloadEvent({ seq: 9 }), state), []);
	});
});
