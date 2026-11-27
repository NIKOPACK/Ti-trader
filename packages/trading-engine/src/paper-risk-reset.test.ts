import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AccountRiskLimits, AccountRiskState, RiskStateStore } from "@nikopack/ti-trading-risk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TradingEngine, type TradingEngineConfig } from "./engine.ts";
import { accountRiskKey, ExecutionJournal, type ExecutionRiskState, type ExecutionScope } from "./execution-journal.ts";
import { PaperExchangeClient } from "./paper-client.ts";
import type { AccountSnapshot } from "./types.ts";

const now = Date.parse("2026-09-22T00:00:00Z");
const limits: AccountRiskLimits = {
	maxGrossExposure: 1000,
	maxNetExposure: 800,
	maxAssetExposure: 400,
	maxLeverage: 2,
	maxMarginUsagePct: 50,
	maxDailyLoss: 100,
	maxDrawdown: 200,
	maxDataAgeMs: 30000,
	maxPriceDeviationPct: 2,
	minDepthRatio: 2,
	minLiquidationDistancePct: 10,
	minProtectionCoveragePct: 95,
	maxStopDistancePct: 10,
	cancelEntriesOnBreach: true,
	reduceOnBreach: true,
};
const scope: ExecutionScope = {
	accountId: "paper-account",
	exchange: "binance",
	mode: "paper",
	marketType: "spot",
	quoteCurrency: "USDT",
	positionMode: "one-way",
};
const config: TradingEngineConfig = {
	...scope,
	risk: { maxOrderNotional: 500, maxDailyNotional: 1000, allowedSymbols: [], account: limits },
};
const resources: { path: string; client: PaperExchangeClient }[] = [];

afterEach(async () => {
	for (const { path, client } of resources.splice(0)) {
		await client.close();
		rmSync(path, { recursive: true, force: true });
	}
});

function fixture() {
	const account: AccountRiskState = {
		limits,
		revision: 7,
		blockedReasons: ["lossTrip"],
		memory: {
			epoch: "old",
			date: "2026-09-22",
			dailyOpeningValue: 0,
			peakValue: 0,
			lastObservedAt: now,
			lastValue: -100,
			lossTrip: { at: now, reasons: ["maxDailyLoss"] },
		},
	};
	const related = (["spot", "usdm-futures", "both"] as const).map((marketType) =>
		accountRiskKey({ ...scope, marketType }),
	);
	const unrelated = [
		{ ...scope, accountId: "other-account" },
		{ ...scope, exchange: "okx" },
		{ ...scope, quoteCurrency: "USDC" },
		{ ...scope, mode: "live" as const },
	].map(accountRiskKey);
	let state: ExecutionRiskState = {
		paper: { date: "2026-09-22", usedDailyNotional: 25, reservedDailyNotional: 0, reservations: {} },
		live: { date: "2026-09-22", usedDailyNotional: 40, reservedDailyNotional: 0, reservations: {} },
		accountRisk: Object.fromEntries([...related, ...unrelated].map((key) => [key, structuredClone(account)])),
	};
	let failCommit = false;
	const store: RiskStateStore = {
		load: () => structuredClone(state),
		save: (next) => {
			state = structuredClone(next);
		},
		transact: (mutate) => {
			const draft = structuredClone(state);
			const result = mutate(draft);
			if (failCommit) throw new Error("injected risk commit failure");
			state = draft;
			return result;
		},
	};
	const path = mkdtempSync(join(tmpdir(), "ti-paper-risk-reset-"));
	const client = new PaperExchangeClient("binance", "USDT", 1000, 0.001, path);
	resources.push({ path, client });
	const snapshot: AccountSnapshot = {
		source: "paper:binance",
		epoch: "old",
		observedAt: now,
		oldestPriceAt: now,
		equity: 900,
		netExternalFlows: 1000,
		marginUsed: 0,
		positions: [],
		orders: [],
		prices: {},
		limitations: [],
	};
	const observe = vi.spyOn(client, "getAccountSnapshot").mockImplementation(async () => structuredClone(snapshot));
	const clock = { now: () => new Date(now) };
	const createEngine = (generation = state.executions?.admissionGeneration ?? 0) =>
		new TradingEngine(config, client, store, clock, {
			durability: "durable",
			admissionGeneration: generation,
			accountId: scope.accountId,
		});
	return {
		engine: createEngine(),
		createEngine,
		journal: new ExecutionJournal(store, config, scope, clock, 0),
		store,
		related,
		unrelated,
		snapshot,
		observe,
		failCommit: () => {
			failCommit = true;
		},
	};
}

