# Ti

[简体中文](README.zh-CN.md)

[![npm](https://img.shields.io/npm/v/ti-trader.svg)](https://www.npmjs.com/package/ti-trader)
[![Node](https://img.shields.io/node/v/ti-trader.svg)](https://www.npmjs.com/package/ti-trader)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Ti** is an AI trading assistant that runs in your terminal. You talk to it in natural language. It reads the market, checks size and risk, paper-trades against public prices, and — only if you open live — waits for you before it sends an order.

It is a trading agent, not a coding agent with an exchange plugin. The `read` / `bash` / `edit` / `write` tools from [Pi](https://github.com/earendil-works/pi) are gone. Exchange keys stay on your machine (`~/.ti-trader`, mode `600`). The model cannot browse your disk or run a shell while it holds those keys.

> Live mode can lose all deposited funds. Ti is not investment advice and does not promise profit. Use paper first, keep risk caps tight, and create API keys **without** withdrawal permission. A timeout or process exit does not cancel an order that already reached the exchange.

## Who it is for

People who already trade (or are learning on paper), can use a CLI, and want an LLM in the loop **without** giving it a filesystem or a silent path to live orders.

It is not a signal feed or a copy-trading bot. The default product is a human-confirmed assistant. An explicit [Paper autonomous runtime](docs/autonomous-trading.md) exists; autonomous live startup is rejected.

## What you actually get

**Paper is the product default.** A local ledger fills against public market data, with fees and PnL. No exchange API key.

**Live is a door you open.** Binance spot and USDⓈ-M have the strongest adapter coverage. OKX and Bybit are experimental. Live defaults to per-order confirmation. Switching approval to `unattended` is an explicit, confirmed choice.

**Risk is not a prompt.** Per-order and daily notional caps and a symbol allowlist are enforced by the engine. Unknown submissions are never resent. Restarts reconcile; they do not silently restore entry.

**Analysis does not fill.** Bundled market-lab indicators, screens and charts use this session's klines. An optional Freqtrade sidecar talks to a loopback webserver for backtests. None of these place orders.

A typical turn:

```text
You:  分析 BTC 1h。如果结构允许，用 100 USDT 在模拟盘买入。
Ti:   reads klines / indicators / balance
      check_order  → size, notional, risk remaining
      paper fill   → local ledger, real public price
```

On live, that last step is a confirmation box, then `buy` / `sell`. `check_order` never reserves quota and never submits.

## Install

Requires Node.js `>= 22.19.0`.

```bash
npm install -g ti-trader
ti --version
ti                          # interactive TUI, paper
ti -p "分析 BTC 1h 走势"     # one-shot, no TUI
ti --autonomous status      # explicit Paper autonomous runtime (separate config)
```

Do not `sudo npm install -g`; on `EACCES`, set npm's prefix to `~/.npm-global` and retry. Upgrade with `npm install -g ti-trader@latest`.

## First session

| Step | What to do |
| --- | --- |
| 1 | `/login` — model provider (same family of providers as Pi) |
| 2 | Stay on paper. No exchange keys |
| 3 | Ask in Chinese or English. Example: `看 ETH 4h，给观察计划，先不要下单` |
| 4 | `/settings` — language, risk caps, market, paper balance, monitor |
| 5 | `/exchange-login` only when you intend to trade live |

State lives in `~/.ti-trader/agent/` (`trading.json`, `keys.json`, sessions); Pi's `~/.pi` is untouched. Set `TI_DATA_DIR` for an isolated candidate.

## Commands you will actually use

| Command | Purpose |
| --- | --- |
| `/settings` | Language, mode, exchange, market, keys, risk, paper, monitor |
| `/show` | Read-only views: `balance` `positions` `orders` `trades` `markets` `audit` `health` |
| `/lab` | Read-only market analysis: `indicators` `signal` `screen` `replay` `chart` |
| `/mode` `/exchange` `/market` `/approval` | Runtime switches. Bare call shows the current value. Live needs keys. `unattended` needs confirmation |
| `/risk` | Limits, used/reserved quota, legacy reservation reconcile |
| `/recovery` | Unresolved executions and bounded read-only reconciliation |
| `/monitor` | Monitoring status and `trigger add|list|remove|clear` |
| `/autonomous` | Control an explicit Paper autonomous daemon. Live startup is rejected |
| `/exchange-login <id>` | Store exchange API keys |

`/monitor trigger` is experimental. Live triggers notify only; they do not wake a trading turn. Hand-made `keys.json` (and Zhihu/freqtrade secret files) that are group/world-readable are tightened to mode `600` on read.

## Honest limits

- Paper futures simulates market, limit, stop, take-profit and trailing orders. Paper market orders fill at the quoted ask (buy) or bid (sell), and a stop the market gaps through fills at the first traded price beyond it. Paper futures does not support OCO and Paper does not simulate funding, order-book depth, partial fills, or exchange-specific liquidation. Spot paper also supports OCO.
- `get_trading_capabilities` returns `supported`, `unsupported` or `unknown`. `unknown` is not “probably fine”.
- Missing bid/ask, funding, or open interest comes back as `null` plus `warnings`, never as `0`.
- Optional research extensions (`web-search`, `zhihu-research`, `market-research`, `subagent`, `freqtrade`) load only when their env is set or you pass `--extension`. They cannot submit orders.
- Ti does not expose a remote trading service. The workspace CBOR protocol, `PiClient`, and `RemoteSession` are experimental library components with no production server wired into `ti`; Pi's JSONL RPC mode is a separate local process-integration path. A future remote Ti service must separately audit authentication, authorization, transport security, session leases, and trading-tool permissions.
- A published CLI is not a production-acceptance claim. Any live pilot still needs its own evidence.

Operator runbook: [docs/trading-operations.md](docs/trading-operations.md). Autonomous Paper: [docs/autonomous-trading.md](docs/autonomous-trading.md). Design: [packages/trading-agent/DESIGN.md](packages/trading-agent/DESIGN.md). Engine contract: [packages/trading-engine/README.md](packages/trading-engine/README.md).

## Packages

Public npm:

| Package | Role |
| --- | --- |
| **[ti-trader](https://www.npmjs.com/package/ti-trader)** | CLI (`ti`) |
| **[@nikopack/ti-trading-engine](https://www.npmjs.com/package/@nikopack/ti-trading-engine)** | Adapters, planning, protection |
| **[@nikopack/ti-trading-risk](https://www.npmjs.com/package/@nikopack/ti-trading-risk)** | Notional caps and durable reservations |
| **[@nikopack/ti-triggers](https://www.npmjs.com/package/@nikopack/ti-triggers)** | Deterministic trigger evaluation |

`ti-trader` bundles this repository's Pi fork into `dist/bundle/`; it does not install `@earendil-works/*` from npm. The fork packages stay private workspace packages. Do not publish `@earendil-works/*` from this repository.

## Development

See [CONTRIBUTING.md](CONTRIBUTING.md). Changes that weaken paper-first defaults, the risk layer, or live-order confirmation need a strong reason.

```bash
npm install --ignore-scripts
npm run build:trading   # builds the Pi fork, then the trading packages and the ti bundle
npm run check
./test.sh
```

## License

MIT. Derived from [pi](https://github.com/earendil-works/pi) (MIT, copyright Mario Zechner). See [LICENSE](LICENSE).
