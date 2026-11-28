import type * as Fs from "node:fs";
import { existsSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { type AccountRiskLimits, accountRiskKey, type MarketType, writeJsonFile } from "@nikopack/ti-trading-engine";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TradingRuntime } from "../context.ts";
import { DEFAULT_CONFIG, loadTradingState, saveTradingConfig, transactTradingState } from "../state.ts";

const fixtures = vi.hoisted(() => ({
	path: `.paper-reset-durability-${process.pid}-${Date.now()}`,
	handles: new Map<number, string>(),
	fail: false,
	failState: false,
}));
vi.mock("ccxt", () => ({
	default: {
		exchanges: ["binance"],
		binance: class {
			async loadMarkets() {
				return {};
			}
			async close() {}
		},
	},
}));
vi.mock("node:fs", async (importOriginal) => {
	const fs = await importOriginal<typeof Fs>();
	return {
		...fs,
		openSync: (...args: Parameters<typeof Fs.openSync>) => {
			const fd = fs.openSync(...args);
			fixtures.handles.set(fd, String(args[0]));
			return fd;
		},
		fsyncSync: (fd: number) => {
			const handle = fixtures.handles.get(fd);
			if (fixtures.fail && handle !== undefined && path.basename(handle).startsWith("binance-USDT-futures.json"))
				throw new Error("injected Paper snapshot sync failure");
			if (fixtures.failState && handle !== undefined && path.basename(handle).startsWith("state.json"))
				throw new Error("injected risk state sync failure");
			fs.fsyncSync(fd);
		},
		closeSync: (fd: number) => {
			fixtures.handles.delete(fd);
			fs.closeSync(fd);
		},
	};
});
vi.mock("../config.ts", () => ({
	KEYS_PATH: `${fixtures.path}/keys.json`,
	PAPER_DIR: `${fixtures.path}/paper`,
	TRADING_CONFIG_PATH: `${fixtures.path}/trading.json`,
	TRADING_STATE_PATH: `${fixtures.path}/state.json`,
	readJsonFile: (path: string) => (existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined),
	writeJsonFile: (path: string, state: unknown) => writeJsonFile(path, state, 0o600),
}));

afterEach(() => {
	fixtures.fail = false;
	fixtures.failState = false;
	vi.restoreAllMocks();
	rmSync(fixtures.path, { recursive: true, force: true });
});

