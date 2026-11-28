import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	biasSignalValue,
	type CustomStrategy,
	CustomStrategySchema,
	defaultStrategyLimit,
	evaluateCustomStrategy,
	STRATEGY_NAME_PATTERN,
	simulateCustomStrategy,
	strategyPeriods,
	strategyWarmup,
	validateCustomStrategy,
} from "./custom-strategies.ts";
import {
	type Candle,
	calculateIndicators,
	DEFAULT_CANDLE_LIMIT,
	type IndicatorPeriods,
	type IndicatorPoint,
	MAX_CANDLES,
	MIN_CANDLES,
	resolveIndicatorPeriods,
} from "./indicators.ts";
import { registerMarketView, runChartCommand } from "./market-view.ts";
import {
	evaluateStrategy,
	isStrategyPreset,
	resolveReplayHorizon,
	STRATEGY_PRESETS,
	type StrategyPreset,
	simulateRule,
} from "./strategies.ts";
import { StrategyStore } from "./strategy-store.ts";

const BINANCE_API = "https://api.binance.com";
/** Shared with `packages/trading-agent/src/market-lab-bridge.ts` via `Symbol.for`. */
export const MARKET_LAB_CANDLE_PROVIDER_KEY = Symbol.for("ti.marketLab.candleProvider");
/** Shared with `packages/trading-agent/src/signal-facts.ts` via `Symbol.for`. */
export const MARKET_LAB_SIGNAL_PROVIDER_KEY = Symbol.for("ti.marketLab.signalProvider");
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 256 * 1024;
const TIMEFRAMES = new Set(["1m", "3m", "5m", "15m", "30m", "1h", "2h", "4h", "6h", "8h", "12h", "1d", "3d", "1w"]);
const TIMEFRAME_UNITS_MS: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };

const periodSchema = Type.Optional(
	Type.Integer({ minimum: 2, maximum: MAX_CANDLES, description: "Indicator period. Integer 2-200." }),
);
const presetSchema = Type.Optional(
	Type.String({
		pattern: STRATEGY_NAME_PATTERN.source,
		description: `Built-in preset (${STRATEGY_PRESETS.join(", ")}; default ema-cross) or a saved strategy name from list_strategies.`,
	}),
);
const marketFields = {
	symbol: Type.String({ description: 'Session market symbol, e.g. "BTC/USDT" or "BTC/USDT:USDT".' }),
	timeframe: Type.Optional(Type.String({ description: "Binance interval, e.g. 1m, 15m, 1h, 4h, 1d. Default 1h." })),
	limit: Type.Optional(
		Type.Integer({
			minimum: MIN_CANDLES,
			maximum: MAX_CANDLES,
			description: "Closed candles to use. Default 100, or more when a saved strategy needs a longer warmup.",
		}),
	),
};
const indicatorSchema = Type.Object({
	...marketFields,
	emaFast: periodSchema,
	emaSlow: periodSchema,
	rsiPeriod: periodSchema,
	atrPeriod: periodSchema,
});
const strategySchema = Type.Object({
	...marketFields,
	preset: presetSchema,
});
const MAX_SCREEN_SYMBOLS = 8;
const SAMPLE_TRADES = 10;
const screenSchema = Type.Object({
	symbols: Type.Array(Type.String({ description: 'Session market symbol, e.g. "BTC/USDT".' }), {
		minItems: 1,
		maxItems: MAX_SCREEN_SYMBOLS,
		description: "Session-market symbols to scan. 1-8 items.",
	}),
	timeframe: marketFields.timeframe,
	limit: marketFields.limit,
	preset: presetSchema,
});
const replaySchema = Type.Object({
	...marketFields,
	preset: presetSchema,
	horizon: Type.Optional(
		Type.Integer({
			minimum: 1,
			maximum: 20,
			description: "Closed candles after a signal used as the exit. Default 5.",
		}),
	),
});
type MarketParams = {
	symbol: string;
	timeframe?: string;
	limit?: number;
	/** Built-in preset or saved strategy name. */
	preset?: string;
	emaFast?: number;
	emaSlow?: number;
	rsiPeriod?: number;
	atrPeriod?: number;
	horizon?: number;
};
type ScreenParams = {
	symbols: string[];
	timeframe?: string;
	limit?: number;
	preset?: string;
};
const saveStrategySchema = Type.Object(
	{
		...CustomStrategySchema.properties,
		replace: Type.Optional(
			Type.Boolean({ description: "Overwrite a saved strategy with the same name. Default false." }),
		),
	},
	{ additionalProperties: false },
);
const strategyNameSchema = Type.Object({
	name: Type.String({ pattern: STRATEGY_NAME_PATTERN.source, description: "Saved strategy name." }),
});

export type MarketLabSource = {
	venue: string;
	market: "spot" | "swap";
	kind: "session-klines" | "binance-public-klines";
	mode?: "paper" | "live";
};

export type MarketLabCandleProvider = (params: {
	symbol: string;
	timeframe: string;
	limit: number;
	/** Advisory cancellation; fetchCandles also races provider completion against timeout/caller abort. */
	signal?: AbortSignal;
}) => Promise<{ candles: Candle[]; source: MarketLabSource }>;

export function setMarketLabCandleProvider(provider: MarketLabCandleProvider | undefined): void {
	const holders = globalThis as Record<PropertyKey, unknown>;
	if (provider === undefined) delete holders[MARKET_LAB_CANDLE_PROVIDER_KEY];
	else holders[MARKET_LAB_CANDLE_PROVIDER_KEY] = provider;
}

