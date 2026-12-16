import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { readTranscript } from "../../src/pi-child/index.ts";
import { imagePath } from "../../src/store/attachments.ts";
import { tempHome } from "../helpers.ts";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

describe("readTranscript images", () => {
	it("stores an image tool result once and references it", () => {
		const { home, cleanup } = tempHome();
		try {
			const dir = join(home, "attachments");
			const file = join(home, "s.jsonl");
			const result = (id: string) => ({
				type: "message",
				id,
				timestamp: "t",
				message: {
					role: "toolResult",
					toolName: "read",
					toolCallId: id,
					content: [
						{ type: "text", text: "Read image file [image/png]" },
						{ type: "image", data: PNG, mimeType: "image/png" },
					],
				},
			});
			writeFileSync(file, `${[result("r1"), result("r2")].map((l) => JSON.stringify(l)).join("\n")}\n`);
			const withDir = readTranscript(file, { attachmentsDir: dir });
			const [a, b] = withDir.items;
			assert.equal(a?.text, "Read image file [image/png]");
			assert.equal(a?.images?.length, 1);
			assert.equal(a?.images?.[0]?.mimeType, "image/png");
			assert.equal(a?.images?.[0]?.id, b?.images?.[0]?.id);
			assert.ok(existsSync(imagePath(dir, a?.images?.[0] ?? { id: "", mimeType: "image/png" })));
			assert.equal(readTranscript(file).items[0]?.images, undefined);
		} finally {
			cleanup();
		}
	});
});
