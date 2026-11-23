/**
 * The plugins helmd's entry point loads, in order. WP2 adds the supervisor here
 * (e.g. `import { supervisorPlugin } from "./supervisor/index.ts"`). Tests pass their own list
 * to startDaemon().
 */

import type { DaemonPlugin } from "./context.ts";

export const defaultPlugins: DaemonPlugin[] = [];