function getMarketLabCandleProvider(): MarketLabCandleProvider | undefined {
	const value = (globalThis as Record<PropertyKey, unknown>)[MARKET_LAB_CANDLE_PROVIDER_KEY];
	return typeof value === "function" ? (value as MarketLabCandleProvider) : undefined;
}

function sourceWarning(source: MarketLabSource): string {
	if (source.kind === "session-klines") {
		return `Data source is this session's ${source.venue} ${source.market} klines (same as get_klines).`;
	}
	return "Data source is Binance public spot klines (no session market-data bridge).";
}

function jsonResult(data: unknown) {
	return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }], details: data };
}

function periodsFromParams(params: MarketParams): IndicatorPeriods {
	return resolveIndicatorPeriods({
		emaFast: params.emaFast,
		emaSlow: params.emaSlow,
		rsi: params.rsiPeriod,
		atr: params.atrPeriod,
	});
}

export function parseLabArgs(args: string): {
	symbol?: string;
	timeframe?: string;
	preset?: string;
	limit?: number;
	horizon?: number;
	error?: string;
} {
	return parseMarketArgs(args, false);
}

export function parseReplayArgs(args: string): {
	symbol?: string;
	timeframe?: string;
	preset?: string;
	limit?: number;
	horizon?: number;
	error?: string;
} {
	return parseMarketArgs(args, true);
}

const STRATEGY_ARGUMENT = "[ema-cross|rsi-revert|macd-hist|<saved-strategy>]";

function usage(command: "signal" | "screen" | "replay" | "indicators" | "strategies" | "lab"): string {
	if (command === "screen") {
		return `Usage: /lab screen BTC/USDT ETH/USDT [1h] ${STRATEGY_ARGUMENT} [limit=20-200]`;
	}
	if (command === "replay") {
		return `Usage: /lab replay BTC/USDT [1h] ${STRATEGY_ARGUMENT} [limit=20-200] [horizon=1-20]`;
	}
	if (command === "indicators") return "Usage: /lab indicators BTC/USDT [1h] [limit=20-200]";
	if (command === "signal") return `Usage: /lab signal BTC/USDT [1h] ${STRATEGY_ARGUMENT} [limit=20-200]`;
	if (command === "strategies") return "Usage: /lab strategies [delete <name>]";
	return "Usage: /lab indicators|signal|screen|replay|strategies|chart ...";
}

/** A lowercase name token is a preset or saved strategy: symbols contain "/" and timeframes start with a digit. */
function isStrategyToken(part: string): boolean {
	return STRATEGY_NAME_PATTERN.test(part);
}

function parseBoundedIntegerOption(
	part: string,
	key: "limit" | "horizon",
	minimum: number,
	maximum: number,
): { value: number } | { error: string } | undefined {
	const prefix = `${key}=`;
	if (!part.startsWith(prefix)) return undefined;
	const text = part.slice(prefix.length);
	if (!/^\d+$/.test(text)) return { error: `Invalid ${key}: integer ${minimum}-${maximum} required` };
	const value = Number(text);
	if (!Number.isInteger(value) || value < minimum || value > maximum) {
		return { error: `Invalid ${key}: integer ${minimum}-${maximum} required` };
	}
	return { value };
}

function parseMarketArgs(
	args: string,
	allowHorizon: boolean,
): {
	symbol?: string;
	timeframe?: string;
	preset?: string;
	limit?: number;
	horizon?: number;
	error?: string;
} {
	const parts = args.trim().split(/\s+/).filter(Boolean);
	if (parts.length === 0) return {};
	const symbol = parts[0];
	let timeframe: string | undefined;
	let preset: string | undefined;
	let limit: number | undefined;
	let horizon: number | undefined;
	for (const part of parts.slice(1)) {
		if (TIMEFRAMES.has(part)) {
			if (timeframe) return { error: usage(allowHorizon ? "replay" : "signal") };
			timeframe = part;
			continue;
		}
		if (isStrategyToken(part)) {
			if (preset) return { error: usage(allowHorizon ? "replay" : "signal") };
			preset = part;
			continue;
		}
		const parsedLimit = parseBoundedIntegerOption(part, "limit", MIN_CANDLES, MAX_CANDLES);
		if (parsedLimit) {
			if ("error" in parsedLimit) return parsedLimit;
			if (limit !== undefined) return { error: "Duplicate limit option" };
			limit = parsedLimit.value;
			continue;
		}
		const parsedHorizon = parseBoundedIntegerOption(part, "horizon", 1, 20);
		if (parsedHorizon) {
			if (!allowHorizon) return { error: "horizon is only supported by /lab replay" };
			if ("error" in parsedHorizon) return parsedHorizon;
			if (horizon !== undefined) return { error: "Duplicate horizon option" };
			horizon = parsedHorizon.value;
			continue;
		}
		return { error: `Unknown argument: ${part}` };
	}
	const parsed: {
		symbol: string;
		timeframe?: string;
		preset?: string;
		limit?: number;
		horizon?: number;
	} = { symbol };
	if (timeframe !== undefined) parsed.timeframe = timeframe;
	if (preset !== undefined) parsed.preset = preset;
	if (limit !== undefined) parsed.limit = limit;
	if (horizon !== undefined) parsed.horizon = horizon;
	return parsed;
}

