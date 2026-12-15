/**
 * The scheduler: interval, daily, and one-off schedules that wake an agent with a task.
 * Schedules live in `agents/<slug>/schedules.json` (through the store). One timer sleeps until
 * the earliest due time (at most `schedulerTickMs`).
 *
 * No backlog after a restart: a schedule whose due time passed while helmd was down fires once,
 * and its next run is computed from now. `nextRunAt` and `lastRunAt` are saved before the
 * agent is woken, so a crash during delivery does not fire it again.
 */

import { randomBytes } from "node:crypto";
import { invalidParams, notFound } from "../../protocol/errors.ts";
import type { Schedule, ScheduleSpec } from "../../protocol/model.ts";
import type { ClockTimer } from "../clock.ts";
import type { DaemonContext } from "../context.ts";
import { initialNextRun, nextDue, validateSpec } from "./schedule-time.ts";
import type { Supervisor } from "./supervisor.ts";
import { errorMessage } from "./util.ts";

/** Most enabled schedules one agent may have: each fire is a paid agent turn. */
export const MAX_ENABLED_SCHEDULES = 20;

export function scheduleMessage(schedule: Schedule): string {
	return `${scheduleMessagePrefix(schedule.id)} ${schedule.task}`;
}

function scheduleMessagePrefix(scheduleId: string): string {
	return `[helm] Scheduled task (schedule ${scheduleId}):`;
}

export class Scheduler {
	private readonly ctx: DaemonContext;
	private readonly supervisor: Supervisor;
	private readonly now: () => Date;
	private readonly tickMs: number;
	private timer: ClockTimer | undefined;
	private running = false;
	private stopped = false;

	constructor(ctx: DaemonContext, supervisor: Supervisor, options: { now: () => Date; tickMs: number }) {
		this.ctx = ctx;
		this.supervisor = supervisor;
		this.now = options.now;
		this.tickMs = options.tickMs;
	}

	/** Begin firing (after recovery, so agents get due schedules after restart notes). */
	start(): void {
		this.stopped = false;
		this.arm(0);
	}

	stop(): void {
		this.stopped = true;
		this.timer?.clear();
		this.timer = undefined;
	}

	list(agentId?: string): Schedule[] {
		const agents = agentId ? [agentId] : this.ctx.store.listAgents({ includeArchived: true }).map((c) => c.id);
		return agents.flatMap((id) => this.ctx.store.getSchedules(id));
	}

	set(agentId: string, params: { scheduleId?: string; task: string; spec: ScheduleSpec; enabled?: boolean }): Schedule {
		if (typeof params.task !== "string" || params.task.trim().length === 0) throw invalidParams("task is required");
		const spec = validateSpec(params.spec);
		const schedules = this.ctx.store.getSchedules(agentId);
		const now = this.now();
		const iso = now.toISOString();
		let schedule: Schedule;
		if (params.scheduleId) {
			const index = schedules.findIndex((s) => s.id === params.scheduleId);
			const existing = schedules[index];
			if (!existing) throw notFound(`schedule ${params.scheduleId}`);
			schedule = {
				...existing,
				task: params.task.trim(),
				spec,
				enabled: params.enabled ?? existing.enabled,
				updatedAt: iso,
			};
			schedules[index] = schedule;
		} else {
			schedule = {
				id: `sch-${randomBytes(4).toString("hex")}`,
				agentId,
				task: params.task.trim(),
				spec,
				enabled: params.enabled ?? true,
				createdAt: iso,
				updatedAt: iso,
			};
			schedules.push(schedule);
		}
		const others = schedules.filter((s) => s.enabled && s.id !== schedule.id).length;
		if (schedule.enabled && others >= MAX_ENABLED_SCHEDULES) {
			throw invalidParams(
				`an agent may have at most ${MAX_ENABLED_SCHEDULES} enabled schedules (it has ${others}); cancel or disable one first, or fold several tasks into one schedule`,
			);
		}
		const next = initialNextRun(spec, now, new Date(schedule.createdAt));
		if (next) schedule.nextRunAt = next.toISOString();
		else delete schedule.nextRunAt;
		this.ctx.store.saveSchedules(agentId, schedules);
		this.arm(0);
		return schedule;
	}

