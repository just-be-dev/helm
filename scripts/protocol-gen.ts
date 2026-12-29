/**
 * Write what the protocol's Effect Schemas generate (`mise run protocol:gen`):
 * `docs/protocol.schema.json` and the Helm app's types, `blood/protocol/gen.blood`.
 * `test/protocol/schema.test.ts` fails when one is out of date.
 */

import { writeFileSync } from "node:fs";
import { protocolJsonSchema, protocolJsonSchemaText } from "../src/protocol/json-schema.ts";
import { protocolBloodText } from "./protocol-blood/generate.ts";

for (const [file, text] of [
	["../docs/protocol.schema.json", protocolJsonSchemaText()],
	["../blood/protocol/gen.blood", protocolBloodText(protocolJsonSchema())],
] as const) {
	const path = new URL(file, import.meta.url);
	writeFileSync(path, text);
	console.log(`wrote ${path.pathname}`);
}
