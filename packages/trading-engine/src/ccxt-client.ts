import ccxt, { type Order as CcxtOrder, type Exchange } from "ccxt";
import { boundedLookup } from "./bounded-lookup.ts";
import { evaluateOrderCapability } from "./capabilities.ts";
import {
	finiteFundingRate,
	finiteNonNegative,
	finiteNumber,
	finitePositive,
	generateClientOrderId,
	isDefiniteSubmissionRejection,
	normalizeExchangeError,
	orderKey,
	positionSideFromInfo,
	requireCcxtMarkets,
	requireCcxtString,
	submissionStatusUnknownError,
	toOrder,
	toOrderStatus,
	toTicker,
} from "./ccxt-map.ts";
import { amountStepFromCcxtPrecision } from "./ccxt-precision.ts";
import { fetchLastPrices, type PriceLookup } from "./ccxt-prices.ts";
import { fetchSpotCostBasis, type SpotCostBasis, withUnrealizedPnl } from "./ccxt-spot-cost-basis.ts";
import type { ExchangeCredentials, FuturesMarginType, FuturesPositionMode, MarketType } from "./client-types.ts";
import { contractSizeForMarket } from "./contract-size.ts";
import { errorMessage } from "./error-message.ts";
import { validateOrderInput } from "./order-input.ts";
import {
	type Balance,
	type ContractStats,
	type ExchangeClient,
	type FundingRateRecord,
	type Kline,
	type MarketInfo,
	type Order,
	type OrderBook,
	type OrderList,
	type PlaceOcoOrderInput,
	type PlaceOcoOrderResult,
	type PlaceOrderInput,
	type PlaceOrderResult,
	type Position,
	SubmissionRejectedError,
	type Ticker,
	timeframeDurationMs,
} from "./types.ts";
import { type LiveVenueProfile, resolveLiveVenue } from "./venues/index.ts";

/**
 * A trade-derived spot cost basis is reused for this long while the held
 * amount is unchanged; own submissions invalidate it immediately.
 */
const SPOT_COST_BASIS_TTL_MS = 60_000;

/** Marks the point where an order request may reach the exchange. */
interface SubmissionStage {
	sent: boolean;
}

/**
 * Validation, market loading and leverage or margin setup all happen before any
 * order request is sent, so a failure there cannot have created an order.
 */
async function rejectBeforeSend<T>(submit: (stage: SubmissionStage) => Promise<T>): Promise<T> {
	const stage: SubmissionStage = { sent: false };
	try {
		return await submit(stage);
	} catch (error) {
		if (stage.sent || error instanceof SubmissionRejectedError) throw error;
		throw new SubmissionRejectedError(errorMessage(error), { cause: error });
	}
}

/** Live trading client backed by a ccxt exchange instance with API credentials. */
export class CcxtExchangeClient implements ExchangeClient {
	readonly mode = "live" as const;
	readonly id: string;
	readonly quoteCurrency: string;
	private readonly marketType: MarketType;
	private readonly defaultLeverage: number;
	private readonly defaultMarginType: FuturesMarginType;
	private readonly positionMode: FuturesPositionMode;

	private readonly exchange: Exchange;
	private readonly venue: LiveVenueProfile;
	private marketsLoaded = false;
	private positionModeConfigured = false;
	private readonly configuredFuturesSymbols = new Set<string>();
	private readonly leverageBySymbol = new Map<string, number>();
	private readonly marginTypeBySymbol = new Map<string, FuturesMarginType>();
	private readonly knownSymbols = new Set<string>();
	private readonly knownOrderListIds = new Set<string>();
	private readonly spotCostBases = new Map<string, { total: number; observedAt: number; basis: SpotCostBasis }>();

	private contractSizeForSymbol(symbol: string): number {
		if (!this.marketsLoaded) throw new Error("Exchange markets are not loaded; cannot resolve contractSize");
		return contractSizeForMarket(
			requireCcxtMarkets(this.exchange)[symbol] as {
				contract?: boolean;
				linear?: boolean;
				inverse?: boolean;
				contractSize?: number;
			},
		);
	}

	private toDomainOrder(order: CcxtOrder): Order {
		const symbol = requireCcxtString(order.symbol, "order symbol");
		const market = requireCcxtMarkets(this.exchange)[symbol] as
			| { contract?: boolean; linear?: boolean; inverse?: boolean; contractSize?: number }
			| undefined;
		return toOrder(order, this.contractSizeForSymbol(symbol), market?.contract === true);
	}

	private async toDomainOrderWithFees(raw: CcxtOrder): Promise<Order> {
		const order = this.toDomainOrder(raw);
		if (
			order.filled <= 0 ||
			order.feeObservation?.completeness === "complete" ||
			this.exchange.has.fetchOrderTrades !== true ||
			(this.id !== "okx" && !(this.id === "binance" && this.marketType === "spot"))
		)
			return order;
		try {
			// The installed Binance implementation supports Spot only. One bounded,
			// order-scoped page is useful only if its fills fully reconcile the order.
			const trades = await boundedLookup(
				() => this.exchange.fetchOrderTrades(order.id, order.symbol, undefined, 1000, { paginate: false }),
				500,
			);
			if (
				!Array.isArray(trades) ||
				trades.length === 0 ||
				trades.length > 1000 ||
				trades.some(
					(trade) =>
						trade.order !== order.id ||
						trade.symbol !== order.symbol ||
						trade.side !== order.side ||
						typeof trade.id !== "string" ||
						trade.id.length === 0,
				)
			)
				return order;
			const enriched = this.toDomainOrder({ ...raw, trades });
			return enriched.feeObservation ? enriched : order;
		} catch {
			// Fee lookup failure must neither erase fills nor claim a zero charge.
			console.error("[execution-fees] Fee lookup failed; fills are preserved but fee completeness remains unknown.");
			return order;
		}
	}

	private async refreshIncompleteFill(order: Order, symbol: string): Promise<Order> {
		if (!(order.filled > 0 && order.cost === 0)) return order;
		try {
			const fetched = await this.getOrder(order.id, symbol);
			if (fetched.cost > 0 || finitePositive(fetched.average) !== undefined) {
				return { ...fetched, clientOrderId: fetched.clientOrderId ?? order.clientOrderId };
			}
		} catch {
			// Keep the submission snapshot when a follow-up lookup is unavailable.
		}
		return order;
	}

	private baseAmountToContracts(
		symbol: string,
		amount: number,
		market: { contract?: boolean; linear?: boolean; contractSize?: number },
	): number {
		const contractSize = contractSizeForMarket(market);
		if (!market.contract) return amount;
		const contracts = amount / contractSize;
		if (!Number.isFinite(contracts) || contracts <= 0) {
			throw new Error(`Amount ${amount} cannot be represented for ${symbol}`);
		}
		const precise = Number(this.exchange.amountToPrecision(symbol, contracts));
		if (!Number.isFinite(precise) || precise <= 0) {
			throw new Error(`Amount ${amount} rounds to zero contracts for ${symbol}`);
		}
		const represented = precise * contractSize;
		const tolerance = Math.max(1e-12, Math.abs(amount) * 1e-9);
		if (Math.abs(represented - amount) > tolerance) {
			throw new Error(
				`Amount ${amount} base units cannot be represented exactly as ${precise} contracts for ${symbol} (contractSize ${contractSize})`,
			);
		}
		return precise;
	}

