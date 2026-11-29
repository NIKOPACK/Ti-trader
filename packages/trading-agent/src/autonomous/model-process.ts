import { type ChildProcess, fork } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { findEnvKeys } from "@earendil-works/pi-ai/compat";
import type { ExecutionScope } from "@nikopack/ti-trading-engine";
import type { TSchema } from "typebox";
import type { AutonomousConfig } from "./config.ts";
import { type AutonomousModel, failureCode } from "./runtime.ts";
import type { AutonomousDecision } from "./schema.ts";
import { AUTONOMOUS_TOOLS, type AutonomousTools } from "./tools.ts";

export interface ModelWorkerRequest {
	config: AutonomousConfig;
	agentDir: string;
	context: string;
	researchScope: ExecutionScope;
	tools: Array<{ name: string; description: string; parameters: TSchema; mutating: boolean }>;
}
export type ModelWorkerMessage =
	| { kind: "tool"; id: string; ordinal: number; name: string; args: unknown }
	| { kind: "done"; text: string }
	/** Tokens and cost (from model pricing) spent by this decision, sent before `done` or after a failure. */
	| { kind: "usage"; tokens: number; cost: number }
	| { kind: "error"; reason: string }
	| { kind: "service-failure"; source: string; reason: string };

/** Isolated children escalate to SIGKILL after 2s; the worker must outlive that watchdog. */
export const WORKER_FORCE_KILL_MS = 4_000;

/** Proxy and CA settings, so the worker reaches its model provider the same way the supervisor does. */
const NETWORK_ENVIRONMENT = [
	"HTTP_PROXY",
	"HTTPS_PROXY",
	"NO_PROXY",
	"ALL_PROXY",
	"http_proxy",
	"https_proxy",
	"no_proxy",
	"all_proxy",
	"NODE_EXTRA_CA_CERTS",
	"NODE_USE_ENV_PROXY",
];

/** Ambient cloud credentials pi-ai reads for these providers; they are not API key variables. */
const AMBIENT_PROVIDER_ENVIRONMENT: Record<string, readonly string[]> = {
	"amazon-bedrock": [
		"AWS_ACCESS_KEY_ID",
		"AWS_SECRET_ACCESS_KEY",
		"AWS_SESSION_TOKEN",
		"AWS_REGION",
		"AWS_DEFAULT_REGION",
		"AWS_PROFILE",
		"AWS_CONFIG_FILE",
		"AWS_SHARED_CREDENTIALS_FILE",
		"AWS_BEARER_TOKEN_BEDROCK",
		"AWS_WEB_IDENTITY_TOKEN_FILE",
		"AWS_ROLE_ARN",
		"AWS_CONTAINER_CREDENTIALS_FULL_URI",
		"AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
		"AWS_CONTAINER_AUTHORIZATION_TOKEN",
	],
	"google-vertex": ["GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_CLOUD_PROJECT", "GOOGLE_CLOUD_LOCATION"],
	azure: [
		"AZURE_OPENAI_BASE_URL",
		"AZURE_OPENAI_RESOURCE_NAME",
		"AZURE_OPENAI_API_VERSION",
		"AZURE_OPENAI_DEPLOYMENT_NAME_MAP",
	],
};

/**
 * Variables a custom provider in models.json interpolates into its API key or headers (`$NAME` / `${NAME}`).
 * A missing or unreadable file names none; the worker then reports the provider's own auth error.
 */
export function modelsJsonEnvironmentNames(modelsPath: string, provider: string): string[] {
	let config: unknown;
	try {
		config = JSON.parse(readFileSync(modelsPath, "utf8"));
	} catch {
		return [];
	}
	const providers =
		config && typeof config === "object" && "providers" in config
			? (config.providers as Record<string, unknown>)
			: {};
	const entry = providers?.[provider];
	if (!entry || typeof entry !== "object") return [];
	const values = [
		"apiKey" in entry ? entry.apiKey : undefined,
		...("headers" in entry && entry.headers && typeof entry.headers === "object" ? Object.values(entry.headers) : []),
	];
	const names = new Set<string>();
	for (const value of values) {
		if (typeof value !== "string") continue;
		for (const match of value.replaceAll("$$", "").matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g)) names.add(match[1]);
	}
	return [...names];
}

/**
 * The worker gets an allowlisted environment: never exchange credentials. Besides the fixed research settings it
 * receives the configured provider's API key variables (per pi-ai and its models.json entry), its ambient cloud
 * credentials and proxy settings.
 */