	/** Remove a schedule. `allowed` decides whether the caller may touch its agent. */
	cancel(scheduleId: string, allowed: (agentId: string) => boolean): boolean {
		for (const agent of this.ctx.store.listAgents({ includeArchived: true })) {
			const schedules = this.ctx.store.getSchedules(agent.id);
			const index = schedules.findIndex((s) => s.id === scheduleId);
			if (index === -1) continue;
			if (!allowed(agent.id)) return false;
			schedules.splice(index, 1);
			this.ctx.store.saveSchedules(agent.id, schedules);
			this.arm(0);
			return true;
		}
		return false;
	}

	/** Find a schedule's agent (for scoping checks). */
	agentOf(scheduleId: string): string | undefined {
		for (const agent of this.ctx.store.listAgents({ includeArchived: true })) {
			if (this.ctx.store.getSchedules(agent.id).some((s) => s.id === scheduleId)) return agent.id;
		}
		return undefined;
	}

	private arm(delayMs: number): void {
		if (this.stopped) return;
		this.timer?.clear();
		this.timer = this.ctx.clock.setTimeout(() => {
			this.timer = undefined;
			void this.tick();
		}, delayMs);
	}

	/** Fire every due schedule, then sleep until the next one. Exposed for tests. */
	async tick(): Promise<void> {
		if (this.running || this.stopped) return;
		this.running = true;
		let earliest = Number.POSITIVE_INFINITY;
		try {
			const now = this.now();
			for (const agent of this.ctx.store.listAgents()) {
				// Viewer state (portable agents): the machine holding the agent's lease fires its schedules;
				// here they are left as they are (not advanced), as while the agent is handed over.
				if (!this.supervisor.runsHere(agent.id)) continue;
				const schedules = this.ctx.store.getSchedules(agent.id);
				const due: Schedule[] = [];
				let changed = false;
				for (const schedule of schedules) {
					if (!schedule.enabled || !schedule.nextRunAt) continue;
					const at = Date.parse(schedule.nextRunAt);
					if (at > now.getTime()) {
						earliest = Math.min(earliest, at);
						continue;
					}
					schedule.lastRunAt = now.toISOString();
					const next = nextDue(schedule.spec, now, new Date(schedule.createdAt));
					if (next) {
						schedule.nextRunAt = next.toISOString();
						earliest = Math.min(earliest, next.getTime());
					} else {
						delete schedule.nextRunAt;
						if (schedule.spec.kind === "once") schedule.enabled = false;
					}
					due.push({ ...schedule });
					changed = true;
				}
				if (changed) this.ctx.store.saveSchedules(agent.id, schedules);
				for (const schedule of due) await this.fire(agent.id, agent.threadId, schedule);
			}
		} catch (error) {
			this.ctx.log.error("scheduler tick failed", error);
		} finally {
			this.running = false;
		}
		const wait = Number.isFinite(earliest) ? Math.max(0, earliest - this.now().getTime()) : this.tickMs;
		this.arm(Math.min(wait, this.tickMs));
	}

	private async fire(agentId: string, threadId: string, schedule: Schedule): Promise<void> {
		// Coalesce: while this schedule's last message still waits (no slot, held, or queued in Pi
		// and not yet consumed), another copy would only pile up behind it. Deferred messages (after a
		// failed start or a stop) do not count: they only go out with the next message, so a fire is
		// what retries them.
		const prefix = scheduleMessagePrefix(schedule.id);
		const pending = this.supervisor.pendingFor(threadId);
		const waiting = [...pending.inbox, ...pending.inflight].some(
			(d) => d.source === "schedule" && d.text.startsWith(prefix),
		);
		if (waiting) {
			this.ctx.log.info(`schedule ${schedule.id}: its previous message to ${agentId} still waits; skipped this run`);
			return;
		}
		this.ctx.publish({ type: "schedule.fired", agentId, schedule });
		const text = scheduleMessage(schedule);
		try {
			const delivery = await this.supervisor.deliver(threadId, { text, mode: "queue", source: "schedule" });
			this.supervisor.announceAgentMessage(threadId, { text, mode: "queue", source: "schedule" }, delivery);
		} catch (error) {
			this.ctx.log.warn(`schedule ${schedule.id} could not wake ${agentId}: ${errorMessage(error)}`);
		}
	}
}
