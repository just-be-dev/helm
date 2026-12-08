/**
 * The plugins helmd's entry point loads, in order. Tests pass their own list to startDaemon().
 */

import { defaultBrowserSyncPlugin } from "./browser-sync/index.ts";
import type { DaemonPlugin } from "./context.ts";
import { defaultDispatchHostPlugin } from "./dispatch-host/index.ts";
import { defaultHistoryPlugin } from "./history/index.ts";
import { defaultLiveReloadPlugin } from "./live-reload/index.ts";
import { defaultModelsPlugin } from "./models/index.ts";
import { defaultProfilesPlugin } from "./profiles/index.ts";
import { defaultReviewPlugin } from "./review/index.ts";
import { defaultRouterPlugin } from "./routing/index.ts";
import { defaultSettingsPlugin } from "./settings/index.ts";
import { defaultSupervisorPlugin } from "./supervisor/index.ts";
import { defaultUsagePlugin } from "./usage/index.ts";
import { defaultWorkPlugin } from "./work/index.ts";

export const defaultPlugins: DaemonPlugin[] = [
	defaultSupervisorPlugin,
	defaultDispatchHostPlugin,
	defaultSettingsPlugin,
	defaultProfilesPlugin,
	defaultLiveReloadPlugin,
	defaultBrowserSyncPlugin,
	defaultUsagePlugin,
	defaultModelsPlugin,
	defaultHistoryPlugin,
	defaultWorkPlugin,
	defaultReviewPlugin,
	defaultRouterPlugin,
];
