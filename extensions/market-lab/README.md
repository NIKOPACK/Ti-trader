# Ti Market Lab

`ti-market-lab` 是 Ti 的只读市场分析扩展。在 `ti` 会话里，K 线走当前交易所的只读 `get_klines`（与下单行情同一套）；没有 session 桥接时才回落到 Binance 公共 K 线。每条结果带 `source`，其中 `source.market` 支持 `spot` 与 `swap`。扩展不读取凭证、不访问账户、不下单。

## 加载

默认 `ti` 会话会加载本扩展，不必再传 `--extension`。`--no-extensions` 只跳过用户扩展，不会卸载这套内置量化工具。

单独调试时仍可显式加载：

```bash
ti --extension ./extensions/market-lab/index.ts
```

正式发布包将编译后的 `dist/market-lab/` 打进 `ti-trader`。

## 工具

- `calculate_indicators`：用当前 session 的已收盘 K 线计算快/慢 EMA、RSI、MACD、ATR、Bollinger Bands，以及成交量均值和成交量比率。可选 `emaFast`、`emaSlow`、`rsiPeriod`、`atrPeriod`（整数 2–200）；默认仍是 EMA20/50、RSI14、ATR14。样本不够的字段为 `null`，不编造。每条结果带 `source`。
- `evaluate_strategy`：对内置预设（`ema-cross`、`rsi-revert`、`macd-hist`）或已保存策略评分，`preset` 参数填预设名或策略名。内部分析路径与 `/lab indicators`、`/lab signal` 相同，只返回 `bias`、`event`、`reasons` 和失效参考，不下单。已保存策略另返回每一侧的 `signals`。
- `screen_markets`：用内置预设或已保存策略对最多 8 个 session 市场标的做只读扫描，支持现货 `BTC/USDT` 与合约 `BTC/USDT:USDT`。最多 4 个标的并发读取，每个读取仍有自己的超时与取消。重复标的会按大小写归一化后跳过并报告；每行保留数据源、收盘时间、样本数量和警告。单个标的失败不影响其余结果，全部失败或数据源混合时总览 `source` 为 `null`，以各行的来源为准。
- `simulate_rule`：在已收盘 K 线上回放内置预设或已保存策略。信号只使用信号 K 线及之前的数据；入场用下一根 K 线开盘价，退出用信号后第 `horizon` 根 K 线收盘价（默认 5）。EMA/MACD 只按交叉开仓，RSI 只在进入超买/超卖区间时开仓，连续极值不会重复开仓。返回交易次数、胜率和平均收益；零交易时胜率、均值、最好/最差收益为 `null`。不含手续费、滑点、资金费或成交撮合；不是完整交易所回测，也不下单。
- `save_strategy`、`list_strategies`、`delete_strategy`：保存、列出、删除规则策略，见下文“自定义策略”。
- `show_market_view`：在 TUI 里渲染只读市场快照图，标的、周期与价位水平（entry/wait/invalidation/targets）全部由调用方提供。只在交互 TUI 可用，不推断信号、不生成价位、不下单。

所有工具都使用 TypeBox schema，默认读取 100 根、最多读取 200 根 K 线，`limit` 必须是 20–200 的整数，不会静默截断非法输入。响应体最多 256 KiB，并排除当前尚未收盘的 K 线。扩展还校验 OHLCV 数值、时间顺序和高低价关系。数据不足、请求失败或数据非法时会报错，不伪造指标。

`startedAt` 是样本首根 K 线的开盘时间，`closedThrough` 是最后一根已收盘 K 线的收盘时间。收益字段 `returnPct`、`avgReturnPct`、`sumReturnPct` 等采用百分数值，例如 `10` 表示 `10%`；`winRate` 仍为 0–1 的比例。`sumReturnPct` 是逐笔收益率相加，不是复利收益或账户收益。首个可用 RSI 已在极值区间时，不假定曾观察到进入该区间的过程。

## 自定义策略

规则策略由 `long` 和/或 `short` 两组规则组成。每组 1–8 条规则，`match` 为 `all`（默认，全部成立）或 `any`（任一成立）。规则写成 `{ "left": 字段, "op": 运算符, "right": 字段或数字 }`：

- 字段（已收盘 K 线上的值）：`open`、`high`、`low`、`close`、`volume`、`emaFast`、`emaSlow`、`rsi`、`atr`、`macd`、`macdSignal`、`macdHistogram`、`bbUpper`、`bbMiddle`、`bbLower`、`volumeSma`、`volumeRatio`。
- 运算符：`gt`、`gte`、`lt`、`lte` 比较当前已收盘 K 线；`crosses_above`、`crosses_below` 还要求上一根已收盘 K 线是相反关系。
- `periods` 可设 `emaFast`、`emaSlow`、`rsi`、`atr`（整数 2–200，默认 20/50/14/14，且 `emaFast` 必须小于 `emaSlow`）；MACD 12/26/9、布林 20、成交量均线 20 固定。

例：EMA 多头排列且 RSI 回落时做多、空头排列且 RSI 反弹时做空：

```json
{
  "name": "trend-pullback",
  "description": "顺势回调",
  "long": { "rules": [
    { "left": "emaFast", "op": "gt", "right": "emaSlow" },
    { "left": "rsi", "op": "crosses_below", "right": 45 }
  ] },
  "short": { "rules": [
    { "left": "emaFast", "op": "lt", "right": "emaSlow" },
    { "left": "rsi", "op": "crosses_above", "right": 55 }
  ] }
}
```