export function parseScreenArgs(args: string): {
	symbols?: string[];
	timeframe?: string;
	preset?: string;
	limit?: number;
	error?: string;
} {
	const parts = args.trim().split(/\s+/).filter(Boolean);
	if (parts.length === 0) return {};
	const symbols: string[] = [];
	let timeframe: string | undefined;
	let preset: string | undefined;
	let limit: number | undefined;
	for (const part of parts) {
		if (TIMEFRAMES.has(part)) {
			if (timeframe) return { error: usage("screen") };
			timeframe = part;
			continue;
		}
		if (isStrategyToken(part)) {
			if (preset) return { error: usage("screen") };
			preset = part;
			continue;
		}
		const parsedLimit = parseBoundedIntegerOption(part, "limit", MIN_CANDLES, MAX_CANDLES);
		if (parsedLimit) {
			if ("error" in parsedLimit) return parsedLimit;
			if (limit !== undefined) return { error: "Duplicate limit option" };
			limit = parsedLimit.value;
			continue;
		}
		if (part.startsWith("horizon=")) return { error: "horizon is only supported by /lab replay" };
		symbols.push(part);
	}
	if (symbols.length === 0) return { error: usage("screen") };
	if (symbols.length > MAX_SCREEN_SYMBOLS) return { error: `Screen at most ${MAX_SCREEN_SYMBOLS} symbols` };
	const parsed: { symbols: string[]; timeframe?: string; preset?: string; limit?: number } = { symbols };
	if (timeframe !== undefined) parsed.timeframe = timeframe;
	if (preset !== undefined) parsed.preset = preset;
	if (limit !== undefined) parsed.limit = limit;
	return parsed;
}

function uniqueSymbols(symbols: string[]): { symbols: string[]; duplicates: string[] } {
	if (symbols.length === 0) throw new Error("At least one symbol is required");
	if (symbols.length > MAX_SCREEN_SYMBOLS) throw new Error(`Screen at most ${MAX_SCREEN_SYMBOLS} symbols`);
	const seen = new Set<string>();
	const output: string[] = [];
	const duplicates: string[] = [];
	for (const raw of symbols) {
		const symbol = raw.trim().toUpperCase();
		if (!symbol) throw new Error("Screen symbols must be non-empty");
		if (seen.has(symbol)) {
			duplicates.push(symbol);
			continue;
		}
		seen.add(symbol);
		output.push(symbol);
	}
	if (output.length === 0) throw new Error("At least one symbol is required");
	return { symbols: output, duplicates };
}

function timeframeDurationMs(timeframe: string): number {
	return Number(timeframe.slice(0, -1)) * TIMEFRAME_UNITS_MS[timeframe.slice(-1)];
}

function resolveTimeframe(timeframe?: string): string {
	const value = timeframe?.trim() || "1h";
	if (!TIMEFRAMES.has(value)) throw new Error(`Unsupported timeframe: ${value}`);
	return value;
}

function resolveCandleLimit(limit?: number): number {
	const value = limit === undefined ? DEFAULT_CANDLE_LIMIT : limit;
	if (!Number.isInteger(value) || value < MIN_CANDLES || value > MAX_CANDLES) {
		throw new Error(`Invalid limit: integer ${MIN_CANDLES}-${MAX_CANDLES} required`);
	}
	return value;
}

async function withMarketDataAbort<T>(signal: AbortSignal | undefined, operation: (signal: AbortSignal) => Promise<T>) {
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
	const relay = (): void => controller.abort();
	if (signal) {
		if (signal.aborted) controller.abort();
		else signal.addEventListener("abort", relay, { once: true });
	}
	if (controller.signal.aborted) {
		clearTimeout(timeout);
		if (signal) signal.removeEventListener("abort", relay);
		throw new Error("Market data request timed out or was cancelled");
	}
	let rejectAbort: (() => void) | undefined;
	const cancelled = new Promise<never>((_, reject) => {
		rejectAbort = () => reject(new Error("Market data request timed out or was cancelled"));
		if (controller.signal.aborted) rejectAbort();
		else controller.signal.addEventListener("abort", rejectAbort, { once: true });
	});
	try {
		const result = await Promise.race([
			Promise.resolve().then(() => {
				controller.signal.throwIfAborted();
				return operation(controller.signal);
			}),
			cancelled,
		]);
		controller.signal.throwIfAborted();
		return result;
	} catch (error) {
		if (controller.signal.aborted) throw new Error("Market data request timed out or was cancelled");
		controller.abort(error);
		throw error;
	} finally {
		clearTimeout(timeout);
		if (signal) signal.removeEventListener("abort", relay);
		if (rejectAbort) controller.signal.removeEventListener("abort", rejectAbort);
	}
}

function binanceSymbol(symbol: string): string {
	const parts = symbol.trim().toUpperCase().split("/");
	if (parts.length !== 2 || !/^[A-Z0-9]{2,20}$/.test(parts[0]) || !/^[A-Z0-9]{2,20}$/.test(parts[1])) {
		throw new Error("Only spot symbols in BASE/QUOTE format are supported, for example BTC/USDT");
	}
	if (parts[1] !== "USDT" && parts[1] !== "USDC" && parts[1] !== "BTC" && parts[1] !== "ETH") {
		throw new Error("This read-only data source supports quote currencies USDT, USDC, BTC, and ETH");
	}
	return parts.join("");
}

function sessionSymbol(symbol: string): string {
	const text = symbol.trim().toUpperCase();
	if (/^[A-Z0-9]{2,20}\/[A-Z0-9]{2,20}$/.test(text)) return text;
	if (/^[A-Z0-9]{2,20}\/[A-Z0-9]{2,20}:[A-Z0-9]{2,20}$/.test(text)) return text;
	throw new Error("Use a session market symbol such as BTC/USDT or BTC/USDT:USDT");
}

