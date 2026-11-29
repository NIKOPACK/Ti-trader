import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type FauxProviderRegistration,
	fauxAssistantMessage,
	fauxToolCall,
	registerFauxProvider,
} from "@earendil-works/pi-ai/compat";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AutonomousConfig } from "../autonomous/config.ts";
import type { ModelWorkerMessage, ModelWorkerRequest } from "../autonomous/model-process.ts";
import { AUTONOMOUS_TOOLS } from "../autonomous/tools.ts";
import { runWorkerDecision, type WorkerChannel } from "../autonomous/worker-session.ts";

// Drives the real decision path (resource loader, createAgentSession, tool registration and tool round trips)
// with a scripted model, so pi upgrades that break autonomous decisions fail here without spending tokens.

let directory: string;
let faux: FauxProviderRegistration;

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "ti-autonomous-worker-"));
	faux = registerFauxProvider({ provider: "faux-autonomous", models: [{ id: "faux-decider" }] });
});

afterEach(() => {
	faux.unregister();
	rmSync(directory, { recursive: true, force: true });
});

async function fauxRuntime(): Promise<ModelRuntime> {
	const runtime = await ModelRuntime.create({
		authPath: join(directory, "auth.json"),
		modelsPath: null,
		enableModelNetwork: false,
	});
	const model = faux.getModel();
	runtime.registerProvider(model.provider, {
		baseUrl: model.baseUrl,
		apiKey: "faux-key",
		api: faux.api,
		models: faux.models.map((registered) => ({
			id: registered.id,
			name: registered.name,
			api: registered.api,
			reasoning: registered.reasoning,
			input: registered.input,
			cost: registered.cost,
			contextWindow: registered.contextWindow,
			maxTokens: registered.maxTokens,
			baseUrl: registered.baseUrl,
		})),
	});
	return runtime;
}

function request(services: AutonomousConfig["services"] = []): ModelWorkerRequest {
	const model = faux.getModel();
	return {
		config: {
			enabled: true,
			mode: "paper",
			exchange: "okx",
			marketType: "spot",
			quoteCurrency: "USDT",
			objective: "Manage this Paper account; waiting is acceptable.",
			provider: model.provider,
			model: model.id,
			pollIntervalMs: 1000,
			modelTimeoutMs: 10_000,
			serviceTimeoutMs: 1000,
			maxAttempts: 1,
			retryBaseMs: 100,
			retryMaxMs: 100,
			protectionAttempts: 1,
			services,
		},
		agentDir: directory,
		context: JSON.stringify({ event: { kind: "start", message: "Decide whether to trade." } }),
		researchScope: {
			mode: "paper",
			exchange: "okx",
			marketType: "spot",
			quoteCurrency: "USDT",
			accountId: "worker-test",
			positionMode: "one-way",
		},
		tools: AUTONOMOUS_TOOLS,
	};
}

/** A supervisor stand-in that answers every tool request with a fixed account fact. */
function supervisor() {
	const sent: ModelWorkerMessage[] = [];
	let handler: ((message: unknown) => void) | undefined;
	const channel: WorkerChannel = {
		send(message) {
			sent.push(message);
			if (message.kind === "tool") {
				queueMicrotask(() =>
					handler?.({
						kind: "result",
						id: message.id,
						result: { status: "ok", source: "test", observedAt: Date.now(), data: { exchange: "okx" } },
					}),
				);
			}
		},
		listen(next) {
			handler = next;
			return () => {
				handler = undefined;
			};
		},
	};
	return { sent, channel, listening: () => handler !== undefined };
}

describe("autonomous model worker decision", () => {
	it("runs a tool round trip through the supervisor and reports usage before the result", async () => {
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("query_trading", { operation: "capabilities" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("No trade: waiting for a better setup."),
		]);
		const { sent, channel, listening } = supervisor();

		await runWorkerDecision(request(), channel, { modelRuntime: await fauxRuntime() });

		expect(sent.map((message) => message.kind)).toEqual(["tool", "usage", "done"]);
		expect(sent[0]).toMatchObject({
			kind: "tool",
			name: "query_trading",
			ordinal: 0,
			args: { operation: "capabilities" },
		});
		expect(sent[2]).toEqual({ kind: "done", text: "No trade: waiting for a better setup." });
		const usage = sent[1] as Extract<ModelWorkerMessage, { kind: "usage" }>;
		expect(usage.tokens).toBeGreaterThanOrEqual(0);
		expect(usage.cost).toBeGreaterThanOrEqual(0);
		expect(listening()).toBe(false);
	});

	it("accepts a nested schedule_wake condition through pi's tool argument validation", async () => {
		const wake: Parameters<typeof fauxToolCall>[1] = {
			id: "trend",
			name: "trend or timeout",
			when: {
				kind: "any",
				conditions: [
					{ kind: "compare", fact: { key: "signal:ema-cross:BTC/USDT:1h" }, operator: "eq", value: 1 },
					{ kind: "time", at: "2030-01-01T00:00:00.000Z" },
				],
			},
			// biome-ignore lint/suspicious/noThenProperty: public trigger action field
			then: { kind: "wake_agent", message: "re-check" },
		};
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("schedule_wake", wake)], { stopReason: "toolUse" }),
			fauxAssistantMessage("Scheduled a wake."),
		]);
		const { sent, channel } = supervisor();

		await runWorkerDecision(request(), channel, { modelRuntime: await fauxRuntime() });

		expect(sent[0]).toMatchObject({ kind: "tool", name: "schedule_wake", args: wake });
		expect(sent.at(-1)).toEqual({ kind: "done", text: "Scheduled a wake." });
	});

	it("loads the reviewed market-lab service and exposes only its allowed tools", async () => {
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("list_strategies", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage("Listed strategies; no trade."),
		]);
		const { sent, channel } = supervisor();

		await runWorkerDecision(request(["market-lab"]), channel, { modelRuntime: await fauxRuntime() });

		expect(sent.at(-1)).toEqual({ kind: "done", text: "Listed strategies; no trade." });
		// list_strategies runs inside the worker; it is not an account tool, so no supervisor round trip.
		expect(sent.filter((message) => message.kind === "tool")).toEqual([]);
	});

	it("still reports usage when the model turn fails", async () => {
		faux.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "provider overloaded" })]);
		const { sent, channel } = supervisor();

		await expect(runWorkerDecision(request(), channel, { modelRuntime: await fauxRuntime() })).rejects.toThrow(
			"provider overloaded",
		);
		expect(sent.map((message) => message.kind)).toEqual(["usage"]);
	});

	it("refuses a configured model that is unavailable instead of falling back", async () => {
		const { channel } = supervisor();
		const missing = request();
		missing.config = { ...missing.config, model: "not-registered" };

		await expect(runWorkerDecision(missing, channel, { modelRuntime: await fauxRuntime() })).rejects.toThrow(
			"Configured model unavailable",
		);
	});
});
