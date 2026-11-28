import { type Static, Type } from "typebox";
import { Check, Errors } from "typebox/value";
import {
	type Candle,
	DEFAULT_CANDLE_LIMIT,
	type IndicatorPeriods,
	type IndicatorPoint,
	MAX_CANDLES,
	resolveIndicatorPeriods,
} from "./indicators.ts";
import {
	isStrategyPreset,
	type MarketBias,
	type RuleReplayResult,
	replaySignals,
	resolveReplayHorizon,
	type StrategyConfidence,
	summarizeReplay,
} from "./strategies.ts";

/** Closed-candle values a rule can compare. */
export const STRATEGY_FIELDS = [
	"open",
	"high",
	"low",
	"close",
	"volume",
	"emaFast",
	"emaSlow",
	"rsi",
	"atr",
	"macd",
	"macdSignal",
	"macdHistogram",
	"bbUpper",
	"bbMiddle",
	"bbLower",
	"volumeSma",
	"volumeRatio",
] as const;
export type StrategyField = (typeof STRATEGY_FIELDS)[number];

export const RULE_OPERATORS = ["gt", "gte", "lt", "lte", "crosses_above", "crosses_below"] as const;
export type RuleOperator = (typeof RULE_OPERATORS)[number];

export const MAX_STRATEGY_RULES = 8;
/** Saved strategy names. Also the `<strategy>` part of `signal:<strategy>:<symbol>:<timeframe>` trigger facts. */
export const STRATEGY_NAME_PATTERN = /^[a-z][a-z0-9-]{1,39}$/;

const fieldSchema = Type.Unsafe<StrategyField>({
	type: "string",
	enum: [...STRATEGY_FIELDS],
	description: `Closed-candle value: ${STRATEGY_FIELDS.join(", ")}.`,
});

const ruleSchema = Type.Object(
	{
		left: fieldSchema,
		op: Type.Unsafe<RuleOperator>({
			type: "string",
			enum: [...RULE_OPERATORS],
			description:
				"gt, gte, lt, lte compare values on the closed candle. crosses_above / crosses_below also require the opposite relation on the previous closed candle.",
		}),
		right: Type.Union([fieldSchema, Type.Number()], { description: "Another field, or a number such as 30." }),
	},
	{ additionalProperties: false },
);

function signalSchema(description: string) {
	return Type.Object(
		{
			match: Type.Optional(
				Type.Unsafe<"all" | "any">({
					type: "string",
					enum: ["all", "any"],
					description: "all: every rule must hold (default). any: one rule is enough.",
				}),
			),
			rules: Type.Array(ruleSchema, { minItems: 1, maxItems: MAX_STRATEGY_RULES }),
		},
		{ additionalProperties: false, description },
	);
}

const periodSchema = Type.Optional(Type.Integer({ minimum: 2, maximum: MAX_CANDLES }));

export const CustomStrategySchema = Type.Object(
	{
		name: Type.String({
			pattern: STRATEGY_NAME_PATTERN.source,
			description:
				"Lowercase name, 2-40 characters: letters, digits and hyphens, starting with a letter. Built-in preset names are reserved.",
		}),
		description: Type.Optional(
			Type.String({ maxLength: 300, description: "What the strategy is meant to capture." }),
		),
		periods: Type.Optional(
			Type.Object(
				{ emaFast: periodSchema, emaSlow: periodSchema, rsi: periodSchema, atr: periodSchema },
				{
					additionalProperties: false,
					description:
						"Indicator periods, integers 2-200. Defaults: emaFast 20, emaSlow 50, rsi 14, atr 14. MACD 12/26/9, Bollinger 20 and volume SMA 20 are fixed.",
				},
			),
		),
		long: Type.Optional(signalSchema("Rules for a long signal.")),
		short: Type.Optional(signalSchema("Rules for a short signal.")),
	},
	{ additionalProperties: false },
);
export type CustomStrategy = Static<typeof CustomStrategySchema>;
export type StrategyRule = Static<typeof ruleSchema>;
type StrategySignal = NonNullable<CustomStrategy["long"]>;