function candleFromValues(values: number[]): Candle {
	if (values.some((value) => !Number.isFinite(value))) throw new Error("Market data contained a non-finite value");
	if (
		values[0] <= 0 ||
		values[1] <= 0 ||
		values[2] < values[1] ||
		values[3] > values[1] ||
		values[3] <= 0 ||
		values[2] < values[3] ||
		values[4] < values[3] ||
		values[4] > values[2] ||
		values[5] < 0
	) {
		throw new Error("Market data candle had invalid OHLCV values");
	}
	return {
		timestamp: values[0],
		open: values[1],
		high: values[2],
		low: values[3],
		close: values[4],
		volume: values[5],
	};
}

function finalizeCandles(candles: Candle[], symbol: string, timeframe: string, source: MarketLabSource, limit: number) {
	for (const candle of candles)
		candleFromValues([candle.timestamp, candle.open, candle.high, candle.low, candle.close, candle.volume]);
	for (let index = 1; index < candles.length; index++)
		if (candles[index].timestamp <= candles[index - 1].timestamp)
			throw new Error("Market data candles were not ordered");
	const duration = timeframeDurationMs(timeframe);
	const now = Date.now();
	const closed = candles.filter((candle) => candle.timestamp + duration <= now).slice(-limit);
	if (closed.length < MIN_CANDLES) throw new Error("Not enough closed candles for analysis");
	return {
		symbol: symbol.trim().toUpperCase(),
		timeframe,
		candles: closed,
		source,
		startedAt: new Date(closed[0].timestamp).toISOString(),
		closedThrough: new Date(closed[closed.length - 1].timestamp + duration).toISOString(),
	};
}

async function fetchCandles(params: MarketParams, signal?: AbortSignal) {
	const timeframe = resolveTimeframe(params.timeframe);
	const limit = resolveCandleLimit(params.limit);
	const provider = getMarketLabCandleProvider();
	if (provider) {
		const symbol = sessionSymbol(params.symbol);
		const result = await withMarketDataAbort(signal, (requestSignal) =>
			provider({ symbol, timeframe, limit, signal: requestSignal }),
		);
		if (result.candles.length > limit) {
			throw new Error(`Market data provider returned ${result.candles.length} candles; requested limit ${limit}`);
		}
		return finalizeCandles(result.candles, params.symbol, timeframe, result.source, limit);
	}
	const symbol = binanceSymbol(params.symbol);
	return withMarketDataAbort(signal, async (requestSignal) => {
		const response = await fetch(
			`${BINANCE_API}/api/v3/klines?symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(timeframe)}&limit=${limit + 1}`,
			{
				method: "GET",
				redirect: "error",
				signal: requestSignal,
			},
		);
		if (!response.ok) throw new Error(`Market data request failed with HTTP ${response.status}`);
		const declaredLength = Number(response.headers.get("content-length"));
		if (Number.isFinite(declaredLength) && declaredLength > MAX_RESPONSE_BYTES)
			throw new Error("Market data response was too large");
		if (!response.body) throw new Error("Market data response had no body");
		const reader = response.body.getReader();
		const chunks: Uint8Array[] = [];
		let byteLength = 0;
		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				byteLength += value.byteLength;
				if (byteLength > MAX_RESPONSE_BYTES) throw new Error("Market data response was too large");
				chunks.push(value);
			}
		} finally {
			reader.releaseLock();
		}
		const body = new Uint8Array(byteLength);
		let offset = 0;
		for (const chunk of chunks) {
			body.set(chunk, offset);
			offset += chunk.byteLength;
		}
		const payload: unknown = JSON.parse(new TextDecoder().decode(body));
		if (!Array.isArray(payload)) throw new Error("Market data response was invalid");
		if (payload.length > limit + 1) throw new Error("Market data response exceeded the requested candle limit");
		const candles = payload.map((row): Candle => {
			if (!Array.isArray(row) || row.length < 6) throw new Error("Market data candle was invalid");
			return candleFromValues(row.slice(0, 6).map(Number));
		});
		return finalizeCandles(
			candles,
			params.symbol,
			timeframe,
			{ venue: "binance", market: "spot", kind: "binance-public-klines" },
			limit,
		);
	});
}

function rounded(point: IndicatorPoint | undefined): Record<string, number | null> {
	const output: Record<string, number | null> = {};
	for (const [key, value] of Object.entries(point ?? {}))
		if (key !== "timestamp" && key !== "close") output[key] = value === undefined ? null : Number(value.toFixed(8));
	return output;
}

type StrategyChoice =
	| { kind: "preset"; name: StrategyPreset }
	| { kind: "saved"; name: string; strategy: CustomStrategy };

let sharedStrategyStore: StrategyStore | undefined;

/** One store per process, so tools, commands and trigger signals see the same saved strategies. */
function defaultStrategyStore(): StrategyStore {
	sharedStrategyStore ??= new StrategyStore();
	return sharedStrategyStore;
}

function unknownStrategyMessage(name: string, store: StrategyStore): string {
	const saved = store.list().map((strategy) => strategy.name);
	return `Unknown strategy: ${name}. Built-in presets: ${STRATEGY_PRESETS.join(", ")}; saved strategies: ${saved.length > 0 ? saved.join(", ") : "none"}.`;
}

/** Resolve a built-in preset or a saved strategy; the default is ema-cross. */
export function resolveStrategyChoice(
	name: string | undefined,
	store: StrategyStore = defaultStrategyStore(),
): StrategyChoice {
	const value = name ?? "ema-cross";
	if (isStrategyPreset(value)) return { kind: "preset", name: value };
	const strategy = STRATEGY_NAME_PATTERN.test(value) ? store.get(value) : undefined;
	if (!strategy) throw new Error(unknownStrategyMessage(value, store));
	return { kind: "saved", name: value, strategy };
}

