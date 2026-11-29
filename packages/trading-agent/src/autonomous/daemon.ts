import { fork } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DefaultResourceLoader, SettingsManager } from "@earendil-works/pi-coding-agent";
import {
	acquireFileLock,
	type ExecutionScope,
	type FileLock,
	readJsonFile,
	releaseFileLock,
	superviseAccountRisk,
	validateAccountRiskLimits,
	writeJsonFileDurable,
} from "@nikopack/ti-trading-engine";
import { resolveBundledMarketLabExtension } from "../bundled-extensions.ts";
import { AGENT_DIR, ensureAgentDir } from "../config.ts";
import { TradingRuntime } from "../context.ts";
import { installMarketLabCandles } from "../market-lab-bridge.ts";
import {
	createFileMonitoringStore,
	findMonitoringScope,
	monitoringScopeKey,
	validateMonitoringScope,
} from "../monitoring-state.ts";
import { getMarketLabSignalProvider, type MarketLabSignalProvider, parseSignalFactKey } from "../signal-facts.ts";
import { loadTradingConfig, loadTradingState } from "../state.ts";
import { type AutonomousConfig, loadAutonomousConfig } from "./config.ts";
import { ModelProcess } from "./model-process.ts";
import { AutonomousRuntime, failureCode, withDeadline } from "./runtime.ts";
import { AutonomousStore } from "./state.ts";
import { autonomousServiceDefinition, RotatingLog, type RuntimeExit, superviseRuntime } from "./supervisor.ts";
import { AutonomousTools } from "./tools.ts";

/** `supervise` is internal: the detached process `start` launches to keep `run` alive. */
export type AutonomousCommand = "start" | "run" | "supervise" | "service" | "status" | "pause" | "resume" | "stop";
interface DaemonManifest {
	version: 1;
	scope: ExecutionScope;
	pid: number;
	startedAt: number;
}
const manifestPath = join(AGENT_DIR, "autonomous-process.json");
const supervisorManifestPath = join(AGENT_DIR, "autonomous-supervisor.json");
const logPath = join(AGENT_DIR, "autonomous.log");
interface SupervisorManifest {
	version: 1;
	pid: number;
	startedAt: number;
	restarts: number;
	lastExit?: RuntimeExit;
}
const expectedScopeEnvironmentKey = "TI_AUTONOMOUS_EXPECTED_SCOPE";

export function assertAutonomousScope(expected: ExecutionScope, actual: ExecutionScope): void {
	if (monitoringScopeKey(expected) !== monitoringScopeKey(actual))
		throw new Error(
			"Autonomous account differs from the active TUI account; switch to the matching account before controlling it",
		);
}

/** Diagnostics only: a missing or malformed supervisor manifest means no supervisor is known. */
function supervisorManifest(): SupervisorManifest | undefined {
	const value = readJsonFile(supervisorManifestPath);
	if (
		!value ||
		typeof value !== "object" ||
		!("version" in value) ||
		value.version !== 1 ||
		!("pid" in value) ||
		!Number.isSafeInteger(value.pid) ||
		Number(value.pid) <= 0
	)
		return undefined;
	return value as SupervisorManifest;
}

function readStatus(existing: DaemonManifest, state: AutonomousStore) {
	const current = state.read();
	const risk = loadTradingState();
	const supervisor = supervisorManifest();
	return {
		mode: existing.scope.mode,
		exchange: existing.scope.exchange,
		marketType: existing.scope.marketType,
		pid: existing.pid,
		processAlive: processExists(existing.pid),
		control: current.control,
		pausedBy: current.control === "paused" ? (current.pausedBy ?? "operator") : undefined,
		usage: current.usage,
		heartbeat: current.heartbeat,
		pendingEvents: current.events.length,
		coalescedEvents: current.coalescedEvents ?? 0,
		droppedEvents: current.droppedEvents ?? 0,
		currentDecision: current.decision,
		wakes: findMonitoringScope(state.store.read(), existing.scope)?.triggers.filter((trigger) =>
			current.triggerIds.includes(trigger.definition.id),
		),
		lastDecision: current.summaries.at(-1),
		failures: current.failures.slice(-10),
		risk: risk.accountRisk,
		supervisor: supervisor && {
			pid: supervisor.pid,
			alive: processExists(supervisor.pid),
			restarts: supervisor.restarts,
			lastExit: supervisor.lastExit,
		},
	};
}

export type AutonomousStatus = ReturnType<typeof readStatus>;
export interface AutonomousCommandOptions {
	expectedScope?: ExecutionScope;
	output?: (message: string) => void;
	onStatus?: (status: AutonomousStatus) => void;
}

/** A manifest file counts even when malformed: it proves setup ran before. */
export function hasAutonomousManifest(): boolean {
	try {
		return manifest() !== undefined;
	} catch {
		return existsSync(manifestPath);
	}
}

