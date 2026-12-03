/*
This oracle owns the uniqueness of captain handles, checked on the captains helmd stores after
every `captain.create` and `captain.rename` it accepts: no handle (id, name or alias, case-insensitive)
belongs to two active captains, and every stored name is trimmed, single-spaced and at most
`CAPTAIN_NAME_MAX` characters. It owns `captain.create` and `captain.rename` in
`src/daemon/supervisor/handlers.ts` (through the file; the gap check selects the functions it reaches).

```ts
await create({ name: "Ops" })            // → ops / "Ops"
await create({ name: "Ops" })            // → Conflict: "Ops" is already captain ops's name, alias or id
matchCaptains("ops", captains)           // → [ops] only, so `@ops` routes without asking
await rename("board", { name: "Ops" })   // → Conflict: "Ops" is already captain ops's name, alias or id
```

Why does a duplicate handle matter? Dispatch resolves `@ref`, `helm send ref` and the CLI by exact
handle first (`matchCaptains` in router.ts: "An exact alias, id, or full name wins outright"). Two
captains answering to one handle make every exact address to it ambiguous: Dispatch stops to ask
instead of routing, and the name in completions no longer picks one captain.

The mechanism: create and rename both tidy a new name (`tidyCaptainName`: trim, collapse whitespace,
`CAPTAIN_NAME_MAX`) and check it against every other captain's `currentHandles` (`checkNameFree`); an
alias is checked against other ids and aliases (`aliasTaken`) and names. Before the fix creation did
neither for the name, so `create "Ops"` twice made `@ops` ambiguous (oracles report, findings 2–3).

Law *unique handles*: after every accepted request, no lower-cased handle is shared by two active
captains. Law *normal names*: every stored name equals its trimmed, whitespace-collapsed form and has
at most 64 characters. Authority: `applyRename`'s doc ("a unique name: no other captain may have it
as its name, alias or id") and `CAPTAIN_NAME_MAX`'s doc ("The longest captain name"), with
captain-names.ts ("every resolver … treats a captain's former handles" after current ones, which
presumes current handles are unique). A refused request (Conflict, InvalidParams) is always allowed.

The model is the law itself (a set of handles per captain); it does not predict which requests are
accepted. Histories are 1–5 requests drawn from a small pool of names and aliases that collide with
each other's slugs, spacing and case.

Limits: no archived captains, no former aliases, no `projectDir`; it does not require any request to
be accepted.
*/

import { type Observation, oracleProperty, pass, violation } from "@tanstack/oracles";
import fc from "fast-check";
import { CAPTAIN_NAME_MAX, currentHandles } from "../../src/protocol/index.ts";
import { tempHome } from "../helpers.ts";
import { boot } from "../supervisor/harness.ts";

const NAMES = ["Ops", "ops", "Board", "  Pin   board ", "site", "Docs", "ops-2", "x".repeat(70)];
const ALIASES = ["", "ops", "site", "pin", "board"];

interface Op {
	kind: "create" | "rename";
	/** For rename, which existing captain (index into the list in creation order). */
	target: number;
	name: number;
	alias: number;
}
type History = Op[];

const arbitrary: fc.Arbitrary<History> = fc.array(
	fc.record({
		kind: fc.constantFrom<Op["kind"]>("create", "rename"),
		target: fc.nat(3),
		name: fc.nat(NAMES.length - 1),
		alias: fc.nat(ALIASES.length - 1),
	}),
	{ minLength: 1, maxLength: 5 },
);

interface Stored {
	id: string;
	name: string;
	alias?: string;
}

async function driver(history: History, observe: (checkpoint: string, value: unknown) => void): Promise<void> {
	const { home, cleanup } = tempHome("helm-oracle-handles-");
	const h = await boot(home);
	try {
		const ids: string[] = [];
		for (const op of history) {
			const name = NAMES[op.name]!;
			const alias = ALIASES[op.alias]!;
			let outcome: string;
			try {
				if (op.kind === "create" || ids.length === 0) {
					const { captain } = await h.client.request("captain.create", {
						name,
						purpose: "p",
						...(alias ? { alias } : {}),
					});
					ids.push(captain.id);
					outcome = "accepted";
				} else {
					await h.client.request("captain.rename", { captainId: ids[op.target % ids.length]!, name, alias });
					outcome = "accepted";
				}
			} catch (error) {
				outcome = `refused: ${(error as Error).message}`;
				observe("reach", "refused");
			}
			const captains: Stored[] = h.ctx.store
				.listCaptains({})
				.map((c) => ({ id: c.id, name: c.name, ...(c.alias ? { alias: c.alias } : {}) }));
			observe("captains", { outcome, captains });
			if (captains.length > 1) observe("reach", "several");
			if (op.kind === "rename" && ids.length > 0) observe("reach", "rename");
		}
	} finally {
		await h.close();
		cleanup();
	}
}