const hardLimits: AccountRiskLimits = {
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

async function riskRuntime(marketType: MarketType): Promise<TradingRuntime> {
	saveTradingConfig({
		...DEFAULT_CONFIG,
		exchange: "binance",
		marketType,
		risk: { ...DEFAULT_CONFIG.risk, account: hardLimits },
	});
	const runtime = await TradingRuntime.init();
	await runtime.tradingEngine.accountRisk!.inspect();
	transactTradingState((state) => {
		const account = state.accountRisk![accountRiskKey(runtime.getExecutionScope())];
		account.memory!.lossTrip = { at: Date.now(), reasons: ["maxDailyLoss"] };
		account.blockedReasons = ["maxDailyLoss", "lossTrip"];
	});
	runtime.tradingEngine.risk.record(100);
	return runtime;
}

describe("Paper reset durability before risk and admission", () => {
	it("preserves quota and maintenance when either account snapshot cannot be flushed", async () => {
		saveTradingConfig({ ...DEFAULT_CONFIG, exchange: "binance", marketType: "both" });
		const runtime = await TradingRuntime.init();
		runtime.tradingEngine.risk.record(100);
		fixtures.fail = true;
		await expect(runtime.resetPaperAccount(2000, { confirmExposure: true })).rejects.toThrow(/snapshot sync failure/);
		expect(runtime.tradingEngine.risk.usage().used).toBe(100);
		const maintenance = runtime.getExecutionStatus().maintenance!;
		expect(maintenance.action).toBe("paper-reset");
		expect(existsSync(`${fixtures.path}/paper/binance-USDT.transaction.json`)).toBe(true);
		fixtures.fail = false;
		await runtime.close();
		const restarted = await TradingRuntime.init();
		expect(restarted.getExecutionStatus().maintenance?.id).toBe(maintenance.id);
		expect(restarted.tradingEngine.risk.usage().used).toBe(100);
		for (const file of ["binance-USDT.json", "binance-USDT-futures.json"]) {
			expect(JSON.parse(readFileSync(`${fixtures.path}/paper/${file}`, "utf8"))).toMatchObject({
				balances: { USDT: 2000 },
			});
		}
		expect(existsSync(`${fixtures.path}/paper/binance-USDT.transaction.json`)).toBe(false);
		restarted.resolveMaintenance(maintenance.id, "independently-verified-account");
		expect(restarted.getExecutionStatus().admission.stale).toBe(true);
		await restarted.close();
	});

	it("only clears quota and advances admission after both durable account snapshots complete", async () => {
		saveTradingConfig({ ...DEFAULT_CONFIG, exchange: "binance", marketType: "both" });
		const runtime = await TradingRuntime.init();
		runtime.tradingEngine.risk.record(100);
		const accountId = runtime.getExecutionScope().accountId;
		await runtime.resetPaperAccount(2000, { confirmExposure: true });
		expect(runtime.tradingEngine.risk.usage().used).toBe(0);
		expect(runtime.getExecutionStatus()).toMatchObject({
			accountId,
			maintenance: undefined,
			admission: { generation: 1, currentGeneration: 1, stale: false },
		});
		await runtime.close();
		const restarted = await TradingRuntime.init();
		expect(restarted.tradingEngine.risk.usage().used).toBe(0);
		expect(restarted.config.paper.startQuote).toBe(2000);
		expect(restarted.getExecutionStatus().admission.stale).toBe(false);
		await restarted.close();
	});

	it.each(["spot", "usdm-futures", "both"] as const)(
		"migrates %s hard risk to the new ledger epoch and survives restart",
		async (marketType) => {
			const runtime = await riskRuntime(marketType);
			const scope = runtime.getExecutionScope();
			const previous = runtime.tradingEngine;
			const epoch = previous.accountRisk!.state()!.memory!.epoch;
			await new Promise((resolve) => setTimeout(resolve, 2));
			await runtime.resetPaperAccount(2000, { confirmExposure: true });
			expect(runtime.getExecutionScope()).toEqual(scope);
			expect(runtime.tradingEngine.risk.usage().used).toBe(0);
			expect(runtime.tradingEngine.accountRisk!.state()).toMatchObject({ limits: hardLimits, blockedReasons: [] });
			expect(runtime.tradingEngine.accountRisk!.state()!.memory).toBeUndefined();
			const { snapshot, assessment } = await runtime.tradingEngine.accountRisk!.inspect();
			expect(snapshot.epoch).not.toBe(epoch);
			expect(assessment).toMatchObject({ allowed: true, dailyLoss: 0, drawdown: 0 });
			expect(assessment.memory.lossTrip).toBeUndefined();
			await expect(previous.accountRisk!.inspect()).rejects.toThrow(/generation changed/);
			await runtime.close();
			const restarted = await TradingRuntime.init();
			expect((await restarted.tradingEngine.accountRisk!.inspect()).assessment.allowed).toBe(true);
			expect(restarted.getExecutionStatus().maintenance).toBeUndefined();
			expect(restarted.config.risk.account).toEqual(hardLimits);
			await restarted.close();
		},
	);

	it.each(["ledger", "risk-state"] as const)(
		"retains old quota and loss memory when %s persistence fails",
		async (failure) => {
			const runtime = await riskRuntime("both");
			const before = loadTradingState();
			if (failure === "ledger") {
				fixtures.fail = true;
			} else {
				const migrate = runtime.tradingEngine.resetPaperRisk.bind(runtime.tradingEngine);
				vi.spyOn(runtime.tradingEngine, "resetPaperRisk").mockImplementationOnce((id) => {
					fixtures.failState = true;
					try {
						migrate(id);
					} finally {
						fixtures.failState = false;
					}
				});
			}
			await expect(runtime.resetPaperAccount(2000, { confirmExposure: true })).rejects.toThrow(/sync failure/);
			fixtures.fail = false;
			const after = loadTradingState();
			expect(after.paper).toEqual(before.paper);
			expect(after.accountRisk).toEqual(before.accountRisk);
			expect(runtime.getExecutionStatus().maintenance?.action).toBe("paper-reset");
			await runtime.close();
			const restarted = await TradingRuntime.init();
			await expect(restarted.tradingEngine.accountRisk!.inspect()).rejects.toThrow(/maintenance/);
			expect(loadTradingState().accountRisk).toEqual(before.accountRisk);
			await restarted.close();
		},
	);

	it("refuses reset before touching either ledger when an account mutation is unresolved", async () => {
		const runtime = await riskRuntime("both");
		const paths = ["binance-USDT.json", "binance-USDT-futures.json"].map((file) => `${fixtures.path}/paper/${file}`);
		const before = paths.map((file) => readFileSync(file, "utf8"));
		transactTradingState((state) => {
			state.accountRisk![accountRiskKey(runtime.getExecutionScope())].mutation = {
				id: "pending-setting",
				kind: "leverage",
				symbol: "BTC/USDT:USDT",
				leverage: 2,
			};
		});
		await expect(runtime.resetPaperAccount(2000, { confirmExposure: true })).rejects.toThrow(
			/unresolved account mutations/,
		);
		expect(paths.map((file) => readFileSync(file, "utf8"))).toEqual(before);
		expect(runtime.getExecutionStatus().maintenance).toBeUndefined();
		await runtime.close();
	});
});