function manifest(): DaemonManifest | undefined {
	const value = readJsonFile(manifestPath);
	if (value === undefined) return undefined;
	if (
		!value ||
		typeof value !== "object" ||
		!("scope" in value) ||
		!("pid" in value) ||
		!Number.isSafeInteger(value.pid) ||
		Number(value.pid) <= 0 ||
		!("version" in value) ||
		value.version !== 1
	)
		throw new Error("Invalid autonomous process manifest");
	validateMonitoringScope(value.scope);
	return value as DaemonManifest;
}
function processExists(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		if (error && typeof error === "object" && "code" in error && error.code === "ESRCH") return false;
		throw error;
	}
}

export async function autonomousCommand(
	command: AutonomousCommand,
	options: AutonomousCommandOptions = {},
): Promise<void> {
	ensureAgentDir();
	const output = options.output ?? console.log;
	if (command === "run") {
		await runDaemon();
		return;
	}
	if (command === "supervise") {
		await superviseDaemon();
		return;
	}
	if (command === "service") {
		output(
			autonomousServiceDefinition({
				platform: process.platform,
				nodePath: process.execPath,
				execArgv: process.execArgv,
				cliPath: process.argv[1],
				agentDir: AGENT_DIR,
			}),
		);
		return;
	}
	const existing = manifest();
	if (command === "start") {
		let config: AutonomousConfig;
		try {
			config = loadAutonomousConfig();
		} catch {
			throw new Error("Autonomous is not configured; run /autonomous in the Ti TUI to complete setup");
		}
		const tradingConfig = loadTradingConfig();
		try {
			validateAccountRiskLimits(tradingConfig.risk.account);
		} catch (error) {
			throw new Error(
				`${error instanceof Error ? error.message : String(error)}; run /autonomous to apply hard risk limits`,
			);
		}
		if (tradingConfig.orderApproval !== "unattended")
			throw new Error(
				'Autonomous trading requires orderApproval: "unattended" in trading.json; run /autonomous to apply it',
			);
		for (const key of ["mode", "exchange", "marketType", "quoteCurrency"] as const)
			if (config[key] !== tradingConfig[key])
				throw new Error(`autonomous.json ${key} does not match trading.json; run /autonomous to repair it`);
		if (options.expectedScope) {
			validateMonitoringScope(options.expectedScope);
			for (const key of ["mode", "exchange", "marketType", "quoteCurrency"] as const)
				if (config[key] !== options.expectedScope[key] || tradingConfig[key] !== options.expectedScope[key])
					throw new Error(`Autonomous configuration differs from the active TUI account: ${key}`);
			if (tradingConfig.positionMode !== options.expectedScope.positionMode)
				throw new Error("Autonomous position mode differs from the active TUI account");
		}
		if (config.mode === "live")
			throw new Error(
				"Live autonomous mode is unavailable: current adapters lack complete external-flow, fee and funding evidence required by account hard risk",
			);
		if (existing && processExists(existing.pid)) throw new Error("Autonomous process is already running");
		const supervisor = supervisorManifest();
		if (supervisor && processExists(supervisor.pid))
			throw new Error("Autonomous supervisor is already running and will restart the runtime");
		// The supervisor owns the rotating log and restarts the runtime after crashes; it relays the first readiness.
		const child = fork(process.argv[1], ["--autonomous", "supervise"], {
			detached: true,
			stdio: ["ignore", "ignore", "ignore", "ipc"],
			env: {
				...process.env,
				[expectedScopeEnvironmentKey]: options.expectedScope ? JSON.stringify(options.expectedScope) : undefined,
			},
		});
		try {
			await withDeadline(
				new Promise<void>((resolve, reject) => {
					child.once("error", reject);
					child.once("exit", (code) =>
						reject(new Error(`Autonomous startup failed (${code}); inspect ${logPath}`)),
					);
					child.once("message", (message: unknown) => {
						if (message && typeof message === "object" && "ready" in message && message.ready === true) resolve();
						else
							reject(
								new Error(
									`Autonomous startup failed (${message && typeof message === "object" && "error" in message ? String(message.error) : "no readiness"}); inspect ${logPath}`,
								),
							);
					});
				}),
				config.serviceTimeoutMs * config.maxAttempts,
				"autonomous-startup",
			);
		} catch (error) {
			child.kill("SIGTERM");
			throw error;
		} finally {
			if (child.connected) child.disconnect();
			child.unref();
		}
		output(
			`Autonomous runtime started; its supervisor restarts it after crashes. supervisor=${child.pid} mode=${config.mode} log=${logPath}`,
		);
		return;
	}
	if (!existing) throw new Error("No autonomous runtime has been initialized");
	if (options.expectedScope) assertAutonomousScope(options.expectedScope, existing.scope);
	const state = new AutonomousStore(createFileMonitoringStore(), existing.scope);
	if (command === "status") {
		const status = readStatus(existing, state);
		if (options.onStatus) options.onStatus(status);
		else output(JSON.stringify(status, null, 2));
		return;
	}
	if (command === "pause") {
		state.mutate((state) => {
			state.control = "paused";
			state.pausedBy = "operator";
		});
		output(
			"Model paused. Independent risk monitoring and existing protection remain active. No implicit cancellation or liquidation.",
		);
	} else if (command === "resume") {
		if (!processExists(existing.pid)) throw new Error("Daemon is not running; start it before resuming");
		state.mutate((state) => {
			state.control = "running";
			delete state.pausedBy;
		});
		state.enqueue({
			id: `resume-${Date.now()}`,
			kind: "start",
			at: Date.now(),
			message: "Operator resumed model decisions. Re-evaluate authoritative account and persistent risk state.",
		});
		output("Model resumed. Persistent loss trips and unresolved execution blocks are unchanged.");
	} else {
		state.mutate((state) => {
			state.control = "stopped";
			delete state.pausedBy;
		});
		output(
			"Stop requested. Model and daemon will stop; no orders are cancelled and no positions are closed. Exchange-native protection remains.",
		);
	}
}

