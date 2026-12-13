import { enforceSupportedNodeRuntime } from "./runtimePreflight";

enforceSupportedNodeRuntime();

void import("./main").catch((err: unknown) => {
  // The exception's later lines behind the gutter, as core/outsideText.ts does it; written out here because this is where an import has just failed.
  const text = (err instanceof Error ? err.message : String(err)).replace(/\r\n|[\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029]/g, (separator) => `${separator}  │ `);
  process.stderr.write(`Unexpected error: ${text}\n`);
  process.exitCode = 1;
});