/** Check the schema and the rules the schema cannot express. Returns a copy. */
export function validateCustomStrategy(input: unknown): CustomStrategy {
	if (!Check(CustomStrategySchema, input)) {
		const first = Errors(CustomStrategySchema, input)[0];
		const location = first?.instancePath ? ` at ${first.instancePath}` : "";
		throw new Error(`Invalid strategy definition${location}: ${first?.message ?? "schema mismatch"}`);
	}
	const strategy = structuredClone(input);
	if (isStrategyPreset(strategy.name)) throw new Error(`"${strategy.name}" is a built-in preset name`);
	if (!strategy.long && !strategy.short) throw new Error("A strategy needs a long or a short signal");
	for (const signal of [strategy.long, strategy.short]) {
		for (const rule of signal?.rules ?? []) {
			if (rule.left === rule.right) throw new Error(`A rule compares ${rule.left} with itself`);
			if (typeof rule.right === "number" && !Number.isFinite(rule.right))
				throw new Error("Rule numbers must be finite");
		}
	}
	const required = strategyWarmup(strategy) + 1;
	if (required > MAX_CANDLES) {
		throw new Error(
			`Strategy needs ${required} closed candles to detect a signal change; at most ${MAX_CANDLES} are available. Use shorter periods.`,
		);
	}
	return strategy;
}

export function strategyPeriods(strategy: CustomStrategy): IndicatorPeriods {
	const periods = resolveIndicatorPeriods(strategy.periods);
	if (periods.emaFast >= periods.emaSlow) throw new Error("emaFast must be shorter than emaSlow");
	return periods;
}

/** Closed candles needed before every rule of a strategy has a value. */
export function strategyWarmup(
	strategy: CustomStrategy,
	periods: IndicatorPeriods = strategyPeriods(strategy),
): number {
	const lookback = (field: StrategyField): number => {
		switch (field) {
			case "emaFast":
				return periods.emaFast;
			case "emaSlow":
				return periods.emaSlow;
			case "rsi":
				return periods.rsi + 1;
			case "atr":
				return periods.atr + 1;
			case "macd":
				return periods.macdSlow;
			case "macdSignal":
			case "macdHistogram":
				return periods.macdSlow + periods.macdSignal - 1;
			case "bbUpper":
			case "bbMiddle":
			case "bbLower":
				return periods.bb;
			case "volumeSma":
			case "volumeRatio":
				return periods.volumeSma;
			default:
				return 1;
		}
	};
	let warmup = 1;
	for (const signal of [strategy.long, strategy.short]) {
		for (const rule of signal?.rules ?? []) {
			const crossing = rule.op === "crosses_above" || rule.op === "crosses_below" ? 1 : 0;
			for (const operand of [rule.left, rule.right]) {
				if (typeof operand !== "number") warmup = Math.max(warmup, lookback(operand) + crossing);
			}
		}
	}
	return warmup;
}

/** Default closed-candle sample: the usual 100, or enough to warm up every rule (and the replay horizon). */
export function defaultStrategyLimit(strategy: CustomStrategy, horizon = 0): number {
	return Math.min(MAX_CANDLES, Math.max(DEFAULT_CANDLE_LIMIT, strategyWarmup(strategy) + 1 + horizon));
}

type TriState = boolean | undefined;

function fieldValue(
	field: StrategyField,
	points: IndicatorPoint[],
	candles: Candle[],
	index: number,
): number | undefined {
	const candle = candles[index];
	if (!candle) return undefined;
	switch (field) {
		case "open":
		case "high":
		case "low":
		case "close":
		case "volume":
			return candle[field];
		default:
			return points[index]?.[field];
	}
}

function operandValue(
	operand: StrategyRule["right"],
	points: IndicatorPoint[],
	candles: Candle[],
	index: number,
): number | undefined {
	return typeof operand === "number" ? operand : fieldValue(operand, points, candles, index);
}

