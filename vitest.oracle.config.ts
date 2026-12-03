// Oracle tests only (test/oracles/*.oracle.ts). The unit suite stays on node:test (`mise run test`), whose
// glob `test/**/*.test.ts` does not match these files.
import { defineConfig } from "vitest/config";

/**
 * Oracles that fail on open defects (see each file's header and the "Oracles findings in Helm" report).
 * Left out of a plain `mise run oracles` and the gap check; `ORACLE_KNOWN_FAILING=1` runs them. Oracles that
 * read the variable themselves (browser-context) also add their defect histories then.
 * Remove a file from this list in the change that fixes its defect.
 */
const KNOWN_FAILING = [
	// captain.create neither checks the name against other captains' handles nor normalizes it.
	"test/oracles/captain-handles.oracle.ts",
];

export default defineConfig({
	test: {
		include: ["test/oracles/**/*.oracle.ts"],
		exclude: process.env.ORACLE_KNOWN_FAILING === "1" ? [] : KNOWN_FAILING,
	},
});