export function modelWorkerEnvironment(
	provider: string,
	env = process.env,
	modelsJsonNames: readonly string[] = [],
): NodeJS.ProcessEnv {
	const selected: NodeJS.ProcessEnv = {};
	for (const name of [
		...NETWORK_ENVIRONMENT,
		...modelsJsonNames,
		...(findEnvKeys(
			provider,
			Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
		) ?? []),
		...(AMBIENT_PROVIDER_ENVIRONMENT[provider] ?? []),
		"HOME",
		"PATH",
		"TMPDIR",
		"TMP",
		"TEMP",
		"LANG",
		"LC_ALL",
		"TZ",
		"SSL_CERT_FILE",
		"SSL_CERT_DIR",
		"OPENAI_API_KEY",
		"ANTHROPIC_API_KEY",
		"GEMINI_API_KEY",
		"GOOGLE_API_KEY",
		"OPENROUTER_API_KEY",
		"TAVILY_API_KEY",
		"ZHIHU_ACCESS_SECRET",
		"TI_ZHIHU_ACCESS_SECRET_FILE",
		"TI_FREQTRADE_URL",
		"TI_FREQTRADE_USERNAME",
		"TI_FREQTRADE_PASSWORD",
		"TI_DATA_DIR",
		"TSX_TSCONFIG_PATH",
	])
		if (env[name] !== undefined) selected[name] = env[name];
	if (selected.TSX_TSCONFIG_PATH) selected.TSX_TSCONFIG_PATH = resolve(selected.TSX_TSCONFIG_PATH);
	return selected;
}

export class ModelProcess implements AutonomousModel {
	private child: ChildProcess | undefined;
	private readonly config: AutonomousConfig;
	private readonly agentDir: string;
	private readonly tools: AutonomousTools;
	constructor(config: AutonomousConfig, agentDir: string, tools: AutonomousTools) {
		this.config = config;
		this.agentDir = agentDir;
		this.tools = tools;
	}
	async run(decision: AutonomousDecision, context: string, signal: AbortSignal): Promise<string> {
		if (this.child) throw new Error("Model process already running");
		if (signal.aborted) throw new Error("Model cancelled");
		const file = fileURLToPath(
			new URL(import.meta.url.endsWith(".ts") ? "./worker.ts" : "./worker.js", import.meta.url),
		);
		const child = fork(file, [], {
			cwd: this.agentDir,
			env: modelWorkerEnvironment(
				this.config.provider,
				process.env,
				modelsJsonEnvironmentNames(join(this.agentDir, "models.json"), this.config.provider),
			),
			stdio: ["ignore", "ignore", "ignore", "ipc"],
			serialization: "json",
		});
		this.child = child;
		try {
			return await new Promise<string>((resolve, reject) => {
				let finished = false;
				const abort = (): void => {
					child.kill("SIGTERM");
					reject(new Error("Model cancelled"));
				};
				signal.addEventListener("abort", abort, { once: true });
				child.once("error", reject);
				child.once("exit", () => {
					signal.removeEventListener("abort", abort);
					if (!finished) reject(new Error("Model disconnected before completing its decision"));
				});
				child.on("message", (message: unknown) => {
					if (!message || typeof message !== "object" || !("kind" in message)) {
						reject(new Error("Invalid model IPC message"));
						return;
					}
					const event = message as ModelWorkerMessage;
					if (
						event.kind === "service-failure" &&
						typeof event.source === "string" &&
						/^[a-z_]{1,64}$/.test(event.source) &&
						["timeout", "rate-limited", "authentication-failed", "disconnected", "operation-failed"].includes(
							event.reason,
						)
					) {
						this.tools.recordServiceFailure(event.source, event.reason);
						return;
					}
					if (event.kind === "usage") {
						if (
							[event.tokens, event.cost].every(
								(value) => typeof value === "number" && Number.isFinite(value) && value >= 0,
							)
						)
							this.tools.recordModelUsage({ tokens: event.tokens, cost: event.cost });
						return;
					}
					if (event.kind === "done" && typeof event.text === "string") {
						finished = true;
						resolve(event.text);
						return;
					}
					if (event.kind === "error") {
						reject(new Error(`Model ${event.reason}`));
						return;
					}
					if (
						event.kind !== "tool" ||
						typeof event.id !== "string" ||
						!Number.isSafeInteger(event.ordinal) ||
						event.ordinal < 0 ||
						typeof event.name !== "string"
					) {
						reject(new Error("Invalid model tool request"));
						return;
					}
					void this.tools.callWithDeadline(decision.id, event.ordinal, event.name, event.args, signal).then(
						(result) => {
							if (child.connected) child.send({ kind: "result", id: event.id, result });
						},
						(error) => {
							if (child.connected)
								child.send({
									kind: "result",
									id: event.id,
									result: { status: "error", reason: failureCode(error), source: event.name },
								});
						},
					);
				});
				const request: ModelWorkerRequest = {
					config: this.config,
					agentDir: this.agentDir,
					context,
					researchScope: this.tools.researchScope(),
					tools: AUTONOMOUS_TOOLS,
				};
				child.send({ kind: "start", request });
			});
		} finally {
			await this.stop();
		}
	}
	async stop(): Promise<void> {
		const child = this.child;
		if (!child) return;
		this.child = undefined;
		if (child.exitCode !== null || child.signalCode !== null) return;
		await new Promise<void>((resolve) => {
			const timer = setTimeout(() => child.kill("SIGKILL"), WORKER_FORCE_KILL_MS);
			child.once("exit", () => {
				clearTimeout(timer);
				resolve();
			});
			child.kill("SIGTERM");
		});
	}
}
