import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";

const runtime = vi.hoisted(() => ({
	mode: "paper" as "paper" | "live",
	config: { monitor: { intervalSec: 5 } },
	marketData: { getTicker: vi.fn(async (_symbol: string) => ({ last: 101, timestamp: Date.now() })) },
	tradingEngine: { getPositions: vi.fn(async () => []) },
}));
vi.mock("../context.ts", () => ({ getTrading: () => runtime }));

import { createMemoryMonitoringStore, type MonitoringScope } from "../monitoring-state.ts";
import { parseSignalFactKey } from "../signal-facts.ts";
import { createTriggerCommandHandler, createTriggerMonitorExtension } from "../trigger-monitor.ts";

const PROVIDER_KEY = Symbol.for("ti.marketLab.signalProvider");
const holders = globalThis as Record<PropertyKey, unknown>;
const SCOPE: MonitoringScope = {
	mode: "paper",
	exchange: "okx",
	marketType: "spot",
	quoteCurrency: "USDT",
	accountId: "test-account",
};

type SignalValue = -1 | 0 | 1 | undefined;

function installProvider(value: () => SignalValue) {
	const provider = {
		validate: vi.fn((request: { strategy: string }) => {
			if (request.strategy === "nope") throw new Error("Unknown strategy: nope");
		}),
		evaluate: vi.fn(async (_request: { strategy: string; symbol: string; timeframe: string; scope?: string }) => ({
			value: value(),
			closedThrough: new Date().toISOString(),
		})),
	};
	holders[PROVIDER_KEY] = provider;
	return provider;
}

function start() {
	const store = createMemoryMonitoringStore();
	const options = { store, getScope: () => SCOPE };
	const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => Promise<void>>();
	const sendMessage = vi.fn();
	const notify = vi.fn();
	createTriggerMonitorExtension(options)({
		on: (event: string, handler: (event: unknown, ctx: ExtensionContext) => Promise<void>) =>
			handlers.set(event, handler),
		sendMessage,
	} as unknown as ExtensionAPI);
	const trigger = createTriggerCommandHandler(options);
	const ctx = { hasUI: true, mode: "tui", isIdle: () => true, ui: { notify } } as unknown as ExtensionCommandContext;
	const add = (key: string, value = 1) =>
		trigger(
			`add ${JSON.stringify({
				id: "signal",
				name: "signal",
				when: { kind: "compare", fact: { key }, operator: "eq", value },
				// biome-ignore lint/suspicious/noThenProperty: public trigger action field
				then: { kind: "wake_agent", message: "strategy turned long" },
			})}`,
			ctx,
		);
	return { store, handlers, sendMessage, notify, ctx, add };
}

afterEach(() => {
	delete holders[PROVIDER_KEY];
	vi.clearAllMocks();
	vi.useRealTimers();
});

describe("signal trigger facts", () => {
	it("splits strategy, symbol and timeframe, keeping a settlement suffix in the symbol", () => {
		expect(parseSignalFactKey("signal:trend:BTC/USDT:USDT:4h")).toEqual({
			strategy: "trend",
			symbol: "BTC/USDT:USDT",
			timeframe: "4h",
		});
		expect(() => parseSignalFactKey("signal:trend:4h")).toThrow("signal:<strategy>:<symbol>:<timeframe>");
		expect(() => parseSignalFactKey("signal::BTC/USDT:1h")).toThrow("signal:<strategy>:<symbol>:<timeframe>");
	});

	it("wakes the agent once when a strategy signal turns long", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(Date.parse("2026-03-02T10:05:00Z"));
		let value: SignalValue = 0;
		const provider = installProvider(() => value);
		const { handlers, sendMessage, ctx, add } = start();
		await add("signal:trend:BTC/USDT:USDT:1h");
		expect(provider.validate).toHaveBeenCalledWith({ strategy: "trend", symbol: "BTC/USDT:USDT", timeframe: "1h" });
		try {
			await handlers.get("session_start")!({}, ctx);
			expect(sendMessage).not.toHaveBeenCalled();
			value = 1;
			await vi.advanceTimersByTimeAsync(5_000);
			expect(sendMessage).toHaveBeenCalledOnce();
			expect(sendMessage.mock.calls[0][0].content).toBe("[trigger:signal] strategy turned long");
			await vi.advanceTimersByTimeAsync(5_000);
			expect(sendMessage).toHaveBeenCalledOnce();
			expect(provider.evaluate).toHaveBeenLastCalledWith(
				expect.objectContaining({ strategy: "trend", symbol: "BTC/USDT:USDT", timeframe: "1h" }),
			);
			expect(provider.evaluate.mock.lastCall![0].scope).toContain("test-account");
		} finally {
			await handlers.get("session_shutdown")!({}, ctx);
		}
	});

	it("rejects unknown strategies and a missing market-lab when the trigger is added", async () => {
		installProvider(() => 1);
		const { store, notify, add } = start();
		await add("signal:nope:BTC/USDT:1h");
		expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("Unknown strategy: nope"), "warning");
		delete holders[PROVIDER_KEY];
		await add("signal:trend:BTC/USDT:1h");
		expect(notify).toHaveBeenLastCalledWith(
			expect.stringContaining("signal facts need the market-lab extension"),
			"warning",
		);
		expect(store.read().scopes.flatMap((scope) => scope.triggers)).toEqual([]);
	});

	it("treats an undecided signal as unknown and warns once", async () => {
		vi.useFakeTimers();
		const provider = installProvider(() => undefined);
		const { handlers, sendMessage, notify, ctx, add } = start();
		await add("signal:trend:BTC/USDT:1h", 0);
		try {
			await handlers.get("session_start")!({}, ctx);
			await vi.advanceTimersByTimeAsync(5_000);
			expect(provider.evaluate).toHaveBeenCalledTimes(2);
			expect(sendMessage).not.toHaveBeenCalled();
			const warnings = notify.mock.calls.filter(([message]) => String(message).includes("too few closed candles"));
			expect(warnings).toHaveLength(1);
		} finally {
			await handlers.get("session_shutdown")!({}, ctx);
		}
	});
});
