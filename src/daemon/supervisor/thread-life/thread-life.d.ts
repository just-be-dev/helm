/** What `index.ts` uses of the module that `telos compile --js` writes (mise run rules:build). */

export declare class Variant {
	constructor(family: string, tag: string, fields?: readonly unknown[]);
	readonly family: string;
	readonly tag: string;
	readonly fields: readonly unknown[];
}

export declare class RecordValue {
	constructor(fields: Record<string, unknown>);
	readonly fields: Readonly<Record<string, unknown>>;
}

export declare const UNIT: unique symbol;

export type Handlers = Record<string, Record<string, (...args: never[]) => unknown>>;

type Step =
	| { status: "done"; value: unknown }
	| { status: "suspended"; token: string; request: { effect: string; op: string; args: readonly unknown[] } };

declare const program: {
	call(entry: string, ...args: readonly unknown[]): unknown;
	start(entry: string, args: readonly unknown[], options: { capabilities: readonly string[] }): number;
	execution(id: number): { step(): Step; complete(token: string, answer: unknown): void };
	request(op: "drop_execution", options: { execution: number }): unknown;
};
export default program;
