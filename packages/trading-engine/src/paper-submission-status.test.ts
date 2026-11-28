import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RiskStateStore, TradingRiskState } from "@nikopack/ti-trading-risk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TradingEngine, type TradingEngineConfig } from "./engine.ts";
import { PaperExchangeClient } from "./paper-client.ts";
import type { PlaceOrderInput } from "./types.ts";

/** Public market data only; the Paper ledger itself stays real. */
class StubExchange {
	last = 100;
	failTickers = false;
	/** ccxt TICK_SIZE: precision values are lot steps. */
	precisionMode = 4;
	markets: Record<string, unknown> = {};

	async fetchTicker(symbol: string) {
		if (this.failTickers) throw new Error(`Ticker unavailable for ${symbol}`);
		return { symbol, last: this.last, bid: this.last, ask: this.last, timestamp: Date.now() };
	}

	async fetchOHLCV() {
		return [];
	}

	async loadMarkets() {
		const common = {
			base: "BTC",
			quote: "USDT",
			active: true,
			precision: { price: 0.01, amount: 0.0001 },
			limits: { amount: { min: 0.0001 }, cost: { min: 1 } },
		};
		this.markets = {
			"BTC/USDT": { ...common, symbol: "BTC/USDT", spot: true, contract: false },
			"BTC/USDT:USDT": {
				...common,
				symbol: "BTC/USDT:USDT",
				settle: "USDT",
				spot: false,
				swap: true,
				contract: true,
				linear: true,
				inverse: false,
				contractSize: 1,
			},
		};
		return this.markets;
	}

	amountToPrecision(_symbol: string, amount: number) {
		return amount.toFixed(4);
	}

	priceToPrecision(_symbol: string, price: number) {
		return price.toFixed(2);
	}

	async close() {}
}

function memoryStore(): RiskStateStore {
	let state: TradingRiskState = {
		paper: { date: "2026-01-01", usedDailyNotional: 0 },
		live: { date: "2026-01-01", usedDailyNotional: 0 },
	};
	return {
		load: () => structuredClone(state),
		save: (next) => {
			state = structuredClone(next);
		},
		transact: (mutate) => {
			const next = structuredClone(state);
			const result = mutate(next);
			state = next;
			return result;
		},
	};
}

let dir: string;
let stub: StubExchange;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "paper-submission-"));
	stub = new StubExchange();
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

function paperEngine(marketType: "spot" | "usdm-futures" = "spot") {
	const client = new PaperExchangeClient(
		marketType === "spot" ? "okx" : "binance",
		"USDT",
		1_000,
		0.001,
		dir,
		marketType,
	);
	Object.assign(client as unknown as Record<string, unknown>, { exchange: stub, futuresExchange: stub });
	const config: TradingEngineConfig = {
		mode: "paper",
		marketType,
		positionMode: "one-way",
		quoteCurrency: "USDT",
		risk: { maxOrderNotional: 5_000, maxDailyNotional: 10_000, allowedSymbols: [] },
	};
	const engine = new TradingEngine(config, client, memoryStore(), undefined, {
		durability: "memory",
		accountId: "paper-fixture",
	});
	return { client, engine };
}

/** Run `beforeSubmit` after the engine's preflight, immediately before the Paper submission. */
function interceptSubmission(client: PaperExchangeClient, beforeSubmit: () => void): void {
	const submit = client.placeOrder.bind(client);
	client.placeOrder = async (input: PlaceOrderInput) => {
		beforeSubmit();
		return submit(input);
	};
}

describe("Paper submission status", () => {
	it("rejects an all-in spot buy in preflight because the known fee is counted", async () => {
		const { client, engine } = paperEngine();
		const plan = await engine.prepareOrder("buy", { symbol: "BTC/USDT", type: "market", quoteAmount: 1_000 });

		await expect(engine.placeOrder(plan)).rejects.toThrow(/Insufficient available USDT: need 1001, have 1000/);
		expect(engine.getExecutionStatus().unresolved).toEqual([]);
		expect(engine.risk.usage()).toMatchObject({ used: 0, reserved: 0 });
		expect((await client.getBalances()).find((balance) => balance.asset === "USDT")?.free).toBe(1_000);
	});

	it.each([
		[
			"a ticker read fails inside the submission",
			"spot",
			() => {
				stub.failTickers = true;
			},
			/Ticker unavailable/,
		],
		[
			"the spot fill price rises above the quote",
			"spot",
			() => {
				stub.last = 101;
			},
			/Insufficient USDT/,
		],
		[
			"the futures fill price rises above the quote",
			"usdm-futures",
			() => {
				stub.last = 102;
			},
			/futures margin/,
		],
	] as const)("releases the reservation when %s", async (_case, marketType, beforeSubmit, message) => {
		const { client, engine } = paperEngine(marketType);
		const symbol = marketType === "spot" ? "BTC/USDT" : "BTC/USDT:USDT";
		const amount = marketType === "spot" ? 9.95 : 9.9;
		interceptSubmission(client, beforeSubmit);

		await expect(
			engine.placeOrder(await engine.prepareOrder("buy", { symbol, type: "market", amount })),
		).rejects.toThrow(message);
		expect(engine.getExecutionStatus().unresolved).toEqual([]);
		expect(engine.listExecutions()).toEqual([expect.objectContaining({ status: "definite-rejection" })]);
		expect(engine.risk.usage()).toMatchObject({ used: 0, reserved: 0 });

		// New entries are not blocked by the rejected attempt.
		stub.failTickers = false;
		stub.last = 100;
		client.placeOrder = PaperExchangeClient.prototype.placeOrder.bind(client);
		await engine.placeOrder(await engine.prepareOrder("buy", { symbol, type: "market", amount: 1 }));
		expect(engine.getExecutionStatus().unresolved).toEqual([]);
	});

	it("keeps a failure after the ledger write unknown and reconciles it as filled", async () => {
		const { client, engine } = paperEngine();
		const ledger = client as unknown as { persist: () => void };
		const persist = ledger.persist.bind(client);
		ledger.persist = () => {
			persist();
			throw new Error("directory fsync failed");
		};

		await expect(
			engine.placeOrder(await engine.prepareOrder("buy", { symbol: "BTC/USDT", type: "market", amount: 1 })),
		).rejects.toThrow(/submission status unknown/);
		expect(engine.getExecutionStatus().unresolved).toHaveLength(1);

		ledger.persist = persist;
		const report = await engine.recoverExecutions({ backoffMs: 0 });
		expect(report).toMatchObject({ reconciled: 1, unresolved: 0 });
		expect(engine.risk.usage()).toMatchObject({ used: 100, reserved: 0 });
	});
});