	private async ensureMarketsLoaded(): Promise<void> {
		if (this.marketsLoaded) return;
		await this.exchange.loadMarkets();
		this.marketsLoaded = true;
	}

	/**
	 * Reload exchange markets metadata. The first market operation caches the
	 * markets snapshot for the process lifetime; long-running processes call
	 * this to pick up newly listed symbols or changed filters.
	 */
	async reloadMarkets(): Promise<void> {
		await this.exchange.loadMarkets(true);
		this.marketsLoaded = true;
	}

	constructor(
		id: string,
		quoteCurrency: string,
		credentials: ExchangeCredentials,
		marketType: MarketType = "spot",
		leverage = 1,
		marginType: FuturesMarginType = "isolated",
		positionMode: FuturesPositionMode = "one-way",
	) {
		if (!Number.isInteger(leverage) || leverage < 1 || leverage > 125) throw new Error("Invalid leverage");
		if (marginType !== "isolated" && marginType !== "cross") throw new Error("Invalid margin mode");
		if (positionMode !== "one-way" && positionMode !== "hedge") throw new Error("Invalid position mode");
		if (marketType !== "spot" && marketType !== "usdm-futures") {
			throw new Error('Live ccxt adapter does not support marketType "both"');
		}
		if (typeof quoteCurrency !== "string" || !/^[A-Z0-9_-]+$/.test(quoteCurrency))
			throw new Error("quoteCurrency must contain only uppercase letters, numbers, '_' or '-'");
		this.id = id;
		this.quoteCurrency = quoteCurrency;
		this.marketType = marketType;
		this.defaultLeverage = leverage;
		this.defaultMarginType = marginType;
		this.positionMode = positionMode;
		this.venue = resolveLiveVenue(id);
		const ExchangeClass = (ccxt as unknown as Record<string, new (cfg: object) => Exchange>)[id];
		if (!ExchangeClass) {
			throw new Error(`Unknown exchange "${id}". Check https://docs.ccxt.com for supported ids.`);
		}
		this.exchange = new ExchangeClass({
			apiKey: credentials.apiKey,
			options: {
				// Monitor and tools poll open orders across all symbols; acknowledge
				// binance's stricter-rate-limit warning instead of throwing.
				warnOnFetchOpenOrdersWithoutSymbol: false,
				...this.venue.ccxtOptions(marketType),
				...(marketType === "usdm-futures" ? { defaultType: "swap" } : {}),
			},
			secret: credentials.secret,
			password: credentials.password,
			enableRateLimit: true,
		});
	}

	async getTicker(symbol: string): Promise<Ticker> {
		await this.ensureMarket(symbol);
		return toTicker(await this.exchange.fetchTicker(symbol));
	}

	async getOrderBook(symbol: string, limit = 20): Promise<OrderBook> {
		if (!Number.isInteger(limit) || limit <= 0) throw new Error("limit must be a positive integer");
		await this.ensureMarket(symbol);
		const book = await this.exchange.fetchOrderBook(symbol, limit);
		const bids = book.bids.flatMap(([price, amount]) =>
			price !== undefined && amount !== undefined ? [{ price, amount }] : [],
		);
		const asks = book.asks.flatMap(([price, amount]) =>
			price !== undefined && amount !== undefined ? [{ price, amount }] : [],
		);
		const bestBid = bids[0]?.price;
		const bestAsk = asks[0]?.price;
		const spread = bestBid !== undefined && bestAsk !== undefined ? bestAsk - bestBid : undefined;
		return {
			symbol,
			timestamp: book.timestamp ?? Date.now(),
			bids,
			asks,
			spread,
			spreadPct: spread !== undefined && bestBid ? (spread / bestBid) * 100 : undefined,
			bidDepth: bids.reduce((sum, level) => sum + level.amount, 0),
			askDepth: asks.reduce((sum, level) => sum + level.amount, 0),
		};
	}

	async getMarketInfo(symbol: string): Promise<MarketInfo> {
		const market = await this.ensureMarket(symbol);
		const info = market.info as Record<string, unknown> | undefined;
		const rawContractType = String(info?.contractType ?? "").toUpperCase();
		const contractType = !market.contract
			? "spot"
			: rawContractType.includes("PERPETUAL")
				? "perpetual"
				: rawContractType.includes("DELIVERY") ||
						rawContractType.includes("CURRENT_QUARTER") ||
						rawContractType.includes("NEXT_QUARTER")
					? "delivery"
					: "unknown";
		const stringArray = (value: unknown): string[] | undefined =>
			Array.isArray(value) && value.every((item) => typeof item === "string") ? value : undefined;
		return {
			symbol: market.symbol,
			base: market.base,
			quote: market.quote,
			settle: market.settle,
			marketType: market.swap ? "swap" : "spot",
			contract: market.contract,
			contractType,
			pair: typeof info?.pair === "string" ? info.pair : undefined,
			marginAsset: typeof info?.marginAsset === "string" ? info.marginAsset : undefined,
			status: typeof info?.status === "string" ? info.status : undefined,
			onboardDate: typeof info?.onboardDate === "number" ? info.onboardDate : undefined,
			deliveryDate: typeof info?.deliveryDate === "number" ? info.deliveryDate : undefined,
			orderTypes: stringArray(market.orderTypes),
			timeInForce: stringArray(market.timeInForce),
			linear: market.linear,
			inverse: market.inverse,
			active: market.active,
			amountUnit: market.contract ? "contracts" : "base",
			contractSize: market.contractSize,
			pricePrecision: market.precision?.price,
			amountPrecision: market.precision?.amount,
			amountStep: amountStepFromCcxtPrecision(market.precision?.amount, this.exchange.precisionMode),
			minAmount: market.limits?.amount?.min,
			minNotional: market.limits?.cost?.min,
			limits: market.limits,
		};
	}

	async getContractStats(symbol: string): Promise<ContractStats> {
		if (this.marketType !== "usdm-futures")
			throw new Error("Contract stats are available only in USDⓈ-M futures mode");
		await this.ensureMarket(symbol);
		const [ticker, funding] = await Promise.all([
			this.exchange.fetchTicker(symbol),
			this.exchange.fetchFundingRate(symbol),
		]);
		let openInterest: number | undefined;
		let openInterestValue: number | undefined;
		try {
			const interest = await this.exchange.fetchOpenInterest(symbol);
			// CCXT exposes amount (contracts/base units) and quote value as
			// separate fields. Preserve that distinction: falling back from one
			// to the other silently changes the unit and makes downstream sizing
			// and valuation unsafe.
			openInterest = finiteNonNegative(interest.openInterestAmount);
			openInterestValue = finiteNonNegative(interest.openInterestValue);
		} catch {
			// Binance may reject open-interest requests for unsupported symbols.
		}
		const info = ticker.info as Record<string, unknown> | undefined;
		const markPrice = Number(info?.markPrice ?? funding.markPrice ?? NaN);
		const indexPrice = Number(info?.indexPrice ?? funding.indexPrice ?? NaN);
		const fundingInfo = funding.info as Record<string, unknown> | undefined;
		const numberOrUndefined = (value: unknown): number | undefined => {
			const number = Number(value);
			return Number.isFinite(number) ? number : undefined;
		};
		const stats: ContractStats = {
			symbol,
			lastPrice: ticker.last ?? undefined,
			markPrice: Number.isFinite(markPrice) ? markPrice : undefined,
			indexPrice: Number.isFinite(indexPrice) ? indexPrice : undefined,
			fundingRate: funding.fundingRate ?? undefined,
			nextFundingTime: funding.nextFundingTimestamp,
			nextFundingRate: numberOrUndefined(fundingInfo?.nextFundingRate),
			estimatedSettlePrice: numberOrUndefined(fundingInfo?.estimatedSettlePrice),
			interestRate: numberOrUndefined(fundingInfo?.interestRate),
			openInterest,
			openInterestValue,
		};
		if (stats.markPrice !== undefined && stats.indexPrice !== undefined) {
			stats.basis = stats.markPrice - stats.indexPrice;
			stats.basisPct = stats.indexPrice ? (stats.basis / stats.indexPrice) * 100 : undefined;
		}
		return stats;
	}

