import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { afterEach, beforeEach, test } from "vitest";

import api from "../src/api/client";
import { hydrateChannels, nextPatchSeq, patchChannel, toChannel } from "../src/store/channelDomain";
import type { ChannelDomainState } from "../src/store/channelDomain";
import { createChannelRealtimeBindings } from "../src/store/channelRealtimeSync";
import { useChannelStore } from "../src/store/channelStore";
import type { ApiChannel, Channel } from "../src/store/channelStore";
import {
  CHANNEL_AUTHORITY_WIRE_FIELDS,
  useChannelAuthorityStore,
  writeChannelAuthorityAnswers,
} from "../src/store/channelAuthorityStore";
import type { ChannelAuthorityWireFields } from "../src/store/channelAuthorityStore";
import { requestChannelAuthority, resetChannelAuthorityReads } from "../src/store/channelAuthorityFetch";
import { useServerStore } from "../src/store/serverStore";
import { triggerServerReset } from "../src/store/serverResetRegistry";

// #wg-rbac:#132: the viewer's channel authority is per viewer and lives in its
// own store, written only from per-viewer answers. A broadcast row
// (`channel:updated`) can neither set nor erase it.

const originalGet = api.get.bind(api);
const W = "srv-w";
const CH = "joint-w";

function bareRow(overrides: Partial<ApiChannel> = {}): ApiChannel {
  return {
    id: CH, serverId: W, name: "room", description: null, type: "joint",
    createdAt: "2026-11-26T00:00:00.000Z", archivedAt: null, joined: true,
    ...overrides,
  };
}

function answered(capabilities: Record<string, boolean>, revision: number | null = 3): ApiChannel {
  return bareRow({ channelCapabilities: capabilities, channelRole: null, channelAdminBasis: null, channelAuthorityRevision: revision });
}

function stored() {
  return useChannelAuthorityStore.getState().byChannel[CH]?.authority;
}

function channelUpdatedHandler() {
  const binding = createChannelRealtimeBindings({ emit: () => undefined }, () => {})
    .find((b) => b.event === "channel:updated");
  assert.ok(binding);
  return binding.handler;
}

function authorityUpdatedHandler() {
  const binding = createChannelRealtimeBindings({ emit: () => undefined }, () => {})
    .find((b) => b.event === "channel:authority-updated");
  assert.ok(binding, "channel:authority-updated is bound");
  return binding.handler;
}

/** Each GET is held open until the test answers it. */
const heldGets = new Map<string, Array<(data: unknown) => void>>();
const getCalls: string[] = [];
function holdGets() {
  api.get = (async (url: string) => {
    getCalls.push(url);
    return { data: await new Promise((resolve) => { heldGets.set(url, [...(heldGets.get(url) ?? []), resolve]); }) };
  }) as typeof api.get;
}
async function answerGet(url: string, data: unknown) {
  const queue = heldGets.get(url) ?? [];
  const release = queue.shift();
  assert.ok(release, `a GET ${url} is held`);
  release(data);
  await new Promise((resolve) => setTimeout(resolve, 0));
}

let epoch = 100;
beforeEach(() => {
  epoch += 1;
  useServerStore.setState({ current: { id: W, slug: "w" }, serverEpoch: epoch } as never);
  useChannelStore.setState(useChannelStore.getInitialState(), true);
  useChannelAuthorityStore.setState({ byChannel: {} });
  resetChannelAuthorityReads();
  heldGets.clear();
  getCalls.length = 0;
});

afterEach(() => {
  api.get = originalGet;
});

