import { chmodSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
	errorMessage,
	readJsonFile as readPersistedJson,
	writeJsonFile as writePersistedJson,
	writeJsonFileDurable as writePersistedJsonDurable,
} from "@nikopack/ti-trading-engine";

export const APP_NAME = "ti";
/** Ti owns a separate home from pi so both applications can be installed together. */
export const CONFIG_DIR_NAME = ".ti-trader";
export interface TradingStoragePaths {
	configDir: string;
	agentDir: string;
	tradingConfigPath: string;
	tradingStatePath: string;
	keysPath: string;
	paperDir: string;
}

/**
 * Resolve all Ti-owned files from one directory so tests and smoke checks never
 * need to write into the developer's real home directory.
 *
 * TI_DATA_DIR is intentionally a path override, not a fallback: an invalid or
 * unwritable directory still fails at the first file operation.
 */
export function getTradingStoragePaths(
	rootDir = process.env.TI_DATA_DIR?.trim() || join(homedir(), CONFIG_DIR_NAME),
): TradingStoragePaths {
	const configDir = resolve(rootDir);
	const agentDir = join(configDir, "agent");
	return {
		configDir,
		agentDir,
		tradingConfigPath: join(agentDir, "trading.json"),
		tradingStatePath: join(agentDir, "trading-state.json"),
		keysPath: join(agentDir, "keys.json"),
		paperDir: join(agentDir, "paper"),
	};
}

const STORAGE_PATHS = getTradingStoragePaths();
export const CONFIG_DIR = STORAGE_PATHS.configDir;
export const AGENT_DIR = STORAGE_PATHS.agentDir;
export const TRADING_CONFIG_PATH = STORAGE_PATHS.tradingConfigPath;
export const TRADING_STATE_PATH = STORAGE_PATHS.tradingStatePath;
export const KEYS_PATH = STORAGE_PATHS.keysPath;
export const PAPER_DIR = STORAGE_PATHS.paperDir;

/**
 * The agent dir holds keys, sessions and account state. Keep it owner-only,
 * including a directory created by an older version with the default umask.
 */
export function ensureAgentDir(): void {
	mkdirSync(PAPER_DIR, { recursive: true, mode: 0o700 });
	chmodSync(AGENT_DIR, 0o700);
}

export function readJsonFile<T>(path: string): T | undefined {
	try {
		return readPersistedJson(path) as T | undefined;
	} catch (error) {
		throw new Error(`Invalid JSON in ${path}: ${errorMessage(error)}`);
	}
}

export function writeJsonFile(path: string, data: unknown, mode?: number): void {
	writePersistedJson(path, data, mode ?? 0o600);
}

export function writeJsonFileDurable(path: string, data: unknown, mode?: number): void {
	writePersistedJsonDurable(path, data, mode ?? 0o600);
}
