#!/usr/bin/env node

// Bundle ti-trader's CLI and library entry together with this repository's pi
// fork. The published package must not resolve @earendil-works/* from npm: the
// upstream 0.84.3 release lacks Ti's interactive-mode options and hardening.
//
// Every output lands flat in dist/bundle/. Code that resolves a sibling file
// from import.meta.url (the autonomous model worker, the image resize worker,
// lazy provider modules) then finds it whichever chunk the code ended up in.

import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, "..");
const agentDir = join(repoRoot, "packages", "trading-agent");
const agentDistDir = join(agentDir, "dist");
const bundleDir = join(agentDistDir, "bundle");
const codingAgentDistDir = join(repoRoot, "packages", "coding-agent", "dist");
const aiDistDir = join(repoRoot, "packages", "ai", "dist");
const banner = {
	js: 'import { createRequire as __tiCreateRequire } from "node:module"; const require = __tiCreateRequire(import.meta.url);',
};

/** Resolved from ti-trader's own dependencies at runtime. */
const runtimeExternalPackages = [
	// Ti's trading packages are published separately and pinned exactly (risk -> engine -> triggers -> ti-trader).
	"@nikopack/ti-trading-engine",
	"@nikopack/ti-trading-risk",
	"@nikopack/ti-triggers",
	// Packaged extensions also import undici at runtime; ship one installed copy instead of a second inlined one.
	"undici",
	// Same runtime externals as the pi fork's own Node bundle.
	"@silvia-odwyer/photon-node",
	"jiti",
];
/**
 * Loaded inside try/catch and resolved at runtime when installed: native ws
 * accelerators, debug coloring, and kerberos for Negotiate proxy auth. They are
 * external even when a workspace dependency installs them, so the bundle never
 * inlines native-addon loaders.
 */
const optionalExternalPackages = ["bufferutil", "utf-8-validate", "supports-color", "kerberos"];

const lazyJitiPlugin = {
	name: "lazy-jiti-transform",
	setup(builder) {
		builder.onResolve({ filter: /^jiti\/static$/ }, () => ({ namespace: "lazy-jiti", path: "jiti/static" }));
		builder.onLoad({ filter: /.*/, namespace: "lazy-jiti" }, () => ({
			contents: `
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
let createJitiImpl;

export function createJiti(...args) {
	createJitiImpl ??= require("jiti").createJiti;
	return createJitiImpl(...args);
}
`,
			loader: "js",
		}));
	},
};

function commonBuildOptions() {
	return {
		absWorkingDir: repoRoot,
		banner,
		bundle: true,
		// Extensions then receive the bundled pi modules through jiti virtual modules.
		define: { PI_BUNDLED_NODE: "true" },
		external: [...runtimeExternalPackages, ...optionalExternalPackages],
		format: "esm",
		legalComments: "none",
		logLevel: "warning",
		metafile: true,
		minifySyntax: true,
		minifyWhitespace: true,
		platform: "node",
		plugins: [lazyJitiPlugin],
		sourcemap: false,
		target: "node22.19",
		// Bundle compiled output exactly as an installed package resolves it.
		tsconfigRaw: { compilerOptions: {} },
	};
}

function packageName(specifier) {
	const parts = specifier.split("/");
	return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
}

function validateExternalImports(metafiles) {
	const unexpected = new Set();
	// jiti is required lazily through createRequire, which the metafile does not record.
	const required = new Set(["jiti"]);
	for (const metafile of metafiles) {
		for (const [inputPath, input] of Object.entries(metafile.inputs)) {
			for (const imported of input.imports) {
				if (!imported.external || isBuiltin(imported.path)) continue;
				const name = packageName(imported.path);
				if (runtimeExternalPackages.includes(name)) required.add(name);
				else if (!optionalExternalPackages.includes(name)) unexpected.add(`${imported.path} (from ${inputPath})`);
			}
		}
	}
	if (unexpected.size > 0) {
		throw new Error(`Bundle left unexpected external imports: ${[...unexpected].sort().join(", ")}`);
	}
	const manifest = JSON.parse(readFileSync(join(agentDir, "package.json"), "utf8"));
	const undeclared = [...required].filter((name) => manifest.dependencies?.[name] === undefined);
	if (undeclared.length > 0) {
		throw new Error(`Bundle imports packages ti-trader does not depend on: ${undeclared.sort().join(", ")}`);
	}
}

function bundledPiInputs(metafiles) {
	const fork = new Set();
	for (const metafile of metafiles) {
		for (const path of Object.keys(metafile.inputs)) {
			const match = /^packages\/(ai|agent|coding-agent|tui|telemetry|protocol|client)\/dist\//.exec(path);
			if (match) fork.add(match[1]);
			if (path.includes("node_modules/@earendil-works/"))
				throw new Error(`Bundle resolved published pi code instead of the workspace fork: ${path}`);
		}
	}
	return fork;
}

