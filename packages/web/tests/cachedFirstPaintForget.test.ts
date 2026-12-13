/**
 * The local tables' forget (sign-out, 401, refresh refused, another person) also clears Raft Desktop's cached first
 * paint: its rows go and its key is destroyed (#proj-desktop:#72).
 */
import assert from "node:assert/strict";
import type { DesktopCachedFirstPaintBridge } from "@botiverse/raft-shared";
import { forgetLocalUser } from "../src/store/localTables/persistence";
import { __resetCachedFirstPaintHooksForTest, registerCachedFirstPaint } from "../src/boot/cachedFirstPaint/hooks";
import type { CachedFirstPaint } from "../src/boot/cachedFirstPaint/shadow";

type Host = { raftDesktop?: unknown; window?: unknown };

function withBridge(bridge: DesktopCachedFirstPaintBridge | null, run: () => Promise<void>): Promise<void> {
  const host = globalThis as Host;
  const saved = { raftDesktop: host.raftDesktop, window: host.window };
  host.raftDesktop = bridge ? { isDesktop: true, cachedFirstPaint: bridge } : undefined;
  if (host.window === undefined) host.window = globalThis;
  return run().finally(() => {
    host.raftDesktop = saved.raftDesktop;
    host.window = saved.window;
    __resetCachedFirstPaintHooksForTest();
  });
}

function recorder() {
  const forgotten: string[] = [];
  const destroyed: string[] = [];
  const instance = { forget: async (userId: string) => void forgotten.push(userId) } as unknown as CachedFirstPaint;
  const bridge: DesktopCachedFirstPaintBridge = {
    enabled: true,
    key: async () => ({ status: "none" }),
    destroyKey: async (_env, principalId) => void destroyed.push(principalId),
  };
  return { forgotten, destroyed, instance, bridge };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test("on Raft Desktop, forgetLocalUser forgets the person in the cached first paint", async () => {
  const r = recorder();
  await withBridge(r.bridge, async () => {
    registerCachedFirstPaint(r.instance, () => {});
    forgetLocalUser("u1");
    await settle();
    assert.deepEqual(r.forgotten, ["u1"]);
  });
});

test("before the instance is up (or with the flag off), the key is still destroyed", async () => {
  const r = recorder();
  await withBridge({ ...r.bridge, enabled: false }, async () => {
    forgetLocalUser("u1");
    for (let i = 0; i < 5; i += 1) await settle();
    assert.deepEqual(r.destroyed, ["u1"]);
  });
});

test("in a browser there is nothing to clear", async () => {
  const r = recorder();
  await withBridge(null, async () => {
    registerCachedFirstPaint(r.instance, () => {});
    forgetLocalUser("u1");
    await settle();
    assert.deepEqual(r.forgotten, []);
  });
});
