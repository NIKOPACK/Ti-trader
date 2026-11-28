export interface Ticker {
	symbol: string;
	/** Latest traded price. Undefined when the exchange did not provide one. */
	last?: number;
	bid?: number;
	ask?: number;
	high24h?: number;
	low24h?: number;
	/** 24h change in percent, e.g. -2.35. */
	changePct24h?: number;
	/** 24h volume in base currency. */
	volume24h?: number;
	/** 24h volume in quote currency. */
	quoteVolume24h?: number;
	timestamp: number;
	/** True only when timestamp came from the venue, not a local clock fallback. */
	sourceTimestampKnown?: boolean;
}

export interface OrderBookLevel {
	price: number;
	amount: number;
}

export interface OrderBook {
	symbol: string;
	timestamp: number;
	bids: OrderBookLevel[];
	asks: OrderBookLevel[];
	spread?: number;
	spreadPct?: number;
	bidDepth: number;
	askDepth: number;
}

export type ContractType = "spot" | "perpetual" | "delivery" | "unknown";

export interface MarketInfo {
	symbol: string;
	base: string;
	quote: string;
	settle?: string;
	marketType: "spot" | "swap";
	contract: boolean;
	contractType?: ContractType;
	pair?: string;
	marginAsset?: string;
	status?: string;
	onboardDate?: number;
	deliveryDate?: number;
	orderTypes?: string[];
	timeInForce?: string[];
	linear?: boolean;
	inverse?: boolean;
	active?: boolean;
	/** Unit used by the exchange's amount precision and amount limits. */
	amountUnit?: "base" | "contracts";
	contractSize?: number;
	pricePrecision?: number;
	amountPrecision?: number;
	/** Lot step in exchange amount units. Prefer this over interpreting `amountPrecision`. */
	amountStep?: number;
	minAmount?: number;
	minNotional?: number;
	limits?: { amount?: { min?: number; max?: number }; cost?: { min?: number; max?: number } };
}

export interface ContractStats {
	symbol: string;
	lastPrice?: number;
	markPrice?: number;
	indexPrice?: number;
	fundingRate?: number;
	nextFundingTime?: number;
	nextFundingRate?: number;
	estimatedSettlePrice?: number;
	interestRate?: number;
	openInterest?: number;
	openInterestValue?: number;
	basis?: number;
	basisPct?: number;
}

export interface Kline {
	timestamp: number;
	/** False when the exchange returned the currently forming candle. */
	closed?: boolean;
	open: number;
	high: number;
	low: number;
	close: number;
	volume: number;
}

export interface Balance {
	asset: string;
	free: number;
	used: number;
	total: number;
	/** Estimated value in quote currency. Undefined when no price is available. */
	quoteValue?: number;
}

export interface Position {
	symbol: string;
	asset: string;
	amount: number;
	/** Estimated value in quote currency. Undefined when mark data is unavailable. */
	quoteValue?: number;
	/** Whether quote valuation was completed for this position. */
	valuationStatus?: "complete" | "unavailable";
	/** Human-readable reason when valuationStatus is unavailable. */
	valuationReason?: string;
	/** Futures position side; absent for spot. */
	positionSide?: "BOTH" | "LONG" | "SHORT";
	leverage?: number;
	marginType?: "isolated" | "cross";
	markPrice?: number;
	liquidationPrice?: number;
	margin?: number;
	/** Average entry price when authenticated trade history fully reconciles the balance. */
	avgEntryPrice?: number;
	unrealizedPnl?: number;
	unrealizedPnlPct?: number;
	/** Confidence in the live Spot cost-basis reconstruction. */
	costBasisStatus?: "complete" | "partial" | "unavailable";
	costBasisReason?: string;
}

export type OrderSide = "buy" | "sell";
export type OrderType =
	| "market"
	| "limit"
	| "stop"
	| "stop_market"
	| "take_profit"
	| "take_profit_market"
	| "trailing_stop_market"
	| "oco"
	| "unknown";
export type PlaceOrderType = Exclude<OrderType, "oco" | "unknown">;
export type OrderStatus = "open" | "closed" | "canceled" | "rejected" | "expired" | "unknown";

