import { createHash, randomUUID } from "node:crypto";
import { type Condition, type TriggerDefinition, validateTriggerDefinition } from "@nikopack/ti-triggers";
import {
	cancelTriggerNotifications,
	ensureMonitoringScope,
	findMonitoringScope,
	type MonitoringScope,
	type MonitoringStore,
	monitoringScopeKey,
} from "../monitoring-state.ts";
import { SIGNAL_FACT_PREFIX } from "../signal-facts.ts";
import { parsePositionPnlFactKey } from "../trigger-facts.ts";
import {
	type AutonomousDecision,
	type AutonomousEvent,
	type AutonomousState,
	validateAutonomousState,
} from "./schema.ts";

export function newAutonomousState(): AutonomousState {
	return {
		version: 1,
		control: "stopped",
		events: [],
		receipts: {},
		sequence: 0,
		coalescedEvents: 0,
		droppedEvents: 0,
		triggerIds: [],
		summaries: [],
		failures: [],
	};
}

export type EnqueueOutcome = "queued" | "duplicate" | "dropped";

/** The UTC date (YYYY-MM-DD) that daily model limits count against. */
export function utcDay(time: number): string {
	return new Date(time).toISOString().slice(0, 10);
}

/** Today's usage record, restarted when the UTC day changes. */
function todayUsage(state: AutonomousState, now: number): NonNullable<AutonomousState["usage"]> {
	const day = utcDay(now);
	if (state.usage?.day !== day) state.usage = { day, runs: 0, tokens: 0, cost: 0 };
	return state.usage;
}

/** The daily model limit that blocks a new model run, if any. */
export function exhaustedModelBudget(
	state: AutonomousState,
	limits: { maxModelRunsPerDay: number; maxDailyModelCost?: number },
	now: number,
): "runs" | "cost" | undefined {
	if (state.usage?.day !== utcDay(now)) return undefined;
	if (state.usage.runs >= limits.maxModelRunsPerDay) return "runs";
	if (limits.maxDailyModelCost !== undefined && state.usage.cost >= limits.maxDailyModelCost) return "cost";
	return undefined;
}

export function enqueueAutonomousEvent(state: AutonomousState, event: AutonomousEvent): EnqueueOutcome {
	if (Object.hasOwn(state.receipts, event.id)) return "duplicate";
	if (state.events.length >= 256) {
		// A full backlog must never stop supervision or the decision loop: count the
		// loss so operators can see it, then keep running.
		state.droppedEvents = (state.droppedEvents ?? 0) + 1;
		return "dropped";
	}
	Object.defineProperty(state.receipts, event.id, { value: true, enumerable: true, configurable: true });
	state.events.push(event);
	state.sequence++;
	return "queued";
}

/**
 * Position, fill and risk observations only report that authoritative facts changed;
 * the model must re-query them either way. A newer observation supersedes an older
 * pending one of the same kind, so a busy account folds into one pending wake
 * instead of exhausting the backlog behind stale messages.
 */
export function noteObservationEvent(state: AutonomousState, event: AutonomousEvent): EnqueueOutcome {
	const pending = state.events.find((candidate) => candidate.kind === event.kind);
	if (!pending) return enqueueAutonomousEvent(state, event);
	pending.at = event.at;
	pending.message = event.message;
	if (event.evidence !== undefined) pending.evidence = event.evidence;
	state.coalescedEvents = (state.coalescedEvents ?? 0) + 1;
	return "queued";
}

/**
 * A receipt proves an event was observed exactly once. Once the event is consumed
 * and summarized it is audit history rather than deduplication state, and keeping
 * every historical receipt grows the persisted file and every durable write with
 * it. Retain receipts only for events that can still be referenced.
 */
function compactReceipts(state: AutonomousState): void {
	if (state.sequence === 0) return;
	const retained = new Set<string>(state.events.map((event) => event.id));
	if (state.decision) retained.add(state.decision.event.id);
	for (const summary of state.summaries) retained.add(summary.eventId);
	for (const id of Object.keys(state.receipts)) if (!retained.has(id)) delete state.receipts[id];
}

