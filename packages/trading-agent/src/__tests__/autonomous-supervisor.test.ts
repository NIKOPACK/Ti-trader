import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseTradingArgs } from "../args.ts";
import {
	autonomousServiceDefinition,
	RotatingLog,
	type RuntimeProcess,
	superviseRuntime,
} from "../autonomous/supervisor.ts";

let directory: string;
beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "ti-supervisor-"));
});
afterEach(() => {
	rmSync(directory, { recursive: true, force: true });
});

/** A fake `--autonomous run` process: `ready()` and `exit()` script its lifecycle. */
class FakeRuntime extends EventEmitter implements RuntimeProcess {
	readonly stdout = new PassThrough();
	readonly stderr = new PassThrough();
	readonly kill = vi.fn((signal?: NodeJS.Signals) => {
		setImmediate(() => this.emit("exit", null, signal ?? "SIGTERM"));
		return true;
	});
	ready(): void {
		this.emit("message", { ready: true });
	}
	exit(code: number): void {
		this.emit("exit", code, null);
	}
}

function runtimes(script: Array<(runtime: FakeRuntime) => void>) {
	const spawned: FakeRuntime[] = [];
	const spawnRuntime = vi.fn(() => {
		const runtime = new FakeRuntime();
		spawned.push(runtime);
		const step = script[spawned.length - 1];
		setImmediate(() => step?.(runtime));
		return runtime;
	});
	return { spawned, spawnRuntime };
}

describe("rotating autonomous log", () => {
	it("moves full logs to numbered files and drops the oldest", () => {
		const path = join(directory, "autonomous.log");
		const log = new RotatingLog(path, 10, 2);
		log.write("12345678");
		log.write("abcd");
		log.write("efghijklmn");
		expect(readFileSync(path, "utf8")).toBe("efghijklmn");
		expect(readFileSync(`${path}.1`, "utf8")).toBe("abcd");
		expect(readFileSync(`${path}.2`, "utf8")).toBe("12345678");
		log.write("z");
		expect(readFileSync(`${path}.2`, "utf8")).toBe("abcd");
		expect(existsSync(`${path}.3`)).toBe(false);
		log.close();
	});
});

describe("autonomous runtime supervisor", () => {
	const base = { stopCheckMs: 2, restartBaseMs: 5, restartMaxMs: 20 };

	it("restarts a crashed runtime with growing backoff and stops on a clean exit", async () => {
		const { spawnRuntime } = runtimes([
			(runtime) => {
				runtime.ready();
				runtime.stdout.write("first runtime output\n");
				runtime.exit(1);
			},
			(runtime) => runtime.exit(1),
			(runtime) => runtime.exit(1),
			(runtime) => {
				runtime.ready();
				runtime.exit(0);
			},
		]);
		const report = vi.fn();
		const onRestart = vi.fn();
		const lines: string[] = [];
		await superviseRuntime({
			...base,
			spawnRuntime,
			stopRequested: () => false,
			log: { write: (chunk) => lines.push(chunk.toString()) },
			report,
			onRestart,
			signal: new AbortController().signal,
		});
		expect(spawnRuntime).toHaveBeenCalledTimes(4);
		expect(report).toHaveBeenCalledTimes(1);
		expect(report).toHaveBeenCalledWith({ ready: true });
		expect(onRestart.mock.calls.map(([restarts]) => restarts)).toEqual([1, 2, 3]);
		const delays = lines.filter((line) => line.includes("restart")).map((line) => line.match(/in (\d+) ms/)?.[1]);
		expect(delays).toEqual(["5", "10", "20"]);
		expect(lines.join("")).toContain("first runtime output");
	});

	it("reports a failed first start instead of retrying a broken configuration", async () => {
		const { spawnRuntime } = runtimes([(runtime) => runtime.exit(1)]);
		const report = vi.fn();
		await superviseRuntime({
			...base,
			spawnRuntime,
			stopRequested: () => false,
			log: { write: () => {} },
			report,
			signal: new AbortController().signal,
		});
		expect(spawnRuntime).toHaveBeenCalledTimes(1);
		expect(report).toHaveBeenCalledWith({ error: "exit 1" });
	});

	it("does not restart after an operator stop recorded during the backoff", async () => {
		let stopped = false;
		const { spawnRuntime } = runtimes([
			(runtime) => {
				runtime.ready();
				runtime.exit(1);
				setTimeout(() => {
					stopped = true;
				}, 1);
			},
		]);
		await superviseRuntime({
			...base,
			restartBaseMs: 200,
			spawnRuntime,
			stopRequested: () => stopped,
			log: { write: () => {} },
			report: () => {},
			signal: new AbortController().signal,
		});
		expect(spawnRuntime).toHaveBeenCalledTimes(1);
	});

	it("terminates the runtime and stops when the supervisor is terminated", async () => {
		const controller = new AbortController();
		const { spawned, spawnRuntime } = runtimes([
			(runtime) => {
				runtime.ready();
				controller.abort();
			},
		]);
		await superviseRuntime({
			...base,
			spawnRuntime,
			stopRequested: () => false,
			log: { write: () => {} },
			report: () => {},
			signal: controller.signal,
		});
		expect(spawned[0]?.kill).toHaveBeenCalledWith("SIGTERM");
		expect(spawnRuntime).toHaveBeenCalledTimes(1);
	});

	it("restarts the backoff after a long healthy run", async () => {
		let time = 0;
		const { spawnRuntime } = runtimes([
			(runtime) => {
				runtime.ready();
				runtime.exit(1);
			},
			(runtime) => {
				time += 1_000;
				runtime.exit(1);
			},
			(runtime) => runtime.exit(0),
		]);
		const lines: string[] = [];
		await superviseRuntime({
			...base,
			healthyRunMs: 1_000,
			now: () => time,
			spawnRuntime,
			stopRequested: () => false,
			log: { write: (chunk) => lines.push(chunk.toString()) },
			report: () => {},
			signal: new AbortController().signal,
		});
		const delays = lines.filter((line) => line.includes("restart")).map((line) => line.match(/in (\d+) ms/)?.[1]);
		expect(delays).toEqual(["5", "5"]);
	});
});

describe("autonomous boot services", () => {
	const input = {
		nodePath: "/usr/bin/node",
		execArgv: [],
		cliPath: "/opt/ti/dist/bundle/cli.js",
		agentDir: "/home/trader/ti data/agent",
	};

	it("runs the foreground runtime under systemd and launchd and keeps the data directory", () => {
		const systemd = autonomousServiceDefinition({ ...input, platform: "linux" });
		expect(systemd).toContain("ExecStart=/usr/bin/node /opt/ti/dist/bundle/cli.js --autonomous run");
		expect(systemd).toContain('Environment=TI_DATA_DIR="/home/trader/ti data"');
		expect(systemd).toContain("Restart=on-failure");
		const launchd = autonomousServiceDefinition({ ...input, platform: "darwin" });
		expect(launchd).toContain("<string>--autonomous</string>");
		expect(launchd).toContain("<string>/home/trader/ti data</string>");
		expect(launchd).toContain("<key>SuccessfulExit</key>");
		expect(autonomousServiceDefinition({ ...input, platform: "win32" })).toContain("schtasks /Create /SC ONLOGON");
	});

	it("accepts the service and internal supervise commands", () => {
		expect(parseTradingArgs(["--autonomous", "service"]).autonomous).toBe("service");
		expect(parseTradingArgs(["--autonomous", "supervise"]).autonomous).toBe("supervise");
		expect(() => parseTradingArgs(["--autonomous", "bogus"])).toThrow("start|run|service");
	});
});
