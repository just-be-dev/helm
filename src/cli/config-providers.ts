/**
 * `helm config providers [list] | set <from> <to> | unset <from>`: this machine's model provider map
 * in `config.local.json` (never synced; `src/protocol/provider-map.ts`). Synced settings keep a
 * neutral provider (`anthropic/…`); the map says which provider runs it here.
 */

import { loadProviderMap, readPiModelsCache, setLocalProvider } from "../store/config.ts";
import { type CliIO, cliPaths, printJson } from "./io.ts";

const USAGE = "helm config providers [list] | set <provider> <runs-through> | unset <provider> [--json]";

export function configCommand(io: CliIO, args: string[], options: { json: boolean }): number {
	const [section, action = "list", ...rest] = args;
	if (section !== "providers") {
		io.stderr(`helm: usage: ${USAGE}\n`);
		return 2;
	}
	const paths = cliPaths(io);
	if (action === "set") {
		const [from, to] = rest;
		if (!from || !to || rest.length !== 2 || from.includes("/") || to.includes("/")) {
			io.stderr(`helm: usage: ${USAGE}\n`);
			return 2;
		}
		setLocalProvider(paths.configLocal, from, to);
		if (!options.json) {
			io.stdout(`${from}/… models now run through ${to} on this machine (${paths.configLocal}).\n`);
			io.stdout("New Pi children use it at once; restart a running agent to switch it.\n");
		}
	} else if (action === "unset") {
		const [from] = rest;
		if (!from || rest.length !== 1) {
			io.stderr(`helm: usage: ${USAGE}\n`);
			return 2;
		}
		setLocalProvider(paths.configLocal, from, undefined);
		if (!options.json) io.stdout(`${from}/… models run through ${from} again on this machine.\n`);
	} else if (action !== "list") {
		io.stderr(`helm: usage: ${USAGE}\n`);
		return 2;
	}
	const map = loadProviderMap(paths.configLocal);
	if (options.json) {
		printJson(io, { providers: map.providers ?? {}, modelIds: map.modelIds ?? {} });
		return 0;
	}
	if (action === "list") {
		const entries = Object.entries(map.providers ?? {});
		if (entries.length === 0) io.stdout("No provider map: models run through the provider they name.\n");
		for (const [from, to] of entries) io.stdout(`${from} → ${to}\n`);
		for (const [ref, id] of Object.entries(map.modelIds ?? {})) io.stdout(`  ${ref} → id ${id}\n`);
		if (entries.length > 0 && !readPiModelsCache(paths.piModelsCache))
			io.stdout(
				"(no cached model list yet: ids missing on the target provider are kept until helmd runs pi --list-models)\n",
			);
	}
	return 0;
}
