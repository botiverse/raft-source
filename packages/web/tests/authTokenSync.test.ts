import assert from "node:assert/strict";
import { createAuthTokenSync } from "../src/utils/authTokenSync";

class FakeBroadcastChannel extends EventTarget {
  public sent: unknown[] = [];

  postMessage(data: unknown) {
    this.sent.push(data);
  }

  emit(data: unknown) {
    this.dispatchEvent(new MessageEvent("message", { data }));
  }

  close() {}
}

test("auth token sync publishes refreshed tokens across tabs", () => {
  const channel = new FakeBroadcastChannel() as unknown as BroadcastChannel;
  const sync = createAuthTokenSync({
    channel,
    addStorageListener: () => {},
    removeStorageListener: () => {},
    readAccessToken: () => "at_2",
    readRefreshToken: () => "rt_2",
  });
  const received: Array<{ accessToken: string; refreshToken: string; source: string }> = [];
  sync.subscribe((tokens, meta) => received.push({ ...tokens, source: meta.source }));

  sync.publish({ accessToken: "at_2", refreshToken: "rt_2" });

  assert.equal((channel as unknown as FakeBroadcastChannel).sent.length, 1);
  assert.deepEqual(received, [{ accessToken: "at_2", refreshToken: "rt_2", source: "local" }]);
  sync.close();
});

test("auth token sync receives tokens from another tab as external", () => {
  const channel = new FakeBroadcastChannel();
  const sync = createAuthTokenSync({
    channel: channel as unknown as BroadcastChannel,
    addStorageListener: () => {},
    removeStorageListener: () => {},
    readAccessToken: () => "at_1",
    readRefreshToken: () => "rt_1",
  });
  const received: Array<{ accessToken: string; refreshToken: string; source: string }> = [];
  sync.subscribe((tokens, meta) => received.push({ ...tokens, source: meta.source }));

  channel.emit({
    type: "tokens-updated",
    sourceId: "other-tab",
    accessToken: "at_2",
    refreshToken: "rt_2",
  });

  assert.deepEqual(received, [{ accessToken: "at_2", refreshToken: "rt_2", source: "external" }]);
  sync.close();
});

test("auth token sync falls back to storage events as external", () => {
  let storageListener: ((event: StorageEvent) => void) | null = null;
  const sync = createAuthTokenSync({
    channel: undefined,
    addStorageListener: (listener) => {
      storageListener = listener;
    },
    removeStorageListener: () => {
      storageListener = null;
    },
    readAccessToken: () => "at_3",
    readRefreshToken: () => "rt_3",
  });
  const received: Array<{ accessToken: string; refreshToken: string; source: string }> = [];
  sync.subscribe((tokens, meta) => received.push({ ...tokens, source: meta.source }));

  storageListener?.({ key: "slock_refresh_token" } as StorageEvent);

  assert.deepEqual(received, [{ accessToken: "at_3", refreshToken: "rt_3", source: "external" }]);
  sync.close();
});

test("auth token sync broadcasts tokens-cleared across views without echoing locally", () => {
  const bus = new Set<FakeBroadcastChannel>();
  const makeChannel = () => {
    const ch = new FakeBroadcastChannel();
    ch.postMessage = (data: unknown) => {
      ch.sent.push(data);
      for (const peer of bus) {
        if (peer !== ch) peer.emit(data);
      }
    };
    bus.add(ch);
    return ch;
  };
  const secondaryChannel = makeChannel();
  const rootChannel = makeChannel();

  let secondaryCleared = 0;
  let rootCleared = 0;
  const secondarySync = createAuthTokenSync({
    channel: secondaryChannel as unknown as BroadcastChannel,
    addStorageListener: () => {},
    removeStorageListener: () => {},
    readAccessToken: () => null,
    readRefreshToken: () => null,
  });
  const rootSync = createAuthTokenSync({
    channel: rootChannel as unknown as BroadcastChannel,
    addStorageListener: () => {},
    removeStorageListener: () => {},
    readAccessToken: () => null,
    readRefreshToken: () => null,
  });
  secondarySync.subscribeCleared(() => { secondaryCleared += 1; });
  rootSync.subscribeCleared(() => { rootCleared += 1; });

  secondarySync.publishCleared();

  assert.equal(secondaryCleared, 0);
  assert.equal(rootCleared, 1);
  secondarySync.close();
  rootSync.close();
});

test("auth token sync notifies cleared listeners when storage tokens are removed", () => {
  let storageListener: ((event: StorageEvent) => void) | null = null;
  const sync = createAuthTokenSync({
    channel: undefined,
    addStorageListener: (listener) => {
      storageListener = listener;
    },
    removeStorageListener: () => {
      storageListener = null;
    },
    readAccessToken: () => null,
    readRefreshToken: () => null,
  });
  let cleared = 0;
  sync.subscribeCleared(() => { cleared += 1; });

  storageListener?.({ key: "slock_access_token" } as StorageEvent);

  assert.equal(cleared, 1);
  sync.close();
});
