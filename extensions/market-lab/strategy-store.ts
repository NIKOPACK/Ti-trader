import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { type CustomStrategy, validateCustomStrategy } from "./custom-strategies.ts";

export const MAX_SAVED_STRATEGIES = 50;
const STORE_VERSION = 1;

interface StoreFile {
	version: typeof STORE_VERSION;
	strategies: CustomStrategy[];
}

/** Saved strategies live in the agent directory, so every session and project sees the same definitions. */
export function defaultStrategyStorePath(): string {
	return join(getAgentDir(), "market-lab", "strategies.json");
}

/** Saved rule strategies in one JSON file. Writes replace the file atomically and keep it private. */
export class StrategyStore {
	readonly path: string;

	constructor(path: string = defaultStrategyStorePath()) {
		this.path = path;
	}

	list(): CustomStrategy[] {
		if (!existsSync(this.path)) return [];
		let parsed: unknown;
		try {
			parsed = JSON.parse(readFileSync(this.path, "utf8"));
		} catch (error) {
			throw new Error(
				`Saved strategies file is unreadable (${this.path}): ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		if (
			typeof parsed !== "object" ||
			parsed === null ||
			(parsed as { version?: unknown }).version !== STORE_VERSION ||
			!Array.isArray((parsed as { strategies?: unknown }).strategies)
		) {
			throw new Error(`Saved strategies file has an unsupported format: ${this.path}`);
		}
		return (parsed as StoreFile).strategies.map((strategy) => validateCustomStrategy(strategy));
	}

	get(name: string): CustomStrategy | undefined {
		return this.list().find((strategy) => strategy.name === name);
	}

	/** Create or replace a strategy by name. */
	save(input: unknown): { strategy: CustomStrategy; replaced: boolean } {
		const strategy = validateCustomStrategy(input);
		const strategies = this.list();
		const index = strategies.findIndex((existing) => existing.name === strategy.name);
		if (index < 0 && strategies.length >= MAX_SAVED_STRATEGIES) {
			throw new Error(`At most ${MAX_SAVED_STRATEGIES} strategies can be saved; delete one first`);
		}
		if (index < 0) strategies.push(strategy);
		else strategies[index] = strategy;
		this.write(strategies);
		return { strategy, replaced: index >= 0 };
	}

	delete(name: string): boolean {
		const strategies = this.list();
		const remaining = strategies.filter((strategy) => strategy.name !== name);
		if (remaining.length === strategies.length) return false;
		this.write(remaining);
		return true;
	}

	private write(strategies: CustomStrategy[]): void {
		const directory = dirname(this.path);
		mkdirSync(directory, { recursive: true, mode: 0o700 });
		const temporaryPath = `${this.path}.${process.pid}.${randomUUID()}.tmp`;
		const file: StoreFile = { version: STORE_VERSION, strategies };
		try {
			writeFileSync(temporaryPath, `${JSON.stringify(file, null, 2)}\n`, {
				encoding: "utf8",
				flag: "wx",
				mode: 0o600,
			});
			chmodSync(temporaryPath, 0o600);
			renameSync(temporaryPath, this.path);
		} finally {
			rmSync(temporaryPath, { force: true });
		}
	}
}
