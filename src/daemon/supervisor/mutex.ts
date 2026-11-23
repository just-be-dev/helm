/**
 * A serial lock: `run(fn)` runs `fn` after every earlier `fn` has finished (resolved or thrown).
 * Each thread runner has one, so start, prompt, abort, and stop never interleave on one child.
 */

export class Mutex {
	private tail: Promise<unknown> = Promise.resolve();
	private depth = 0;

	/** True while a task runs or waits. */
	get busy(): boolean {
		return this.depth > 0;
	}

	run<T>(fn: () => Promise<T> | T): Promise<T> {
		this.depth++;
		const result = this.tail.then(fn);
		this.tail = result.then(
			() => {
				this.depth--;
			},
			() => {
				this.depth--;
			},
		);
		return result;
	}
}