/** An explicit limit is validated as given; a saved strategy defaults to enough candles for its warmup. */
function sampleLimit(choice: StrategyChoice, limit: number | undefined, horizon = 0): number {
	if (limit !== undefined || choice.kind === "preset") return resolveCandleLimit(limit);
	return defaultStrategyLimit(choice.strategy, horizon);
}

async function analyzePreset(params: MarketParams, preset: StrategyPreset, signal?: AbortSignal) {
	const periods = periodsFromParams(params);
	const data = await fetchCandles(params, signal);
	const points = calculateIndicators(data.candles, periods);
	const latest = points.at(-1);
	if (!latest) throw new Error("Unable to calculate indicators");
	const evaluation = evaluateStrategy(points, data.candles, preset, periods);
	const reasons = [...evaluation.reasons];
	if (preset === "ema-cross") {
		const rsiValue = latest.rsi ?? latest.rsi14;
		if (rsiValue !== undefined) reasons.push(`RSI${periods.rsi} is ${rsiValue.toFixed(2)}`);
		if (latest.volumeRatio !== undefined) {
			reasons.push(`Latest volume is ${latest.volumeRatio.toFixed(2)}x its ${periods.volumeSma}-candle average`);
		}
	}
	const warnings = [sourceWarning(data.source), ...evaluation.warnings];
	if ((latest.emaSlow ?? latest.ema50) === undefined) {
		warnings.push(`Fewer than ${periods.emaSlow} candles were available; slow EMA is unavailable.`);
	}
	const confidence =
		evaluation.bias === "insufficient-data"
			? "low"
			: reasons.length >= 3 || evaluation.confidence === "medium"
				? "medium"
				: "low";
	return {
		source: data.source,
		symbol: data.symbol,
		timeframe: data.timeframe,
		candleCount: data.candles.length,
		startedAt: data.startedAt,
		closedThrough: data.closedThrough,
		preset: evaluation.preset,
		periods,
		latest: { close: latest.close, ...rounded(latest) },
		recentRange: {
			high: evaluation.invalidationCandidates.bearish,
			low: evaluation.invalidationCandidates.bullish,
		},
		bias: evaluation.bias,
		event: evaluation.event,
		confidence,
		reasons,
		invalidationCandidates: evaluation.invalidationCandidates,
		warnings,
	};
}

async function analyzeSaved(params: MarketParams, strategy: CustomStrategy, signal?: AbortSignal) {
	const periods = strategyPeriods(strategy);
	const limit = params.limit === undefined ? defaultStrategyLimit(strategy) : params.limit;
	const data = await fetchCandles({ ...params, limit }, signal);
	const points = calculateIndicators(data.candles, periods);
	const latest = points.at(-1);
	if (!latest) throw new Error("Unable to calculate indicators");
	const evaluation = evaluateCustomStrategy(points, data.candles, strategy, periods);
	const warnings = [sourceWarning(data.source), ...evaluation.warnings];
	const required = strategyWarmup(strategy, periods) + 1;
	if (data.candles.length < required) {
		warnings.push(
			`${strategy.name} needs ${required} closed candles to detect a signal change; ${data.candles.length} were available.`,
		);
	}
	return {
		source: data.source,
		symbol: data.symbol,
		timeframe: data.timeframe,
		candleCount: data.candles.length,
		startedAt: data.startedAt,
		closedThrough: data.closedThrough,
		preset: strategy.name,
		periods,
		latest: { close: latest.close, ...rounded(latest) },
		recentRange: {
			high: evaluation.invalidationCandidates.bearish,
			low: evaluation.invalidationCandidates.bullish,
		},
		bias: evaluation.bias,
		event: evaluation.event,
		confidence: evaluation.confidence,
		signals: evaluation.signals,
		reasons: evaluation.reasons,
		invalidationCandidates: evaluation.invalidationCandidates,
		warnings,
	};
}

function analyzeChoice(params: MarketParams, choice: StrategyChoice, signal?: AbortSignal) {
	return choice.kind === "saved"
		? analyzeSaved(params, choice.strategy, signal)
		: analyzePreset(params, choice.name, signal);
}

async function analyze(params: MarketParams, signal?: AbortSignal, store: StrategyStore = defaultStrategyStore()) {
	return analyzeChoice(params, resolveStrategyChoice(params.preset, store), signal);
}

function screenRank(event: string | undefined, error?: string): number {
	if (error) return 100;
	if (event === "cross-up" || event === "cross-down" || event === "long-entry" || event === "short-entry") return 0;
	if (event === "oversold" || event === "overbought") return 1;
	if (event === "above" || event === "below" || event === "long-active" || event === "short-active") return 2;
	if (event === "equal" || event === "mid-range" || event === "no-signal" || event === "conflict") return 3;
	return 4;
}

/** Concurrent symbol reads per scan; each read still has its own timeout and the caller's cancellation. */
const SCREEN_CONCURRENCY = 4;

type ScreenRow = {
	symbol: string;
	source?: MarketLabSource;
	timeframe?: string;
	closedThrough?: string;
	candleCount?: number;
	close?: number;
	bias?: string;
	event?: string;
	confidence?: string;
	reasons?: string[];
	warnings?: string[];
	error?: string;
};

