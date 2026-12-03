/**
 * Self-update of the unpacked extension (DESIGN.md "Browser extension", "Updates"). helmd rebuilds
 * `browser/dist` when the sources change; Chrome keeps running the copy it loaded. The bundles carry
 * the id of the build they came from (`HELM_BUILD_ID`), and `build.json` in the extension's own
 * directory names the build on disk (an unpacked extension's files are read from disk). When they
 * differ, the extension reloads itself with `chrome.runtime.reload()`, but never under an open side
 * panel (a reload closes it): the panel shows "update ready" and the reload happens when it closes,
 * or when the user asks for it.
 *
 * Pure logic with its effects passed in, so `test/browser/update.test.ts` runs it in Node.
 */

/** `chrome.storage.local` key: the last self-update, for the panel's "Helm extension updated" note. */
export const UPDATED_KEY = "helmUpdated";

/** The panel's port to the service worker (`chrome.runtime.connect({ name })`). */
export const PANEL_PORT = "helm-sidepanel";

/** How often the service worker checks (chrome.alarms; Chrome's minimum is 30 s). */
export const CHECK_MINUTES = 1;

export interface UpdatedNote {
	from: string;
	to: string;
	at: string;
}

/** Messages from the service worker to an open panel. */
export type ToPanel = { type: "update-ready"; running: string; onDisk: string };
/** Messages from a panel to the service worker. */
export type FromPanel = { type: "reload-now" };

export interface UpdateDeps {
	/** The build this code came from (`HELM_BUILD_ID`). */
	running: string;
	/** The build id in `build.json` on disk; undefined when it cannot be read. */
	readDiskBuildId(): Promise<string | undefined>;
	/** Open side panels. */
	panelsOpen(): number;
	/** Tell the open panels an update is ready. */
	notifyPanels(message: ToPanel): void;
	/** Remember the update for the panel's note (before the reload). */
	markUpdated(note: UpdatedNote): Promise<void>;
	reload(): void;
	now?: () => Date;
}

export type UpdateOutcome =
	/** Running the build on disk. */
	| "current"
	/** No readable build id on disk (a build in progress, or dist from before build ids). */
	| "unknown"
	/** A new build is on disk, but a panel is open: it was told. */
	| "deferred"
	| "reloaded";

/**
 * Compare the running build with the one on disk and reload when they differ. `force` reloads even
 * with a panel open (the panel's "Reload now").
 */
export async function checkForUpdate(deps: UpdateDeps, options: { force?: boolean } = {}): Promise<UpdateOutcome> {
	let onDisk: string | undefined;
	try {
		onDisk = await deps.readDiskBuildId();
	} catch {
		onDisk = undefined;
	}
	if (!onDisk) return "unknown";
	if (onDisk === deps.running) return "current";
	if (!options.force && deps.panelsOpen() > 0) {
		deps.notifyPanels({ type: "update-ready", running: deps.running, onDisk });
		return "deferred";
	}
	const at = (deps.now?.() ?? new Date()).toISOString();
	await deps.markUpdated({ from: deps.running, to: onDisk, at }).catch(() => undefined);
	deps.reload();
	return "reloaded";
}

/** The panel's note for a recent update (an hour at most), or undefined. */
export function updatedNoteText(note: UpdatedNote | undefined, now = new Date()): string | undefined {
	if (!note?.at) return undefined;
	const age = now.getTime() - new Date(note.at).getTime();
	if (!(age >= 0 && age < 60 * 60_000)) return undefined;
	return `Helm extension updated (${note.from} → ${note.to}).`;
}
