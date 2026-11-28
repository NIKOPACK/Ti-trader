import type { Exchange } from "ccxt";
import { describe, expect, it } from "vitest";
import { fetchLastPrices } from "./ccxt-prices.ts";

type PriceExchange = Pick<Exchange, "fetchTicker" | "fetchTickers" | "markets" | "has">;

function exchange(options: { batch: boolean; failBatch?: boolean; failing?: string[] }) {
	const calls = { tickers: [] as string[][], ticker: [] as string[] };
	const last: Record<string, number | undefined> = { "BTC/USDT": 100, "ETH/USDT": 10, "SOL/USDT": undefined };
	const venue = {
		markets: { "BTC/USDT": {}, "ETH/USDT": {}, "SOL/USDT": {} },
		has: { fetchTickers: options.batch },
		async fetchTickers(symbols: string[]) {
			calls.tickers.push(symbols);
			if (options.failBatch) throw new Error("batch endpoint unavailable");
			return Object.fromEntries(symbols.map((symbol) => [symbol, { symbol, last: last[symbol] }]));
		},
		async fetchTicker(symbol: string) {
			calls.ticker.push(symbol);
			if (options.failing?.includes(symbol)) throw new Error("rate limited");
			return { symbol, last: last[symbol] };
		},
	};
	return { venue: venue as unknown as PriceExchange, calls };
}

describe("fetchLastPrices", () => {
	it("prices listed symbols with one batch request and reports the rest", async () => {
		const { venue, calls } = exchange({ batch: true });

		const prices = await fetchLastPrices(venue, ["BTC/USDT", "ETH/USDT", "SOL/USDT", "DOGE/USDT", "BTC/USDT"]);

		expect(calls).toEqual({ tickers: [["BTC/USDT", "ETH/USDT", "SOL/USDT"]], ticker: [] });
		expect(Object.fromEntries(prices)).toEqual({
			"BTC/USDT": { price: 100 },
			"ETH/USDT": { price: 10 },
			"SOL/USDT": { reason: "Ticker for SOL/USDT did not provide a finite positive last price" },
			"DOGE/USDT": { reason: "Ticker unavailable for DOGE/USDT: no listed market" },
		});
	});

	it("isolates a failing symbol when the batch is unavailable", async () => {
		const { venue, calls } = exchange({ batch: true, failBatch: true, failing: ["ETH/USDT"] });

		const prices = await fetchLastPrices(venue, ["BTC/USDT", "ETH/USDT"]);

		expect(calls.ticker.sort()).toEqual(["BTC/USDT", "ETH/USDT"]);
		expect(prices.get("BTC/USDT")).toEqual({ price: 100 });
		expect(prices.get("ETH/USDT")).toEqual({ reason: "Ticker unavailable for ETH/USDT: rate limited" });
	});

	it("uses a single-symbol request when only one symbol is listed", async () => {
		const { venue, calls } = exchange({ batch: true });

		expect(await fetchLastPrices(venue, ["BTC/USDT"])).toEqual(new Map([["BTC/USDT", { price: 100 }]]));
		expect(calls).toEqual({ tickers: [], ticker: ["BTC/USDT"] });
	});
});