function ruleState(rule: StrategyRule, points: IndicatorPoint[], candles: Candle[], index: number): TriState {
	const left = fieldValue(rule.left, points, candles, index);
	const right = operandValue(rule.right, points, candles, index);
	if (left === undefined || right === undefined) return undefined;
	switch (rule.op) {
		case "gt":
			return left > right;
		case "gte":
			return left >= right;
		case "lt":
			return left < right;
		case "lte":
			return left <= right;
		case "crosses_above":
		case "crosses_below": {
			const previousLeft = fieldValue(rule.left, points, candles, index - 1);
			const previousRight = operandValue(rule.right, points, candles, index - 1);
			if (previousLeft === undefined || previousRight === undefined) return undefined;
			return rule.op === "crosses_above"
				? previousLeft <= previousRight && left > right
				: previousLeft >= previousRight && left < right;
		}
	}
}

/** True or false once known; undefined while a deciding value is unavailable. */
function signalState(signal: StrategySignal, points: IndicatorPoint[], candles: Candle[], index: number): TriState {
	const states = signal.rules.map((rule) => ruleState(rule, points, candles, index));
	if (signal.match === "any") {
		if (states.includes(true)) return true;
		return states.every((state) => state === false) ? false : undefined;
	}
	if (states.includes(false)) return false;
	return states.every((state) => state === true) ? true : undefined;
}

/** A missing side never signals. */
function sideStates(
	strategy: CustomStrategy,
	points: IndicatorPoint[],
	candles: Candle[],
	index: number,
): { long: TriState; short: TriState } {
	if (index < 0) return { long: undefined, short: undefined };
	return {
		long: strategy.long ? signalState(strategy.long, points, candles, index) : false,
		short: strategy.short ? signalState(strategy.short, points, candles, index) : false,
	};
}

export type CustomStrategyEvent =
	| "long-entry"
	| "short-entry"
	| "long-active"
	| "short-active"
	| "no-signal"
	| "conflict"
	| "insufficient-data";

export interface CustomStrategyEvaluation {
	strategy: string;
	bias: MarketBias;
	confidence: StrategyConfidence;
	event: CustomStrategyEvent;
	/** Whether each side's rules hold on the latest closed candle; null while a deciding value is unavailable. */
	signals: { long: boolean | null; short: boolean | null };
	reasons: string[];
	invalidationCandidates: { bullish: number; bearish: number };
	warnings: string[];
}

const ANALYSIS_WARNINGS = [
	"This is analysis only; no order was created.",
	"The last currently forming candle was excluded.",
];

function fieldLabel(field: StrategyField, periods: IndicatorPeriods): string {
	switch (field) {
		case "emaFast":
			return `EMA${periods.emaFast}`;
		case "emaSlow":
			return `EMA${periods.emaSlow}`;
		case "rsi":
			return `RSI${periods.rsi}`;
		case "atr":
			return `ATR${periods.atr}`;
		default:
			return field;
	}
}

const OPERATOR_LABELS: Record<RuleOperator, string> = {
	gt: ">",
	gte: ">=",
	lt: "<",
	lte: "<=",
	crosses_above: "crossed above",
	crosses_below: "crossed below",
};

function formatValue(value: number | undefined): string {
	return value === undefined ? "n/a" : Number(value.toPrecision(8)).toString();
}

function describeRule(
	rule: StrategyRule,
	periods: IndicatorPeriods,
	points: IndicatorPoint[],
	candles: Candle[],
	index: number,
): string {
	const state = ruleState(rule, points, candles, index);
	const left = `${fieldLabel(rule.left, periods)} ${formatValue(fieldValue(rule.left, points, candles, index))}`;
	const right =
		typeof rule.right === "number"
			? formatValue(rule.right)
			: `${fieldLabel(rule.right, periods)} ${formatValue(fieldValue(rule.right, points, candles, index))}`;
	const verdict = state === undefined ? "unavailable" : state ? "met" : "not met";
	return `${left} ${OPERATOR_LABELS[rule.op]} ${right}: ${verdict}`;
}