test("a channel:updated, with authority fields or without, never changes the authority store", () => {
  writeChannelAuthorityAnswers([answered({ addChannelMembers: true })], nextPatchSeq());
  const before = useChannelAuthorityStore.getState().byChannel;
  const handler = channelUpdatedHandler();
  handler({ channel: bareRow({ name: "renamed" }) });
  handler({ channel: bareRow({ channelCapabilities: undefined, channelRole: undefined, channelAuthorityRevision: undefined }) });
  handler({ channel: { ...bareRow(), channelCapabilities: { addChannelMembers: false }, channelRole: "admin", channelAuthorityRevision: 99 } });
  assert.equal(useChannelAuthorityStore.getState().byChannel, before, "the same record: nothing was written");
  assert.deepEqual(stored()?.capabilities, { addChannelMembers: true });
  // And the row it patched carries none of it.
  const row = useChannelStore.getState().channels.find((c) => c.id === CH) as Record<string, unknown> | undefined;
  assert.ok(row);
  for (const field of CHANNEL_AUTHORITY_WIRE_FIELDS) assert.equal(field in row, false, `${field} is not on the row`);
});

test("list race: a bare channel:updated landing while GET /channels is in flight still ends with the list's authority", async () => {
  holdGets();
  const list = useChannelStore.getState().loadChannels();
  channelUpdatedHandler()({ channel: bareRow({ name: "renamed" }) });
  await answerGet("/channels", [answered({ addChannelMembers: true })]);
  await list;
  assert.deepEqual(stored(), { role: null, adminBasis: null, capabilities: { addChannelMembers: true }, revision: 3 });
  // The newer local row still wins for the row's own facts (#239).
  assert.equal(useChannelStore.getState().channels.find((c) => c.id === CH)?.name, "renamed");
});

test("first seen by broadcast: the shown channel's authority is read once and ends as the server's answer", async () => {
  holdGets();
  channelUpdatedHandler()({ channel: bareRow() });
  assert.equal(stored(), undefined, "a broadcast says nothing of the viewer");
  requestChannelAuthority(CH);
  requestChannelAuthority(CH);
  assert.deepEqual(getCalls, [`/channels/${CH}`], "one read in flight");
  await answerGet(`/channels/${CH}`, answered({ addChannelMembers: true }, null));
  assert.deepEqual(stored()?.capabilities, { addChannelMembers: true });
  requestChannelAuthority(CH);
  assert.deepEqual(getCalls, [`/channels/${CH}`], "known: not read again");
});

test("an answer whose request started before the stored one's cannot overwrite it", async () => {
  const older = nextPatchSeq();
  const newer = nextPatchSeq();
  writeChannelAuthorityAnswers([answered({ addChannelMembers: false }, 4)], newer);
  writeChannelAuthorityAnswers([answered({ addChannelMembers: true }, 3)], older);
  assert.deepEqual(stored()?.capabilities, { addChannelMembers: false });
  assert.equal(stored()?.revision, 4);

  // Through the store: a list started first answers after a single read started later.
  useChannelAuthorityStore.setState({ byChannel: {} });
  holdGets();
  const list = useChannelStore.getState().loadChannels();
  const detail = useChannelStore.getState().ensureChannel(CH, { refresh: true });
  await answerGet(`/channels/${CH}`, answered({ addChannelMembers: true }, 5));
  await detail;
  await answerGet("/channels", [answered({ addChannelMembers: false }, 4)]);
  await list;
  assert.deepEqual(stored()?.capabilities, { addChannelMembers: true });
  assert.equal(stored()?.revision, 5);
});

test("channel:authority-updated above the stored revision re-reads the channel exactly once", async () => {
  writeChannelAuthorityAnswers([answered({ changeChannelMemberRoles: false }, 3)], nextPatchSeq());
  useChannelStore.setState({ channels: [toChannel(bareRow())] });
  holdGets();
  const handler = authorityUpdatedHandler();
  // At or below what is stored: already known.
  handler({ channelId: CH, channelRole: "member", authorityRevision: 3 });
  handler({ channelId: CH, channelRole: "member", authorityRevision: 2 });
  assert.deepEqual(getCalls, []);
  // Above it, delivered twice (the outbox may redeliver): one read.
  handler({ channelId: CH, channelRole: "admin", authorityRevision: 4 });
  handler({ channelId: CH, channelRole: "admin", authorityRevision: 4 });
  assert.deepEqual(getCalls, [`/channels/${CH}`]);
  await answerGet(`/channels/${CH}`, answered({ changeChannelMemberRoles: true }, 4));
  assert.deepEqual(stored()?.capabilities, { changeChannelMemberRoles: true });
  handler({ channelId: CH, channelRole: "admin", authorityRevision: 4 });
  assert.deepEqual(getCalls, [`/channels/${CH}`], "settled: not read again");
});

