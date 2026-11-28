import { afterEach, describe, expect, it, vi } from "vitest";
import marketLabExtension from "./index.ts";
import { MARKET_LAB_MARKET_VIEW_KEY } from "./market-view.ts";

const holders = globalThis as Record<PropertyKey, unknown>;

/** Stand-in for the read-only market view bridge that Ti installs at startup. */
function fakeMarketView() {
	const source = {
		exchange: "test-exchange",
		mode: "paper" as const,
		getTicker: vi.fn(async () => ({ symbol: "BTC/USDT", last: 100, timestamp: Date.now() })),
		getKlines: vi.fn(async () => [
			{ timestamp: 1, open: 98, high: 102, low: 97, close: 100, volume: 10 },
			{ timestamp: 2, open: 100, high: 104, low: 99, close: 103, volume: 12 },
		]),
		getPositions: vi.fn(async () => []),
		getOpenOrders: vi.fn(async () => []),
	};
	holders[MARKET_LAB_MARKET_VIEW_KEY] = () => source;
	return source;
}

type RegisteredTool = {
	execute: (
		toolCallId: string,
		params: Record<string, unknown>,
		signal: AbortSignal | undefined,
		onUpdate: unknown,
		ctx: unknown,
	) => Promise<{ details?: unknown }>;
};

function register() {
	const tools = new Map<string, RegisteredTool>();
	const appendEntry = vi.fn();
	const pi = {
		registerTool: vi.fn((definition: RegisteredTool & { name: string }) => {
			tools.set(definition.name, definition);
		}),
		registerEntryRenderer: vi.fn(),
		registerCommand: vi.fn(),
		appendEntry,
	};
	marketLabExtension(pi as never);
	const tool = tools.get("show_market_view");
	if (!tool) throw new Error("tool was not registered");
	return { tool, appendEntry };
}

describe("show_market_view", () => {
	afterEach(() => {
		delete holders[MARKET_LAB_MARKET_VIEW_KEY];
	});

	it("reads the session market view bridge and appends a snapshot entry", async () => {
		fakeMarketView();
		const { tool, appendEntry } = register();
		const result = await tool.execute(
			"call-1",
			{
				symbol: "BTC/USDT",
				timeframe: "1h",
				bias: "long",
				entryZone: { low: 98, high: 99 },
				invalidation: 92,
				targets: [105],
				rationale: "support retest",
			},
			undefined,
			undefined,
			{ mode: "tui" } as never,
		);
		expect(appendEntry).toHaveBeenCalledWith(
			"market-view",
			expect.objectContaining({ symbol: "BTC/USDT", mode: "paper" }),
		);
		expect(result.details).toMatchObject({
			last: 100,
			levels: expect.arrayContaining([expect.objectContaining({ pct: 5 })]),
		});
	});

	it("rejects an invalid long invalidation before any market read", async () => {
		const source = fakeMarketView();
		const { tool, appendEntry } = register();
		await expect(
			tool.execute(
				"call-2",
				{
					symbol: "BTC/USDT",
					bias: "long",
					entryZone: { low: 98, high: 99 },
					invalidation: 100,
				},
				undefined,
				undefined,
				{ mode: "tui" } as never,
			),
		).rejects.toThrow("wrong side");
		expect(source.getTicker).not.toHaveBeenCalled();
		expect(appendEntry).not.toHaveBeenCalled();
	});

	it("reports that rendering is unavailable outside TUI mode", async () => {
		const { tool } = register();
		await expect(
			tool.execute("call-3", { symbol: "BTC/USDT", bias: "neutral" }, undefined, undefined, {
				mode: "print",
			} as never),
		).rejects.toThrow("requires Ti TUI mode");
	});

	it("refuses to read market data without a running Ti session", async () => {
		const { tool } = register();
		await expect(
			tool.execute("call-4", { symbol: "BTC/USDT", bias: "neutral" }, undefined, undefined, {
				mode: "tui",
			} as never),
		).rejects.toThrow("requires a running Ti trading session");
	});
});
