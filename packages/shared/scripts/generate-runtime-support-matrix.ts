/**
 * Generate `manual/agent-knowledge/runtime-support-matrix.md` (user/agent-facing)
 * and `docs/runtime/support-matrix-internal.md` (engineering/support reference)
 * from `packages/shared/src/runtimeSupportMatrix.ts` + `runtimeCatalog.ts`.
 *
 * Run:
 *   pnpm --filter @botiverse/raft-shared generate:runtime-support-matrix
 *
 * Do not edit either generated file directly.
 */
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { buildInternalRuntimeSupportMatrixMd, buildRuntimeSupportMatrixMdx } from "../src/runtimeSupportMatrix";

const SCRIPT_DIR = resolve(fileURLToPath(import.meta.url), "..");
const REPO_ROOT = resolve(SCRIPT_DIR, "..", "..", "..");
const MANUAL_OUTPUT_PATH = resolve(REPO_ROOT, "manual", "agent-knowledge", "runtime-support-matrix.md");
const INTERNAL_OUTPUT_PATH = resolve(REPO_ROOT, "docs", "runtime", "support-matrix-internal.md");

const manualBody = buildRuntimeSupportMatrixMdx();
const internalBody = buildInternalRuntimeSupportMatrixMd();

writeFileSync(MANUAL_OUTPUT_PATH, manualBody, { encoding: "utf-8" });
writeFileSync(INTERNAL_OUTPUT_PATH, internalBody, { encoding: "utf-8" });

process.stdout.write(`wrote ${MANUAL_OUTPUT_PATH} (${manualBody.length} bytes)\n`);
process.stdout.write(`wrote ${INTERNAL_OUTPUT_PATH} (${internalBody.length} bytes)\n`);