test("channel:authority-updated: a null stored revision (no membership row) is below every number; another server's channel is left alone", () => {
  writeChannelAuthorityAnswers([answered({}, null)], nextPatchSeq());
  useChannelStore.setState({ channels: [toChannel(bareRow())] });
  holdGets();
  const handler = authorityUpdatedHandler();
  handler({ channelId: CH, channelRole: "member", authorityRevision: 1 });
  assert.deepEqual(getCalls, [`/channels/${CH}`]);
  handler({ channelId: "not-on-this-server", channelRole: "admin", authorityRevision: 9 });
  assert.deepEqual(getCalls, [`/channels/${CH}`], "a channel this server's store does not hold is not read");
});

test("the channel row type has no authority fields, and no row writer leaves them on a row", () => {
  // Compile time: tsc fails here if a field comes back on `Channel`.
  type Leaked = Extract<keyof Channel, keyof ChannelAuthorityWireFields>;
  const noneLeaked: [Leaked] extends [never] ? true : false = true;
  assert.equal(noneLeaked, true);

  const withAuthority = answered({ addChannelMembers: true });
  const base = { channels: [], dmChannels: [], channelActivity: {}, channelPatchStamps: {} } as ChannelDomainState;
  const rows: Channel[] = [
    toChannel(withAuthority),
    ...patchChannel(base, withAuthority).channels,
    ...hydrateChannels(base, [withAuthority]).channels,
  ];
  assert.equal(rows.length, 3);
  for (const row of rows) {
    for (const field of CHANNEL_AUTHORITY_WIRE_FIELDS) assert.equal(field in row, false, `${field} is not on the row`);
  }
});

test("ratchet: in packages/web/src only the authority store reads the wire authority fields", () => {
  const srcRoot = join(import.meta.dirname, "../src");
  // The wire type and its reader, and toChannel, which strips the fields off every row.
  const allowed = new Set(["store/channelAuthorityStore.ts", "store/channelDomain.ts"]);
  const pattern = /\.(channelCapabilities|channelAdminBasis|channelAuthorityRevision)\b|\bchannelCapabilities\s*[:?]/u;
  const offenders: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) {
        if (name !== "tests") walk(path);
        continue;
      }
      if (!/\.(ts|tsx)$/u.test(name) || /\.test\.(ts|tsx)$/u.test(name)) continue;
      const rel = relative(srcRoot, path).split("\\").join("/");
      if (allowed.has(rel)) continue;
      const lines = readFileSync(path, "utf8").split("\n");
      lines.forEach((line, index) => {
        const code = line.replace(/\/\/.*$/u, "");
        if (pattern.test(code) && !/^\s*\*/u.test(code)) offenders.push(`${rel}:${index + 1}`);
      });
    }
  };
  walk(srcRoot);
  assert.deepEqual(offenders, [], "read the viewer's authority with useChannelAuthority (store/channelAuthorityStore.ts)");
});

test("a server switch during the first read does not leave the channel's read listed (Kirby, #17055)", async () => {
  holdGets();
  requestChannelAuthority(CH);
  assert.deepEqual(getCalls, [`/channels/${CH}`]);
  // Switch away and back while that read is in flight: its answer belongs to the old epoch.
  epoch += 1;
  useServerStore.setState({ serverEpoch: epoch } as never);
  triggerServerReset();
  requestChannelAuthority(CH);
  assert.deepEqual(getCalls, [`/channels/${CH}`, `/channels/${CH}`], "the remounted panel reads again");
  // The stale read settling must not free the new read's slot.
  await answerGet(`/channels/${CH}`, answered({ addChannelMembers: false }));
  requestChannelAuthority(CH);
  assert.equal(getCalls.length, 2, "the new read is still the one in flight");
  await answerGet(`/channels/${CH}`, answered({ addChannelMembers: true }));
  assert.deepEqual(stored()?.capabilities, { addChannelMembers: true });
});