/** Actual adapter-observed charges, never configured rates or estimated conversion values. */
export interface OrderFeeObservation {
	source: "exchange" | "paper-ledger";
	/** Complete covers all filled quantity at this observation, not future fills of an open order. */
	completeness: "complete" | "partial";
	/** Original fee currency and signed cost (negative means a rebate). Empty does not establish zero fees. */
	charges: Array<{ currency: string; cost: number }>;
}

export function isOrderFeeObservation(value: unknown): value is OrderFeeObservation {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
	const observation = value as Record<string, unknown>;
	return (
		(observation.source === "exchange" || observation.source === "paper-ledger") &&
		(observation.completeness === "complete" || observation.completeness === "partial") &&
		Object.keys(observation).every((key) => ["source", "completeness", "charges"].includes(key)) &&
		Array.isArray(observation.charges) &&
		observation.charges.length > 0 &&
		observation.charges.length <= 32 &&
		observation.charges.every((value) => {
			if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
			const charge = value as Record<string, unknown>;
			return (
				typeof charge.currency === "string" &&
				/^[A-Z0-9_-]{1,80}$/.test(charge.currency) &&
				typeof charge.cost === "number" &&
				Number.isFinite(charge.cost) &&
				Object.keys(charge).every((key) => key === "currency" || key === "cost")
			);
		}) &&
		new Set(observation.charges.map((charge) => charge.currency)).size === observation.charges.length
	);
}

export interface Order {
	id: string;
	symbol: string;
	side: OrderSide;
	type: OrderType;
	/** Limit price; undefined for market orders. */
	price?: number;
	/** Trigger price for stop / take-profit orders. */
	stopPrice?: number;
	/** Trailing distance in percent for trailing stop orders. */
	trailingPercent?: number;
	/** Exchange-reported trailing activation price; omitted when unavailable. */
	activationPrice?: number;
	/** Exchange-reported trailing callback distance in percent. */
	callbackRate?: number;
	/** OCO group id linking a stop-loss and a take-profit leg. */
	ocoGroup?: string;
	/** Client-assigned id used to identify a submission safely. */
	clientOrderId?: string;
	/** Native exchange order-list id, when the order belongs to an OCO/order list. */
	orderListId?: string;
	/** Client-assigned id for the containing OCO/order list. */
	listClientOrderId?: string;
	/** Native exchange order-list status, when provided. */
	listOrderStatus?: string;
	/** Futures position side associated with the order. */
	positionSide?: "BOTH" | "LONG" | "SHORT";
	/** Whether the order may only reduce an existing futures position. */
	reduceOnly?: boolean;
	/** Whether the exchange should close the whole matching futures position. */
	closePosition?: boolean;
	/** Amount in base currency. */
	amount: number;
	filled: number;
	remaining: number;
	/** Average fill price. */
	average?: number;
	/** Filled notional in quote currency. */
	cost: number;
	/** Missing means unknown. Foreign-currency charges remain unconverted. */
	feeObservation?: OrderFeeObservation;
	status: OrderStatus;
	timestamp: number;
}

/** The exchange may have accepted a request despite a missing response. */
export class SubmissionStatusUnknownError extends AggregateError {
	readonly submissionStatus = "unknown" as const;

	constructor(errors: Iterable<unknown>, message: string) {
		super(errors, message);
		this.name = "SubmissionStatusUnknownError";
	}
}

/** Only use when the adapter proves this request was never accepted. */
export class SubmissionRejectedError extends Error {
	readonly submissionStatus = "rejected" as const;
	constructor(message = "Exchange rejected the submission", options?: ErrorOptions) {
		super(message, options);
		this.name = "SubmissionRejectedError";
	}
}

export function isSubmissionStatusUnknownError(error: unknown): boolean {
	if (error instanceof SubmissionStatusUnknownError) return true;
	if (error instanceof AggregateError && error.errors.some(isSubmissionStatusUnknownError)) return true;
	if (error instanceof Error && error.cause !== undefined && isSubmissionStatusUnknownError(error.cause)) return true;
	return false;
}

