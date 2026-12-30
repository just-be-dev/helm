/**
 * The plugins helmd's entry point loads, in order. Tests pass their own list to startDaemon().
 */

import { defaultProfilesPlugin } from "./profiles/index.ts";
import { defaultPullsPlugin } from "./pulls/index.ts";
import { defaultQuietPlugin } from "./quiet/index.ts";
import type { DaemonPlugin } from "./context.ts";
import { defaultBrowserSyncPlugin } from "./browser-sync/index.ts";
import { defaultComputerPlugin } from "./computer/index.ts";
import { defaultElicitationPlugin } from "./elicitation/index.ts";
import { defaultDispatchHostPlugin } from "./dispatch-host/index.ts";
import { defaultHandoverPlugin } from "./handover/index.ts";
import { defaultHistoryPlugin } from "./history/index.ts";
import { defaultLiveReloadPlugin } from "./live-reload/index.ts";
import { defaultAutoUpdatePlugin } from "./auto-update/index.ts";
import { defaultGitMaintenancePlugin } from "./git-maintenance/index.ts";
import { defaultLeasePlugin } from "./lease/index.ts";
import { defaultMainMovesPlugin } from "./main-moves/index.ts";
import { defaultMergePlugin } from "./merge/index.ts";
import { defaultMailPlugin } from "./mail/index.ts";
import { defaultTransferPlugin } from "./transfer/index.ts";
import { defaultMachinePlugin } from "./machine/index.ts";
import { defaultModelsPlugin } from "./models/index.ts";
import { defaultReviewPlugin } from "./review/index.ts";
import { defaultRouterPlugin } from "./routing/index.ts";
import { defaultSecretsPlugin } from "./secrets/index.ts";
import { defaultSettingsPlugin } from "./settings/index.ts";
import { defaultSupervisorPlugin } from "./supervisor/index.ts";
import { defaultUsagePlugin } from "./usage/index.ts";
import { defaultVideoPlugin } from "./video/index.ts";
import { defaultWorkPlugin } from "./work/index.ts";

export const defaultPlugins: DaemonPlugin[] = [
	// First: later plugins (leases, profile policy) read the machine id.
	defaultMachinePlugin,
	// Before the supervisor: it asks the lease service whether this machine may run an agent.
	defaultLeasePlugin,
	defaultSupervisorPlugin,
	// After the lease and supervisor plugins: handover.release uses both.
	defaultHandoverPlugin,
	// Messages for agents another machine holds (forwarded through the state repo), and their replies.
	defaultMailPlugin,
	// Files between the user's machines (offers through the state repo, bytes through helm-iroh).
	defaultTransferPlugin,
	// After the supervisor: it wraps needsYou.answer and adds items through the supervisor's digests.
	defaultElicitationPlugin,
	// After the supervisor: the screen lease's approval cards go through its digests and needsYou.answer.
	defaultComputerPlugin,
	// After the supervisor: tracks agents' pull requests through the supervisor's digests and children.
	defaultPullsPlugin,
	// After the supervisor: watches its threads for quiet spells and sends status checks.
	defaultQuietPlugin,
	// After the supervisor: tells threads when their project's main got changes to files they change.
	defaultMainMovesPlugin,
	// After computer use and elicitation: it wraps digest.needsYou and needsYou.answer for merge offers.
	defaultMergePlugin,
	defaultDispatchHostPlugin,
	defaultSettingsPlugin,
	defaultSecretsPlugin,
	defaultProfilesPlugin,
	defaultLiveReloadPlugin,
	// Pulls origin into the checkout; live reload (above) applies what it pulls.
	defaultAutoUpdatePlugin,
	// Daily git maintenance per thread repository, in place of git's auto-gc (helmd's git turns it off).
	defaultGitMaintenancePlugin,
	defaultBrowserSyncPlugin,
	defaultUsagePlugin,
	defaultModelsPlugin,
	defaultVideoPlugin,
	defaultHistoryPlugin,
	defaultWorkPlugin,
	defaultReviewPlugin,
	defaultRouterPlugin,
];
