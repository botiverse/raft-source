import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join as pathJoin, sep as pathSep } from "node:path";
import { fileURLToPath } from "node:url";

// Reads the whole server source tree, so a change anywhere can break it: kept
// out of the slow externalInviteMembershipSources.api.test.ts so it runs on
// every PR (*.contract.test.ts; #proj-dev-trace:#2, #triage:#568).
test("insertExternalInvites is the only production insert into channel_external_invites", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const offenders: string[] = [];
  for (const file of readdirSync(root, { recursive: true, encoding: "utf8" })) {
    if (!/\.ts$/.test(file) || /\.test\.ts$/.test(file) || file.startsWith(`test${pathSep}`)) continue;
    const text = readFileSync(pathJoin(root, file), "utf8");
    const inserts = (text.match(/\.insert\(channelExternalInvites\)/g) ?? []).length + (text.match(/INSERT INTO\s+"?channel_external_invites/gi) ?? []).length;
    if (inserts > 0 && !(file === pathJoin("services", "externalInviteService.ts") && inserts === 1)) offenders.push(`${file}: ${inserts}`);
  }
  assert.deepEqual(offenders, []);
  const helper = readFileSync(pathJoin(root, "services", "externalInviteService.ts"), "utf8");
  assert.match(helper, /export function insertExternalInvites\([^)]*\) \{\n {2}return executor\.insert\(channelExternalInvites\)/);
});
