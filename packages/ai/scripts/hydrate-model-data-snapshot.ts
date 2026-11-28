#!/usr/bin/env node

// Hydrate src/providers/data from the published pi-ai release that matches these sources, so builds and
// tests do not depend on live provider catalogs. The tarball must match its npm registry integrity.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readModelDataStructure, validateModelDataDirectory } from "./model-data.ts";

const SNAPSHOT_VERSION = "1.7.0";
const SNAPSHOT_URL = `https://registry.npmjs.org/@earendil-works/pi-ai/-/pi-ai-${SNAPSHOT_VERSION}.tgz`;
const SNAPSHOT_SHA512 = "iKryMlUYniwWbU7YU0uS7W0+cGd9c6oJ6PzRLOn8j4+1njG4c+BQq1cNawctx/npDqGeOx8ME7Gkgl6K6arPuw==";

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

async function hydrateSnapshot(): Promise<void> {
	const response = await fetch(SNAPSHOT_URL, { signal: AbortSignal.timeout(30_000) });
	if (!response.ok) throw new Error(`Model data snapshot request failed: ${response.status}`);
	const archive = Buffer.from(await response.arrayBuffer());
	if (createHash("sha512").update(archive).digest("base64") !== SNAPSHOT_SHA512) {
		throw new Error("Model data snapshot SHA-512 mismatch");
	}

	const providersDir = join(packageRoot, "src", "providers");
	const dataDir = join(providersDir, "data");
	const stagingRoot = mkdtempSync(join(providersDir, ".model-generation-"));
	const stagedDataDir = join(stagingRoot, "data");
	const previousDataDir = join(stagingRoot, "previous-data");
	try {
		execFileSync("tar", ["-xzf", "-", "-C", stagingRoot, "--strip-components=3", "package/dist/providers/data"], {
			input: archive,
			timeout: 30_000,
		});
		// The published data must describe exactly the providers these sources register.
		validateModelDataDirectory(readModelDataStructure(packageRoot, stagedDataDir), stagedDataDir);

		const hadPreviousData = existsSync(dataDir);
		if (hadPreviousData) renameSync(dataDir, previousDataDir);
		try {
			renameSync(stagedDataDir, dataDir);
		} catch (error) {
			if (hadPreviousData) renameSync(previousDataDir, dataDir);
			throw error;
		}
	} finally {
		rmSync(stagingRoot, { recursive: true, force: true });
	}
	console.log(`Hydrated model data from the pi-ai ${SNAPSHOT_VERSION} snapshot`);
}

hydrateSnapshot().catch((error) => {
	console.error(error);
	process.exitCode = 1;
});