describe("explicit Paper risk-cycle migration", () => {
	it("allows switching scopes and resetting Paper risk with an unrelated unresolved mutation", () => {
		const f = fixture();
		f.store.transact!((state) => {
			state.accountRisk![f.unrelated[0]].mutation = {
				id: "pending-cancel",
				kind: "cancel",
				symbol: "BTC/USDT",
				orderIds: ["old-order"],
			};
		});
		const pending = f.store.load().accountRisk![f.unrelated[0]];
		const replacement = f.engine.beginMaintenance("runtime-replacement");
		f.engine.cancelMaintenance(replacement.id);
		const reset = f.engine.beginMaintenance("paper-reset");
		f.engine.resetPaperRisk(reset.id);
		expect(f.store.load().accountRisk![f.unrelated[0]]).toEqual(pending);
	});
	it("resets all market scopes of only this Paper account, preserving limits and execution history", async () => {
		const f = fixture();
		const historical = f.journal.prepare(
			{
				kind: "order",
				input: { symbol: "BTC/USDT", side: "sell", type: "market", amount: 1, clientOrderId: "old-order" },
			},
			100,
			false,
			{ riskRevision: 7, intentId: "historical-intent" },
		);
		f.journal.settle(historical.id, "release", 0, "reconciled");
		const records = f.engine.listExecutions();
		const before = f.store.load();
		const maintenance = f.engine.beginMaintenance("paper-reset");
		f.engine.resetPaperRisk(maintenance.id);
		const after = f.store.load();
		expect(after.paper.usedDailyNotional).toBe(0);
		expect(after.live).toEqual(before.live);
		for (const key of f.related) {
			expect(after.accountRisk![key]).toEqual({
				limits: before.accountRisk![key].limits,
				revision: before.accountRisk![key].revision + 1,
				blockedReasons: [],
			});
		}
		for (const key of f.unrelated) expect(after.accountRisk![key]).toEqual(before.accountRisk![key]);
		expect(f.engine.listExecutions()).toEqual(records);
		expect(f.engine.findExecutionIntent("historical-intent")).toBe(historical.id);
		expect(f.engine.getExecutionStatus().maintenance?.id).toBe(maintenance.id);
		expect(f.engine.listAuditEvents()).toContainEqual(
			expect.objectContaining({
				kind: "risk-reset",
				action: "paper-account-risk-reset",
				executionId: maintenance.id,
			}),
		);
		f.snapshot.epoch = "new";
		f.snapshot.equity = 1000;
		const successor = f.createEngine(maintenance.nextGeneration);
		successor.completeMaintenance(maintenance.id);
		const observed = await successor.accountRisk!.inspect();
		expect(observed.assessment).toMatchObject({
			allowed: true,
			dailyLoss: 0,
			drawdown: 0,
			memory: { epoch: "new", dailyOpeningValue: 0, peakValue: 0 },
		});
		expect(observed.assessment.memory.lossTrip).toBeUndefined();
	});

	it("retains quota, memory and maintenance together when the migration commit fails", () => {
		const f = fixture();
		const maintenance = f.engine.beginMaintenance("paper-reset");
		const before = f.store.load();
		f.failCommit();
		expect(() => f.engine.resetPaperRisk(maintenance.id)).toThrow("injected risk commit failure");
		expect(f.store.load()).toEqual(before);
		expect(f.engine.getExecutionStatus().maintenance?.id).toBe(maintenance.id);
	});

	it("requires the original Paper-reset owner, not an arbitrary runtime or maintenance release", () => {
		const f = fixture();
		expect(() => f.engine.resetPaperRisk("missing")).toThrow(/maintenance owner/);
		const replacement = f.engine.beginMaintenance("runtime-replacement");
		expect(() => f.engine.resetPaperRisk(replacement.id)).toThrow(/maintenance changed/);
		f.engine.cancelMaintenance(replacement.id);
		const reset = f.engine.beginMaintenance("paper-reset");
		expect(() => f.createEngine().resetPaperRisk(reset.id)).toThrow(/maintenance owner/);
		expect(() => f.createEngine(reset.nextGeneration).resetPaperRisk(reset.id)).toThrow(/maintenance owner/);
		const before = f.store.load().accountRisk;
		f.engine.completeMaintenance(reset.id, "verified-abandoned-maintenance");
		expect(f.store.load().accountRisk).toEqual(before);
		const live = new ExecutionJournal(f.store, { ...config, mode: "live" }, { ...scope, mode: "live" });
		expect(() => live.resetPaperRisk(reset.id)).toThrow(/paper mode/);
	});

	it.each(["spot", "usdm-futures", "both"] as const)(
		"refuses reset with an unresolved %s account mutation",
		(marketType) => {
			const f = fixture();
			f.store.transact!((state) => {
				state.accountRisk![accountRiskKey({ ...scope, marketType })].mutation = {
					id: "pending-cancel",
					kind: "cancel",
					symbol: "BTC/USDT",
					orderIds: ["old-order"],
				};
			});
			const before = f.store.load();
			expect(() => f.engine.beginMaintenance("paper-reset")).toThrow(/unresolved account mutations/);
			expect(f.store.load()).toEqual(before);
		},
	);

	it("does not clear loss memory through a quota-only reset or an unexpected epoch change", async () => {
		const f = fixture();
		const before = f.store.load().accountRisk;
		f.engine.risk.reset();
		expect(f.store.load().accountRisk).toEqual(before);
		f.snapshot.epoch = "unexplained";
		await expect(f.createEngine().accountRisk!.inspect()).rejects.toThrow(/epoch changed/);
		expect(f.store.load().accountRisk![accountRiskKey(scope)].memory).toEqual(before![accountRiskKey(scope)].memory);
	});

	it.each([false, true])(
		"rejects an observation crossing reset without contaminating new memory (failure=%s)",
		async (failed) => {
			const f = fixture();
			let finish!: (snapshot: AccountSnapshot) => void;
			let reject!: (error: Error) => void;
			f.observe.mockImplementationOnce(
				() =>
					new Promise<AccountSnapshot>((resolve, fail) => {
						finish = resolve;
						reject = fail;
					}),
			);
			const pending = expect(f.engine.accountRisk!.inspect()).rejects.toThrow(/generation changed/);
			const reset = f.engine.beginMaintenance("paper-reset");
			await expect(f.engine.accountRisk!.inspect()).rejects.toThrow(/maintenance/);
			f.engine.resetPaperRisk(reset.id);
			f.snapshot.epoch = "new";
			f.snapshot.equity = 1000;
			const successor = f.createEngine(reset.nextGeneration);
			successor.completeMaintenance(reset.id);
			await successor.accountRisk!.inspect();
			const current = f.store.load();
			if (failed) reject(new Error("old snapshot unavailable"));
			else finish({ ...f.snapshot, epoch: "old" });
			await pending;
			await expect(f.engine.accountRisk!.inspect()).rejects.toThrow(/generation changed/);
			expect(() => f.engine.accountRisk!.block("old-error")).toThrow(/generation changed/);
			expect(() =>
				f.engine.accountRisk!.claim(8, { kind: "leverage", symbol: "BTC/USDT:USDT", leverage: 2 }),
			).toThrow(/generation changed/);
			expect(f.store.load()).toEqual(current);
		},
	);
});
