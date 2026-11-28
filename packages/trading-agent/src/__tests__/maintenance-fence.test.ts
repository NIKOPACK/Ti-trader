import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { type AccountRiskLimits, writeJsonFile } from "@nikopack/ti-trading-engine";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getTrading, initTrading, TradingRuntime } from "../context.ts";
import { PlanStore } from "../plans/store.ts";
import { DEFAULT_CONFIG, saveExchangeKeys, saveTradingConfig } from "../state.ts";

const fixtures = vi.hoisted(() => ({ path: `.maintenance-fence-${process.pid}-${Date.now()}` }));

vi.mock("ccxt", () => {
	/** Public market data for one spot market; the Paper ledger, engine and journal stay real. */
	class PublicMarketFixture {
		precisionMode = 4;
		markets: Record<string, unknown> = {};
		async loadMarkets() {
			this.markets = {
				"BTC/USDT": {
					symbol: "BTC/USDT",
					base: "BTC",
					quote: "USDT",
					spot: true,
					swap: false,
					contract: false,
					active: true,
					precision: { price: 0.01, amount: 0.0001 },
					limits: { amount: { min: 0.0001 }, cost: { min: 1 } },
				},
			};
			return this.markets;
		}
		async fetchTicker(symbol: string) {
			return { symbol, last: 100, bid: 100, ask: 100, timestamp: Date.now() };
		}
		async fetchOHLCV() {
			return [];
		}
		amountToPrecision(_symbol: string, amount: number) {
			return amount.toFixed(4);
		}
		priceToPrecision(_symbol: string, price: number) {
			return price.toFixed(2);
		}
		async close() {}
	}
	return {
		default: { exchanges: ["binance", "okx"], binance: PublicMarketFixture, okx: PublicMarketFixture },
	};
});

vi.mock("../config.ts", () => ({
	AGENT_DIR: fixtures.path,
	KEYS_PATH: `${fixtures.path}/keys.json`,
	PAPER_DIR: `${fixtures.path}/paper`,
	TRADING_CONFIG_PATH: `${fixtures.path}/trading.json`,
	TRADING_STATE_PATH: `${fixtures.path}/state.json`,
	readJsonFile: (path: string) => (existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined),
	writeJsonFile: (path: string, value: unknown) => writeJsonFile(path, value, 0o600),
}));

afterEach(() => {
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

async function paperRuntime(exchange = "binance"): Promise<TradingRuntime> {
	return TradingRuntime.init({ mode: "paper", exchange });
}

/** The fence is gone and the runtime can still open exposure. */
async function expectTrading(runtime: TradingRuntime): Promise<void> {
	expect(runtime.getExecutionStatus().maintenance).toBeUndefined();
	const engine = runtime.tradingEngine;
	await expect(
		engine.placeOrder(await engine.prepareOrder("buy", { symbol: "BTC/USDT", type: "market", amount: 1 })),
	).resolves.toMatchObject({ order: { status: "closed" } });
}

describe("runtime replacement maintenance fence", () => {
	it("rejects an unknown exchange id before taking the fence", async () => {
		const runtime = await paperRuntime();

		await expect(runtime.setExchange("binanse")).rejects.toThrow(/Unknown exchange "binanse"/);
		expect(runtime.config.exchange).toBe("binance");
		await expectTrading(runtime);
		// The bought position makes the switch an explicit account change.
		await runtime.setExchange("okx", { confirmAccountSwitch: true });
		await expectTrading(runtime);
		await runtime.close();
	});

	it("releases the fence when the replacement client cannot be created", async () => {
		saveExchangeKeys({ okx: { apiKey: "MOCK-KEY", secret: "MOCK-SECRET" } });
		const runtime = await paperRuntime("okx");

		await expect(runtime.setMode("live")).rejects.toThrow(/passphrase/);
		expect(runtime.config.mode).toBe("paper");
		await expectTrading(runtime);
		await runtime.close();
	});

	it("releases the fence when the replacement engine cannot be created", async () => {
		saveTradingConfig({
			...DEFAULT_CONFIG,
			exchange: "binance",
			risk: { ...DEFAULT_CONFIG.risk, account: hardLimits },
		});
		const runtime = await paperRuntime();

		await expect(runtime.patchConfig({ risk: { account: { ...hardLimits, maxDailyLoss: 50 } } })).rejects.toThrow(
			/Persisted account hard limits differ/,
		);
		expect(runtime.config.risk.account?.maxDailyLoss).toBe(100);
		expect(runtime.getExecutionStatus().maintenance).toBeUndefined();
		await runtime.close();
	});

	it("releases the fence when saving the configuration fails", async () => {
		const runtime = await paperRuntime();
		mkdirSync(`${fixtures.path}/trading.json`, { recursive: true });

		await expect(runtime.setExchange("okx")).rejects.toThrow();
		expect(runtime.config.exchange).toBe("binance");
		await expectTrading(runtime);
		await runtime.close();
	});

	it("completes the switch and the fence when the old client fails to close", async () => {
		const runtime = await paperRuntime();
		const oldClient = (runtime as unknown as { client: { close: () => Promise<void> } }).client;
		vi.spyOn(oldClient, "close").mockRejectedValueOnce(new Error("old client close failed"));

		await expect(runtime.setExchange("okx")).rejects.toThrow("old client close failed");
		expect(runtime.config.exchange).toBe("okx");
		await expectTrading(runtime);
		await runtime.close();
	});

	it("releases the fence when Paper reset cannot archive plans", async () => {
		const runtime = await paperRuntime();
		vi.spyOn(PlanStore.prototype, "markPaperReset").mockImplementation(() => {
			throw new Error("plan archive unavailable");
		});

		await expect(runtime.resetPaperAccount(5_000, { confirmExposure: true })).rejects.toThrow(
			"plan archive unavailable",
		);
		expect(runtime.config.paper.startQuote).toBe(DEFAULT_CONFIG.paper.startQuote);
		await expectTrading(runtime);
		await runtime.close();
	});

	it("releases the fence when replacing the process runtime fails", async () => {
		const first = await initTrading({ mode: "paper", exchange: "binance" });

		await expect(initTrading({ mode: "paper", exchange: "binanse" })).rejects.toThrow(/Unknown exchange/);
		expect(getTrading()).toBe(first);
		await expectTrading(first);
		await first.close();
	});
});
