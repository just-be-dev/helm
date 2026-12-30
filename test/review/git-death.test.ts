/** `git cat-file` that dies before it reads its input: the read fails with git's reason, nothing is uncaught. */

import assert from "node:assert/strict";
import { after, it } from "node:test";
import { readBlobHeads } from "../../src/daemon/review/git.ts";
import { tempHome } from "../helpers.ts";

const dirs = tempHome("helm-review-git-");
after(() => dirs.cleanup());

it("says why git ended when it never read the list", async () => {
	// Not a repository, so git exits at once; the list is larger than any pipe buffer.
	const specs = Array.from({ length: 100_000 }, (_, i) => `HEAD:src/some/long/directory/file-${i}.ts`);
	await assert.rejects(readBlobHeads(dirs.home, specs, 100), /git cat-file --batch: exit 128 .*not a git repository/);
});
