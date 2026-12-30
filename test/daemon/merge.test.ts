/**
 * Merge on pick (docs/DESIGN.md): real temporary repositories with a local bare origin, and helmd
 * with a fake Pi. What the user's pick merges, and that nothing moves in every case it stops.
 */

import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { mainMovesOf, mainMovesPlugin } from "../../src/daemon/main-moves/index.ts";
import { type MergePluginOptions, mergePlugin, mergesPath } from "../../src/daemon/merge/index.ts";
import { reviewPlugin } from "../../src/daemon/review/index.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import type { MergeOffer } from "../../src/protocol/merge.ts";
import type { DigestItem } from "../../src/protocol/model.ts";
import { png } from "../fixtures/images.ts";
import { git as gitIn, makeRepo, tempHome, waitFor } from "../helpers.ts";
import { boot, type Harness, startThread } from "../supervisor/harness.ts";

const OPTIONS = [{ label: "Merge it" }, { label: "Not yet" }];
const AGENT = "bark";

describe("merge on pick", () => {
	let home: string;
	let cleanup: () => void;
	let repo: string;
	let origin: string;
	let h: Harness;
	let world: FakePiWorld;
	const env = { ...process.env };

	const git = (...args: string[]) => gitIn(repo, ...args);
	const write = (dir: string, files: Record<string, string>) => {
		for (const [name, text] of Object.entries(files)) {
			mkdirSync(join(dir, name, ".."), { recursive: true });
			writeFileSync(join(dir, name), text);
		}
	};
	const commit = (dir: string, subject: string, files: Record<string, string>): string => {
		write(dir, files);
		gitIn(dir, "add", "-A");
		gitIn(dir, "commit", "-q", "-m", subject);
		return gitIn(dir, "rev-parse", "HEAD");
	};
	/** A branch with one commit, made in a worktree so the user's checkout stays on main. */
	const branch = (name: string, files: Record<string, string>): string => {
		const dir = join(home, `wt-${name}`);
		git("worktree", "add", "-q", "-b", name, dir, "main");
		return commit(dir, `work on ${name}`, files);
	};
	/** Someone else pushes to origin's main. */
	const pushElsewhere = (files: Record<string, string>): string => {
		const dir = join(home, "elsewhere");
		rmSync(dir, { recursive: true, force: true });
		gitIn(home, "clone", "-q", origin, dir);
		gitIn(dir, "config", "user.email", "o@example.com");
		gitIn(dir, "config", "user.name", "o");
		const head = commit(dir, "from elsewhere", files);
		gitIn(dir, "push", "-q", "origin", "main");
		return head;
	};
	const local = () => git("rev-parse", "main");
	const remote = () => gitIn(origin, "rev-parse", "main");
	/** Everything that must not change when a merge stops. */
	const snapshot = () => ({
		local: local(),
		remote: remote(),
		status: git("status", "--porcelain"),
		stash: git("stash", "list"),
		head: git("symbolic-ref", "HEAD"),
	});
	const mergesOnMain = () => git("log", "--merges", "--format=%H", "main").split("\n").filter(Boolean).length;

	const start = async (options: MergePluginOptions = {}) => {
		h = await boot(home, { world, plugins: [mainMovesPlugin(), mergePlugin(options), reviewPlugin()] });
	};
	/** helmd dies at `point` of a merge: it goes no further, and a new helmd starts. */
	const crashAt = async (
		point: "picked" | "built" | "landed" | "settled",
		pick: () => Promise<unknown>,
		meanwhile: () => void = () => undefined,
	) => {
		await h.close();
		let reached = false;
		await start({
			at: (p) => {
				if (p !== point) return undefined;
				reached = true;
				return new Promise<void>(() => undefined);
			},
		});
		await pick();
		await waitFor(() => reached, 10_000);
		await h.close();
		assert.equal(JSON.parse(readFileSync(mergesPath(h.ctx), "utf8")).jobs.length, 1);
		meanwhile();
		await start();
	};

	const offer = async (name: string, commitId: string, more: Partial<MergeOffer> = {}, threadId?: string) => {
		const merge = { option: "Merge it", branch: name, commit: commitId, message: `Merge ${name}\n\nWhy.`, ...more };
		const add = { text: `Merge ${name}?`, options: OPTIONS, ...(threadId ? { threadId } : {}) };
		const { itemId } = await h.client.request("digest.needsYou", { agentId: AGENT, add, merge });
		return itemId as string;
	};
	const item = (id: string): DigestItem | undefined => h.digests.current(AGENT).needsYou.find((i) => i.id === id);
	const pick = (id: string, more: Record<string, unknown> = {}) =>
		h.client.request("needsYou.answer", {
			agentId: AGENT,
			itemId: id,
			option: "Merge it",
			mergeCommit: item(id)?.merge?.commit as string,
			...more,
		});
	const ended = (id: string) => h.event("merge.changed", (e) => e.itemId === id, 15_000);
	const agentGot = () =>
		world.children.filter((c) => c.options.env?.HELM_ROLE === "agent").flatMap((c) => c.received.map((m) => m.text));
	const quiet = () => h.supervisor.pendingFor(h.ctx.store.getAgent(AGENT)?.threadId as string).reports;

	/** The merge stopped: nothing moved, the item says why, and the agent was woken with it. */
	const stops = async (id: string, why: RegExp, before: ReturnType<typeof snapshot>) => {
		const event = await ended(id);
		assert.equal(event.phase, "failed");
		assert.match(event.text, why);
		assert.deepEqual(snapshot(), before);
		assert.equal(item(id)?.merge?.state, "failed");
		assert.match(item(id)?.merge?.note ?? "", why);
		await waitFor(() => agentGot().some((t) => why.test(t) && t.includes("The merge stopped")));
		assert.equal(JSON.parse(readFileSync(mergesPath(h.ctx), "utf8")).jobs.length, 0);
	};

	beforeEach(async () => {
		({ home, cleanup } = tempHome("helm-merge-"));
		const config = join(home, "gitconfig");
		writeFileSync(config, '[init]\n\tdefaultBranch = main\n[protocol "file"]\n\tallow = always\n');
		process.env.GIT_CONFIG_GLOBAL = config;
		process.env.GIT_CONFIG_NOSYSTEM = "1";
		repo = makeRepo(join(home, "proj"), { "README.md": "hi\n", "a.txt": "one\n" });
		origin = join(home, "origin.git");
		gitIn(home, "init", "-q", "--bare", "-b", "main", origin);
		git("remote", "add", "origin", origin);
		git("push", "-q", "-u", "origin", "main");
		world = new FakePiWorld();
		await start();
		await h.client.request("agent.create", { name: AGENT, purpose: "x", projectDir: repo });
	});

	afterEach(async () => {
		await h.close();
		process.env = { ...env };
		cleanup();
	});

	it("merges exactly the reviewed commit, pushes, resolves the item and tells the agent without waking it", async () => {
		const base = local();
		const head = branch("feat", { "b.txt": "two\n" });
		const id = await offer("feat", head);
		assert.deepEqual(item(id)?.merge, {
			option: "Merge it",
			project: repo,
			branch: "feat",
			commit: head,
			into: "main",
			push: true,
			message: "Merge feat\n\nWhy.",
		});
		const answered = await pick(id);
		assert.equal(answered.item.merge?.state, "merging");
		assert.equal(answered.item.answer?.option, "Merge it");
		const event = await ended(id);
		assert.equal(event.phase, "merged");
		assert.equal(event.text, `Merged feat into main and pushed it (${local().slice(0, 7)}).`);
		assert.equal(event.commit, local());
		assert.equal(remote(), local());
		assert.equal(git("log", "-1", "--format=%P", "main"), `${base} ${head}`);
		assert.equal(git("log", "-1", "--format=%B", "main"), "Merge feat\n\nWhy.");
		assert.equal(readFileSync(join(repo, "b.txt"), "utf8"), "two\n");
		assert.equal(git("status", "--porcelain"), "");
		assert.equal(item(id), undefined);
		await waitFor(() => quiet().length === 1);
		assert.match(quiet()[0]?.text ?? "", /helmd merged feat at/);
		assert.equal(agentGot().filter((t) => t.includes("Merged")).length, 0);
	});

	it("merges into main when no checkout has it, and when local main is only behind origin", async () => {
		const head = branch("feat", { "b.txt": "two\n" });
		const theirs = pushElsewhere({ "c.txt": "three\n" });
		git("checkout", "-q", "--detach");
		const id = await offer("feat", head);
		await pick(id);
		assert.equal((await ended(id)).phase, "merged");
		assert.equal(remote(), local());
		assert.equal(git("log", "-1", "--format=%P", "main"), `${theirs} ${head}`);
	});

	it("merges without a push when the offer says so", async () => {
		const head = branch("feat", { "b.txt": "two\n" });
		const before = remote();
		const id = await offer("feat", head, { push: false });
		await pick(id);
		assert.equal((await ended(id)).text, `Merged feat into main (${local().slice(0, 7)}).`);
		assert.equal(git("log", "-1", "--format=%P", "main").split(" ")[1], head);
		assert.equal(remote(), before);
	});

	it("leaves the user's untracked and ignored files alone", async () => {
		write(repo, { "notes.txt": "mine\n" });
		const head = branch("feat", { "b.txt": "two\n" });
		const id = await offer("feat", head);
		await pick(id);
		assert.equal((await ended(id)).phase, "merged");
		assert.equal(readFileSync(join(repo, "notes.txt"), "utf8"), "mine\n");
	});

	describe("the pick", () => {
		const untouched = async (id: string, act: () => Promise<unknown>, got: RegExp) => {
			const before = snapshot();
			await act();
			await waitFor(() => agentGot().some((t) => got.test(t)));
			assert.deepEqual(snapshot(), before);
			assert.equal(item(id)?.merge?.state, undefined);
			assert.equal(h.eventsOf("merge.changed").length, 0);
		};

		it("with a note goes to the agent", async () => {
			const id = await offer("feat", branch("feat", { "b.txt": "2\n" }));
			await untouched(id, () => pick(id, { text: "but squash it" }), /but squash it[\s\S]*helmd did not merge/);
		});

		it("without the commit that was shown goes to the agent", async () => {
			const id = await offer("feat", branch("feat", { "b.txt": "2\n" }));
			await untouched(id, () => pick(id, { mergeCommit: undefined }), /helmd did not merge/);
		});

		it("of another option goes to the agent", async () => {
			const id = await offer("feat", branch("feat", { "b.txt": "2\n" }));
			await untouched(id, () => pick(id, { option: "Not yet" }), /They picked: \*\*Not yet\*\*/);
		});

		it("on an item without an offer is as before, whatever its label", async () => {
			branch("feat", { "b.txt": "2\n" });
			const { itemId } = await h.client.request("digest.needsYou", {
				agentId: AGENT,
				add: { text: "Merge feat?", options: OPTIONS },
			});
			await untouched(itemId as string, () => pick(itemId as string, { mergeCommit: "abc" }), /They picked/);
		});

		it("of a commit that is not the item's any more is refused", async () => {
			const id = await offer("feat", branch("feat", { "b.txt": "2\n" }));
			const before = snapshot();
			await assert.rejects(pick(id, { mergeCommit: before.local }), /changed since you looked/);
			assert.deepEqual(snapshot(), before);
			assert.equal(item(id)?.answer, undefined);
		});

		it("is not open to agents and threads", async () => {
			const id = await offer("feat", branch("feat", { "b.txt": "2\n" }));
			const before = snapshot();
			const { thread } = await startThread(h, { agentId: AGENT, name: "t", task: "go" });
			const params = { agentId: AGENT, itemId: id, option: "Merge it", mergeCommit: item(id)?.merge?.commit as string };
			const agent = await h.child("agent", h.ctx.store.getAgent(AGENT)?.threadId as string);
			await assert.rejects(agent.request("needsYou.answer", params));
			await assert.rejects((await h.child("thread", thread.id)).request("needsYou.answer", params));
			assert.deepEqual(snapshot(), before);
		});

		it("sent twice merges once", async () => {
			const id = await offer("feat", branch("feat", { "b.txt": "2\n" }));
			const both = await Promise.allSettled([pick(id, { messageId: "m1" }), pick(id, { messageId: "m1" }), pick(id)]);
			assert.equal(both[0]?.status, "fulfilled");
			await ended(id);
			assert.equal(mergesOnMain(), 1);
			assert.equal(h.eventsOf("merge.changed").length, 1);
		});
	});

	it("asks again when the branch moved since the offer", async () => {
		const old = branch("feat", { "b.txt": "2\n" });
		const id = await offer("feat", old);
		const now = commit(join(home, "wt-feat"), "more", { "b.txt": "3\n" });
		const before = snapshot();
		await pick(id);
		const event = await ended(id);
		assert.equal(event.phase, "moved");
		assert.deepEqual(snapshot(), before);
		const again = item(id);
		assert.equal(again?.answer, undefined);
		assert.equal(again?.merge?.state, undefined);
		assert.equal(again?.merge?.commit, now);
		assert.match(again?.merge?.note ?? "", /got new commits/);
		await assert.rejects(pick(id, { mergeCommit: old }), /changed since you looked/);
		await pick(id);
		await h.event("merge.changed", (e) => e.phase === "merged", 15_000);
		assert.equal(git("log", "-1", "--format=%P", "main").split(" ")[1], now);
	});

	describe("stops and leaves main as it was", () => {
		it("on a conflict", async () => {
			const id = await offer("feat", branch("feat", { "a.txt": "theirs\n" }));
			commit(repo, "on main", { "a.txt": "ours\n" });
			git("push", "-q");
			const before = snapshot();
			await pick(id);
			await stops(id, /conflicts with main in a\.txt/, before);
		});

		it("on uncommitted changes, staged or not", async () => {
			for (const [name, act] of [
				["feat", () => write(repo, { "a.txt": "half done\n" })],
				["feat2", () => git("add", "a.txt")],
			] as const) {
				const id = await offer(name, branch(name, { [`${name}.txt`]: "2\n" }));
				act();
				const before = snapshot();
				await pick(id);
				await stops(id, /uncommitted changes: a\.txt/, before);
				assert.equal(readFileSync(join(repo, "a.txt"), "utf8"), "half done\n");
			}
		});

		it("on an untracked file in the way", async () => {
			const id = await offer("feat", branch("feat", { "b.txt": "2\n" }));
			write(repo, { "b.txt": "mine\n" });
			const before = snapshot();
			await pick(id);
			await stops(id, /in the way of files the branch adds: b\.txt/, before);
			assert.equal(readFileSync(join(repo, "b.txt"), "utf8"), "mine\n");
		});

		it("on a merge under way in the checkout", async () => {
			const id = await offer("feat", branch("feat", { "b.txt": "2\n" }));
			branch("other", { "c.txt": "3\n" });
			git("merge", "-q", "--no-ff", "--no-commit", "other");
			const before = snapshot();
			await pick(id);
			await stops(id, /a merge is in progress/, before);
			assert.ok(existsSync(join(repo, ".git", "MERGE_HEAD")));
		});

		it("on local commits origin does not have", async () => {
			const id = await offer("feat", branch("feat", { "b.txt": "2\n" }));
			commit(repo, "not pushed", { "c.txt": "3\n" });
			let before = snapshot();
			await pick(id);
			await stops(id, /has commits that origin\/main does not have/, before);
			pushElsewhere({ "d.txt": "4\n" });
			const second = await offer("feat2", branch("feat2", { "e.txt": "5\n" }));
			before = snapshot();
			await pick(second);
			await stops(second, /has commits that origin\/main does not have/, before);
		});

		it("on a push origin refuses", async () => {
			const id = await offer("feat", branch("feat", { "b.txt": "2\n" }));
			const hook = join(origin, "hooks", "pre-receive");
			writeFileSync(hook, "#!/bin/sh\necho 'main is protected' >&2\nexit 1\n");
			chmodSync(hook, 0o755);
			const before = snapshot();
			await pick(id);
			await stops(id, /push to origin\/main was refused: .*main is protected/, before);
		});

		it("on a push that lost a race", async () => {
			const id = await offer("feat", branch("feat", { "b.txt": "2\n" }));
			await h.close();
			let theirs = "";
			await start({
				at: (point) => {
					if (point === "built") theirs = pushElsewhere({ "d.txt": "4\n" });
				},
			});
			const before = snapshot();
			await pick(id);
			await waitFor(() => theirs !== "");
			await stops(id, /was refused/, { ...before, remote: theirs });
		});

		it("on an origin that cannot be reached", async () => {
			const id = await offer("feat", branch("feat", { "b.txt": "2\n" }));
			const before = snapshot();
			git("remote", "set-url", "origin", join(home, "nowhere.git"));
			await pick(id);
			await stops(id, /could not fetch main from origin/, before);
		});

		it("on a branch that is gone", async () => {
			const id = await offer("feat", branch("feat", { "b.txt": "2\n" }));
			git("worktree", "remove", "--force", join(home, "wt-feat"));
			git("branch", "-D", "feat");
			const before = snapshot();
			await pick(id);
			await stops(id, /no local branch feat any more/, before);
		});
	});

	it("says so when origin has the merge but the checkout got changes meanwhile", async () => {
		const id = await offer("feat", branch("feat", { "b.txt": "2\n" }));
		const before = local();
		const hook = join(origin, "hooks", "post-receive");
		writeFileSync(hook, `#!/bin/sh\necho "typing" > "${join(repo, "a.txt")}"\n`);
		chmodSync(hook, 0o755);
		await pick(id);
		const event = await ended(id);
		assert.equal(event.phase, "merged");
		assert.match(event.text, /Your local main did not follow: .*uncommitted changes: a\.txt/);
		assert.equal(local(), before);
		assert.equal(remote(), event.commit);
		assert.equal(readFileSync(join(repo, "a.txt"), "utf8"), "typing\n");
	});

	it("does two merges of one repository after each other", async () => {
		const a = await offer("a", branch("a", { "1.txt": "1\n" }));
		const b = await offer("b", branch("b", { "2.txt": "2\n" }));
		await Promise.all([pick(a), pick(b)]);
		assert.equal((await ended(a)).phase, "merged");
		assert.equal((await ended(b)).phase, "merged");
		assert.equal(mergesOnMain(), 2);
		assert.equal(remote(), local());
		assert.equal(git("status", "--porcelain"), "");
	});

	describe("a helmd restart", () => {
		for (const point of ["picked", "built", "landed", "settled"] as const) {
			it(`after "${point}" ends in one merge, told once`, async () => {
				const head = branch("feat", { "b.txt": "2\n" });
				const id = await offer("feat", head);
				await crashAt(point, () => pick(id));
				assert.equal((await ended(id)).phase, "merged");
				assert.equal(mergesOnMain(), 1);
				assert.equal(remote(), local());
				assert.equal(item(id), undefined);
				assert.equal(h.eventsOf("merge.changed").length, 1);
			});
		}

		it("between the push and local main pushes nothing twice", async () => {
			const id = await offer("feat", branch("feat", { "b.txt": "2\n" }));
			let pushed = "";
			await crashAt(
				"built",
				() => pick(id),
				() => {
					// The push had gone out when it died.
					pushed = JSON.parse(readFileSync(mergesPath(h.ctx), "utf8")).jobs[0].built.mergeCommit;
					git("push", "-q", "origin", `${pushed}:refs/heads/main`);
				},
			);
			const event = await ended(id);
			assert.equal(event.phase, "merged");
			assert.equal(event.commit, pushed);
			assert.equal(remote(), pushed);
			assert.equal(local(), pushed);
		});

		it("with main moved meanwhile stops and says so", async () => {
			const id = await offer("feat", branch("feat", { "b.txt": "2\n" }));
			let theirs = "";
			await crashAt(
				"built",
				() => pick(id),
				() => {
					theirs = pushElsewhere({ "d.txt": "4\n" });
				},
			);
			await stops(id, /was refused/, { ...snapshot(), remote: theirs });
		});

		it("with origin out of reach says it is not known", async () => {
			const id = await offer("feat", branch("feat", { "b.txt": "2\n" }));
			const before = snapshot();
			await crashAt(
				"built",
				() => pick(id),
				() => git("remote", "set-url", "origin", join(home, "nowhere.git")),
			);
			await stops(id, /not known whether the push of/, before);
		});

		it("that lost the job file reports the merge as lost", async () => {
			const id = await offer("feat", branch("feat", { "b.txt": "2\n" }));
			const before = snapshot();
			await crashAt(
				"picked",
				() => pick(id),
				() => writeFileSync(mergesPath(h.ctx), "{ half"),
			);
			await stops(id, /lost track/, before);
			assert.ok(existsSync(`${mergesPath(h.ctx)}.broken`));
		});
	});

	describe("the offer", () => {
		it("is refused when it could not merge, and adds no item", async () => {
			const head = branch("feat", { "b.txt": "2\n" });
			const cases: Array<[Partial<MergeOffer>, RegExp]> = [
				[{ option: "Merge" }, /not the label/],
				[{ commit: local() }, /feat is at/],
				[{ branch: "nope" }, /no local branch nope/],
				[{ into: "nope" }, /no local branch nope/],
				[{ into: "feat" }, /same branch/],
				[{ branch: "--force" }, /must not start/],
				[{ project: join(home, "nowhere") }, /there is no/],
				[{ message: " " }, /message/],
			];
			for (const [more, why] of cases) await assert.rejects(offer("feat", head, more), why);
			const hook = join(repo, ".git", "hooks", "commit-msg");
			mkdirSync(join(hook, ".."), { recursive: true });
			writeFileSync(hook, "#!/bin/sh\n");
			chmodSync(hook, 0o755);
			await assert.rejects(offer("feat", head), /commit-msg hook/);
			assert.equal(h.digests.current(AGENT).needsYou.length, 0);
		});

		it("cannot be written through the digest, and does not survive a reworded question", async () => {
			const head = branch("feat", { "b.txt": "2\n" });
			const id = await offer("feat", head);
			const merge = item(id)?.merge;
			const set = (needsYou: unknown[]) =>
				h.client.request("digest.set", { agentId: AGENT, digest: { headline: "x", needsYou } } as never);
			await set([
				{ id, text: "Merge feat?" },
				{ id: "forged", text: "Merge?", options: OPTIONS, merge },
			]);
			assert.deepEqual(item(id)?.merge, merge);
			assert.equal(item("forged")?.merge, undefined);
			await set([{ id, text: "Merge everything?" }]);
			assert.equal(item(id)?.merge, undefined);
		});
	});

	describe("approving the review", () => {
		/** A thread's branch with a guide with one high-risk group, and an offer that links to the review. */
		const reviewed = async () => {
			const { thread } = await startThread(h, { agentId: AGENT, name: "Work", task: "go" });
			await waitFor(() => h.supervisor.thread(thread.id).state === "idle");
			const head = commit(thread.worktree?.path as string, "work", { "w.txt": "w\n" });
			const child = await h.child("thread", thread.id);
			const { skeleton } = await child.request("review.skeleton", {});
			const hunks = skeleton.files.flatMap((f) => f.hunks.map((x) => ({ id: x.id })));
			const group = {
				id: "g",
				title: "G",
				summary: "s",
				attention: "judgment",
				risk: "high",
				why: "w",
				hunks,
			} as const;
			const guide = { title: "T", overview: "o", groups: [group] };
			assert.equal((await child.request("review.submitGuide", { head, guide })).accepted, true);
			const { itemId } = await h.client.request("digest.needsYou", {
				agentId: AGENT,
				add: { text: "Merge it?", options: OPTIONS, threadId: thread.id, link: `helm://review/${thread.id}` },
				merge: { option: "Merge it", branch: thread.worktree?.branch as string, commit: head, message: "Merge work" },
			});
			return { head, thread, id: itemId as string };
		};
		const approve = (threadId: string, mergeCommit: string, more: Record<string, unknown> = {}) =>
			h.client.request("review.setState", { threadId, verdict: "approved", mergeCommit, ...more });

		it("holds on unreviewed high-risk groups, then merges the commit on screen", async () => {
			const { head, thread, id } = await reviewed();
			const before = snapshot();
			const held = await approve(thread.id, head);
			assert.deepEqual(held.gate, { unreviewedHighRisk: ["g"] });
			assert.deepEqual(snapshot(), before);
			assert.equal((await approve(thread.id, head, { override: true })).answered?.itemId, id);
			assert.equal((await ended(id)).phase, "merged");
			assert.equal(git("log", "-1", "--format=%P", "main").split(" ")[1], head);
		});

		it("with a comment, also only an image, or without the commit, goes to the agent", async () => {
			const shot = { mimeType: "image/png", data: png(4, 4).toString("base64") };
			for (const more of [{ summary: "Squash it" }, { summaryImages: [shot] }, { mergeCommit: undefined }]) {
				const { head, thread, id } = await reviewed();
				const before = snapshot();
				await approve(thread.id, head, { override: true, ...more });
				await waitFor(() => item(id)?.answer !== undefined);
				assert.equal(item(id)?.merge?.state, undefined);
				assert.deepEqual(snapshot(), before);
			}
			assert.equal(h.eventsOf("merge.changed").length, 0);
			const got = h.world.children.flatMap((c) => c.received).filter((r) => r.images?.length === 1);
			assert.deepEqual(got[0]?.images, [{ type: "image", ...shot }]);
		});

		it("with a comment not sent yet goes to the agent", async () => {
			const { head, thread, id } = await reviewed();
			await h.client.request("review.setState", {
				threadId: thread.id,
				comment: { id: "c1", anchor: { groupId: "g" }, text: "Why?" },
			});
			const before = snapshot();
			await approve(thread.id, head, { override: true });
			await waitFor(() => item(id)?.answer !== undefined);
			assert.equal(item(id)?.merge?.state, undefined);
			assert.deepEqual(snapshot(), before);
		});
	});

	describe("the task", () => {
		/** A thread of the agent with a commit on its branch, and an offer of it. */
		const threadOffer = async () => {
			const { thread } = await startThread(h, { agentId: AGENT, name: "Work", task: "go" });
			await waitFor(() => h.supervisor.thread(thread.id).state === "idle");
			const head = commit(thread.worktree?.path as string, "work", { "w.txt": "w\n" });
			const id = await offer(thread.worktree?.branch as string, head, {}, thread.id);
			assert.equal(item(id)?.merge?.threadId, thread.id);
			return { thread, id };
		};
		const plan = async (tasks: Array<{ title: string; autoStart?: boolean; blockedBy?: string[] }>) => {
			const made = await h.client.request("task.plan", {
				agentId: AGENT,
				tasks: tasks.map((t) => ({ brief: "do it", ...t })),
			});
			return made.tasks.map((t) => t.id);
		};

		it("is done, its thread archived, and only the queued ready task starts", async () => {
			const { thread, id } = await threadOffer();
			const [plain, queued, later] = await plan([
				{ title: "Plain" },
				{ title: "Queued", autoStart: true, blockedBy: [thread.id] },
				{ title: "Later", autoStart: true, blockedBy: [thread.id] },
			]);
			await pick(id);
			await ended(id);
			const { store } = h.ctx;
			assert.equal(store.getTask(thread.id)?.status, "done");
			assert.equal(store.getThread(thread.id)?.state, "archived");
			assert.equal(store.getTask(queued as string)?.status, "active");
			assert.equal(store.getTask(later as string)?.status, "pending");
			assert.equal(store.getTask(plain as string)?.status, "pending");
			await waitFor(() => agentGot().some((t) => /Started .*"Queued"[\s\S]*Ready to start: .*"Later"/.test(t)));
		});

		it("tells another thread that changed the same file that main moved", async () => {
			const { id } = await threadOffer();
			const { thread } = await startThread(h, { agentId: AGENT, name: "Other", task: "go" });
			await waitFor(() => h.supervisor.thread(thread.id).state === "idle");
			commit(thread.worktree?.path as string, "mine", { "w.txt": "mine\n" });
			// Main as it was; after the merge's own look, one more: a move counts once it held for a tick.
			await mainMovesOf(h.ctx)?.tick();
			await pick(id);
			await ended(id);
			await mainMovesOf(h.ctx)?.tick();
			const waiting = h.supervisor.pendingFor(thread.id);
			assert.match([...waiting.inbox, ...waiting.deferred].map((d) => d.text).join("\n"), /main moved: "Merge /);
		});

		it("does not start one beyond the agent's thread limit", async () => {
			const { id } = await threadOffer();
			await startThread(h, { agentId: AGENT, name: "Other", task: "go" });
			await h.client.request("agent.update", { agentId: AGENT, patch: { limits: { maxThreads: 1 } } });
			const [queued] = await plan([{ title: "Queued", autoStart: true }]);
			await pick(id);
			assert.equal((await ended(id)).phase, "merged");
			assert.equal(h.ctx.store.getTask(queued as string)?.status, "pending");
			await waitFor(() => agentGot().some((t) => /Could not start .*"Queued".*limit 1/.test(t)));
		});

		it("starts nothing after a merge that stopped", async () => {
			const { thread, id } = await threadOffer();
			const [queued] = await plan([{ title: "Queued", autoStart: true }]);
			write(repo, { "a.txt": "half done\n" });
			const before = snapshot();
			await pick(id);
			await stops(id, /uncommitted changes/, before);
			assert.equal(h.ctx.store.getTask(queued as string)?.status, "pending");
			assert.equal(h.ctx.store.getTask(thread.id)?.status, "active");
		});
	});
});