function autonomousStopRequested(): boolean {
	try {
		const current = manifest();
		return current
			? new AutonomousStore(createFileMonitoringStore(), current.scope).read().control === "stopped"
			: false;
	} catch {
		return false;
	}
}

/** The detached supervisor launched by `start`: one per data directory, holding the rotating log. */
async function superviseDaemon(): Promise<void> {
	const log = new RotatingLog(logPath);
	let reported = false;
	const report = (message: { ready: true } | { error: string }): void => {
		if (reported) return;
		reported = true;
		if (process.send && process.connected) {
			process.send(message);
			process.disconnect();
		}
	};
	const abort = new AbortController();
	const stop = (): void => abort.abort();
	process.on("SIGTERM", stop);
	process.on("SIGINT", stop);
	let lock: FileLock | undefined;
	try {
		try {
			lock = await acquireFileLock(join(AGENT_DIR, "autonomous-supervisor.lock"), {
				staleMs: Infinity,
				reclaimDeadOwner: true,
				timeoutMs: 1_000,
			});
		} catch (error) {
			log.write(
				`[supervisor] ${new Date().toISOString()} not started: ${failureCode(error)}; another supervisor may own this directory\n`,
			);
			report({ error: "supervisor-already-running" });
			return;
		}
		const startedAt = Date.now();
		writeJsonFileDurable(supervisorManifestPath, { version: 1, pid: process.pid, startedAt, restarts: 0 }, 0o600);
		log.write(`[supervisor] ${new Date(startedAt).toISOString()} started pid=${process.pid}\n`);
		await superviseRuntime({
			spawnRuntime: () =>
				fork(process.argv[1], ["--autonomous", "run"], {
					stdio: ["ignore", "pipe", "pipe", "ipc"],
					env: process.env,
				}),
			stopRequested: autonomousStopRequested,
			log,
			report,
			onRestart: (restarts, exit) =>
				writeJsonFileDurable(
					supervisorManifestPath,
					{ version: 1, pid: process.pid, startedAt, restarts, lastExit: exit },
					0o600,
				),
			signal: abort.signal,
		});
		log.write(`[supervisor] ${new Date().toISOString()} stopped\n`);
	} finally {
		process.removeListener("SIGTERM", stop);
		process.removeListener("SIGINT", stop);
		if (lock) releaseFileLock(lock);
		log.close();
	}
}

/**
 * Load only the bundled market-lab (never user extensions: this process holds exchange credentials) so wakes can
 * evaluate strategy signals on the daemon's own read-only market data.
 */
export async function loadMarketLabSignals(): Promise<MarketLabSignalProvider | undefined> {
	const loader = new DefaultResourceLoader({
		cwd: AGENT_DIR,
		agentDir: AGENT_DIR,
		settingsManager: SettingsManager.inMemory(),
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		additionalExtensionPaths: [resolveBundledMarketLabExtension()],
	});
	await loader.reload();
	return getMarketLabSignalProvider();
}