export interface PlaceOrderInput {
	symbol: string;
	side: OrderSide;
	type: PlaceOrderType;
	/** Amount in base currency. */
	amount: number;
	/** Required for limit and stop-limit orders. */
	price?: number;
	reduceOnly?: boolean;
	positionSide?: "BOTH" | "LONG" | "SHORT";
	/** Trigger price for stop / take-profit orders; activation price for trailing stops (live only). */
	stopPrice?: number;
	/** Trailing distance in percent (required for trailing_stop_market). */
	trailingPercent?: number;
	closePosition?: boolean;
	/** Client-assigned id. Binance Spot limits this to 36 alphanumeric, - and _. */
	clientOrderId?: string;
}

export interface PlaceOrderResult {
	executionId?: string;
	order: Order;
	/** Legacy quote fee for display; actual execution evidence requires order.feeObservation. */
	fee?: number;
}

/**
 * One-cancels-the-other bracket: a stop-loss and a take-profit exit for the
 * same amount. When one leg fills the other is cancelled, so a single holding
 * can be protected in both directions without double-reserving funds.
 */
export interface PlaceOcoOrderInput {
	symbol: string;
	side: OrderSide;
	/** Amount in base currency. */
	amount: number;
	/** Stop-loss trigger price (the adverse side of the current price). */
	stopLossPrice: number;
	/** Take-profit trigger price (the favourable side of the current price). */
	takeProfitPrice: number;
	/** Client-assigned id for the native order list. */
	listClientOrderId?: string;
	/** Optional stable ids for the two native legs. */
	aboveClientOrderId?: string;
	belowClientOrderId?: string;
}

export interface PlaceOcoOrderResult {
	executionId?: string;
	/** Paper mode: both legs. Live mode: the single exchange OCO order. */
	orders: Order[];
}

export interface OrderList {
	id: string;
	/** Native exchange list status, e.g. EXECUTING or ALL_DONE. */
	listOrderStatus: string;
	status: OrderStatus;
	orders: Order[];
}

export interface FundingRateRecord {
	symbol: string;
	fundingTime: number;
	/** Funding rate; omitted when the exchange did not provide a finite value. */
	rate?: number;
	markPrice?: number;
}

/** A complete, adapter-owned snapshot, never reconstructed from model messages. */
export interface AccountSnapshot {
	source: string;
	epoch: string;
	observedAt: number;
	oldestPriceAt: number;
	equity: number;
	netExternalFlows: number;
	marginUsed: number;
	positions: Position[];
	orders: Order[];
	/** Mark/ticker observations used in valuation. */
	prices: Record<string, { price: number; timestamp: number }>;
	limitations: string[];
}

export interface ExchangeClient {
	readonly id: string;
	readonly mode: "paper" | "live";
	readonly quoteCurrency: string;
	/** Paper taker fee used for reservation preflight. Live adapters omit this. */
	readonly feeRate?: number;
	/** Omit unless complete equity, external flows, margin and order enumeration are supported. */
	getAccountSnapshot?(): Promise<AccountSnapshot>;
	getTicker(symbol: string): Promise<Ticker>;
	getOrderBook(symbol: string, limit?: number): Promise<OrderBook>;
	getMarketInfo(symbol: string): Promise<MarketInfo>;
	getContractStats(symbol: string): Promise<ContractStats>;
	getKlines(symbol: string, timeframe: string, limit: number): Promise<Kline[]>;
	getBalances(): Promise<Balance[]>;
	getPositions(): Promise<Position[]>;
	getOpenOrders(symbol?: string): Promise<Order[]>;
	getOrderHistory(symbol?: string, limit?: number): Promise<Order[]>;
	getOrder(id: string, symbol: string): Promise<Order>;
	getOrderByClientId(clientOrderId: string, symbol: string): Promise<Order>;
	getOrderList(orderListId: string): Promise<OrderList>;
	getOrderListByClientId(listClientOrderId: string): Promise<OrderList>;
	placeOrder(input: PlaceOrderInput): Promise<PlaceOrderResult>;
	/** Commit removal of the listed reducing orders and the replacement together, or neither. */
	replaceProtectiveOrders?(input: PlaceOrderInput, orderIds: string[]): Promise<PlaceOrderResult>;
	placeOcoOrder(input: PlaceOcoOrderInput): Promise<PlaceOcoOrderResult>;
	cancelOrder(id: string, symbol: string): Promise<void>;
	cancelOrderList(orderListId: string, symbol: string): Promise<void>;
	/** Top markets by 24h quote volume for the configured quote currency. */
	getTopMarkets(limit: number): Promise<Ticker[]>;
	getFundingRate(symbol: string): Promise<{ symbol: string; rate?: number; nextFundingTime?: number }>;
	getFundingRateHistory(symbol: string, limit?: number): Promise<FundingRateRecord[]>;
	/** Effective leverage applied to new futures orders for this symbol, when the adapter can report it. */
	getEffectiveLeverage?(symbol: string): number;
	getRiskSettings?(symbol: string): Promise<{ leverage: number; marginType: "isolated" | "cross" }>;
	projectOpeningRisk?(input: PlaceOrderInput, referencePrice: number): Promise<{ liquidationDistancePct: number }>;
	setLeverage(symbol: string, leverage: number): Promise<void>;
	setMarginMode(symbol: string, marginType: "isolated" | "cross"): Promise<void>;
	setMultiAssetsMode(enabled: boolean): Promise<void>;
	close(): Promise<void>;
}

