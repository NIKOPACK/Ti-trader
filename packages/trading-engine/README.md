# Ti Trading Engine

`@nikopack/ti-trading-engine` is the framework-independent trading domain package used by Ti and other applications. It owns normalized exchange contracts, ccxt and paper adapters, order planning, protection logic, and `TradingEngine` orchestration. Risk control (limits, usage accounting, and reservations) lives in `@nikopack/ti-trading-risk`; the engine depends on it, owns `TradingEngineConfig`, maps that to `RiskConfig`, and re-exports risk types.

The engine does not depend on the Ti agent, LLM runtime, TUI, or extensions. It may depend on the exchange SDK (`ccxt`). Applications provide configuration, the orchestration state store and user-facing policy. The engine remains independent of prompts and user-interface concerns.

## Public surface

The package exports normalized types and contracts for market data, balances, positions, orders, conditional orders, OCO orders, and contract metadata. It provides:

- `CcxtExchangeClient` for live exchange access through ccxt. Venue-specific lookup, placement and credential policy lives in `src/venues/` profiles (`resolveLiveVenue`); unknown ids stay experimental. Balances value every listed asset with one batched ticker request where the venue offers it, falling back to concurrent single-symbol reads; spot positions reuse those prices and an unchanged holding's trade-derived cost basis for up to 60 seconds, and the client's own submissions invalidate that cache. A venue's open-order families (plain, trigger, algo) are queried concurrently;
- `PaperExchangeClient` for local paper accounts driven by public market data. Paper Futures simulates market, limit, stop, take-profit and trailing orders against public prices, including reduce-only protection, and applies a configurable maintenance-margin liquidation boundary. Paper market orders fill at the quoted ask (buy) or bid (sell), falling back to the last trade when no quote is published. A trigger fills at its trigger price unless two consecutive candles prove the market gapped past it; it then fills at the gapped candle's nearest traded price, and a gapped spot buy the free quote cannot cover is canceled unfilled. It does not model exchange-specific risk tiers, liquidation fees, bankruptcy or insurance funds, funding payments/rates, order-book depth, partial fills, or futures OCO. Funding queries therefore return an omitted `rate` (current value) or an empty history to represent unavailable data, not a zero rate;
- shared order planning for amount/notional resolution, market-family and contract-unit validation, and trigger checks;
- risk accounting with atomic reservations and mode-specific usage state, provided by `@nikopack/ti-trading-risk`;
- protection predicates and coverage helpers for stop-loss and related orders (`isProtection`, `protectionCoverage`, `isProtectiveExit`);
- optional account-wide hard-risk admission (`risk.account`): exposure, leverage, margin, freshness, execution price/liquidity, protection coverage, and flow-adjusted loss/drawdown with latched hard-loss trips;
- `TradingEngine` for planning, risk checks, confirmation policy, submission, reservation settlement, and independent risk supervision.

`TradingEngine` fixes the identity of its client (`id`, `mode`, and `quoteCurrency`). Safe mutable policy updates must not make that identity or its planning context disagree with the client. Exchange, mode, market family, and quote-currency changes are performed by replacing the client and engine at the application runtime boundary.

## Safety and execution

Paper mode is the safe default in Ti. Paper Futures only applies a simplified maintenance-margin liquidation boundary; it does not model exchange-specific liquidation behavior, funding, order-book depth, or partial fills, so its results must not be interpreted as a realistic leveraged-trading simulation. Live execution requires exchange credentials and an explicit submission policy: callers must provide `confirm` or deliberately opt in with `allowUnconfirmedLive` for a headless workflow. A confirmation is bound to the latest preflight evidence snapshot; material changes to price, risk notional or capability warnings produce a new summary and require another confirmation instead of submitting the originally confirmed numbers. Invalidating changes, TTL expiry and unattended drift beyond 1% still fail closed. When a post-confirmation notional exceeds the reserved claim, the engine grows the claim through the risk ledger before showing the requote or submitting; a requote the limits cannot admit releases the reservation and is never sent. Risk limits are enforced by the engine rather than treated as an LLM prompt convention. Confirmation cancellation and definite submission rejection release reservations atomically with the journal result. Order preflight starts its market, ticker, balance and position reads together and shares one account read between the funds check, the reduction checks and the `maxOpenNotional` cap; spot exposure is valued from balances, never from a trade-history positions scan. Funds and minimum-notional checks use the revalidated price, not the prepared quote. Adapters report failures that happen before any order request is sent as definite rejections: validation, market loading and leverage or margin setup on live venues, and anything before the Paper ledger write. Unknown submission or failed post-submission persistence retains unresolved execution evidence and its claim; do not retry the original order.

Entry admission checks run before preflight, inside risk reservation, and after confirmation immediately before the exchange submission starts. Storage-read failures also block new entries. Validated spot sells, sell OCOs and futures reductions remain available under their existing limits and confirmation policy, as do cancellations.

Live cancellation without `risk.account` refuses to remove a stop-flavored exit that still protects an open position; the call fails closed and directs the operator to a controlled close. When account hard risk is configured, that supervisor arbitrates cancellations, including required protection. `isProtectiveExit` is part of the public surface; `verifiedReducingOrder` accepts a position-mode-only scope.

## Durable execution contract

Standalone callers must explicitly configure the fifth constructor argument:

