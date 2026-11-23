/**
 * helmd's log: one line per record in `run/helmd.log` (and stderr when `echo` is set).
 */

import { appendFileSync } from "node:fs";
import { dirname } from "node:path";
import { ensureDir } from "../store/fs.ts";

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface Logger {
	debug(message: string, data?: unknown): void;
	info(message: string, data?: unknown): void;
	warn(message: string, data?: unknown): void;
	error(message: string, data?: unknown): void;
	/** A logger that prefixes every message, e.g. `log.child("supervisor")`. */
	child(scope: string): Logger;
}

export interface FileLoggerOptions {
	path: string;
	echo?: boolean;
	debug?: boolean;
}

function format(level: LogLevel, scope: string, message: string, data: unknown): string {
	let line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} ${scope ? `[${scope}] ` : ""}${message}`;
	if (data !== undefined) {
		const detail = data instanceof Error ? (data.stack ?? data.message) : safeJson(data);
		line += ` ${detail}`;
	}
	return `${line}\n`;
}

function safeJson(value: unknown): string {
	try {
		return JSON.stringify(value);
	} catch {
		return String(value);
	}
}

export function createFileLogger(options: FileLoggerOptions, scope = ""): Logger {
	ensureDir(dirname(options.path));
	const write = (level: LogLevel, message: string, data: unknown): void => {
		if (level === "debug" && !options.debug) return;
		const line = format(level, scope, message, data);
		try {
			appendFileSync(options.path, line);
		} catch {
			// logging must never crash helmd
		}
		if (options.echo) process.stderr.write(line);
	};
	return {
		debug: (m, d) => write("debug", m, d),
		info: (m, d) => write("info", m, d),
		warn: (m, d) => write("warn", m, d),
		error: (m, d) => write("error", m, d),
		child: (sub) => createFileLogger(options, scope ? `${scope}:${sub}` : sub),
	};
}

/** A logger that keeps records in memory (tests). */
export function createMemoryLogger(): Logger & { lines: string[] } {
	const lines: string[] = [];
	const make = (scope: string): Logger => {
		const write = (level: LogLevel, message: string, data: unknown): void => {
			lines.push(format(level, scope, message, data).trimEnd());
		};
		return {
			debug: (m, d) => write("debug", m, d),
			info: (m, d) => write("info", m, d),
			warn: (m, d) => write("warn", m, d),
			error: (m, d) => write("error", m, d),
			child: (sub) => make(scope ? `${scope}:${sub}` : sub),
		};
	};
	return Object.assign(make(""), { lines });
}