	async getKlines(symbol: string, timeframe: string, limit: number): Promise<Kline[]> {
		if (!Number.isInteger(limit) || limit <= 0) throw new Error("limit must be a positive integer");
		await this.ensureMarket(symbol);
		const ohlcv = await this.exchange.fetchOHLCV(symbol, timeframe, undefined, limit);
		const duration = timeframeDurationMs(timeframe);
		return ohlcv.map((k) => ({
			timestamp: k[0] ?? 0,
			closed: k[0] !== undefined && duration !== undefined ? k[0] + duration <= Date.now() : undefined,
			open: k[1] ?? 0,
			high: k[2] ?? 0,
			low: k[3] ?? 0,
			close: k[4] ?? 0,
			volume: k[5] ?? 0,
		}));
	}

	async getBalances(): Promise<Balance[]> {
		return (await this.valuedBalances()).balances;
	}

	/** Balances valued in the quote currency through one batched price read. */
	private async valuedBalances(): Promise<{ balances: Balance[]; prices: Map<string, PriceLookup> }> {
		await this.ensureMarketsLoaded();
		const balance = await this.exchange.fetchBalance();
		// ccxt types Balances as Dictionary<Balance>; at runtime .free/.used/.total
		// are per-currency dictionaries, so cast them back.
		const totals = (balance.total ?? {}) as unknown as Record<string, number | undefined>;
		const frees = (balance.free ?? {}) as unknown as Record<string, number | undefined>;
		const useds = (balance.used ?? {}) as unknown as Record<string, number | undefined>;
		const assets = [...new Set([...Object.keys(totals), ...Object.keys(frees), ...Object.keys(useds)])].filter(
			(asset) => {
				const total = totals[asset];
				const free = frees[asset];
				const used = useds[asset];
				return [total, free, used].some((value) => value !== undefined && Number.isFinite(value) && value !== 0);
			},
		);
		const result: Balance[] = [];
		for (const asset of assets) {
			const reportedTotal = totals[asset];
			const free = frees[asset];
			const used = useds[asset];
			const total =
				reportedTotal !== undefined && Number.isFinite(reportedTotal)
					? reportedTotal
					: (free !== undefined && Number.isFinite(free) ? free : 0) +
						(used !== undefined && Number.isFinite(used) ? used : 0);
			result.push({
				asset,
				free: free !== undefined && Number.isFinite(free) ? free : 0,
				used: used !== undefined && Number.isFinite(used) ? used : 0,
				total,
			});
		}
		const prices = await fetchLastPrices(
			this.exchange,
			result.filter((b) => b.asset !== this.quoteCurrency).map((b) => `${b.asset}/${this.quoteCurrency}`),
		);
		for (const b of result) {
			const lookup = b.asset === this.quoteCurrency ? { price: 1 } : prices.get(`${b.asset}/${this.quoteCurrency}`);
			const quoteValue = lookup && "price" in lookup ? b.total * lookup.price : undefined;
			b.quoteValue = quoteValue !== undefined && Number.isFinite(quoteValue) ? quoteValue : undefined;
		}
		return { balances: result, prices };
	}

	async getPositions(): Promise<Position[]> {
		if (this.marketType === "usdm-futures") {
			await this.ensureMarketsLoaded();
			const positions = await this.exchange.fetchPositions();
			return positions.flatMap((p) => {
				if (typeof p.symbol !== "string") return [];
				const market = requireCcxtMarkets(this.exchange)[p.symbol];
				// fetchPositions() may return every derivative family even when the
				// exchange client is configured for USDⓈ-M. Keep only the configured
				// quote/settle linear swaps; in particular, never mix USDC-M or
				// inverse/delivery positions into a USDT account. CCXT's `active`
				// flag is optional; unknown activity is retained for reconciliation,
				// while an explicit inactive flag is rejected (matching ensureMarket).
				if (
					!market ||
					market.quote !== this.quoteCurrency ||
					market.settle !== this.quoteCurrency ||
					market.swap !== true ||
					market.contract !== true ||
					market.linear !== true ||
					market.inverse === true ||
					market.active === false
				)
					return [];
				const contractSize = finitePositive(market.contractSize);
				if (contractSize === undefined) return [];
				const info = (p.info ?? {}) as Record<string, unknown>;
				const normalizedContracts = finiteNumber(p.contracts);
				const rawContracts = finiteNumber(info.positionAmt ?? info.contracts);
				const contracts =
					normalizedContracts !== undefined && normalizedContracts !== 0
						? normalizedContracts
						: (rawContracts ?? normalizedContracts ?? 0);
				if (!Number.isFinite(contracts) || contracts === 0) return [];
				const magnitude = Math.abs(contracts);
				const amount = magnitude * contractSize;
				// Position.amount is a required domain number. An overflowing
				// contracts-to-base conversion cannot be represented safely, so omit
				// that malformed exchange row instead of emitting Infinity.
				if (!Number.isFinite(amount) || amount <= 0) return [];
				this.knownSymbols.add(p.symbol);
				const markPriceCandidates = [finitePositive(p.markPrice), finitePositive(info.markPrice)];
				const markPrice = markPriceCandidates.find((value) => value !== undefined);
				const notionalCandidates = [finiteNumber(p.notional), finiteNumber(info.notional)];
				const notional =
					notionalCandidates.find((value) => value !== undefined && value !== 0) ??
					notionalCandidates.find((value) => value !== undefined);
				// A zero/invalid notional is commonly used as a placeholder by
				// exchange adapters. Do not turn a missing mark into a fabricated
				// zero valuation: callers need to distinguish an open position from
				// one whose quote valuation is unavailable.
				const quoteValue =
					notional !== undefined && notional !== 0
						? Math.abs(notional)
						: markPrice !== undefined
							? amount * markPrice
							: undefined;
				const valuation =
					quoteValue !== undefined && Number.isFinite(quoteValue)
						? { valuationStatus: "complete" as const }
						: {
								valuationStatus: "unavailable" as const,
								valuationReason:
									markPrice === undefined && (notional === undefined || notional === 0)
										? "Exchange notional and mark price are unavailable"
										: `Quote valuation for ${p.symbol} is not finite`,
							};
				const infoSide = positionSideFromInfo(info);
				const signedContracts =
					p.side === "short"
						? -magnitude
						: p.side === "long"
							? magnitude
							: infoSide === "SHORT"
								? -magnitude
								: infoSide === "LONG"
									? magnitude
									: rawContracts !== undefined
										? rawContracts
										: contracts;
				const positionSide =
					p.side === "long"
						? "LONG"
						: p.side === "short"
							? "SHORT"
							: infoSide !== undefined && infoSide !== "BOTH"
								? infoSide
								: signedContracts < 0
									? "SHORT"
									: "LONG";
				const leverage = finitePositive(p.leverage) ?? finitePositive(info.leverage);
				const rawMarginType = p.marginMode ?? info.marginMode ?? info.marginType;
				const marginType =
					rawMarginType === "isolated" ? "isolated" : rawMarginType === "cross" ? "cross" : undefined;
				const liquidationPrice = finitePositive(p.liquidationPrice) ?? finitePositive(info.liquidationPrice);
				const margin = finiteNonNegative(p.initialMargin) ?? finiteNonNegative(info.initialMargin);
				const avgEntryPrice = finitePositive(p.entryPrice) ?? finitePositive(info.entryPrice);
				const unrealizedPnl =
					finiteNumber(p.unrealizedPnl) ?? finiteNumber(info.unrealizedPnl ?? info.unRealizedProfit);
				const unrealizedPnlPct = finiteNumber(p.percentage) ?? finiteNumber(info.percentage);
				return [
					{
						symbol: p.symbol,
						asset: p.symbol.split("/")[0],
						amount,
						...(quoteValue !== undefined && Number.isFinite(quoteValue) ? { quoteValue } : {}),
						...valuation,
						positionSide: positionSide as Position["positionSide"],
						...(leverage !== undefined ? { leverage } : {}),
						...(marginType !== undefined ? { marginType } : {}),
						...(markPrice !== undefined ? { markPrice } : {}),
						...(liquidationPrice !== undefined ? { liquidationPrice } : {}),
						...(margin !== undefined ? { margin } : {}),
						...(avgEntryPrice !== undefined ? { avgEntryPrice } : {}),
						...(unrealizedPnl !== undefined ? { unrealizedPnl } : {}),
						...(unrealizedPnlPct !== undefined ? { unrealizedPnlPct } : {}),
					},
				];
			});
		}
		const { balances, prices } = await this.valuedBalances();
		const held = balances.filter(
			(b) => b.asset !== this.quoteCurrency && !(b.quoteValue !== undefined && b.quoteValue <= 1),
		);
		return Promise.all(
			held.map(async (b): Promise<Position> => {
				const symbol = `${b.asset}/${this.quoteCurrency}`;
				this.knownSymbols.add(symbol);
				const lookup = prices.get(symbol);
				const basis = withUnrealizedPnl(
					await this.spotCostBasis(symbol, b.total),
					b.total,
					lookup && "price" in lookup ? lookup.price : undefined,
				);
				const valuation =
					b.quoteValue !== undefined && Number.isFinite(b.quoteValue)
						? { valuationStatus: "complete" as const }
						: {
								valuationStatus: "unavailable" as const,
								valuationReason: `Quote valuation for ${symbol} is unavailable`,
							};
				return { symbol, asset: b.asset, amount: b.total, quoteValue: b.quoteValue, ...basis, ...valuation };
			}),
		);
	}

