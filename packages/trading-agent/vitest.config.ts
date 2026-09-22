import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const tuiSourceIndex = fileURLToPath(new URL("../tui/src/index.ts", import.meta.url));
const engineSourceIndex = fileURLToPath(new URL("../trading-engine/src/index.ts", import.meta.url));
const riskSourceIndex = fileURLToPath(new URL("../trading-risk/src/index.ts", import.meta.url));
const triggersSourceIndex = fileURLToPath(new URL("../triggers/src/index.ts", import.meta.url));
const engineRequire = createRequire(new URL("../trading-engine/package.json", import.meta.url));
// CCXT belongs to the engine, not this package. Mocks and source imports must resolve the same module.
const ccxtSource = resolve(dirname(engineRequire.resolve("ccxt")), "../js/ccxt.js");

// Vitest resolves externalized bare Node built-ins relative to the workspace
// package. Keep the test boundary equivalent to Node's runtime resolver.
const nodeBuiltinAliases = [
	"child_process",
	"fs",
	"fs/promises",
	"os",
	"path",
	"stream",
	"stream/promises",
].map((name) => ({ find: name, replacement: `node:${name}` }));

export default defineConfig({
	server: {
		deps: { inline: [/^@nikopack\/ti-trading-risk$/] },
	},
	resolve: {
		alias: [
			{ find: /^ccxt$/, replacement: ccxtSource },
			{ find: /^@earendil-works\/pi-tui$/, replacement: tuiSourceIndex },
			{ find: /^@nikopack\/ti-trading-engine$/, replacement: engineSourceIndex },
			{ find: /^@nikopack\/ti-trading-risk$/, replacement: riskSourceIndex },
			{ find: /^@nikopack\/ti-triggers$/, replacement: triggersSourceIndex },
			...nodeBuiltinAliases,
		],
	},
});
