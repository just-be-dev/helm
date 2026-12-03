/**
 * A stable CSS selector for a picked element. Pure: it works on the small `SelectorNode` shape
 * (a DOM Element satisfies it) and asks `count(selector)` how many elements a candidate matches,
 * so it runs in the page and in node tests alike.
 *
 * Preference: a unique `#id`, then a unique test/name attribute (`data-testid`, …), then a path
 * of `tag.class:nth-of-type(n)` steps up to the nearest ancestor with a unique id (or the root).
 * Generated-looking ids and classes (hashes, CSS-module suffixes, framework prefixes) are skipped.
 */

export interface SelectorNode {
	readonly tagName: string;
	readonly id: string;
	readonly parentElement: SelectorNode | null;
	readonly children: ArrayLike<SelectorNode>;
	getAttribute(name: string): string | null;
}

/** Attributes meant to identify elements, best first. */
export const STABLE_ATTRIBUTES = [
	"data-testid",
	"data-test-id",
	"data-test",
	"data-cy",
	"data-qa",
	"name",
	"aria-label",
];

const MAX_CLASSES_PER_STEP = 2;

/** CSS.escape for identifiers (the subset selectors need; works outside browsers). */
export function cssEscape(value: string): string {
	let out = "";
	for (let i = 0; i < value.length; i++) {
		const ch = value[i]!;
		const code = ch.charCodeAt(0);
		if (code === 0) out += "\uFFFD";
		else if ((code >= 1 && code <= 0x1f) || code === 0x7f) out += `\\${code.toString(16)} `;
		else if (i === 0 && code >= 48 && code <= 57) out += `\\${code.toString(16)} `;
		else if (i === 1 && code >= 48 && code <= 57 && value[0] === "-") out += `\\${code.toString(16)} `;
		else if (i === 0 && ch === "-" && value.length === 1) out += "\\-";
		else if (code >= 0x80 || ch === "-" || ch === "_" || /[a-zA-Z0-9]/.test(ch)) out += ch;
		else out += `\\${ch}`;
	}
	return out;
}

/** Whether an id or class name looks machine-generated (unstable across builds or renders). */
export function looksGenerated(name: string): boolean {
	if (name.length > 40) return true;
	if (/^(css|sc|jsx|emotion|svelte|tw|chakra|mui|Mui[A-Z]\w*-root)-?[a-z0-9]{4,}$/i.test(name)) return true;
	if (/^:?r[0-9a-z]{1,4}:?$/.test(name)) return true; // React useId
	if (/__[a-zA-Z0-9_-]{5,}$/.test(name) && /\d/.test(name)) return true; // CSS modules: Button_root__a1B2c
	if (/^[a-f0-9]{6,}$/i.test(name)) return true;
	if (/\d{3,}/.test(name)) return true;
	return false;
}

function classesOf(node: SelectorNode): string[] {
	const raw = node.getAttribute("class") ?? "";
	return raw
		.split(/\s+/)
		.filter((c) => c.length > 0 && !looksGenerated(c) && !c.includes(":") && !c.includes("[") && !c.includes("/"));
}

function tagOf(node: SelectorNode): string {
	return node.tagName.toLowerCase();
}

function nthOfType(node: SelectorNode): { index: number; total: number } {
	const parent = node.parentElement;
	if (!parent) return { index: 1, total: 1 };
	let index = 0;
	let total = 0;
	const tag = node.tagName;
	for (let i = 0; i < parent.children.length; i++) {
		const sibling = parent.children[i]!;
		if (sibling.tagName !== tag) continue;
		total++;
		if (sibling === node) index = total;
	}
	return { index, total };
}

/** One path step: the tag, up to two stable classes, and `:nth-of-type` when siblings share the tag. */
export function stepFor(node: SelectorNode): string {
	let step = tagOf(node);
	for (const c of classesOf(node).slice(0, MAX_CLASSES_PER_STEP)) step += `.${cssEscape(c)}`;
	const { index, total } = nthOfType(node);
	if (total > 1) step += `:nth-of-type(${index})`;
	return step;
}

function uniqueIdSelector(node: SelectorNode, count: (selector: string) => number): string | undefined {
	if (!node.id || looksGenerated(node.id)) return undefined;
	const selector = `#${cssEscape(node.id)}`;
	return count(selector) === 1 ? selector : undefined;
}

function uniqueAttributeSelector(node: SelectorNode, count: (selector: string) => number): string | undefined {
	for (const name of STABLE_ATTRIBUTES) {
		const value = node.getAttribute(name);
		if (!value || value.length > 80) continue;
		const selector = `${tagOf(node)}[${name}="${value.replace(/["\\]/g, "\\$&")}"]`;
		if (count(selector) === 1) return selector;
	}
	return undefined;
}

/** A selector that matches `node` alone (see the module comment). */
export function selectorFor(node: SelectorNode, count: (selector: string) => number): string {
	const direct = uniqueIdSelector(node, count) ?? uniqueAttributeSelector(node, count);
	if (direct) return direct;
	const steps: string[] = [];
	let current: SelectorNode | null = node;
	while (current) {
		const tag = tagOf(current);
		if (tag === "html") {
			steps.unshift("html");
			break;
		}
		if (current !== node) {
			const anchor = uniqueIdSelector(current, count) ?? uniqueAttributeSelector(current, count);
			if (anchor) {
				steps.unshift(anchor);
				break;
			}
		}
		if (tag === "body") {
			steps.unshift("body");
			break;
		}
		steps.unshift(stepFor(current));
		const candidate = steps.join(" > ");
		// Short and already unique (e.g. `main > button.primary`): stop climbing.
		if (steps.length >= 2 && count(candidate) === 1) return candidate;
		current = current.parentElement;
	}
	return steps.join(" > ");
}