export class AutonomousStore {
	readonly store: MonitoringStore;
	readonly scope: MonitoringScope;
	private readonly now: () => number;
	constructor(store: MonitoringStore, scope: MonitoringScope, now = Date.now) {
		this.store = store;
		this.scope = scope;
		this.now = now;
	}
	read(): AutonomousState {
		const state = findMonitoringScope(this.store.read(), this.scope)?.autonomous;
		if (!state) throw new Error("Autonomous state missing");
		validateAutonomousState(state);
		return state;
	}
	mutate<T>(operation: (state: AutonomousState) => T): T {
		return this.store.transact((root) => {
			const scope = ensureMonitoringScope(root, this.scope, this.now());
			scope.autonomous ??= newAutonomousState();
			const result = operation(scope.autonomous);
			validateAutonomousState(scope.autonomous);
			return result;
		});
	}
	enqueue(event: AutonomousEvent): void {
		this.mutate((state) => enqueueAutonomousEvent(state, event));
	}
	recordModelUsage(usage: { tokens: number; cost: number }): void {
		this.mutate((state) => {
			const today = todayUsage(state, this.now());
			today.tokens += usage.tokens;
			today.cost += usage.cost;
		});
	}
	recordFailure(source: string, reason: string): void {
		this.mutate((state) => {
			// One durable write carries both the liveness heartbeat and the diagnostic.
			state.heartbeat = this.now();
			state.failures.push({ at: this.now(), source, reason });
			state.failures = state.failures.slice(-100);
		});
	}
	/** `validateSignalFact` is present when market-lab strategy signals are available to this runtime. */
	schedule(definition: TriggerDefinition, validateSignalFact?: (key: string) => void): string {
		validateTriggerDefinition(definition);
		const validateFacts = (condition: Condition): void => {
			if ("fact" in condition && condition.fact.key.startsWith(SIGNAL_FACT_PREFIX)) {
				if (!validateSignalFact)
					throw new Error(`Signal wake facts need the market-lab service: ${condition.fact.key}`);
				validateSignalFact(condition.fact.key);
			} else if ("fact" in condition) {
				const key = condition.fact.key;
				const symbol = key.startsWith("position_pnl_pct:")
					? parsePositionPnlFactKey(key).symbol
					: key.startsWith("price:")
						? key.slice("price:".length)
						: "";
				if (!/^[A-Z0-9_-]+\/[A-Z0-9_-]+(?::[A-Z0-9_-]+)?$/.test(symbol))
					throw new Error(`Unsupported wake fact: ${key}`);
			}
			if ("conditions" in condition) for (const child of condition.conditions) validateFacts(child);
			if ("condition" in condition) validateFacts(condition.condition);
		};
		validateFacts(definition.when);
		const id = `autonomous-${definition.id}`;
		return this.store.transact((root) => {
			const entry = ensureMonitoringScope(root, this.scope, this.now());
			const state = entry.autonomous;
			if (!state) throw new Error("Autonomous state missing");
			const old = entry.triggers.find((trigger) => trigger.definition.id === id);
			if (old && !state.triggerIds.includes(id)) throw new Error("Cannot modify another owner's wake");
			if (old) cancelTriggerNotifications(entry, [old.revision], this.now());
			entry.triggers = entry.triggers.filter((trigger) => trigger !== old);
			entry.triggers.push({
				definition: {
					...definition,
					id,
					// biome-ignore lint/suspicious/noThenProperty: TriggerDefinition uses this action field.
					then: { kind: "wake_agent", message: definition.then.message },
				},
				revision: randomUUID(),
				state: { status: "active", armed: true },
				updatedAt: this.now(),
			});
			if (!state.triggerIds.includes(id)) state.triggerIds.push(id);
			return id;
		});
	}
	cancelWake(id: string): void {
		this.store.transact((root) => {
			const entry = ensureMonitoringScope(root, this.scope, this.now());
			if (!entry.autonomous?.triggerIds.includes(id))
				throw new Error("Wake is missing or not owned by this model runtime");
			const old = entry.triggers.find((trigger) => trigger.definition.id === id);
			if (old) cancelTriggerNotifications(entry, [old.revision], this.now());
			entry.triggers = entry.triggers.filter((trigger) => trigger !== old);
			entry.autonomous.triggerIds = entry.autonomous.triggerIds.filter((key) => key !== id);
		});
	}
	beginDecision(): AutonomousDecision | undefined {
		const current = this.read();
		if (current.control !== "running") return undefined;
		// Nothing pending and nothing retrying: a durable write would record no progress.
		if (!current.decision && current.events.length === 0) return undefined;
		if (current.decision && current.decision.nextAttemptAt > this.now()) return undefined;
		return this.mutate((state) => {
			if (state.control !== "running") return undefined;
			if (!state.decision) {
				const event = state.events.shift();
				if (!event) return undefined;
				state.decision = {
					id: createHash("sha256")
						.update(`${monitoringScopeKey(this.scope)}:${event.id}`)
						.digest("hex"),
					event,
					attempts: 0,
					nextAttemptAt: this.now(),
					actions: [],
				};
			}
			if (state.decision.nextAttemptAt > this.now()) return undefined;
			state.decision.attempts++;
			todayUsage(state, this.now()).runs++;
			return structuredClone(state.decision);
		});
	}
	finishDecision(id: string, text: string, outcome: "completed" | "failed"): void {
		this.mutate((state) => {
			if (state.decision?.id !== id) throw new Error("Decision identity changed");
			const unfinished = state.decision.actions.filter(
				(action) => action.status === "started" || action.status === "unknown",
			);
			if (unfinished.length) {
				state.unfinishedActions ??= [];
				state.unfinishedActions.push(...unfinished.map((action) => ({ ...action, decisionId: id })));
			}
			state.summaries.push({
				id,
				eventId: state.decision.event.id,
				at: this.now(),
				text,
				outcome,
				...(state.decision.event.evidence ? { evidence: state.decision.event.evidence } : {}),
			});
			state.summaries = state.summaries.slice(-100);
			delete state.decision;
			compactReceipts(state);
		});
	}
}
