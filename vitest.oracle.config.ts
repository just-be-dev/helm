// Oracle tests only (test/oracles/*.oracle.ts). The unit suite stays on node:test (`mise run test`), whose
// glob `test/**/*.test.ts` does not match these files.
import { defineConfig } from "vitest/config";

export default defineConfig({
	test: { include: ["test/oracles/**/*.oracle.ts"] },
});
