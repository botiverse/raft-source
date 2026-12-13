// No sharp call in the server passes `unlimited: true` (#proj-apps:#152,
// Tenny's review): it lifts librsvg's guards for huge documents and text,
// which every SVG this server rasterises (attachments, App logos and icons;
// lib/svgRaster.ts) relies on. A scan of the server source, so named
// *.contract.test.ts (scripts/ci/select-server-touched-tests.ts).
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";

it("no server source passes sharp unlimited: true", async () => {
  const srcRoot = path.resolve(__dirname, "..");
  const offenders: string[] = [];
  const walk = async (folder: string) => {
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      const full = path.join(folder, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules") await walk(full);
      } else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
        if (/unlimited\s*:\s*true/.test(await readFile(full, "utf8"))) offenders.push(path.relative(srcRoot, full));
      }
    }
  };
  await walk(srcRoot);
  expect(offenders).toEqual([]);
});
