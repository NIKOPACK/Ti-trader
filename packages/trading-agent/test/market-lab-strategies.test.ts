import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	defaultStrategyLimit,
	evaluateCustomStrategy,
	simulateCustomStrategy,
	strategyWarmup,
	validateCustomStrategy,
} from "../../../extensions/market-lab/custom-strategies.ts";
import {
	createMarketLabExtension,
	createSignalProvider,
	MARKET_LAB_SIGNAL_PROVIDER_KEY,
	type MarketLabCandleProvider,
	setMarketLabCandleProvider,
} from "../../../extensions/market-lab/index.ts";
import type { Candle, IndicatorPoint } from "../../../extensions/market-lab/indicators.ts";
import { MAX_SAVED_STRATEGIES, StrategyStore } from "../../../extensions/market-lab/strategy-store.ts";
import type { MarketLabSignalProvider } from "../src/signal-facts.ts";

const HOUR = 3_600_000;

function candlesFromCloses(closes: number[], start = 0): Candle[] {
	return closes.map((close, index) => ({
		timestamp: start + index * HOUR,
		open: close,
		high: close + 1,
		low: close - 1,
		close,
		volume: 10,
	}));
}

function pointsFor(
	candles: Candle[],
	extra: (index: number) => Partial<IndicatorPoint> = () => ({}),
): IndicatorPoint[] {
	return candles.map((candle, index) => ({ timestamp: candle.timestamp, close: candle.close, ...extra(index) }));
}

const breakoutDefinition = {
	name: "breakout",
	description: "Close above 105 is long, below 95 is short.",
	long: { rules: [{ left: "close", op: "gt", right: 105 }] },
	short: { rules: [{ left: "close", op: "lt", right: 95 }] },
};

/** Closed 1h candles ending at the last full hour before the (possibly faked) current time. */
function closedSessionCandles(limit: number, lastClose: number): Candle[] {
	const end = Math.floor(Date.now() / HOUR) * HOUR;
	const closes = Array.from({ length: limit }, (_, index) => (index === limit - 1 ? lastClose : 100));
	return candlesFromCloses(closes, end - limit * HOUR);
}

let directory: string;
let store: StrategyStore;

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "market-lab-strategies-"));
	store = new StrategyStore(join(directory, "market-lab", "strategies.json"));
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	setMarketLabCandleProvider(undefined);
	delete (globalThis as Record<PropertyKey, unknown>)[MARKET_LAB_SIGNAL_PROVIDER_KEY];
	rmSync(directory, { recursive: true, force: true });
});