	/**
	 * Trade history only changes the cost basis when the held amount changes or
	 * this client submits an order, so an unchanged holding reuses its last
	 * complete reconstruction instead of re-reading up to 1000 trades.
	 */
	private async spotCostBasis(symbol: string, total: number): Promise<SpotCostBasis> {
		const cached = this.spotCostBases.get(symbol);
		const now = Date.now();
		if (cached && cached.total === total && now - cached.observedAt < SPOT_COST_BASIS_TTL_MS) return cached.basis;
		const basis = await fetchSpotCostBasis(this.exchange, symbol, total, this.quoteCurrency);
		if (basis.costBasisStatus === "complete") this.spotCostBases.set(symbol, { total, observedAt: now, basis });
		else this.spotCostBases.delete(symbol);
		return basis;
	}

	/**
	 * Inspect the active account and, when the venue can, the opposite
	 * spot/futures wallet before a configuration switch. Venues without a
	 * portable cross-wallet probe fail closed instead of allowing a
	 * market-type switch to hide an account that was not inspected.
	 */
	async hasAnyAccountExposure(): Promise<boolean> {
		try {
			const [openOrders, positions] = await Promise.all([this.getOpenOrders(), this.getPositions()]);
			if (
				openOrders.length > 0 ||
				positions.some((position) => !Number.isFinite(position.amount) || position.amount !== 0)
			) {
				return true;
			}
			if (!this.venue.probeOppositeWallet) return true;
			return await this.venue.probeOppositeWallet(this.exchange, {
				marketType: this.marketType,
				quoteCurrency: this.quoteCurrency,
			});
		} catch {
			return true;
		}
	}

	async getOpenOrders(symbol?: string): Promise<Order[]> {
		const merged = new Map<string, Order>();
		if (symbol) await this.ensureMarket(symbol);
		else await this.ensureMarketsLoaded();
		// The venue's order families are independent reads; merge them in a fixed order.
		const [orders, ...algoBatches] = await Promise.all([
			this.exchange.fetchOpenOrders(symbol),
			...this.venue
				.extraOrderListParams(this.marketType)
				.open.map((params) => this.exchange.fetchOpenOrders(symbol, undefined, undefined, params)),
		]);
		for (const o of orders) {
			this.knownSymbols.add(requireCcxtString(o.symbol, "order symbol"));
			merged.set(orderKey(o), this.toDomainOrder(o));
		}
		for (const algoOrders of algoBatches) {
			for (const o of algoOrders) {
				this.knownSymbols.add(requireCcxtString(o.symbol, "order symbol"));
				const key = orderKey(o);
				if (!merged.has(key)) merged.set(key, this.toDomainOrder(o));
			}
		}
		return [...merged.values()];
	}

	async getOrderHistory(symbol?: string, limit = 50): Promise<Order[]> {
		if (!Number.isInteger(limit) || limit <= 0) throw new Error("limit must be a positive integer");
		if (symbol) await this.ensureMarket(symbol);
		else await this.ensureMarketsLoaded();
		if (symbol) this.knownSymbols.add(symbol);
		const extras = this.venue.extraOrderListParams(this.marketType);
		if (this.venue.orderHistoryMode === "fetch-orders-by-symbol") {
			const symbols = symbol ? [symbol] : [...this.knownSymbols];
			if (this.venue.orderHistoryRequiresSymbol && symbols.length === 0)
				throw new Error(`${this.id} order history requires a symbol; query a market or pass symbol explicitly`);
			const merged = new Map<string, Order>();
			for (const knownSymbol of symbols) {
				for (const rawOrder of await this.exchange.fetchOrders(knownSymbol, undefined, limit)) {
					const order = this.toDomainOrder(rawOrder);
					if (order.status !== "open") merged.set(orderKey(order), order);
				}
				for (const params of extras.history) {
					for (const rawOrder of await this.exchange.fetchOrders(knownSymbol, undefined, limit, params)) {
						const order = this.toDomainOrder(rawOrder);
						if (order.status !== "open") merged.set(orderKey(order), order);
					}
				}
			}
			return [...merged.values()].sort((a, b) => b.timestamp - a.timestamp).slice(0, limit);
		}
		const merged = new Map<string, Order>();
		for (const order of await this.exchange.fetchClosedOrders(symbol, undefined, limit)) {
			merged.set(orderKey(order), this.toDomainOrder(order));
		}
		if (this.exchange.has.fetchCanceledOrders) {
			for (const order of await this.exchange.fetchCanceledOrders(symbol, undefined, limit)) {
				merged.set(orderKey(order), this.toDomainOrder(order));
			}
		}
		for (const params of extras.closed) {
			for (const order of await this.exchange.fetchClosedOrders(symbol, undefined, limit, params)) {
				const key = orderKey(order);
				if (!merged.has(key)) merged.set(key, this.toDomainOrder(order));
			}
		}
		if (this.exchange.has.fetchCanceledOrders) {
			for (const params of extras.canceled) {
				for (const order of await this.exchange.fetchCanceledOrders(symbol, undefined, limit, params)) {
					const key = orderKey(order);
					if (!merged.has(key)) merged.set(key, this.toDomainOrder(order));
				}
			}
		}
		return [...merged.values()].sort((a, b) => b.timestamp - a.timestamp).slice(0, limit);
	}