```ts
const engine = new TradingEngine(config, exchange, combinedStore, undefined, {
	accountId: "stable-nonsecret-account-identity",
	durability: "durable",
	admissionGeneration,
});
```

`combinedStore` must atomically retain the complete risk, execution, audit and maintenance state. Declaring `durability: "durable"` does not make an in-memory or unsafe custom store durable. Ti's runtime supplies its synchronized file implementation automatically. `durability: "memory"` is an explicit offline test choice, not restart recovery.

Capture `admissionGeneration` from the validated combined state **before loading configuration or constructing the client asynchronously**. A valid legacy state without a generation starts at zero; a failed state read must not default to zero. Do not fetch the latest generation after client construction to make an obsolete configuration appear current. Ti's runtime captures and checks this binding during startup.

The engine creates stable execution and client IDs before submission, including OCO list/leg IDs and quota-exempt reductions. Journal transitions and quota settlement share a transaction. Unresolved executions block new entries across the store; existing orders are not canceled. Durable maintenance fences serialize account replacement/reset against submissions.

Admission generations fence obsolete runtimes after successful maintenance, even in another process. `getExecutionStatus().admission.stale` distinguishes this condition from an unconfigured journal. Reinitialize stale runtimes and discard their plans; account identity and historical execution scope remain unchanged.

Paper account transactions synchronize their transaction marker, both ledger snapshots and directory updates before reporting completion. Runtime reset does not clear quota or maintenance before this succeeds. This relies on the filesystem honoring synchronization and atomic rename; an abandoned Paper lock requires verified operator cleanup, not age-based takeover.

For an explicitly authorized Paper reset, the application begins `paper-reset` maintenance, durably resets both Paper ledgers, then calls `engine.resetPaperRisk(maintenance.id)` on the original maintenance owner. That call atomically resets Paper quota and clears loss memory/observation blocks for this account's spot, futures and combined scopes; hard limits, other accounts, Live risk memory and execution history remain. The application installs the successor engine with `maintenance.nextGeneration` before completing maintenance. Failures retain the fence; manual maintenance release alone does not migrate risk. The first fresh observation establishes the new loss baseline. Ordinary quota reset and unexpected epoch changes do not clear loss trips.

Unresolved account mutations also prevent maintenance. Account-risk observations and mutations check the captured admission generation inside their state transaction, so an obsolete process cannot overwrite the new cycle's memory or blocks after reset.

`getExecutionScope()` returns a clone of the captured account scope. `getExecutionStatus()`, `listExecutions()` and `listAuditEvents()` expose local state; `recoverExecutions(options?)` performs bounded correlated reads, never placement. Prepared never-sent records may be revoked atomically; started/unknown records require exchange evidence. Temporary not-found, unsupported lookup, mismatched identity or incomplete OCO/fill evidence remain unresolved. `resolveExecution(resolution)` is an explicit operator decision whose authorization and evidence policy belongs to the calling application.

Successful acknowledgements of open orders keep conservative quota accounting; later cancellation/fill observations are not automatic quota refunds. Terminal retention follows settlement order, so resolving an old execution does not immediately discard its new evidence. Manual outcome, notional and evidence reference also share the settlement's audit transaction. History and audit events are bounded, but unresolved records are not silently evicted. Recovery cannot reconstruct executions made outside this journal.

Unreleased execution references bind an immutable application plan version and stable intent before submission. Referenced records remain protected from ordinary terminal pruning until the consumer durably archives and acknowledges the exact revision; linked open orders remain refreshable. `refreshExecutionEvidence()` performs correlated reads only. Actual order or fee changes produce a new revision, but identical polling does not change the revision, observation timestamp, or settled quota.

`Order.feeObservation` and execution evidence orders preserve `{ source, completeness, charges }`. Sources are `exchange` or `paper-ledger`; charges retain original currency and signed cost, including explicit zero and rebates. Completeness covers the currently filled quantity, not future fills. Paper persists the charged ledger amount; legacy recovery requires an exact unique trade/order match. Supported live order-trade lookups are bounded and remain incomplete when history cannot be reconciled.

Use `observedExecutionFee(record)` for quote-denominated totals. It requires non-operator evidence, terminal uniquely identified orders, complete mode-matching observations and quote-only charges. Missing or partial costs, base/third-token fees and legacy numeric `fee` alone return `undefined`, never an assumed zero. Funding, slippage and currency conversion are not inferred.

`Ticker.sourceTimestampKnown` is true only for a valid venue-provided timestamp. A local fallback can still support the existing display contract, but it cannot establish source freshness for prospective studies. Paper uses the same public-market timestamp provenance.

The shared `getTradingCapabilities()` matrix is assembled from Paper rows plus each live venue profile. It drives preview, final preflight, adapter quantity/reduction mapping and recovery lookup selection. Technical `supported` status is separate from `offline-contract`, `experimental` and `externally-verified` evidence. No externally verified integration is currently claimed; see the [capability scope](../../docs/product-readiness-plan.md#m4-executable-capability-matrix).

The engine is independently buildable, testable, and packable:

```bash
npm --prefix packages/trading-engine run build
npm --prefix packages/trading-engine run test
npm pack --dry-run --workspace packages/trading-engine
```

## Release order

Release and publish `@nikopack/ti-trading-risk` first, then the engine package. After the published engine version is available, update the exact dependency in `ti-trader`, then build and publish `ti-trader`. Real npm publication is a maintainer action and is not performed by local migration work.
