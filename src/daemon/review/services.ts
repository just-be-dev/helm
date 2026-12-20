/**
 * `services` blocks in a review guide's markdown (and markdown artifacts): one change that
 * crosses processes, traced as numbered messages between participants, each with the state it
 * changes. The app draws it statically: participant columns, one numbered row per message with an
 * arrow from its sender to its receiver, and the state deltas in a column beside it.
 *
 * ````md
 * ```services [Create a thread from the app]
 * participant app "Helm app"
 * participant helmd
 * participant pi "pi child"
 * participant store
 * app -> helmd: thread.create [[src/daemon/threads.ts#createThread]]
 *   store.tasks: +helm-12
 * helmd -> pi: spawn(worktree)
 * pi --> helmd: ready
 *   helmd.threads: helm-12 running
 * ```
 * ````
 *
 * - `participant <id> ["Label"]` (or `service`): the columns, in order.
 * - `<from> -> <to>: <label> [[path#symbol]]`: a message (`-->` a reply, drawn fainter); an
 *   optional `1.` before it is ignored, the app numbers the rows itself.
 * - `<participant>.<key>: <change>` (or `= <value>`) under a message: a state delta of that step.
 * - `%%` starts a comment line.
 *
 * helmd resolves each message's refs with the refs in the prose (`refs.ts`), and warns the author
 * about lines it cannot read, unknown participants and blocks too big for the review panel;
 * nothing here refuses the guide.
 */

import type { RefUse } from "./refs.ts";

/** Participants a block keeps to; more columns do not fit the review panel. */
export const SERVICES_MAX_PARTICIPANTS = 5;
/** Messages a block keeps to one scenario. */
export const SERVICES_MAX_MESSAGES = 15;

export interface ServicesParticipant {
	id: string;
	label: string;
}

export interface ServicesDelta {
	/** The participant whose state it is (the part before the first `.`), when declared. */
	owner?: string;
	/** `store.tasks` */
	key: string;
	/** `+helm-12` */
	change: string;
}

export interface ServicesMessage {
	from: string;
	to: string;
	label: string;
	/** `-->`: a reply. */
	reply: boolean;
	refs: string[];
	deltas: ServicesDelta[];
}

export interface ServicesBlock {
	title?: string;
	participants: ServicesParticipant[];
	messages: ServicesMessage[];
	/** What the author should fix: lines not read, unknown participants, sizes. */
	issues: string[];
}

