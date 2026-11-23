/**
 * The plugins helmd's entry point loads, in order. Tests pass their own list to startDaemon().
 */

import type { DaemonPlugin } from "./context.ts";
import { defaultSupervisorPlugin } from "./supervisor/index.ts";

export const defaultPlugins: DaemonPlugin[] = [defaultSupervisorPlugin];
