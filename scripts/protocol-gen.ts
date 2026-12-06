/**
 * Write what the protocol's Effect Schemas generate (`mise run protocol:gen`):
 * `docs/protocol.schema.json` and the Helm app's Rust types, `app/src/protocol_gen.rs`.
 * `test/protocol/schema.test.ts` fails when either is out of date.
 */

import { writeFileSync } from "node:fs";
import { protocolJsonSchemaText } from "../src/protocol/json-schema.ts";
import { protocolRustText } from "./protocol-rust/generate.ts";

for (const [file, text] of [
	["../docs/protocol.schema.json", protocolJsonSchemaText()],
	["../app/src/protocol_gen.rs", protocolRustText()],
] as const) {
	const path = new URL(file, import.meta.url);
	writeFileSync(path, text);
	console.log(`wrote ${path.pathname}`);
}
