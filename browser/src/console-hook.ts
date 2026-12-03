/**
 * Runs in every page's main world at document_start (manifest `content_scripts`): keeps the last
 * console errors, uncaught exceptions and unhandled rejections in `window.__helmConsoleErrors`, so
 * the side panel can attach them to a message. It changes nothing else about the page.
 */

import type { ConsoleError } from "./context.ts";

declare global {
	interface Window {
		__helmConsoleErrors?: ConsoleError[];
	}
}

const KEEP = 20;

function text(value: unknown): string {
	if (value instanceof Error) return value.stack ?? `${value.name}: ${value.message}`;
	if (typeof value === "string") return value;
	try {
		return JSON.stringify(value) ?? String(value);
	} catch {
		return String(value);
	}
}

if (!window.__helmConsoleErrors) {
	const errors: ConsoleError[] = [];
	window.__helmConsoleErrors = errors;
	const push = (kind: string, message: string) => {
		errors.push({ kind, message: message.slice(0, 2000), time: Date.now() });
		if (errors.length > KEEP) errors.splice(0, errors.length - KEEP);
	};
	const original = console.error;
	console.error = function (this: Console, ...args: unknown[]) {
		push("error", args.map(text).join(" "));
		return original.apply(this, args);
	};
	window.addEventListener("error", (e) => {
		push("exception", e.error ? text(e.error) : `${e.message} (${e.filename}:${e.lineno})`);
	});
	window.addEventListener("unhandledrejection", (e) => push("rejection", text(e.reason)));
}