function findContainingOutput(metafile, inputSuffix) {
	for (const [outputPath, output] of Object.entries(metafile.outputs)) {
		if (Object.keys(output.inputs).some((inputPath) => inputPath.replaceAll("\\", "/").endsWith(inputSuffix))) {
			return resolve(repoRoot, outputPath);
		}
	}
	throw new Error(`Could not locate bundled output containing ${inputSuffix}`);
}

function copyForkAssets() {
	// The fork resolves these relative to the package that runs it: ti-trader/dist/.
	for (const relativeDir of ["modes/interactive/theme", "modes/interactive/assets", "core/export-html"]) {
		const source = join(codingAgentDistDir, relativeDir);
		if (!existsSync(source)) throw new Error(`Missing pi fork asset directory: ${relative(repoRoot, source)}`);
		const target = join(agentDistDir, relativeDir);
		rmSync(target, { force: true, recursive: true });
		mkdirSync(dirname(target), { recursive: true });
		cpSync(source, target, {
			recursive: true,
			// Compiled modules for these directories are bundled; ship only templates, styles and images.
			filter: (path) => !/\.(?:js|ts|map)$/.test(path) || path.includes("/vendor/") || path.endsWith("template.js"),
		});
	}
}

for (const entry of [
	join(agentDistDir, "cli.js"),
	join(agentDistDir, "index.js"),
	join(agentDistDir, "autonomous", "worker.js"),
	join(codingAgentDistDir, "cli.js"),
	join(codingAgentDistDir, "utils", "image-resize-worker.js"),
	join(aiDistDir, "api", "bedrock-converse-stream.js"),
	join(aiDistDir, "auth", "oauth", "anthropic.js"),
]) {
	if (!existsSync(entry)) {
		throw new Error(`Bundle input is missing: ${relative(repoRoot, entry)}. Build the workspace packages first.`);
	}
}

rmSync(bundleDir, { force: true, recursive: true });
mkdirSync(bundleDir, { recursive: true });

const mainResult = await build({
	...commonBuildOptions(),
	entryNames: "[name]",
	entryPoints: {
		cli: join(agentDistDir, "cli.js"),
		index: join(agentDistDir, "index.js"),
		// Forked by ModelProcess as ./worker.js.
		worker: join(agentDistDir, "autonomous", "worker.js"),
		// The subagent extension runs isolated research children with the bundled pi CLI.
		"pi-cli": join(codingAgentDistDir, "cli.js"),
	},
	outdir: bundleDir,
	chunkNames: "[name]-[hash]",
	splitting: true,
});

for (const input of [
	"packages/ai/dist/api/bedrock-converse-stream.lazy.js",
	"packages/ai/dist/auth/oauth/load.js",
	"packages/coding-agent/dist/utils/image-resize.js",
	"packages/trading-agent/dist/autonomous/model-process.js",
]) {
	if (dirname(findContainingOutput(mainResult.metafile, input)) !== bundleDir) {
		throw new Error(`${input} was not emitted beside the files it resolves at runtime`);
	}
}

// Reached through variable-specifier imports or a worker URL: emit one
// self-contained file per implementation beside the code that resolves it.
const lazyResult = await build({
	...commonBuildOptions(),
	entryNames: "[name]",
	entryPoints: {
		anthropic: join(aiDistDir, "auth", "oauth", "anthropic.js"),
		"bedrock-converse-stream": join(aiDistDir, "api", "bedrock-converse-stream.js"),
		"github-copilot": join(aiDistDir, "auth", "oauth", "github-copilot.js"),
		"image-resize-worker": join(codingAgentDistDir, "utils", "image-resize-worker.js"),
		"kimi-coding": join(aiDistDir, "auth", "oauth", "kimi-coding.js"),
		"openai-codex": join(aiDistDir, "auth", "oauth", "openai-codex.js"),
		openrouter: join(aiDistDir, "auth", "oauth", "openrouter.js"),
		radius: join(aiDistDir, "auth", "oauth", "radius.js"),
		xai: join(aiDistDir, "auth", "oauth", "xai.js"),
	},
	outdir: bundleDir,
	splitting: false,
});

validateExternalImports([mainResult.metafile, lazyResult.metafile]);
const fork = bundledPiInputs([mainResult.metafile]);
for (const required of ["ai", "agent", "coding-agent", "tui"]) {
	if (!fork.has(required)) throw new Error(`Bundle does not contain the workspace pi ${required} package`);
}
copyForkAssets();
chmodSync(join(bundleDir, "cli.js"), 0o755);
chmodSync(join(bundleDir, "pi-cli.js"), 0o755);

const files = readdirSync(bundleDir).filter((name) => name.endsWith(".js")).length;
const bytes = [mainResult.metafile, lazyResult.metafile].reduce(
	(total, metafile) => total + Object.values(metafile.outputs).reduce((sum, output) => sum + output.bytes, 0),
	0,
);
console.log(`Built ${relative(repoRoot, bundleDir)} (${files} files, ${(bytes / (1024 * 1024)).toFixed(1)} MiB)`);
