import type { Exchange, Ticker } from "ccxt";
import { errorMessage } from "./error-message.ts";

/** A finite positive last trade price, or why none is available. */
export type PriceLookup = { price: number } | { reason: string };

function lastTradePrice(symbol: string, ticker: Pick<Ticker, "last"> | undefined): PriceLookup {
	const last = ticker?.last;
	if (last !== undefined && Number.isFinite(last) && last > 0) return { price: last };
	return { reason: `Ticker for ${symbol} did not provide a finite positive last price` };
}

/**
 * Last trade prices for several symbols. A venue with a batch ticker endpoint
 * answers in one request; otherwise single-symbol requests run concurrently,
 * still spaced by ccxt's rate limiter. Callers load markets first: symbols
 * missing from the loaded markets are reported without a request.
 */
export async function fetchLastPrices(
	exchange: Pick<Exchange, "fetchTicker" | "fetchTickers" | "markets" | "has">,
	symbols: readonly string[],
): Promise<Map<string, PriceLookup>> {
	const prices = new Map<string, PriceLookup>();
	const listed: string[] = [];
	for (const symbol of new Set(symbols)) {
		if (exchange.markets?.[symbol]) listed.push(symbol);
		else prices.set(symbol, { reason: `Ticker unavailable for ${symbol}: no listed market` });
	}
	if (listed.length > 1 && exchange.has?.fetchTickers === true) {
		try {
			const tickers = await exchange.fetchTickers(listed);
			for (const symbol of listed) prices.set(symbol, lastTradePrice(symbol, tickers[symbol]));
			return prices;
		} catch {
			// Per-symbol reads below isolate the symbol that failed the batch.
		}
	}
	await Promise.all(
		listed.map(async (symbol) => {
			try {
				prices.set(symbol, lastTradePrice(symbol, await exchange.fetchTicker(symbol)));
			} catch (error) {
				prices.set(symbol, { reason: `Ticker unavailable for ${symbol}: ${errorMessage(error)}` });
			}
		}),
	);
	return prices;
}