	async getOrder(id: string, symbol: string): Promise<Order> {
		await this.ensureMarket(symbol);
		const raw = await this.venue.fetchParsedOrder(this.exchange, id, symbol, this.marketType);
		if (raw.id !== id || raw.symbol !== symbol) return this.toDomainOrder(raw);
		return this.toDomainOrderWithFees(raw);
	}

	async getOrderByClientId(clientOrderId: string, symbol: string, conditional?: boolean): Promise<Order> {
		if (typeof clientOrderId !== "string" || clientOrderId.length === 0) throw new Error("clientOrderId is required");
		this.venue.validateClientOrderId?.(clientOrderId, "clientOrderId");
		await this.ensureMarket(symbol);
		const raw = await this.venue.fetchParsedOrderByClientId(this.exchange, {
			venueId: this.id,
			clientOrderId,
			symbol,
			marketType: this.marketType,
			conditional,
		});
		const normalized = this.toDomainOrder(raw);
		if (normalized.symbol !== symbol) {
			throw new Error(`Client id lookup on ${this.id} returned ${normalized.symbol} while ${symbol} was requested`);
		}
		if (normalized.clientOrderId !== undefined && normalized.clientOrderId !== clientOrderId) {
			throw new Error(
				`Client id lookup on ${this.id} returned clientOrderId=${normalized.clientOrderId} while ${clientOrderId} was requested`,
			);
		}
		const emulated = this.exchange.has.fetchOrderWithClientOrderId === "emulated";
		if (emulated && normalized.clientOrderId !== clientOrderId) {
			throw new Error(
				`Emulated client id lookup on ${this.id} did not prove clientOrderId=${clientOrderId}; refusing to trust an uncorrelated order`,
			);
		}
		return { ...(await this.toDomainOrderWithFees(raw)), clientOrderId };
	}

	async getOrderListByClientId(listClientOrderId: string): Promise<OrderList> {
		return this.fetchOrderList({ origClientOrderId: listClientOrderId });
	}

	async getOrderList(orderListId: string): Promise<OrderList> {
		return this.fetchOrderList({ orderListId });
	}

	private async recoverOcoSubmission(listClientOrderId: string, symbol: string): Promise<PlaceOcoOrderResult> {
		if (this.venue.supportsNativeOrderList(this.marketType)) {
			const recovered = await this.getOrderListByClientId(listClientOrderId);
			if (recovered.orders.length === 0) {
				throw new Error(`OCO order-list lookup returned no orders for ${listClientOrderId}`);
			}
			return { orders: recovered.orders };
		}
		// Non-native OCO adapters expose the bracket as one CCXT order. Only use
		// an explicitly advertised client-id lookup; guessing by scanning open or
		// historical orders can return a different order and is not safe after a
		// transport failure.
		return { orders: [await this.getOrderByClientId(listClientOrderId, symbol)] };
	}

	private async fetchOrderList(query: Record<string, string>): Promise<OrderList> {
		if (!this.venue.fetchNativeOrderList || !this.venue.supportsNativeOrderList(this.marketType))
			throw new Error(`Order-list lookup is unsupported on ${this.id}`);
		if (!this.marketsLoaded) {
			await this.exchange.loadMarkets();
			this.marketsLoaded = true;
		}
		const raw = await this.venue.fetchNativeOrderList(this.exchange, query);
		if (query.origClientOrderId !== undefined && raw.listClientOrderId !== query.origClientOrderId)
			throw new Error("Order-list lookup did not prove the requested client list identity");
		const id = String(raw.orderListId ?? query.orderListId ?? query.origClientOrderId);
		const listOrderStatus = String(raw.listOrderStatus ?? raw.listStatusType ?? "UNKNOWN");
		const rawOrders = Array.isArray(raw.orderReports)
			? raw.orderReports
			: Array.isArray(raw.orders)
				? raw.orders
				: [];
		if (query.origClientOrderId !== undefined && rawOrders.length !== 2)
			throw new Error("Correlated OCO lookup requires exactly two order legs");
		this.knownOrderListIds.add(id);
		const orders = await Promise.all(
			rawOrders.map(async (rawOrder) => {
				const report = rawOrder as Record<string, unknown>;
				const symbol = this.exchange.safeSymbol(String(report.symbol ?? ""));
				const orderId = String(report.orderId ?? "");
				if (!symbol || !orderId)
					throw new Error(`${this.id} order-list response contains an invalid order reference`);
				const order = await this.getOrder(orderId, symbol);
				if (
					order.id !== orderId ||
					order.symbol !== symbol ||
					(report.clientOrderId !== undefined && order.clientOrderId !== report.clientOrderId)
				)
					throw new Error("Order-list leg lookup returned conflicting identity");
				return {
					...order,
					ocoGroup: id,
					orderListId: id,
					listOrderStatus,
					listClientOrderId: typeof raw.listClientOrderId === "string" ? raw.listClientOrderId : undefined,
				};
			}),
		);
		const normalizedListStatus = listOrderStatus.toUpperCase();
		return {
			id,
			listOrderStatus,
			status:
				normalizedListStatus === "EXECUTING" || normalizedListStatus === "EXEC_STARTED"
					? "open"
					: normalizedListStatus === "ALL_DONE"
						? "closed"
						: toOrderStatus(listOrderStatus),
			orders,
		};
	}

	async placeOrder(input: PlaceOrderInput): Promise<PlaceOrderResult> {
		this.spotCostBases.clear();
		return rejectBeforeSend((stage) => this.sendOrder(input, stage));
	}