async function screenMarkets(
	params: ScreenParams,
	signal?: AbortSignal,
	store: StrategyStore = defaultStrategyStore(),
) {
	if (!Array.isArray(params.symbols)) throw new Error("symbols must be an array");
	const { symbols, duplicates } = uniqueSymbols(params.symbols);
	const timeframe = resolveTimeframe(params.timeframe);
	const choice = resolveStrategyChoice(params.preset, store);
	const limit = sampleLimit(choice, params.limit);
	const rows: ScreenRow[] = new Array(symbols.length);
	let next = 0;
	const scan = async (): Promise<void> => {
		while (next < symbols.length) {
			const index = next++;
			const symbol = symbols[index];
			if (signal?.aborted) throw new Error("Market data request timed out or was cancelled");
			try {
				const result = await analyzeChoice({ symbol, timeframe, limit }, choice, signal);
				rows[index] = {
					source: result.source,
					symbol: result.symbol,
					timeframe: result.timeframe,
					closedThrough: result.closedThrough,
					candleCount: result.candleCount,
					close: result.latest.close,
					bias: result.bias,
					event: result.event,
					confidence: result.confidence,
					reasons: result.reasons,
					warnings: result.warnings,
				};
			} catch (error) {
				if (signal?.aborted) throw new Error("Market data request timed out or was cancelled");
				rows[index] = { symbol, error: error instanceof Error ? error.message : String(error) };
			}
		}
	};
	await Promise.all(Array.from({ length: Math.min(SCREEN_CONCURRENCY, symbols.length) }, scan));
	rows.sort((left, right) => {
		const rank = screenRank(left.event, left.error) - screenRank(right.event, right.error);
		if (rank !== 0) return rank;
		return String(left.symbol).localeCompare(String(right.symbol));
	});
	const sources = rows.flatMap((row) => (row.source ? [row.source] : []));
	const firstSource = sources[0];
	const mixedSources = sources.some(
		(source) =>
			source.venue !== firstSource.venue ||
			source.market !== firstSource.market ||
			source.kind !== firstSource.kind ||
			source.mode !== firstSource.mode,
	);
	const source = mixedSources ? null : (firstSource ?? null);
	const failed = rows.filter((row) => row.error !== undefined).length;
	const status = failed === 0 ? "ok" : failed === rows.length ? "failed" : "partial-failure";
	const warnings = [
		source
			? sourceWarning(source)
			: mixedSources
				? "Scan contains different market data sources; use each row's source instead of assuming one venue or market."
				: "Every symbol failed; no market data source was confirmed.",
		"This is a read-only scan; no order was created.",
		"Volume ranking from get_top_markets is not a signal.",
	];
	if (duplicates.length > 0) {
		warnings.push(`Duplicate symbols skipped after normalization: ${[...new Set(duplicates)].join(", ")}`);
	}
	return {
		source,
		status,
		timeframe,
		limit,
		preset: choice.name,
		requested: params.symbols.length,
		scanned: symbols.length,
		failed,
		duplicates,
		rows,
		warnings,
	};
}

function roundedNumber(value: number | null): number | null {
	return value === null ? null : Number(value.toFixed(8));
}

async function replayRule(params: MarketParams, signal?: AbortSignal, store: StrategyStore = defaultStrategyStore()) {
	const choice = resolveStrategyChoice(params.preset, store);
	const horizon = resolveReplayHorizon(params.horizon);
	const periods = choice.kind === "saved" ? strategyPeriods(choice.strategy) : periodsFromParams(params);
	const data = await fetchCandles({ ...params, limit: sampleLimit(choice, params.limit, horizon) }, signal);
	const points = calculateIndicators(data.candles, periods);
	const replay =
		choice.kind === "saved"
			? simulateCustomStrategy(points, data.candles, choice.strategy, horizon, periods)
			: simulateRule(points, data.candles, choice.name, periods, horizon);
	return {
		source: data.source,
		symbol: data.symbol,
		timeframe: data.timeframe,
		startedAt: data.startedAt,
		closedThrough: data.closedThrough,
		periods,
		preset: replay.strategy,
		horizon: replay.horizon,
		candleCount: replay.candleCount,
		tradeCount: replay.tradeCount,
		longs: replay.longs,
		shorts: replay.shorts,
		wins: replay.wins,
		losses: replay.losses,
		flats: replay.flats,
		winRate: roundedNumber(replay.winRate),
		avgReturnPct: roundedNumber(replay.avgReturnPct),
		sumReturnPct: Number(replay.sumReturnPct.toFixed(8)),
		bestReturnPct: roundedNumber(replay.bestReturnPct),
		worstReturnPct: roundedNumber(replay.worstReturnPct),
		sampleTrades: replay.trades.slice(-SAMPLE_TRADES).map((trade) => ({
			...trade,
			entry: Number(trade.entry.toFixed(8)),
			exit: Number(trade.exit.toFixed(8)),
			returnPct: Number(trade.returnPct.toFixed(8)),
			at: new Date(trade.timestamp).toISOString(),
		})),
		warnings: [sourceWarning(data.source), ...replay.warnings],
	};
}

const SIGNAL_FACT_FORMAT = "signal:<strategy>:<symbol>:<timeframe>";

function listStrategies(store: StrategyStore) {
	return {
		presets: [...STRATEGY_PRESETS],
		strategies: store.list().map((strategy) => ({
			...strategy,
			minimumCandles: strategyWarmup(strategy) + 1,
			defaultLimit: defaultStrategyLimit(strategy),
		})),
		signalFact: `${SIGNAL_FACT_FORMAT}: 1 long, -1 short, 0 neither, on the latest closed candle. Use it in /monitor trigger conditions.`,
	};
}

export interface MarketLabSignalRequest {
	strategy: string;
	symbol: string;
	timeframe: string;
	/** Opaque market-data scope chosen by the caller; cached values are never shared across scopes. */
	scope?: string;
	signal?: AbortSignal;
}

export interface MarketLabSignal {
	/** 1 long (bullish), -1 short (bearish), 0 neither; undefined while the closed candles cannot decide. */
	value: -1 | 0 | 1 | undefined;
	closedThrough: string;
	source: MarketLabSource;
}

