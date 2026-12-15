/**
 * helmd's log: one line per record in `run/helmd.log` (and stderr when `echo` is set). Past
 * `maxBytes` (default 10 MB) the file is copied to `helmd.1.log` and truncated.
 */

import { appendFileSync } from "node:fs";
import { dirname } from "node:path";
import { ensureDir } from "../store/fs.ts";
import { redactText } from "./secrets/redact.ts";
import { fileSize, LOG_MAX_BYTES, rotateLogFile } from "../store/rotate.ts";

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
	/** Rotate the file past this size. Default `LOG_MAX_BYTES` (10 MB). */
	maxBytes?: number;
}

function format(level: LogLevel, scope: string, message: string, data: unknown): string {
	let line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} ${scope ? `[${scope}] ` : ""}${message}`;
	if (data !== undefined) {
		const detail = data instanceof Error ? (data.stack ?? data.message) : safeJson(data);
		line += ` ${detail}`;
	}
	return `${redactText(line)}\n`;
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
	return makeFileLogger(options, scope, { size: fileSize(options.path) });
}

/** Child loggers share `file`, the size count of the one log file. */
function makeFileLogger(options: FileLoggerOptions, scope: string, file: { size: number }): Logger {
	const maxBytes = options.maxBytes ?? LOG_MAX_BYTES;
	const write = (level: LogLevel, message: string, data: unknown): void => {
		if (level === "debug" && !options.debug) return;
		const line = format(level, scope, message, data);
		try {
			appendFileSync(options.path, line);
			file.size += Buffer.byteLength(line);
			// helmd's stderr also writes here (not counted), so check the real size before rotating.
			if (file.size > maxBytes) {
				rotateLogFile(options.path, maxBytes);
				file.size = fileSize(options.path);
			}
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
		child: (sub) => makeFileLogger(options, scope ? `${scope}:${sub}` : sub, file),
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