describe("saved strategy definitions", () => {
	it("accepts a long/short rule strategy and reports its warmup", () => {
		const strategy = validateCustomStrategy({
			name: "trend-pullback",
			long: {
				rules: [
					{ left: "emaFast", op: "gt", right: "emaSlow" },
					{ left: "rsi", op: "lt", right: 45 },
				],
			},
		});
		expect(strategyWarmup(strategy)).toBe(50);
		expect(defaultStrategyLimit(strategy)).toBe(100);
		const slow = validateCustomStrategy({ ...strategy, periods: { emaSlow: 120 } });
		expect(defaultStrategyLimit(slow)).toBe(121);
		expect(defaultStrategyLimit(slow, 5)).toBe(126);
	});

	it.each([
		[{ ...breakoutDefinition, name: "ema-cross" }, /built-in preset/],
		[{ name: "empty" }, /long or a short signal/],
		[{ name: "self", long: { rules: [{ left: "close", op: "gt", right: "close" }] } }, /with itself/],
		[
			{ name: "ema-order", periods: { emaFast: 50, emaSlow: 20 }, long: breakoutDefinition.long },
			/emaFast must be shorter/,
		],
		[{ name: "bad-field", long: { rules: [{ left: "vwap", op: "gt", right: 1 }] } }, /Invalid strategy definition/],
		[
			{ name: "too-many", long: { rules: Array.from({ length: 9 }, () => breakoutDefinition.long.rules[0]) } },
			/Invalid strategy definition/,
		],
		[
			{
				name: "too-slow",
				periods: { emaSlow: 200 },
				long: { rules: [{ left: "emaFast", op: "crosses_above", right: "emaSlow" }] },
			},
			/needs 202 closed candles/,
		],
		[{ ...breakoutDefinition, name: "Upper" }, /Invalid strategy definition/],
	])("rejects invalid definition %#", (definition, message) => {
		expect(() => validateCustomStrategy(definition)).toThrow(message);
	});

	it("reports entries only when a side starts holding", () => {
		const strategy = validateCustomStrategy(breakoutDefinition);
		const entry = candlesFromCloses([100, 100, 106]);
		expect(evaluateCustomStrategy(pointsFor(entry), entry, strategy)).toMatchObject({
			bias: "bullish",
			event: "long-entry",
			confidence: "medium",
			signals: { long: true, short: false },
		});
		const active = candlesFromCloses([100, 106, 107]);
		expect(evaluateCustomStrategy(pointsFor(active), active, strategy)).toMatchObject({
			bias: "bullish",
			event: "long-active",
			confidence: "low",
		});
		const flat = candlesFromCloses([100, 100, 100]);
		const neutral = evaluateCustomStrategy(pointsFor(flat), flat, strategy);
		expect(neutral).toMatchObject({ bias: "neutral", event: "no-signal" });
		expect(neutral.reasons).toEqual(["long (all): close 100 > 105: not met", "short (all): close 100 < 95: not met"]);
		expect(neutral.warnings).toContain("This is analysis only; no order was created.");
	});

	it("reports conflicts, any-matches, crosses and missing values", () => {
		const both = validateCustomStrategy({
			name: "both",
			long: { rules: [{ left: "close", op: "gt", right: 100 }] },
			short: { rules: [{ left: "close", op: "lt", right: 200 }] },
		});
		const candles = candlesFromCloses([150, 150]);
		expect(evaluateCustomStrategy(pointsFor(candles), candles, both).event).toBe("conflict");

		const any = validateCustomStrategy({
			name: "extremes",
			long: {
				match: "any",
				rules: [
					{ left: "close", op: "gt", right: 200 },
					{ left: "close", op: "lt", right: 50 },
				],
			},
		});
		const low = candlesFromCloses([100, 40]);
		expect(evaluateCustomStrategy(pointsFor(low), low, any).event).toBe("long-entry");

		const cross = validateCustomStrategy({
			name: "cross",
			long: { rules: [{ left: "emaFast", op: "crosses_above", right: "emaSlow" }] },
		});
		const series = candlesFromCloses([100, 100, 100]);
		const crossed = pointsFor(series, (index) => ({ emaFast: index === 2 ? 3 : 1, emaSlow: 2 }));
		expect(evaluateCustomStrategy(crossed, series, cross)).toMatchObject({ event: "long-entry", bias: "bullish" });
		const missing = pointsFor(series, (index) => (index === 2 ? { emaFast: 3 } : {}));
		expect(evaluateCustomStrategy(missing, series, cross)).toMatchObject({
			bias: "insufficient-data",
			signals: { long: null, short: false },
		});
	});

	it("replays entries at the next open, exits at the horizon close and does not overlap trades", () => {
		const strategy = validateCustomStrategy(breakoutDefinition);
		const candles = candlesFromCloses([100, 100, 106, 110, 112, 100, 100, 100]);
		const replay = simulateCustomStrategy(pointsFor(candles), candles, strategy, 2);
		expect(replay.strategy).toBe("breakout");
		expect(replay.tradeCount).toBe(1);
		expect(replay.trades[0]).toMatchObject({
			signalIndex: 2,
			entryIndex: 3,
			exitIndex: 4,
			side: "long",
			event: "long-entry",
			entry: 110,
			exit: 112,
		});
		expect(replay.trades[0]?.returnPct).toBeCloseTo((2 / 110) * 100);
		expect(replay.warnings).toContain("Closed-candle rule replay only; not a backtest.");
		expect(replay.warnings).toContain(
			"Saved-strategy replay opens a trade only when one side's rules start holding; rules that keep holding do not reopen a trade.",
		);

		const empty = simulateCustomStrategy(pointsFor(candles.slice(0, 3)), candles.slice(0, 3), strategy, 2);
		expect(empty.tradeCount).toBe(0);
		expect(empty.winRate).toBeNull();
		expect(empty.warnings.some((warning) => warning.includes("Not enough closed candles"))).toBe(true);
	});
});