export async function runDaemon(): Promise<void> {
	let expectedScope: ExecutionScope | undefined;
	const capturedScope = process.env[expectedScopeEnvironmentKey];
	if (capturedScope !== undefined) {
		const parsed: unknown = JSON.parse(capturedScope);
		validateMonitoringScope(parsed);
		if (parsed.positionMode === undefined) throw new Error("Expected autonomous position mode is missing");
		expectedScope = { ...parsed, positionMode: parsed.positionMode };
	}
	const config = loadAutonomousConfig();
	const tradingConfig = loadTradingConfig();
	for (const key of ["mode", "exchange", "marketType", "quoteCurrency"] as const) {
		if (tradingConfig[key] !== config[key]) throw new Error(`Autonomous scope does not match trading.json: ${key}`);
	}
	validateAccountRiskLimits(tradingConfig.risk.account);
	if (tradingConfig.orderApproval !== "unattended")
		throw new Error("Autonomous trading requires explicit orderApproval: unattended");
	// Existing live adapters do not expose complete cash-flow and fee evidence.
	// Refuse before loading exchange credentials rather than running with a fake loss budget.
	if (config.mode === "live")
		throw new Error(
			"Live autonomous mode is unavailable: current adapters lack complete external-flow, fee and funding evidence required by account hard risk",
		);
	const lock = await acquireFileLock(join(AGENT_DIR, "autonomous-daemon.lock"), {
		staleMs: Infinity,
		reclaimDeadOwner: true,
		timeoutMs: config.serviceTimeoutMs,
	});
	let trading: TradingRuntime | undefined;
	let monitor: TradingRuntime | undefined;
	let runtime: AutonomousRuntime | undefined;
	let uninstallCandles: (() => void) | undefined;
	const abort = new AbortController();
	const stop = (): void => abort.abort(new Error("Daemon termination requested"));
	process.on("SIGTERM", stop);
	process.on("SIGINT", stop);
	try {
		trading = await TradingRuntime.init();
		monitor = await TradingRuntime.init();
		const scope = trading.getExecutionScope();
		if (expectedScope) assertAutonomousScope(expectedScope, scope);
		const state = new AutonomousStore(createFileMonitoringStore(), scope);
		// Construction no longer materializes persisted state, so create this scope before
		// execution recovery reads it.
		state.mutate((current) => {
			current.heartbeat = Date.now();
		});
		const monitorRuntime = monitor;
		uninstallCandles = installMarketLabCandles(() => monitorRuntime);
		let signals: MarketLabSignalProvider | undefined;
		if (config.services.includes("market-lab")) {
			try {
				signals = await loadMarketLabSignals();
			} catch (error) {
				console.error(`[autonomous] market-lab signals unavailable: ${failureCode(error)}`);
			}
			if (!signals) state.recordFailure("market-lab-signals", "unavailable");
		}
		const signalProvider = signals;
		const signalScope = monitoringScopeKey(scope);
		const tools = new AutonomousTools(
			trading.tradingEngine,
			state,
			config,
			signalProvider
				? { validateSignalFact: (key: string) => signalProvider.validate(parseSignalFactKey(key)) }
				: {},
		);
		const model = new ModelProcess(config, AGENT_DIR, tools);
		const monitorEngine = monitor.tradingEngine;
		runtime = new AutonomousRuntime({
			state,
			config,
			model,
			supervise: () =>
				superviseAccountRisk(monitorEngine, {
					timeoutMs: config.serviceTimeoutMs,
					protectionAttempts: config.protectionAttempts,
				}),
			ticker: (symbol) => monitorEngine.getTicker(symbol),
			...(signalProvider
				? {
						signal: async (key: string) =>
							(await signalProvider.evaluate({ ...parseSignalFactKey(key), scope: signalScope })).value,
					}
				: {}),
			block: (reason) => monitorEngine.accountRisk!.block(reason),
			recover: async () => {
				await trading!.recoverExecutions();
				await withDeadline(
					monitorEngine.accountRisk!.inspect(),
					config.serviceTimeoutMs,
					"startup-account-observation",
				);
			},
		});
		await runtime.initialize();
		const previous = state.read();
		// An explicit stop can be restarted. A persisted pause is never cleared by startup.
		state.mutate((state) => {
			if (state.control === "stopped") state.control = "running";
			state.pid = process.pid;
			state.heartbeat = Date.now();
		});
		if (!previous.decision) runtime.startEvent();
		writeJsonFileDurable(manifestPath, { version: 1, scope, pid: process.pid, startedAt: Date.now() }, 0o600);
		process.send?.({ ready: true });
		await runtime.run(abort.signal);
	} catch (error) {
		console.error(`[autonomous] ${failureCode(error)}`);
		throw new Error(
			`Autonomous runtime failed: ${failureCode(error)}; inspect persisted status and execution records`,
		);
	} finally {
		process.removeListener("SIGTERM", stop);
		process.removeListener("SIGINT", stop);
		uninstallCandles?.();
		try {
			await runtime?.stop();
		} finally {
			try {
				await withDeadline(
					Promise.all([trading?.close(), monitor?.close()]),
					config.serviceTimeoutMs,
					"trading-shutdown",
				);
			} finally {
				releaseFileLock(lock);
			}
		}
	}
}