const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const REF = /\[\[([^\]\n]+)\]\]/g;
const PARTICIPANT = /^(?:participant|service)\s+([^\s"[]+)\s*(?:"([^"]*)")?\s*(?:\[\[[^\]\n]*\]\])?\s*$/;
const MESSAGE = /^(?:\d+[.)]\s+)?([^\s:]+?)\s*(-->|->)\s*([^\s:]+)\s*:\s*(.*)$/;
const DELTA = /^([A-Za-z_][\w-]*(?:\.[^\s:=]+)+)\s*(?::|=)\s*(.+)$/;

/** The fence's info string as a services header, or undefined for another fence. */
export function servicesHeader(info: string): { title?: string } | undefined {
	const m = /^\s*services(?=\s|\[|$)(.*)$/.exec(info);
	if (!m) return undefined;
	const rest = (m[1] ?? "").trim();
	const bracket = /^\[(.*)\]$/.exec(rest);
	const title = (bracket ? (bracket[1] ?? "") : rest).trim();
	return title ? { title } : {};
}

/** A block's body (the lines between its fences) read, with the issues found. */
export function parseServicesBody(lines: string[], title?: string): ServicesBlock {
	const participants: ServicesParticipant[] = [];
	const messages: ServicesMessage[] = [];
	const issues: string[] = [];
	const known = new Set<string>();
	const unknown = new Set<string>();
	lines.forEach((raw, i) => {
		const line = raw.trim();
		if (line === "" || line.startsWith("%%")) return;
		const at = `line ${i + 1}`;
		const p = PARTICIPANT.exec(line);
		if (p) {
			const id = p[1] ?? "";
			if (known.has(id)) issues.push(`${at}: participant "${id}" is declared twice`);
			else if (messages.length > 0) issues.push(`${at}: declare participant "${id}" before the first message`);
			known.add(id);
			if (!participants.some((x) => x.id === id)) participants.push({ id, label: (p[2] ?? "").trim() || id });
			return;
		}
		const m = MESSAGE.exec(line);
		if (m) {
			const from = m[1] ?? "";
			const to = m[3] ?? "";
			for (const id of [from, to]) {
				if (known.has(id) || unknown.has(id)) continue;
				unknown.add(id);
				issues.push(`${at}: "${id}" is not a declared participant (add \`participant ${id}\`)`);
			}
			const body = m[4] ?? "";
			const refs = [...body.matchAll(REF)].map((r) => (r[1] ?? "").trim()).filter(Boolean);
			const label = body.replace(REF, "").replace(/\s+/g, " ").trim();
			if (!label) issues.push(`${at}: the message from ${from} to ${to} has no label`);
			messages.push({ from, to, label, reply: m[2] === "-->", refs, deltas: [] });
			return;
		}
		const d = DELTA.exec(line);
		if (d) {
			const key = d[1] ?? "";
			const change = (d[2] ?? "").trim();
			const last = messages.at(-1);
			if (!last) {
				issues.push(
					`${at}: the state change "${key}" comes before any message; put it under the message that makes it`,
				);
				return;
			}
			const owner = key.split(".")[0] ?? "";
			if (!known.has(owner))
				issues.push(`${at}: the state "${key}" does not start with a declared participant (write <participant>.<key>)`);
			last.deltas.push({ ...(known.has(owner) ? { owner } : {}), key, change });
			return;
		}
		issues.push(
			`${at}: cannot read "${line.length > 60 ? `${line.slice(0, 57)}...` : line}" (want \`participant <id> "Label"\`, \`<from> -> <to>: <label>\` or \`<participant>.<key>: <change>\`)`,
		);
	});
	if (participants.length === 0 && messages.length > 0)
		issues.push("declare the participants first (`participant <id>`)");
	if (messages.length === 0) issues.push("no messages (`<from> -> <to>: <label>`)");
	const columns = new Set([...participants.map((p) => p.id), ...unknown]).size;
	if (columns > SERVICES_MAX_PARTICIPANTS)
		issues.push(
			`${columns} participants; at most ${SERVICES_MAX_PARTICIPANTS} columns stay readable in the review panel (merge or drop some)`,
		);
	if (messages.length > SERVICES_MAX_MESSAGES)
		issues.push(
			`${messages.length} messages; keep a block to one scenario of at most ~${SERVICES_MAX_MESSAGES} (split it)`,
		);
	return { ...(title ? { title } : {}), participants, messages, issues };
}

/** Every `services` block in `markdown`, in order (fences of other languages are skipped whole). */
export function parseServices(markdown: string): ServicesBlock[] {
	const out: ServicesBlock[] = [];
	const lines = markdown.split("\n");
	for (let i = 0; i < lines.length; i++) {
		const open = FENCE.exec(lines[i] ?? "");
		if (!open) continue;
		const fence = open[1] ?? "```";
		const close = new RegExp(`^ {0,3}${fence[0] === "`" ? "`" : "~"}{${fence.length},}\\s*$`);
		const head = servicesHeader(open[2] ?? "");
		const body: string[] = [];
		for (i++; i < lines.length && !close.test(lines[i] ?? ""); i++) body.push(lines[i] ?? "");
		if (head) out.push(parseServicesBody(body, head.title));
	}
	return out;
}

/** The refs on the messages of the services blocks in `text` (one guide text, `where` it is), and their issues as warnings. */
export function servicesRefs(where: string, text: string): { uses: RefUse[]; warnings: string[] } {
	const uses: RefUse[] = [];
	const warnings: string[] = [];
	for (const block of parseServices(text)) {
		const name = block.title ? `services "${block.title}"` : "services block";
		for (const issue of block.issues) warnings.push(`${where}, ${name}: ${issue}`);
		for (const m of block.messages)
			for (const ref of m.refs) uses.push({ where: `${where}, ${name}`, ref, step: true });
	}
	return { uses, warnings };
}