const snapshots = (obs: ReadonlyArray<Observation>) =>
	// SAFETY: the driver records exactly this shape at "captains".
	obs.filter((o) => o.checkpoint === "captains").map((o) => o.value as { outcome: string; captains: Stored[] });

function checkUnique(obs: ReadonlyArray<Observation>) {
	for (const [step, s] of snapshots(obs).entries()) {
		const owner = new Map<string, string>();
		for (const c of s.captains) {
			for (const handle of new Set(currentHandles(c))) {
				const other = owner.get(handle);
				if (other !== undefined && other !== c.id)
					return violation(
						"captains",
						`step ${step + 1}: "${handle}" is a handle of ${other} and ${c.id}`,
						"unique handles",
						{
							actual: s.captains,
							expected: "no handle shared by two captains",
						},
					);
				owner.set(handle, c.id);
			}
		}
	}
	return pass;
}

function checkNormal(obs: ReadonlyArray<Observation>) {
	for (const [step, s] of snapshots(obs).entries()) {
		for (const c of s.captains) {
			if (c.name !== c.name.trim().replace(/\s+/gu, " ") || c.name.length > CAPTAIN_NAME_MAX)
				return violation(
					"captains",
					`step ${step + 1}: captain ${c.id} is named ${JSON.stringify(c.name)}`,
					"normal names",
					{
						actual: c.name,
						expected: `trimmed, single-spaced, at most ${CAPTAIN_NAME_MAX} characters`,
					},
				);
		}
	}
	return pass;
}

const op = (kind: Op["kind"], name: number, alias = 0, target = 0): Op => ({ kind, target, name, alias });

const histories = {
	arbitrary,
	states: ["several", "rename", "refused"],
	runs: 25,
	fixedSeeds: [61],
	bases: 1,
	constructed: [
		{ name: "the same name twice", enters: ["refused"], build: (): History => [op("create", 0), op("create", 0)] },
		{
			name: "a rename onto another's name",
			enters: ["several", "rename"],
			build: (): History => [op("create", 0), op("create", 2), op("rename", 0, 0, 1)],
		},
		{
			name: "a spaced and a long name",
			enters: ["several", "refused"],
			// The long name is refused; "Ops" after it makes two captains.
			build: (): History => [op("create", 3), op("create", 7), op("create", 0)],
		},
	],
};

const breakFirst = (trace: ReadonlyArray<Observation>, f: (c: Stored[]) => Stored[]) =>
	trace.map((o) => {
		if (o.checkpoint !== "captains") return o;
		// SAFETY: as in `snapshots`.
		const v = o.value as { outcome: string; captains: Stored[] };
		return { ...o, value: { ...v, captains: f(v.captains) } };
	});

oracleProperty({
	id: "captain-handles-unique",
	law: {
		statement:
			"After every captain.create or captain.rename helmd accepts, no handle (id, name or alias, case-insensitive) belongs to two active captains.",
		authority:
			'src/daemon/supervisor/handlers.ts applyRename doc ("a unique name: no other captain may have it as its name, alias or id"); router.ts matchCaptains (an exact handle wins outright)',
		limits: "No archived captains or former aliases; does not require any request to be accepted.",
	},
	owns: ["src/daemon/supervisor/handlers.ts"],
	histories,
	model: () => undefined,
	driver,
	check: (_plan, obs) => checkUnique(obs),
	timeout: 60_000,
	calibrations: [
		{
			name: "a second captain with the first one's id as its name",
			law: "unique handles",
			history: { constructed: "a rename onto another's name" },
			corrupt: (trace) => breakFirst(trace, (cs) => (cs.length > 1 ? [cs[0]!, { ...cs[1]!, name: cs[0]!.id }] : cs)),
		},
	],
});

oracleProperty({
	id: "captain-names-normal",
	law: {
		statement:
			"Every captain name helmd stores is trimmed, has single spaces, and is at most CAPTAIN_NAME_MAX (64) characters, however it was created or renamed.",
		authority:
			'src/protocol/captain-names.ts CAPTAIN_NAME_MAX ("The longest captain name"); applyRename normalizes and limits names',
		limits: "As for the unique-handles law.",
	},
	owns: ["src/daemon/supervisor/handlers.ts"],
	histories,
	model: () => undefined,
	driver,
	check: (_plan, obs) => checkNormal(obs),
	timeout: 60_000,
	calibrations: [
		{
			name: "a padded name",
			law: "normal names",
			history: { constructed: "a rename onto another's name" },
			corrupt: (trace) => breakFirst(trace, (cs) => cs.map((c) => ({ ...c, name: ` ${c.name}` }))),
		},
	],
});