describe("strategy store", () => {
	it("saves privately, replaces by name and deletes", () => {
		expect(store.list()).toEqual([]);
		expect(store.save(breakoutDefinition)).toMatchObject({ replaced: false, strategy: { name: "breakout" } });
		expect(statSync(store.path).mode & 0o777).toBe(0o600);
		expect(store.save({ ...breakoutDefinition, description: "v2" }).replaced).toBe(true);
		expect(store.list().map((strategy) => strategy.description)).toEqual(["v2"]);
		expect(store.delete("breakout")).toBe(true);
		expect(store.delete("breakout")).toBe(false);
		expect(store.get("breakout")).toBeUndefined();
	});

	it("bounds the number of saved strategies", () => {
		for (let index = 0; index < MAX_SAVED_STRATEGIES; index++)
			store.save({ ...breakoutDefinition, name: `s${index}` });
		expect(() => store.save({ ...breakoutDefinition, name: "one-more" })).toThrow(/At most 50/);
		expect(store.save({ ...breakoutDefinition, name: "s0" }).replaced).toBe(true);
	});

	it("reports an unreadable or foreign file instead of discarding it", () => {
		store.save(breakoutDefinition);
		writeFileSync(store.path, "{not json");
		expect(() => store.list()).toThrow(/unreadable/);
		writeFileSync(store.path, JSON.stringify({ version: 2, strategies: [] }));
		expect(() => store.list()).toThrow(/unsupported format/);
	});
});

type RegisteredTool = {
	name: string;
	execute: (
		toolCallId: string,
		params: Record<string, unknown>,
		signal: AbortSignal | undefined,
	) => Promise<{ details?: unknown }>;
};

function registerLab() {
	const tools = new Map<string, RegisteredTool>();
	const commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
	createMarketLabExtension({ store })({
		registerTool: (tool: RegisteredTool) => {
			tools.set(tool.name, tool);
		},
		registerCommand: (name: string, options: Parameters<ExtensionAPI["registerCommand"]>[1]) => {
			commands.set(name, options);
		},
		registerEntryRenderer: () => {},
		appendEntry: () => {},
	} as unknown as ExtensionAPI);
	const call = async (name: string, params: Record<string, unknown> = {}) => {
		const tool = tools.get(name);
		if (!tool) throw new Error(`tool ${name} was not registered`);
		return (await tool.execute("call", params, undefined)).details as Record<string, unknown>;
	};
	return { call, commands };
}

function sessionCandles(lastClose: (symbol: string) => number) {
	const provider = vi.fn<MarketLabCandleProvider>(async ({ symbol, limit }) => ({
		candles: closedSessionCandles(limit, lastClose(symbol)),
		source: { venue: "okx", market: "spot", kind: "session-klines", mode: "paper" },
	}));
	setMarketLabCandleProvider(provider);
	return provider;
}

describe("saved strategy tools", () => {
	it("saves, lists, evaluates, screens, replays and deletes a strategy", async () => {
		const { call } = registerLab();
		const provider = sessionCandles((symbol) => (symbol === "ETH/USDT" ? 90 : 106));

		expect(await call("save_strategy", breakoutDefinition)).toMatchObject({
			saved: "breakout",
			replaced: false,
			minimumCandles: 2,
			defaultLimit: 100,
			signalFact: "signal:breakout:<symbol>:<timeframe>",
		});
		await expect(call("save_strategy", breakoutDefinition)).rejects.toThrow(/already exists; pass replace=true/);
		expect(await call("save_strategy", { ...breakoutDefinition, replace: true })).toMatchObject({ replaced: true });

		const listed = await call("list_strategies");
		expect(listed.presets).toEqual(["ema-cross", "rsi-revert", "macd-hist"]);
		expect(listed.strategies).toEqual([expect.objectContaining({ name: "breakout", minimumCandles: 2 })]);

		const evaluation = await call("evaluate_strategy", { symbol: "BTC/USDT", timeframe: "1h", preset: "breakout" });
		expect(evaluation).toMatchObject({
			preset: "breakout",
			bias: "bullish",
			event: "long-entry",
			signals: { long: true, short: false },
			candleCount: 100,
		});
		expect(provider).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 100 }));

		const screen = await call("screen_markets", { symbols: ["BTC/USDT", "ETH/USDT"], preset: "breakout" });
		expect(screen).toMatchObject({ preset: "breakout", status: "ok" });
		expect(screen.rows).toEqual([
			expect.objectContaining({ symbol: "BTC/USDT", event: "long-entry" }),
			expect.objectContaining({ symbol: "ETH/USDT", event: "short-entry" }),
		]);

		const replay = await call("simulate_rule", { symbol: "BTC/USDT", preset: "breakout", horizon: 3 });
		expect(replay).toMatchObject({ preset: "breakout", horizon: 3, tradeCount: 0 });

		expect(await call("delete_strategy", { name: "breakout" })).toMatchObject({ deleted: "breakout" });
		await expect(call("evaluate_strategy", { symbol: "BTC/USDT", preset: "breakout" })).rejects.toThrow(
			"Unknown strategy: breakout. Built-in presets: ema-cross, rsi-revert, macd-hist; saved strategies: none.",
		);
		await expect(call("delete_strategy", { name: "breakout" })).rejects.toThrow("Saved strategy not found");
	});

	it("resolves saved names in /lab commands and warns about unknown ones", async () => {
		const { commands } = registerLab();
		sessionCandles(() => 106);
		store.save(breakoutDefinition);
		const notify = vi.fn();
		const ctx = { ui: { notify } } as unknown as ExtensionCommandContext;
		const lab = commands.get("lab")!;

		await lab.handler("signal BTC/USDT 1h breakout", ctx);
		expect(JSON.parse(notify.mock.lastCall![0])).toMatchObject({ preset: "breakout", event: "long-entry" });
		await lab.handler("signal BTC/USDT 1h nope", ctx);
		expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("Unknown strategy: nope"), "warning");
		await lab.handler("strategies", ctx);
		expect(JSON.parse(notify.mock.lastCall![0]).strategies).toEqual([expect.objectContaining({ name: "breakout" })]);
		await lab.handler("strategies delete breakout", ctx);
		expect(notify).toHaveBeenLastCalledWith("Deleted saved strategy breakout", "info");
		expect(store.list()).toEqual([]);
	});
});

