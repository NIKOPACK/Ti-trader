import { closeSync, existsSync, openSync, renameSync, statSync, writeSync } from "node:fs";
import { dirname, resolve } from "node:path";

export const AUTONOMOUS_LOG_LIMIT_BYTES = 10 * 1024 * 1024;
export const AUTONOMOUS_LOG_FILES = 3;

/** Append-only log that moves itself to `.1` (shifting older files, dropping the oldest) at its size limit. */
export class RotatingLog {
	readonly path: string;
	private readonly maxBytes: number;
	private readonly files: number;
	private fd: number;
	private size: number;
	constructor(path: string, maxBytes = AUTONOMOUS_LOG_LIMIT_BYTES, files = AUTONOMOUS_LOG_FILES) {
		this.path = path;
		this.maxBytes = maxBytes;
		this.files = files;
		this.fd = openSync(path, "a", 0o600);
		this.size = statSync(path).size;
	}
	write(chunk: string | Uint8Array): void {
		const data = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
		if (this.size > 0 && this.size + data.byteLength > this.maxBytes) this.rotate();
		writeSync(this.fd, data);
		this.size += data.byteLength;
	}
	close(): void {
		closeSync(this.fd);
	}
	private rotate(): void {
		closeSync(this.fd);
		for (let index = this.files; index >= 1; index--) {
			const from = index === 1 ? this.path : `${this.path}.${index - 1}`;
			if (existsSync(from)) renameSync(from, `${this.path}.${index}`);
		}
		this.fd = openSync(this.path, "a", 0o600);
		this.size = 0;
	}
}

/** The parts of a forked `--autonomous run` process the supervisor uses. */
export interface RuntimeProcess {
	stdout: NodeJS.ReadableStream | null;
	stderr: NodeJS.ReadableStream | null;
	on(event: "message", listener: (message: unknown) => void): unknown;
	once(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
	once(event: "error", listener: (error: Error) => void): unknown;
	kill(signal?: NodeJS.Signals): boolean;
}

export interface RuntimeExit {
	at: number;
	code: number | null;
	signal: NodeJS.Signals | null;
}

export interface SuperviseOptions {
	/** Fork one `ti --autonomous run` process. */
	spawnRuntime(): RuntimeProcess;
	/** True once an operator stop is recorded; a stopped runtime is never restarted. */
	stopRequested(): boolean;
	log: { write(chunk: string | Uint8Array): void };
	/** The first start's readiness or failure, for the launching `start` command. */
	report(message: { ready: true } | { error: string }): void;
	/** Called after each unexpected exit, before the restart delay. */
	onRestart?(restarts: number, exit: RuntimeExit): void;
	/** Supervisor termination; the running runtime gets SIGTERM and is not restarted. */
	signal: AbortSignal;
	now?: () => number;
	restartBaseMs?: number;
	restartMaxMs?: number;
	/** A runtime that ran this long before exiting restarts the backoff from the base delay. */
	healthyRunMs?: number;
	/** How often a restart delay re-checks for an operator stop. */
	stopCheckMs?: number;
}

/**
 * Keep one autonomous runtime alive. A clean exit (code 0: stop or termination) ends supervision; a crash or
 * failed restart is retried with exponential backoff. Only the first start is reported to the launcher, so a
 * configuration error still fails `start` instead of looping.
 */
export async function superviseRuntime(options: SuperviseOptions): Promise<void> {
	const now = options.now ?? Date.now;
	const base = options.restartBaseMs ?? 5_000;
	const max = options.restartMaxMs ?? 300_000;
	const healthyRunMs = options.healthyRunMs ?? 600_000;
	const stopCheckMs = options.stopCheckMs ?? 1_000;
	let first = true;
	let failures = 0;
	let restarts = 0;
	while (!options.signal.aborted) {
		const child = options.spawnRuntime();
		const startedAt = now();
		child.stdout?.on("data", (chunk: Uint8Array) => options.log.write(chunk));
		child.stderr?.on("data", (chunk: Uint8Array) => options.log.write(chunk));
		let ready = false;
		child.on("message", (message) => {
			if (ready || !message || typeof message !== "object" || !("ready" in message) || message.ready !== true)
				return;
			ready = true;
			if (first) options.report({ ready: true });
		});
		const terminate = (): void => {
			child.kill("SIGTERM");
		};
		options.signal.addEventListener("abort", terminate, { once: true });
		const exit = await new Promise<RuntimeExit>((resolveExit) => {
			child.once("exit", (code, signal) => resolveExit({ at: now(), code, signal }));
			child.once("error", (error) => {
				options.log.write(`[supervisor] runtime process error: ${error.message}\n`);
			});
		});
		options.signal.removeEventListener("abort", terminate);
		if (first && !ready) {
			options.report({ error: `exit ${exit.code ?? exit.signal}` });
			return;
		}
		first = false;
		if (options.signal.aborted || exit.code === 0 || options.stopRequested()) return;
		failures = exit.at - startedAt >= healthyRunMs ? 1 : failures + 1;
		restarts++;
		const delay = Math.min(max, base * 2 ** Math.min(failures - 1, 30));
		options.log.write(
			`[supervisor] ${new Date(exit.at).toISOString()} runtime exited (${exit.code ?? exit.signal}); restart ${restarts} in ${delay} ms\n`,
		);
		options.onRestart?.(restarts, exit);
		for (let waited = 0; waited < delay && !options.signal.aborted; waited += stopCheckMs) {
			if (options.stopRequested()) return;
			await new Promise<void>((done) => {
				const timer = setTimeout(done, Math.min(stopCheckMs, delay - waited));
				options.signal.addEventListener(
					"abort",
					() => {
						clearTimeout(timer);
						done();
					},
					{ once: true },
				);
			});
		}
		if (options.stopRequested()) return;
	}
}

export interface ServiceDefinitionInput {
	platform: NodeJS.Platform;
	nodePath: string;
	execArgv: readonly string[];
	cliPath: string;
	agentDir: string;
}

function shellQuote(value: string): string {
	return /^[A-Za-z0-9_./:=@%+-]+$/.test(value) ? value : `"${value.replace(/(["\\$`])/g, "\\$1")}"`;
}

