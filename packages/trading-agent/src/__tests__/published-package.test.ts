import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PACKAGE_DIR } from "../config.ts";

interface Manifest {
	main?: string;
	bin?: Record<string, string>;
	exports?: Record<string, { import?: string }>;
	piConfig?: unknown;
	dependencies?: Record<string, string>;
	optionalDependencies?: Record<string, string>;
	peerDependencies?: Record<string, string>;
}

const manifest = JSON.parse(readFileSync(join(PACKAGE_DIR, "package.json"), "utf8")) as Manifest;

describe("published ti-trader package", () => {
	it("runs the bundled pi fork instead of resolving pi from npm", () => {
		// The upstream npm release lacks the fork's interactive-mode options and hardening.
		const installed = [manifest.dependencies, manifest.optionalDependencies, manifest.peerDependencies].flatMap(
			(dependencies) => Object.keys(dependencies ?? {}),
		);
		expect(installed.filter((name) => name.startsWith("@earendil-works/"))).toEqual([]);
		expect(manifest.bin).toEqual({ ti: "dist/bundle/cli.js" });
		expect(manifest.main).toBe("./dist/bundle/index.js");
		expect(manifest.exports?.["."]?.import).toBe("./dist/bundle/index.js");
	});

	it("gives the bundled fork Ti's own name and data directory", () => {
		// The fork reads piConfig from the package that runs it: TI_CODING_AGENT_DIR and ~/.ti-trader, never ~/.pi.
		expect(manifest.piConfig).toEqual({ name: "ti", configDir: ".ti-trader" });
	});
});
