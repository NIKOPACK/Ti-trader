/** Must match `MARKET_LAB_SIGNAL_PROVIDER_KEY` in extensions/market-lab/index.ts. */
const MARKET_LAB_SIGNAL_PROVIDER_KEY = Symbol.for("ti.marketLab.signalProvider");

export const SIGNAL_FACT_PREFIX = "signal:";

export interface SignalFactKey {
	strategy: string;
	symbol: string;
	timeframe: string;
}

/** Mirrors `MarketLabSignal` in extensions/market-lab/index.ts. */
export interface MarketLabSignal {
	/** 1 long (bullish), -1 short (bearish), 0 neither; undefined while the closed candles cannot decide. */
	value: -1 | 0 | 1 | undefined;
	closedThrough: string;
}

/** Mirrors `MarketLabSignalProvider` in extensions/market-lab/index.ts. */
export interface MarketLabSignalProvider {
	/** Throws a user-facing error for an unknown strategy, an unsupported timeframe or a malformed symbol. */
	validate(request: SignalFactKey): void;
	evaluate(request: SignalFactKey & { scope?: string; signal?: AbortSignal }): Promise<MarketLabSignal>;
}

/**
 * Split `signal:<strategy>:<symbol>:<timeframe>`. The symbol may contain `:` (for example `BTC/USDT:USDT`);
 * market-lab validates the parts.
 */
export function parseSignalFactKey(key: string): SignalFactKey {
	if (!key.startsWith(SIGNAL_FACT_PREFIX)) throw new Error(`not a signal fact key: "${key}"`);
	const raw = key.slice(SIGNAL_FACT_PREFIX.length);
	const first = raw.indexOf(":");
	const last = raw.lastIndexOf(":");
	const strategy = raw.slice(0, first);
	const symbol = raw.slice(first + 1, last);
	const timeframe = raw.slice(last + 1);
	if (first <= 0 || last <= first || symbol.trim() === "" || timeframe === "")
		throw new Error(`signal fact must be signal:<strategy>:<symbol>:<timeframe>, got "${key}"`);
	return { strategy, symbol, timeframe };
}

/** The provider market-lab installs while it is loaded in this process. */
export function getMarketLabSignalProvider(): MarketLabSignalProvider | undefined {
	const value = (globalThis as Record<PropertyKey, unknown>)[MARKET_LAB_SIGNAL_PROVIDER_KEY];
	if (typeof value !== "object" || value === null) return undefined;
	const provider = value as Partial<MarketLabSignalProvider>;
	return typeof provider.validate === "function" && typeof provider.evaluate === "function"
		? (provider as MarketLabSignalProvider)
		: undefined;
}