	private async sendOrder(input: PlaceOrderInput, stage: SubmissionStage): Promise<PlaceOrderResult> {
		const { isLimitExecution: isLimitExec, isTrigger } = validateOrderInput(input);
		const clientOrderId = input.clientOrderId ?? generateClientOrderId();
		this.venue.validateClientOrderId?.(clientOrderId, "clientOrderId");
		input = { ...input, clientOrderId };
		const market = await this.ensureMarket(input.symbol);
		const { omitExchangeQuantity, omitReduceOnly } = evaluateOrderCapability(
			{
				exchangeId: this.id,
				mode: this.mode,
				marketFamily: this.marketType === "usdm-futures" ? "futures" : "spot",
				positionMode: this.positionMode,
			},
			input,
		);
		const hedgeClosePosition = input.closePosition === true;
		// A market closePosition order is converted to an exact quantity before
		// submission, so it must carry the same reducing invariant as an explicit
		// reduceOnly order. Trigger close-all orders use the exchange's native
		// closePosition flag instead (and Binance omits reduceOnly on the wire).
		const effectiveReduceOnly = input.closePosition === true ? true : input.reduceOnly;
		const hedgeReductionDirection =
			(input.positionSide === "LONG" && input.side === "sell") ||
			(input.positionSide === "SHORT" && input.side === "buy");
		if (market.contract && input.closePosition && input.reduceOnly === false) {
			throw new Error("closePosition is always reduceOnly");
		}
		if (
			market.contract &&
			input.closePosition &&
			input.type !== "market" &&
			input.type !== "stop_market" &&
			input.type !== "take_profit_market"
		) {
			throw new Error("closePosition is supported only for market or trigger-market orders");
		}
		if (
			!market.contract &&
			(input.reduceOnly !== undefined || input.positionSide !== undefined || input.closePosition !== undefined)
		) {
			throw new Error("reduceOnly, positionSide and closePosition are futures-only parameters");
		}
		if (
			market.contract &&
			this.positionMode === "hedge" &&
			input.positionSide !== "LONG" &&
			input.positionSide !== "SHORT"
		) {
			throw new Error("Hedge mode futures orders require positionSide LONG or SHORT");
		}
		if (
			market.contract &&
			this.positionMode === "one-way" &&
			input.positionSide !== undefined &&
			input.positionSide !== "BOTH"
		) {
			throw new Error("One-way mode futures orders must use positionSide BOTH or omit it");
		}
		// A hedge reduction must identify the position side and use the opposing
		// order side. This invariant is enforced for every adapter; Binance has an
		// additional wire constraint below because it rejects reduceOnly in hedge
		// mode, while other exchanges and Paper retain the explicit flag.
		if (
			market.contract &&
			this.positionMode === "hedge" &&
			(effectiveReduceOnly === true || hedgeClosePosition) &&
			!hedgeReductionDirection
		) {
			throw new Error(
				`Hedge-mode reducing orders on ${this.id} require the opposing side with positionSide LONG or SHORT; reduceOnly cannot be used to override an ambiguous direction`,
			);
		}
		if (this.venue.validateSpotPlacement && this.marketType === "spot") {
			const ordinaryMarket = input.type === "market";
			let last: number | undefined;
			if (ordinaryMarket) {
				try {
					last = (await this.getTicker(input.symbol)).last;
				} catch {
					// Notional validation is best effort for market orders; the
					// exchange remains the authoritative check when no reference is available.
				}
			}
			this.venue.validateSpotPlacement({
				marketInfo: market.info,
				type: input.type,
				amount: input.amount,
				price: isLimitExec ? input.price : undefined,
				stopPrice: input.stopPrice,
				last,
			});
		}
		let numericAmount: number;
		if (omitExchangeQuantity) {
			if (!this.venue.closeAllPlaceholderAmount) {
				throw new Error(`Venue ${this.id} omits exchange quantity but provides no placeholder amount`);
			}
			numericAmount = this.venue.closeAllPlaceholderAmount(this.exchange, input.symbol, input.amount, market);
		} else if (market.contract) {
			numericAmount = this.baseAmountToContracts(input.symbol, input.amount, market);
		} else {
			numericAmount = Number(this.exchange.amountToPrecision(input.symbol, input.amount));
		}
		if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
			throw new Error(`Amount ${input.amount} rounds to zero for ${input.symbol}`);
		}
		const contractSize = contractSizeForMarket(market);
		const representedBaseAmount = numericAmount * contractSize;
		const price =
			isLimitExec && input.price !== undefined
				? this.exchange.priceToPrecision(input.symbol, input.price)
				: undefined;
		const stopPrice =
			input.stopPrice !== undefined
				? Number(this.exchange.priceToPrecision(input.symbol, input.stopPrice))
				: undefined;
		const numericPrice = price === undefined ? undefined : Number(price);
		// Binance Spot filters were validated above against the raw filter set.
		// Do not re-apply ccxt's coarse cost limit: it loses per-filter market
		// applicability and can use a trigger price as an execution reference.
		if (!omitExchangeQuantity && !(this.venue.skipGenericSpotAmountCostLimits && this.marketType === "spot")) {
			const minAmount = market.limits?.amount?.min;
			const maxAmount = market.limits?.amount?.max;
			const minCost = market.limits?.cost?.min;
			const maxCost = market.limits?.cost?.max;
			if (minAmount !== undefined && numericAmount < minAmount)
				throw new Error(
					`${market.contract ? "Contract amount" : "Amount"} ${numericAmount} is below minimum ${minAmount} for ${input.symbol}`,
				);
			if (maxAmount !== undefined && numericAmount > maxAmount)
				throw new Error(
					`${market.contract ? "Contract amount" : "Amount"} ${numericAmount} exceeds maximum ${maxAmount} for ${input.symbol}`,
				);
			if (minCost !== undefined || maxCost !== undefined) {
				const referencePrice = numericPrice ?? (await this.getTicker(input.symbol)).last;
				if (referencePrice === undefined || referencePrice <= 0)
					throw new Error(`No reference price for ${input.symbol}`);
				const cost = representedBaseAmount * referencePrice;
				if (minCost !== undefined && cost < minCost)
					throw new Error(`Order cost is below minimum ${minCost} for ${input.symbol}`);
				if (maxCost !== undefined && cost > maxCost)
					throw new Error(`Order cost exceeds maximum ${maxCost} for ${input.symbol}`);
			}
		}
		await this.ensureFuturesTradingSettings(input.symbol);
		// Binance Spot exposes trailing stops through its native `trailingDelta`
		// parameter (integer BIPS), not the futures TRAILING_STOP_MARKET type.
		// Use the native endpoint because ccxt does not reliably map the unified
		// trailingPercent parameter to Spot orders.
		let responseReceived = false;
		if (this.venue.placeNativeSpotTrailing && this.marketType === "spot" && input.type === "trailing_stop_market") {
			this.venue.assertNativeSpotTrailing?.(
				this.exchange,
				input.symbol,
				input.side,
				input.trailingPercent as number,
			);
			stage.sent = true;
			try {
				const order = await this.venue.placeNativeSpotTrailing(this.exchange, {
					symbol: input.symbol,
					side: input.side,
					amount: numericAmount,
					trailingPercent: input.trailingPercent as number,
					stopPrice,
					clientOrderId,
				});
				responseReceived = true;
				return { order };
			} catch (error) {
				if (!responseReceived && isDefiniteSubmissionRejection(error))
					throw new SubmissionRejectedError(normalizeExchangeError(error, "Trailing order submission").message);
				try {
					return {
						order: await this.getOrderByClientId(
							clientOrderId,
							input.symbol,
							isTrigger || input.type === "trailing_stop_market",
						),
					};
				} catch (lookupError) {
					throw submissionStatusUnknownError(
						this.id,
						input.symbol,
						"clientOrderId",
						clientOrderId,
						"trailing order",
						error,
						lookupError,
					);
				}
			}
		}
		// Map order types onto ccxt's exchange-agnostic createOrder contract:
		// execution type market/limit plus unified trigger/trailing params.
		const execType = isLimitExec ? "limit" : "market";
		const isStop = input.type === "stop" || input.type === "stop_market";
		// Binance rejects reduceOnly in hedge mode and on close-all triggers.
		const params = {
			...(this.venue.clientOrderIdParam(this.marketType) === "newClientOrderId"
				? { newClientOrderId: clientOrderId }
				: { clientOrderId }),
			...(effectiveReduceOnly !== undefined && !omitReduceOnly ? { reduceOnly: effectiveReduceOnly } : {}),
			...(input.positionSide ? { positionSide: input.positionSide } : {}),
			...(isTrigger && stopPrice !== undefined
				? isStop
					? { stopLossPrice: stopPrice }
					: { takeProfitPrice: stopPrice }
				: {}),
			...(input.type === "trailing_stop_market"
				? {
						trailingPercent: input.trailingPercent,
						...(stopPrice !== undefined ? { trailingTriggerPrice: stopPrice } : {}),
					}
				: {}),
			...(input.closePosition && isTrigger ? { closePosition: true } : {}),
		};
		stage.sent = true;
		try {
			const order = await this.exchange.createOrder(
				input.symbol,
				execType,
				input.side,
				numericAmount,
				numericPrice,
				params,
			);
			responseReceived = true;
			const mapped = await this.toDomainOrderWithFees(order);
			if (mapped.clientOrderId !== undefined && mapped.clientOrderId !== clientOrderId)
				throw new Error("Order response returned a conflicting client identity");
			return { order: await this.refreshIncompleteFill({ ...mapped, clientOrderId }, input.symbol) };
		} catch (error) {
			if (!responseReceived && isDefiniteSubmissionRejection(error))
				throw new SubmissionRejectedError(normalizeExchangeError(error, "Order submission").message);
			try {
				return {
					order: await this.getOrderByClientId(
						clientOrderId,
						input.symbol,
						isTrigger || input.type === "trailing_stop_market",
					),
				};
			} catch (lookupError) {
				throw submissionStatusUnknownError(
					this.id,
					input.symbol,
					"clientOrderId",
					clientOrderId,
					"order",
					error,
					lookupError,
				);
			}
		}
	}

	async placeOcoOrder(input: PlaceOcoOrderInput): Promise<PlaceOcoOrderResult> {
		this.spotCostBases.clear();
		return rejectBeforeSend((stage) => this.sendOcoOrder(input, stage));
	}

	private async sendOcoOrder(input: PlaceOcoOrderInput, stage: SubmissionStage): Promise<PlaceOcoOrderResult> {
		if (input.side !== "buy" && input.side !== "sell") throw new Error("Order side must be buy or sell");
		if (!Number.isFinite(input.amount) || input.amount <= 0) throw new Error("amount must be positive");
		if (!Number.isFinite(input.stopLossPrice) || input.stopLossPrice <= 0)
			throw new Error("stopLossPrice must be positive");
		if (!Number.isFinite(input.takeProfitPrice) || input.takeProfitPrice <= 0)
			throw new Error("takeProfitPrice must be positive");
		if (this.marketType !== "spot") {
			throw new Error("Futures OCO orders are not supported; use one reduce-only protective order instead");
		}
		const market = await this.ensureMarket(input.symbol);
		this.venue.validateSpotPlacement?.({
			marketInfo: market.info,
			type: "oco",
			amount: input.amount,
			stopLossPrice: input.stopLossPrice,
			takeProfitPrice: input.takeProfitPrice,
		});
		const amount = Number(this.exchange.amountToPrecision(input.symbol, input.amount));
		if (!Number.isFinite(amount) || amount <= 0)
			throw new Error(`Amount ${input.amount} rounds to zero for ${input.symbol}`);
		const listClientOrderId = input.listClientOrderId ?? generateClientOrderId();
		this.venue.validateClientOrderId?.(listClientOrderId, "listClientOrderId");
		const aboveClientOrderId = input.aboveClientOrderId ?? generateClientOrderId();
		const belowClientOrderId = input.belowClientOrderId ?? generateClientOrderId();
		this.venue.validateClientOrderId?.(aboveClientOrderId, "aboveClientOrderId");
		this.venue.validateClientOrderId?.(belowClientOrderId, "belowClientOrderId");
		const stopLossPrice = Number(this.exchange.priceToPrecision(input.symbol, input.stopLossPrice));
		const takeProfitPrice = Number(this.exchange.priceToPrecision(input.symbol, input.takeProfitPrice));
		const last = (await this.getTicker(input.symbol)).last;
		if (last === undefined || !Number.isFinite(last) || last <= 0) {
			throw new Error(`No valid last price for ${input.symbol}`);
		}
		if (input.side === "sell") {
			if (stopLossPrice >= last)
				throw new Error(`Sell OCO stopLossPrice ${stopLossPrice} must be below the last price ${last}`);
			if (takeProfitPrice <= last)
				throw new Error(`Sell OCO takeProfitPrice ${takeProfitPrice} must be above the last price ${last}`);
		} else {
			if (stopLossPrice <= last)
				throw new Error(`Buy OCO stopLossPrice ${stopLossPrice} must be above the last price ${last}`);
			if (takeProfitPrice >= last)
				throw new Error(`Buy OCO takeProfitPrice ${takeProfitPrice} must be below the last price ${last}`);
		}
		const minAmount = market.limits?.amount?.min;
		if (minAmount !== undefined && amount < minAmount)
			throw new Error(`Amount ${amount} is below minimum ${minAmount} for ${input.symbol}`);
		const unsupportedOco = this.venue.unsupportedOcoSideReason(input.side);
		if (unsupportedOco) throw new Error(`${unsupportedOco} [errorCategory=UNSUPPORTED_ORDER_TYPE]`);
		let accepted = false;
		stage.sent = true;
		try {
			if (this.venue.placeNativeSpotOco) {
				const result = await this.venue.placeNativeSpotOco(this.exchange, {
					symbol: input.symbol,
					side: input.side,
					amount,
					stopLossPrice,
					takeProfitPrice,
					listClientOrderId,
					aboveClientOrderId,
					belowClientOrderId,
					marketId: market.id,
				});
				accepted = true;
				const ocoGroup = result.orders[0]?.orderListId ?? result.orders[0]?.ocoGroup;
				if (ocoGroup) this.knownOrderListIds.add(ocoGroup);
				return result;
			}
			// ccxt folds both trigger prices into a single one-cancels-the-other
			// order on exchanges that support it (e.g. okx ordType "oco").
			const order = await this.exchange.createOrder(input.symbol, "oco", input.side, amount, undefined, {
				stopLossPrice,
				takeProfitPrice,
				clientOrderId: listClientOrderId,
			});
			accepted = true;
			const mapped = await this.toDomainOrderWithFees(order);
			if (mapped.clientOrderId !== undefined && mapped.clientOrderId !== listClientOrderId)
				throw new Error("OCO response returned a conflicting client identity");
			return { orders: [{ ...mapped, clientOrderId: listClientOrderId }] };
		} catch (error) {
			if (accepted || !isDefiniteSubmissionRejection(error)) {
				try {
					return await this.recoverOcoSubmission(listClientOrderId, input.symbol);
				} catch (lookupError) {
					throw submissionStatusUnknownError(
						this.id,
						input.symbol,
						"listClientOrderId",
						listClientOrderId,
						"OCO order",
						error,
						lookupError,
					);
				}
			}
			throw new SubmissionRejectedError(normalizeExchangeError(error, "OCO order").message);
		}
	}

	async cancelOrder(id: string, symbol: string): Promise<void> {
		await this.ensureMarket(symbol);
		if (this.venue.supportsNativeOrderList(this.marketType) && this.knownOrderListIds.has(id)) {
			throw new Error(`Id ${id} is an orderListId; use cancel_order_list instead of cancel_order`);
		}
		try {
			await this.exchange.cancelOrder(id, symbol);
		} catch (error) {
			// Trigger/trailing "algo" orders need dedicated cancel params on some
			// exchanges (e.g. okx); retry before giving up.
			for (const params of this.venue.cancelRetryParams()) {
				try {
					await this.exchange.cancelOrder(id, symbol, params);
					return;
				} catch {
					// Fall through to the original error.
				}
			}
			throw normalizeExchangeError(error, "Order cancellation");
		}
	}

	async cancelOrderList(orderListId: string, symbol: string): Promise<void> {
		await this.ensureMarket(symbol);
		if (!this.venue.cancelNativeOrderList || !this.venue.supportsNativeOrderList(this.marketType)) {
			throw new Error(`Order-list cancellation is unsupported on ${this.id}`);
		}
		try {
			await this.venue.cancelNativeOrderList(this.exchange, orderListId, symbol);
		} catch (error) {
			throw normalizeExchangeError(error, "Order-list cancellation");
		}
	}

	async getTopMarkets(limit: number): Promise<Ticker[]> {
		if (!Number.isInteger(limit) || limit <= 0) throw new Error("limit must be a positive integer");
		const tickers = await this.exchange.fetchTickers();
		const suffix =
			this.marketType === "usdm-futures" ? `/${this.quoteCurrency}:${this.quoteCurrency}` : `/${this.quoteCurrency}`;
		return Object.values(tickers)
			.filter((t) => typeof t.symbol === "string" && t.symbol.endsWith(suffix))
			.sort((a, b) => (b.quoteVolume ?? 0) - (a.quoteVolume ?? 0))
			.slice(0, limit)
			.map(toTicker);
	}

	async getFundingRateHistory(symbol: string, limit = 20): Promise<FundingRateRecord[]> {
		if (!Number.isInteger(limit) || limit <= 0) throw new Error("limit must be a positive integer");
		if (this.marketType !== "usdm-futures")
			throw new Error("Funding rates are available only in USDⓈ-M futures mode");
		await this.ensureMarket(symbol);
		const records = await this.exchange.fetchFundingRateHistory(symbol, undefined, Math.min(limit, 100));
		return records.map((record) => {
			const info = record.info as Record<string, unknown> | undefined;
			const rate =
				finiteFundingRate(record.fundingRate) ??
				finiteFundingRate(info?.fundingRate) ??
				finiteFundingRate(info?.lastFundingRate);
			const markPrice = finitePositive(info?.markPrice);
			return {
				symbol,
				fundingTime: finiteNonNegative(record.timestamp) ?? 0,
				...(rate !== undefined ? { rate } : {}),
				...(markPrice !== undefined ? { markPrice } : {}),
			};
		});
	}

	async getFundingRate(symbol: string): Promise<{ symbol: string; rate?: number; nextFundingTime?: number }> {
		if (this.marketType !== "usdm-futures")
			throw new Error("Funding rates are available only in USDⓈ-M futures mode");
		await this.ensureMarket(symbol);
		const funding = await this.exchange.fetchFundingRate(symbol);
		const info = funding.info as Record<string, unknown> | undefined;
		const rate =
			finiteFundingRate(funding.fundingRate) ??
			finiteFundingRate(info?.fundingRate) ??
			finiteFundingRate(info?.lastFundingRate);
		const nextFundingTime = finiteNonNegative(funding.nextFundingTimestamp);
		return {
			symbol,
			...(rate !== undefined && Number.isFinite(rate) ? { rate } : {}),
			...(nextFundingTime !== undefined ? { nextFundingTime } : {}),
		};
	}

	async setLeverage(symbol: string, leverage: number): Promise<void> {
		if (this.marketType !== "usdm-futures") throw new Error("Leverage is available only in USDⓈ-M futures mode");
		await this.ensureMarket(symbol);
		await this.ensurePositionMode();
		await this.exchange.setLeverage(leverage, symbol);
		this.leverageBySymbol.set(symbol, leverage);
		this.configuredFuturesSymbols.delete(symbol);
	}

	getEffectiveLeverage(symbol: string): number {
		return this.leverageBySymbol.get(symbol) ?? this.defaultLeverage;
	}

	async setMultiAssetsMode(enabled: boolean): Promise<void> {
		if (this.marketType !== "usdm-futures" || !this.venue.setMultiAssetsMargin || this.mode !== "live") {
			throw new Error("Multi-Assets mode is available only for live Binance USDⓈ-M futures");
		}
		await this.ensureMarketsLoaded();
		await this.ensurePositionMode();
		try {
			await this.venue.setMultiAssetsMargin(this.exchange, enabled);
		} catch (error) {
			throw normalizeExchangeError(error, `Set ${this.id} Multi-Assets mode ${enabled ? "on" : "off"}`);
		}
	}

	async setMarginMode(symbol: string, marginType: FuturesMarginType): Promise<void> {
		if (this.marketType !== "usdm-futures") throw new Error("Margin mode is available only in USDⓈ-M futures mode");
		await this.ensureMarket(symbol);
		await this.ensurePositionMode();
		await this.applyMarginMode(symbol, marginType);
		this.marginTypeBySymbol.set(symbol, marginType);
		this.configuredFuturesSymbols.delete(symbol);
	}

	private async ensureFuturesTradingSettings(symbol: string): Promise<void> {
		if (this.marketType !== "usdm-futures") return;
		await this.ensurePositionMode();
		if (this.configuredFuturesSymbols.has(symbol)) return;
		const marginType = this.marginTypeBySymbol.get(symbol) ?? this.defaultMarginType;
		const leverage = this.leverageBySymbol.get(symbol) ?? this.defaultLeverage;
		await this.applyMarginMode(symbol, marginType);
		await this.exchange.setLeverage(leverage, symbol);
		this.configuredFuturesSymbols.add(symbol);
	}

	private async ensurePositionMode(): Promise<void> {
		if (this.positionModeConfigured) return;
		try {
			await this.exchange.setPositionMode(this.positionMode === "hedge", undefined, { subType: "linear" });
		} catch (error) {
			if (!String(error).toLowerCase().includes("no need to change position side")) throw error;
		}
		this.positionModeConfigured = true;
	}

	private async applyMarginMode(symbol: string, marginType: FuturesMarginType): Promise<void> {
		try {
			await this.exchange.setMarginMode(marginType, symbol);
		} catch (error) {
			if (!String(error).toLowerCase().includes("no need to change margin type")) throw error;
		}
	}

	async close(): Promise<void> {
		await this.exchange.close();
	}

	private async ensureMarket(symbol: string) {
		await this.ensureMarketsLoaded();
		const market = requireCcxtMarkets(this.exchange)[symbol];
		const validMarket =
			this.marketType === "usdm-futures"
				? market?.swap === true &&
					market?.settle === this.quoteCurrency &&
					market?.contract === true &&
					market?.linear === true &&
					market?.inverse !== true
				: market?.spot === true;
		if (!market || market.quote !== this.quoteCurrency || !validMarket || market.active === false) {
			throw new Error(`Unsupported ${this.marketType} market or quote currency: ${symbol}`);
		}
		if (this.marketType === "usdm-futures") contractSizeForMarket(market);
		this.knownSymbols.add(symbol);
		return market;
	}
}
