/** Write `docs/protocol.schema.json` from the protocol's Effect Schemas (`mise run protocol:json-schema`). */

import { writeFileSync } from "node:fs";
import { protocolJsonSchemaText } from "../src/protocol/json-schema.ts";

const path = new URL("../docs/protocol.schema.json", import.meta.url);
writeFileSync(path, protocolJsonSchemaText());
console.log(`wrote ${path.pathname}`);