function xmlEscape(value: string): string {
	return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * A boot service definition for the foreground `--autonomous run` mode. The operating system restarts it after
 * failures and at boot; a clean operator stop exits 0 and is not restarted.
 */
export function autonomousServiceDefinition(input: ServiceDefinitionInput): string {
	const dataDir = dirname(input.agentDir);
	const command = [input.nodePath, ...input.execArgv, resolve(input.cliPath), "--autonomous", "run"];
	if (input.platform === "linux") {
		return `# Save as ~/.config/systemd/user/ti-autonomous.service, then run:
#   systemctl --user daemon-reload && systemctl --user enable --now ti-autonomous
#   loginctl enable-linger "$USER"    # keep running without an open login session
# Model API keys from your shell profile are not visible to systemd: use Ti's login, or add
# Environment= / EnvironmentFile= lines (and proxy variables) below. Logs: journalctl --user -u ti-autonomous
[Unit]
Description=Ti autonomous Paper runtime
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
Environment=TI_DATA_DIR=${shellQuote(dataDir)}
ExecStart=${command.map(shellQuote).join(" ")}
Restart=on-failure
RestartSec=15
UMask=0077

[Install]
WantedBy=default.target
`;
	}
	if (input.platform === "darwin") {
		const args = command.map((value) => `\t\t<string>${xmlEscape(value)}</string>`).join("\n");
		return `<?xml version="1.0" encoding="UTF-8"?>
<!-- Save as ~/Library/LaunchAgents/ai.ti.autonomous.plist, then run:
       launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/ai.ti.autonomous.plist
     Model API keys from your shell profile are not visible to launchd: use Ti's login, or add them under
     EnvironmentVariables. -->
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>ai.ti.autonomous</string>
	<key>ProgramArguments</key>
	<array>
${args}
	</array>
	<key>EnvironmentVariables</key>
	<dict>
		<key>TI_DATA_DIR</key>
		<string>${xmlEscape(dataDir)}</string>
	</dict>
	<key>RunAtLoad</key>
	<true/>
	<key>KeepAlive</key>
	<dict>
		<key>SuccessfulExit</key>
		<false/>
	</dict>
	<key>ThrottleInterval</key>
	<integer>15</integer>
	<key>StandardOutPath</key>
	<string>${xmlEscape(`${input.agentDir}/autonomous-service.log`)}</string>
	<key>StandardErrorPath</key>
	<string>${xmlEscape(`${input.agentDir}/autonomous-service.log`)}</string>
</dict>
</plist>
`;
	}
	const start = [input.nodePath, ...input.execArgv, resolve(input.cliPath), "--autonomous", "start"]
		.map((value) => `\\"${value}\\"`)
		.join(" ");
	return `Windows has no service definition here. \`ti --autonomous start\` already restarts the runtime after
crashes; to start it at logon, create a scheduled task (TI_DATA_DIR must be set for your user):
  schtasks /Create /SC ONLOGON /TN "Ti autonomous" /TR "${start}"
`;
}