export interface MarketLabSignalProvider {
	/** Throws a user-facing error for an unknown strategy, an unsupported timeframe or a malformed symbol. */
	validate(request: Pick<MarketLabSignalRequest, "strategy" | "symbol" | "timeframe">): void;
	evaluate(request: MarketLabSignalRequest): Promise<MarketLabSignal>;
}

/** Recently closed candles may still be revised by the venue, so a signal is cached only after they settle. */
const SIGNAL_SETTLE_MS = 60_000;
const SIGNAL_CACHE_LIMIT = 128;

/**
 * Strategy signals for durable triggers. A closed-candle signal cannot change before the next candle closes,
 * so a value is reused until then instead of reloading candles on every trigger poll.
 */
export function createSignalProvider(
	store: StrategyStore = defaultStrategyStore(),
	now: () => number = Date.now,
): MarketLabSignalProvider {
	const cache = new Map<string, { value: MarketLabSignal; validUntil: number }>();
	const resolve = (request: Pick<MarketLabSignalRequest, "strategy" | "symbol" | "timeframe">) => {
		const choice = resolveStrategyChoice(request.strategy, store);
		const timeframe = resolveTimeframe(request.timeframe);
		const symbol = request.symbol.trim().toUpperCase();
		// fetchCandles applies the same symbol check; validating here reports a malformed trigger up front.
		if (getMarketLabCandleProvider()) sessionSymbol(symbol);
		else binanceSymbol(symbol);
		return { choice, timeframe, symbol };
	};
	return {
		validate(request) {
			resolve(request);
		},
		async evaluate(request) {
			const { choice, timeframe, symbol } = resolve(request);
			const key = JSON.stringify([
				request.scope ?? "",
				choice.kind === "saved" ? choice.strategy : choice.name,
				symbol,
				timeframe,
			]);
			const cached = cache.get(key);
			if (cached && now() < cached.validUntil) return cached.value;
			cache.delete(key);
			const result = await analyzeChoice({ symbol, timeframe }, choice, request.signal);
			const value: MarketLabSignal = {
				value: biasSignalValue(result.bias),
				closedThrough: result.closedThrough,
				source: result.source,
			};
			const closedAt = Date.parse(result.closedThrough);
			const validUntil = closedAt + timeframeDurationMs(timeframe);
			const time = now();
			if (time >= closedAt + SIGNAL_SETTLE_MS && time < validUntil) {
				cache.set(key, { value, validUntil });
				for (const oldest of cache.keys()) {
					if (cache.size <= SIGNAL_CACHE_LIMIT) break;
					cache.delete(oldest);
				}
			}
			return value;
		},
	};
}