求值：一侧规则成立为 `long-active`/`short-active`；这一根刚成立、上一根确定不成立时为 `long-entry`/`short-entry`；两侧同时成立为 `conflict`；都不成立为 `no-signal`；指标还没有值为 `insufficient-data`。回放只在某一侧“开始成立”且另一侧确定不成立时开仓，规则持续成立不会重复开仓，其余规则与预设回放相同。

名称为 2–40 位小写字母、数字和连字符，以字母开头，不能与内置预设重名。`save_strategy` 遇到同名策略会拒绝，除非传 `replace: true`。所需 K 线数超过 200 根的定义会被拒绝；未传 `limit` 时默认读取 100 根，预热不够时自动加大（回放另加 `horizon`）。策略保存在 `<agentDir>/market-lab/strategies.json`（Ti 默认 `~/.ti-trader/agent/`），最多 50 个，原子写入、权限 0600；所有会话、子代理和自主运行器读同一个文件。保存只写定义，不下单。

## 策略信号与触发器

事实 `signal:<strategy>:<symbol>:<timeframe>` 是策略在最新已收盘 K 线上的信号：做多规则成立为 `1`，做空为 `-1`，都不成立或冲突为 `0`；数据不足时未知，不触发。`<strategy>` 可以是内置预设或已保存策略，例如 `signal:trend-pullback:BTC/USDT:1h`、`signal:ema-cross:BTC/USDT:USDT:4h`。在 Ti 中用 `/monitor trigger add` 添加，添加时校验策略、周期和标的格式：

```text
/monitor trigger add {"id":"btc-trend-long","name":"BTC 顺势做多","when":{"kind":"compare","fact":{"key":"signal:trend-pullback:BTC/USDT:1h"},"operator":"eq","value":1},"then":{"kind":"wake_agent","message":"trend-pullback 在 BTC/USDT 1h 转为做多，复核后再决定"}}
```

默认 `on_edge`：信号变为 `1` 时触发一次，离开 `1` 后重新武装。已收盘 K 线的信号在下一根收盘前不会变化，所以收盘一分钟后得到的值会缓存到下一根收盘，不在每次轮询时重新读取 K 线；缓存按账户作用域隔离，策略定义改变后立即失效。删除策略后，引用它的触发器值变为未知并提示一次。触发器只观察与唤醒，不是下单授权；live 会话只通知。启用 `market-lab` 服务的 Paper 自主运行器也可以用 `schedule_wake` 监听同样的 `signal:` 事实，由守护进程在自己的只读行情上求值。

## 命令

```text
/lab indicators BTC/USDT 1h
/lab signal BTC/USDT 4h
/lab signal BTC/USDT 1h rsi-revert
/lab signal BTC/USDT 1h ema-cross limit=120
/lab screen BTC/USDT ETH/USDT 1h ema-cross limit=80
/lab replay BTC/USDT 1h rsi-revert limit=120 horizon=5
/lab signal BTC/USDT 1h trend-pullback
/lab replay BTC/USDT 4h trend-pullback horizon=3
/lab strategies
/lab strategies delete trend-pullback
/lab chart BTC/USDT 1h
```

命令只显示分析摘要，不触发模型回合或交易。`/lab screen` 支持 `limit=20-200`，`/lab replay` 支持 `limit=20-200` 和 `horizon=1-20`。策略参数可以是内置预设 `ema-cross`（默认）、`rsi-revert`、`macd-hist`，也可以是已保存策略名；未知名称会提示可用列表。`/lab chart` 打开只读 TUI 行情快照图（标的 + 周期）。

## 安全限制

- 无 session 桥接时，只访问固定的 `https://api.binance.com` 公共现货 K 线端点；其他市场必须使用会话行情桥接。
- 不发送 API key、secret、Cookie 或 Authorization。
- 请求超时 10 秒，Binance 公共路径与 session provider 路径都支持 Pi 工具取消。session provider 底层交易所请求可能不能传输级中止；取消后扩展会立即停止等待并忽略晚到结果。
- 禁止重定向，限制最多 200 根 K 线和 256 KiB 响应体。
- 外部市场数据可能延迟、缺失或异常，指标不保证准确。
- 不能把信号当作收益保证或投资建议。

如果用户要求执行交易，仍必须由 Ti 原生 `buy`、`sell` 或 `place_oco` 工具处理，并经过 Ti 原生 trading-engine 的规划与风控路径、实盘确认和订单状态验证。该扩展自身没有任何交易执行路径。

## 当前边界

Ti 会话通过只读 `get_klines` 桥接当前交易所 K 线（`source.market` 可为 `spot` 或 `swap`；符号示例：`BTC/USDT`、`BTC/USDT:USDT`）。没有桥接时（单独 `--extension`）才使用 `https://api.binance.com` `/api/v3/klines`。结果里的 `source.kind` 区分 `session-klines` 与 `binance-public-klines`。扩展仍然没有下单或账户权限，`simulate_rule` 也只是有界闭合 K 线规则回放，不是完整交易所级回测。自定义策略只支持上面列出的字段与运算符，不执行任意代码。