function recentRange(candles: Candle[]): { high: number; low: number } {
	const recent = candles.slice(-20);
	if (recent.length === 0) return { high: Number.NaN, low: Number.NaN };
	return {
		high: Math.max(...recent.map((candle) => candle.high)),
		low: Math.min(...recent.map((candle) => candle.low)),
	};
}

/**
 * Evaluate a saved strategy on the latest closed candle. A side "enters" when its rules start holding:
 * they hold now and were known not to hold on the previous closed candle.
 */
export function evaluateCustomStrategy(
	points: IndicatorPoint[],
	candles: Candle[],
	strategy: CustomStrategy,
	periods: IndicatorPeriods = strategyPeriods(strategy),
): CustomStrategyEvaluation {
	if (points.length !== candles.length) throw new Error("Indicator series length mismatch");
	const index = candles.length - 1;
	const range = recentRange(candles);
	const current = sideStates(strategy, points, candles, index);
	const previous = sideStates(strategy, points, candles, index - 1);
	const reasons: string[] = [];
	for (const [side, signal] of [
		["long", strategy.long],
		["short", strategy.short],
	] as const) {
		if (!signal) continue;
		const rules = signal.rules.map((rule) => describeRule(rule, periods, points, candles, index));
		reasons.push(`${side} (${signal.match ?? "all"}): ${rules.join("; ")}`);
	}
	let bias: MarketBias;
	let event: CustomStrategyEvent;
	if (current.long === undefined || current.short === undefined) {
		bias = "insufficient-data";
		event = "insufficient-data";
	} else if (current.long && current.short) {
		bias = "neutral";
		event = "conflict";
	} else if (current.long) {
		bias = "bullish";
		event = previous.long === false ? "long-entry" : "long-active";
	} else if (current.short) {
		bias = "bearish";
		event = previous.short === false ? "short-entry" : "short-active";
	} else {
		bias = "neutral";
		event = "no-signal";
	}
	return {
		strategy: strategy.name,
		bias,
		confidence: event === "long-entry" || event === "short-entry" ? "medium" : "low",
		event,
		signals: { long: current.long ?? null, short: current.short ?? null },
		reasons,
		invalidationCandidates: { bullish: range.low, bearish: range.high },
		warnings: [...ANALYSIS_WARNINGS],
	};
}

/**
 * Replay a saved strategy with the preset replay rules: a trade opens when one side's rules start holding
 * (and the other side's do not), enters at the next open and exits at the close `horizon` candles later.
 */
export function simulateCustomStrategy(
	points: IndicatorPoint[],
	candles: Candle[],
	strategy: CustomStrategy,
	horizonInput?: number,
	periods: IndicatorPeriods = strategyPeriods(strategy),
): RuleReplayResult {
	const horizon = resolveReplayHorizon(horizonInput);
	if (points.length !== candles.length) throw new Error("Indicator series length mismatch");
	const trades = replaySignals(candles, horizon, (index) => {
		const current = sideStates(strategy, points, candles, index);
		const previous = sideStates(strategy, points, candles, index - 1);
		if (current.long === true && current.short === false && previous.long === false) {
			return { side: "long", event: "long-entry" };
		}
		if (current.short === true && current.long === false && previous.short === false) {
			return { side: "short", event: "short-entry" };
		}
		return undefined;
	});
	const notes: string[] = [];
	const minimumCandles = strategyWarmup(strategy, periods) + 1 + horizon;
	if (candles.length < minimumCandles) {
		notes.push(
			`Not enough closed candles for a ${strategy.name} replay sample before the ${horizon}-candle exit horizon; at least ${minimumCandles} are recommended.`,
		);
	}
	notes.push(
		"Saved-strategy replay opens a trade only when one side's rules start holding; rules that keep holding do not reopen a trade.",
	);
	return summarizeReplay(strategy.name, horizon, candles.length, trades, notes);
}

/** Trigger value of a market bias: 1 bullish, -1 bearish, 0 neutral, undefined while data is insufficient. */
export function biasSignalValue(bias: MarketBias): -1 | 0 | 1 | undefined {
	if (bias === "bullish") return 1;
	if (bias === "bearish") return -1;
	if (bias === "neutral") return 0;
	return undefined;
}
