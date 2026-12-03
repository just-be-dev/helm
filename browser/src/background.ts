/**
 * The extension's service worker: the toolbar button opens the side panel, and the extension
 * reloads itself when helmd has rebuilt it (`update.ts`): checked when the worker starts, every
 * minute (chrome.alarms), and when a side panel closes.
 */

import { CHECK_MINUTES, checkForUpdate, type FromPanel, PANEL_PORT, type ToPanel, UPDATED_KEY } from "./update.ts";

declare const HELM_BUILD_ID: string;

chrome.runtime.onInstalled.addListener(() => {
	void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
});
chrome.runtime.onStartup.addListener(() => {
	void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
});

const panels = new Set<chrome.runtime.Port>();

async function readDiskBuildId(): Promise<string | undefined> {
	// The extension's own file (same origin as this worker), read from disk for an unpacked extension.
	const res = await fetch("/build.json", { cache: "no-store" });
	if (!res.ok) return undefined;
	const info = (await res.json()) as { buildId?: unknown };
	return typeof info.buildId === "string" ? info.buildId : undefined;
}

let checking: Promise<unknown> | undefined;
function check(force = false): Promise<unknown> {
	checking ??= checkForUpdate(
		{
			running: HELM_BUILD_ID,
			readDiskBuildId,
			panelsOpen: () => panels.size,
			notifyPanels: (message: ToPanel) => {
				for (const port of panels) port.postMessage(message);
			},
			markUpdated: (note) => chrome.storage.local.set({ [UPDATED_KEY]: note }),
			reload: () => chrome.runtime.reload(),
		},
		{ force },
	).finally(() => {
		checking = undefined;
	});
	return checking;
}

chrome.runtime.onConnect.addListener((port) => {
	if (port.name !== PANEL_PORT) return;
	panels.add(port);
	port.onMessage.addListener((message: FromPanel) => {
		if (message.type === "reload-now") void check(true);
	});
	port.onDisconnect.addListener(() => {
		panels.delete(port);
		void check();
	});
	void check();
});

void chrome.alarms.create("helm-update-check", { periodInMinutes: CHECK_MINUTES });
chrome.alarms.onAlarm.addListener((alarm) => {
	if (alarm.name === "helm-update-check") void check();
});

// Exposed for the E2E test and debugging from the service worker console.
Object.assign(globalThis, { helmCheckForUpdate: check, helmBuildId: HELM_BUILD_ID });
void check();