/**
 * The capability exposed to code that only needs to observe the market and
 * account.  Submission, cancellation, and account-setting mutations stay
 * behind TradingEngine instead of being reachable through a read-only
 * runtime handle.
 */
export type MarketDataClient = Pick<
	ExchangeClient,
	| "id"
	| "mode"
	| "quoteCurrency"
	| "getTicker"
	| "getOrderBook"
	| "getMarketInfo"
	| "getContractStats"
	| "getKlines"
	| "getBalances"
	| "getPositions"
	| "getOpenOrders"
	| "getOrderHistory"
	| "getOrder"
	| "getOrderByClientId"
	| "getOrderList"
	| "getOrderListByClientId"
	| "getTopMarkets"
	| "getFundingRate"
	| "getFundingRateHistory"
>;

/** Create a stable runtime view that cannot reach exchange mutations. */
export function createMarketDataView(client: ExchangeClient): MarketDataClient {
	const view: MarketDataClient = {
		id: client.id,
		mode: client.mode,
		quoteCurrency: client.quoteCurrency,
		getTicker: (symbol) => client.getTicker(symbol),
		getOrderBook: (symbol, limit) => client.getOrderBook(symbol, limit),
		getMarketInfo: (symbol) => client.getMarketInfo(symbol),
		getContractStats: (symbol) => client.getContractStats(symbol),
		getKlines: (symbol, timeframe, limit) => client.getKlines(symbol, timeframe, limit),
		getBalances: () => client.getBalances(),
		getPositions: () => client.getPositions(),
		getOpenOrders: (symbol) => client.getOpenOrders(symbol),
		getOrderHistory: (symbol, limit) => client.getOrderHistory(symbol, limit),
		getOrder: (id, symbol) => client.getOrder(id, symbol),
		getOrderByClientId: (clientOrderId, symbol) => client.getOrderByClientId(clientOrderId, symbol),
		getOrderList: (orderListId) => client.getOrderList(orderListId),
		getOrderListByClientId: (listClientOrderId) => client.getOrderListByClientId(listClientOrderId),
		getTopMarkets: (limit) => client.getTopMarkets(limit),
		getFundingRate: (symbol) => client.getFundingRate(symbol),
		getFundingRateHistory: (symbol, limit) => client.getFundingRateHistory(symbol, limit),
	};
	return Object.freeze(view);
}

/** Convert a ccxt-style timeframe into milliseconds. */
export function timeframeDurationMs(timeframe: string): number | undefined {
	const match = /^(\d+)([smhdw])$/.exec(timeframe);
	if (!match) return undefined;
	const units: Record<string, number> = {
		s: 1000,
		m: 60_000,
		h: 3_600_000,
		d: 86_400_000,
		w: 604_800_000,
	};
	const unit = units[match[2]];
	return unit === undefined ? undefined : Number(match[1]) * unit;
}
