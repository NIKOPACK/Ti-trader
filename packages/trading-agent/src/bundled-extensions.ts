import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { PACKAGE_DIR } from "./config.ts";

/** Source runs (tsx, vitest) load extensions/<name>/ even when a stale dist/ exists. */
const RUNNING_FROM_SOURCE = import.meta.url.endsWith(".ts");
const DEFAULT_ZHIHU_ACCESS_SECRET_PATH = join(homedir(), ".ti-trader", "agent", "zhihu-access-secret");

function resolveBundledExtension(extensionName: string): string {
	// Built code runs from dist/ or dist/bundle/; both ship extensions in dist/<name>/.
	const distDir = join(PACKAGE_DIR, "dist", extensionName);
	if (!RUNNING_FROM_SOURCE && existsSync(join(distDir, "index.js"))) return distDir;
	const sourceDir = join(PACKAGE_DIR, "..", "..", "extensions", extensionName);
	if (existsSync(join(sourceDir, "index.ts"))) return sourceDir;
	throw new Error(
		`Bundled ${extensionName} extension is missing. Rebuild ti-trader or pass --extension ./extensions/${extensionName}`,
	);
}

function envHasNonEmptyValue(name: string): boolean {
	return Boolean(process.env[name]?.trim());
}

function envIsTruthyFlag(name: string): boolean {
	const value = process.env[name]?.trim().toLowerCase();
	return value === "1" || value === "true" || value === "yes";
}

function zhihuAccessSecretPath(): string {
	return process.env.TI_ZHIHU_ACCESS_SECRET_FILE?.trim() || DEFAULT_ZHIHU_ACCESS_SECRET_PATH;
}

function hasZhihuAccessSecret(): boolean {
	if (envHasNonEmptyValue("ZHIHU_ACCESS_SECRET")) return true;
	const path = zhihuAccessSecretPath();
	if (!existsSync(path)) return false;
	try {
		return readFileSync(path, "utf8").trim().length > 0;
	} catch {
		return false;
	}
}

/** Resolve the bundled market-lab extension directory. */
export function resolveBundledMarketLabExtension(): string {
	return resolveBundledExtension("market-lab");
}

/** Resolve the bundled web-search extension directory. */
export function resolveBundledWebSearchExtension(): string {
	return resolveBundledExtension("web-search");
}

/** Resolve the bundled zhihu-research extension directory. */
export function resolveBundledZhihuResearchExtension(): string {
	return resolveBundledExtension("zhihu-research");
}

/** Resolve the bundled market-research extension directory. */
export function resolveBundledMarketResearchExtension(): string {
	return resolveBundledExtension("market-research");
}

/** Resolve the bundled subagent extension directory. */
export function resolveBundledSubagentExtension(): string {
	return resolveBundledExtension("subagent");
}

/** Resolve the bundled freqtrade extension directory. */
export function resolveBundledFreqtradeExtension(): string {
	return resolveBundledExtension("freqtrade");
}

/**
 * Extra bundled extension directories to auto-load when their opt-in
 * credentials or flags are present. Does not include market-lab.
 */
export function resolveOptionalBundledExtensionPaths(): string[] {
	const paths: string[] = [];
	if (envHasNonEmptyValue("TAVILY_API_KEY")) {
		paths.push(resolveBundledWebSearchExtension());
	}
	if (hasZhihuAccessSecret()) {
		paths.push(resolveBundledZhihuResearchExtension());
	}
	if (envIsTruthyFlag("TI_MARKET_RESEARCH")) {
		paths.push(resolveBundledMarketResearchExtension());
	}
	if (envIsTruthyFlag("TI_SUBAGENT")) {
		paths.push(resolveBundledSubagentExtension());
	}
	if (envHasNonEmptyValue("TI_FREQTRADE_URL")) {
		paths.push(resolveBundledFreqtradeExtension());
	}
	return paths;
}

/**
 * Tool names the optional bundled extensions register when their opt-in
 * credentials or flags are present. Used for the startup prompt only;
 * each agent turn rebuilds from the session's active tools.
 */
export function optionalBundledResearchToolNames(): string[] {
	const names: string[] = [];
	if (envHasNonEmptyValue("TAVILY_API_KEY")) {
		names.push("web_search", "fetch_source");
	}
	if (hasZhihuAccessSecret()) {
		names.push("zhihu_global_search");
	}
	if (envIsTruthyFlag("TI_MARKET_RESEARCH")) {
		names.push("market_research");
	}
	if (envIsTruthyFlag("TI_SUBAGENT")) {
		names.push("subagent", "subagent_agents", "subagent_sessions", "subagent_evidence");
	}
	if (envHasNonEmptyValue("TI_FREQTRADE_URL")) {
		names.push("freqtrade_status", "freqtrade_backtest", "freqtrade_signals");
	}
	return names;
}