function registerMarketLab(pi: ExtensionAPI, store: StrategyStore): void {
	const holders = globalThis as Record<PropertyKey, unknown>;
	holders[MARKET_LAB_SIGNAL_PROVIDER_KEY] = createSignalProvider(store);
	const register = (
		name: string,
		description: string,
		parameters: typeof indicatorSchema | typeof strategySchema,
		handler: (params: MarketParams, signal?: AbortSignal) => Promise<unknown>,
	): void => {
		pi.registerTool({
			name,
			label: name,
			description,
			parameters,
			async execute(_id, params, signal) {
				return jsonResult(await handler(params as MarketParams, signal));
			},
		});
	};
	register(
		"calculate_indicators",
		"Read-only technical indicators from this session's closed klines (same source as get_klines). Does not execute trades.",
		indicatorSchema,
		async (params, signal) => {
			const periods = periodsFromParams(params);
			const data = await fetchCandles(params, signal);
			const points = calculateIndicators(data.candles, periods);
			return {
				source: data.source,
				symbol: data.symbol,
				timeframe: data.timeframe,
				candleCount: points.length,
				startedAt: data.startedAt,
				closedThrough: data.closedThrough,
				periods,
				latest: { close: points.at(-1)?.close, ...rounded(points.at(-1)) },
				warnings: [
					sourceWarning(data.source),
					"The currently forming candle was excluded.",
					"This is analysis only; no order was created.",
				],
			};
		},
	);
	register(
		"evaluate_strategy",
		"Evaluate a built-in preset (ema-cross, rsi-revert, macd-hist) or a saved strategy on the latest closed candle. Read-only; never places an order.",
		strategySchema,
		(params, signal) => analyze(params, signal, store),
	);
	pi.registerTool({
		name: "screen_markets",
		label: "screen_markets",
		description:
			"Read-only scan of up to 8 session-market symbols with a built-in preset or saved strategy. Does not execute trades.",
		parameters: screenSchema,
		async execute(_id, params, signal) {
			return jsonResult(await screenMarkets(params as ScreenParams, signal, store));
		},
	});
	pi.registerTool({
		name: "simulate_rule",
		label: "simulate_rule",
		description:
			"Replay a built-in preset or saved strategy on this session's closed klines (same source as get_klines). Not a backtest and never places an order.",
		parameters: replaySchema,
		async execute(_id, params, signal) {
			return jsonResult(await replayRule(params as MarketParams, signal, store));
		},
	});
	pi.registerTool({
		name: "save_strategy",
		label: "save_strategy",
		description:
			"Save a named rule strategy: long and/or short rule groups over closed-candle prices and indicators. Saved names work in evaluate_strategy, screen_markets, simulate_rule and signal:<strategy>:<symbol>:<timeframe> trigger facts. Stores a definition only; never places an order.",
		parameters: saveStrategySchema,
		async execute(_id, params) {
			const { replace, ...definition } = params;
			const strategy = validateCustomStrategy(definition);
			if (replace !== true && store.get(strategy.name)) {
				throw new Error(`Strategy ${strategy.name} already exists; pass replace=true to overwrite it`);
			}
			const { replaced } = store.save(strategy);
			return jsonResult({
				saved: strategy.name,
				replaced,
				strategy,
				minimumCandles: strategyWarmup(strategy) + 1,
				defaultLimit: defaultStrategyLimit(strategy),
				signalFact: `signal:${strategy.name}:<symbol>:<timeframe>`,
				warnings: [
					"Saved a definition only; no order was created.",
					"Replay it with simulate_rule before relying on it; replay is not a backtest.",
				],
			});
		},
	});
	pi.registerTool({
		name: "list_strategies",
		label: "list_strategies",
		description: "List built-in presets and saved rule strategies with their rules and candle requirements.",
		parameters: Type.Object({}),
		async execute() {
			return jsonResult(listStrategies(store));
		},
	});
	pi.registerTool({
		name: "delete_strategy",
		label: "delete_strategy",
		description: "Delete a saved rule strategy. Triggers on its signal facts then report an unknown value.",
		parameters: strategyNameSchema,
		async execute(_id, params) {
			if (!store.delete(params.name)) throw new Error(`Saved strategy not found: ${params.name}`);
			return jsonResult({
				deleted: params.name,
				warnings: [`Triggers on signal:${params.name}:... now report an unknown value.`],
			});
		},
	});
	registerMarketView(pi);
	pi.registerCommand("lab", {
		description: "Read-only market analysis: /lab indicators|signal|screen|replay|strategies|chart ...",
		getArgumentCompletions: (prefix) => {
			const items = ["indicators", "signal", "screen", "replay", "strategies", "chart"]
				.filter((name) => name.startsWith(prefix))
				.map((name) => ({ value: name, label: name }));
			return items.length > 0 ? items : null;
		},
		handler: async (args, ctx) => {
			const input = args.trim();
			const space = input.indexOf(" ");
			const command = space < 0 ? input : input.slice(0, space);
			const rest = space < 0 ? "" : input.slice(space + 1).trim();
			if (command === "chart") {
				await runChartCommand(rest, ctx);
				return;
			}
			if (command === "strategies") {
				if (!rest) return ctx.ui.notify(JSON.stringify(listStrategies(store), null, 2), "info");
				const [action, name, extra] = rest.split(/\s+/);
				if (action !== "delete" || !name || extra !== undefined)
					return ctx.ui.notify(usage("strategies"), "warning");
				return store.delete(name)
					? ctx.ui.notify(`Deleted saved strategy ${name}`, "info")
					: ctx.ui.notify(`Saved strategy not found: ${name}`, "warning");
			}
			if (command === "screen") {
				const parsed = parseScreenArgs(rest);
				if (parsed.error) return ctx.ui.notify(parsed.error, "warning");
				if (!parsed.symbols || parsed.symbols.length === 0) {
					return ctx.ui.notify(usage("screen"), "warning");
				}
				if (parsed.preset !== undefined && !isKnownStrategy(parsed.preset, store)) {
					return ctx.ui.notify(unknownStrategyMessage(parsed.preset, store), "warning");
				}
				const result = await screenMarkets(
					{
						symbols: parsed.symbols,
						timeframe: parsed.timeframe,
						preset: parsed.preset,
						limit: parsed.limit,
					},
					ctx.signal,
					store,
				);
				return ctx.ui.notify(
					JSON.stringify(result, null, 2),
					result.status === "failed" ? "error" : result.status === "partial-failure" ? "warning" : "info",
				);
			}
			if (command === "indicators" || command === "signal" || command === "replay") {
				const parsed = parseMarketArgs(rest, command === "replay");
				if (parsed.error) return ctx.ui.notify(parsed.error, "warning");
				if (!parsed.symbol) return ctx.ui.notify(usage(command), "warning");
				const preset = command === "indicators" ? undefined : parsed.preset;
				if (preset !== undefined && !isKnownStrategy(preset, store)) {
					return ctx.ui.notify(unknownStrategyMessage(preset, store), "warning");
				}
				const result =
					command === "replay"
						? await replayRule(
								{
									symbol: parsed.symbol,
									timeframe: parsed.timeframe,
									preset,
									limit: parsed.limit,
									horizon: parsed.horizon,
								},
								ctx.signal,
								store,
							)
						: await analyze(
								{ symbol: parsed.symbol, timeframe: parsed.timeframe, preset, limit: parsed.limit },
								ctx.signal,
								store,
							);
				return ctx.ui.notify(JSON.stringify(result, null, 2), "info");
			}
			return ctx.ui.notify(usage("lab"), "warning");
		},
	});
}

function isKnownStrategy(name: string, store: StrategyStore): boolean {
	return isStrategyPreset(name) || store.get(name) !== undefined;
}

/** Register market-lab with its own strategy store, for tests and embedders. */
export function createMarketLabExtension(options: { store?: StrategyStore } = {}): (pi: ExtensionAPI) => void {
	return (pi) => registerMarketLab(pi, options.store ?? defaultStrategyStore());
}

export default function marketLabExtension(pi: ExtensionAPI): void {
	registerMarketLab(pi, defaultStrategyStore());
}

export {
	calculateIndicators,
	DEFAULT_INDICATOR_PERIODS,
	resolveIndicatorPeriods,
} from "./indicators.ts";
export {
	evaluateStrategy,
	isStrategyPreset,
	STRATEGY_PRESETS,
	simulateRule,
} from "./strategies.ts";
export { StrategyStore } from "./strategy-store.ts";
export { analyze, binanceSymbol, fetchCandles, replayRule, screenMarkets, sessionSymbol };
