/**
 * A message id the client chose (`dispatch.send`'s `messageId`): the Helm app's annotation
 * questions pick their own id so the app can find the answer (`helm-routed` `messageId`,
 * `helm-reply` `inReplyTo`) and show it at the annotation's pin.
 *
 * helmd's Orchestrator host appends it to the text as a last marker line, `[helm:message-id <id>]`
 * (a line at the end survives a slash command, whose image paths helmd appends after a space), and
 * the Orchestrator router (plain messages and `/to`) splits it off and uses it instead of a fresh id.
 * Pure functions, no I/O.
 */

/** Letters, digits, `-` and `_`; at most 80. */
export const MESSAGE_ID_PATTERN = /^[A-Za-z0-9_-]{1,80}$/u;

const MARKER = /\n\[helm:message-id ([A-Za-z0-9_-]{1,80})\]\s*$/u;

export function isMessageId(value: unknown): value is string {
	return typeof value === "string" && MESSAGE_ID_PATTERN.test(value);
}

/** The text, then the marker line. */
export function joinMessageIdMarker(text: string, messageId: string): string {
	return `${text}\n[helm:message-id ${messageId}]`;
}

/** The id and the text without its marker line, when the text ends with one. */
export function splitMessageIdMarker(text: string): { messageId: string; body: string } | undefined {
	const m = MARKER.exec(text);
	if (!m?.[1]) return undefined;
	return { messageId: m[1], body: text.slice(0, m.index) };
}