describe("strategy signal provider", () => {
	const BOUNDARY = Date.parse("2026-03-02T10:00:00Z");

	it("reuses a settled value until the next candle closes", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(BOUNDARY + 2 * 60_000);
		store.save(breakoutDefinition);
		const provider = sessionCandles(() => 106);
		const signals = createSignalProvider(store);
		const request = { strategy: "breakout", symbol: "btc/usdt", timeframe: "1h", scope: "paper-okx" };

		expect(await signals.evaluate(request)).toMatchObject({
			value: 1,
			closedThrough: new Date(BOUNDARY).toISOString(),
		});
		await signals.evaluate(request);
		expect(provider).toHaveBeenCalledTimes(1);

		await signals.evaluate({ ...request, scope: "live-okx" });
		expect(provider).toHaveBeenCalledTimes(2);

		store.save({ ...breakoutDefinition, long: { rules: [{ left: "close", op: "gt", right: 200 }] } });
		expect((await signals.evaluate(request)).value).toBe(0);
		expect(provider).toHaveBeenCalledTimes(3);

		vi.setSystemTime(BOUNDARY + HOUR + 2 * 60_000);
		expect(await signals.evaluate(request)).toMatchObject({
			closedThrough: new Date(BOUNDARY + HOUR).toISOString(),
		});
		expect(provider).toHaveBeenCalledTimes(4);
	});

	it("reloads while the latest close is still settling", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(BOUNDARY + 10_000);
		const provider = sessionCandles(() => 100);
		const signals = createSignalProvider(store);
		const request = { strategy: "ema-cross", symbol: "BTC/USDT", timeframe: "1h" };
		expect((await signals.evaluate(request)).value).toBe(0);
		await signals.evaluate(request);
		expect(provider).toHaveBeenCalledTimes(2);
	});

	it("rejects unknown strategies, unsupported timeframes and malformed symbols up front", () => {
		sessionCandles(() => 100);
		const signals = createSignalProvider(store);
		expect(() => signals.validate({ strategy: "nope", symbol: "BTC/USDT", timeframe: "1h" })).toThrow(
			"Unknown strategy: nope",
		);
		expect(() => signals.validate({ strategy: "ema-cross", symbol: "BTC/USDT", timeframe: "7m" })).toThrow(
			"Unsupported timeframe: 7m",
		);
		expect(() => signals.validate({ strategy: "ema-cross", symbol: "BTCUSDT", timeframe: "1h" })).toThrow(
			/session market symbol/,
		);
		expect(() => signals.validate({ strategy: "ema-cross", symbol: "BTC/USDT:USDT", timeframe: "4h" })).not.toThrow();
	});

	it("is installed for the trigger monitor when the extension loads", () => {
		// Compile-time check: market-lab's provider satisfies the contract the trigger monitor reads.
		const contract: MarketLabSignalProvider = createSignalProvider(store);
		expect(contract).toBeDefined();
		registerLab();
		const installed = (globalThis as Record<PropertyKey, unknown>)[MARKET_LAB_SIGNAL_PROVIDER_KEY] as {
			validate: unknown;
			evaluate: unknown;
		};
		expect(typeof installed.validate).toBe("function");
		expect(typeof installed.evaluate).toBe("function");
	});
});
