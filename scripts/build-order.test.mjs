import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const rootPackage = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const tradingAgentPackage = JSON.parse(
	readFileSync(new URL("../packages/trading-agent/package.json", import.meta.url), "utf8"),
);

function packageBuildIndex(script, packageName) {
	return script.indexOf(`cd ../${packageName} && npm run build`);
}

test("root builds triggers before trading-agent", () => {
	assert.ok(tradingAgentPackage.dependencies["@nikopack/ti-triggers"]);

	for (const scriptName of ["build", "build:trading"]) {
		const script = rootPackage.scripts[scriptName];
		const triggersIndex = packageBuildIndex(script, "triggers");
		const tradingAgentIndex = packageBuildIndex(script, "trading-agent");

		assert.notEqual(triggersIndex, -1, `${scriptName} must build triggers`);
		assert.notEqual(tradingAgentIndex, -1, `${scriptName} must build trading-agent`);
		assert.ok(triggersIndex < tradingAgentIndex, `${scriptName} must build triggers before trading-agent`);
	}
});

test("root builds the pi fork before bundling it into trading-agent", () => {
	assert.equal(tradingAgentPackage.bin.ti, "dist/bundle/cli.js");

	// Each pi package builds after the workspace packages it imports types from.
	const forkPackages = ["telemetry", "schema", "tui", "codemode", "mcp", "ai", "agent", "coding-agent"];
	for (const scriptName of ["build", "build:trading"]) {
		const script = rootPackage.scripts[scriptName];
		const tradingAgentIndex = packageBuildIndex(script, "trading-agent");
		let previousIndex = -1;
		for (const forkPackage of forkPackages) {
			const forkIndex =
				forkPackage === forkPackages[0]
					? script.indexOf(`cd packages/${forkPackage} && npm run build`)
					: packageBuildIndex(script, forkPackage);
			assert.notEqual(forkIndex, -1, `${scriptName} must build ${forkPackage}`);
			assert.ok(forkIndex > previousIndex, `${scriptName} must build ${forkPackage} after its dependencies`);
			assert.ok(forkIndex < tradingAgentIndex, `${scriptName} must build ${forkPackage} before trading-agent`);
			previousIndex = forkIndex;
		}
	}
});
