// Where the cached first paint lives (#proj-desktop:#72): its own IndexedDB database, never the local tables'
// (docs/frontend/local-tables.md). Three object stores:
// - `segments`: messageSegmentEntity's 6 columns under (environmentId, serverId, principalId, consumerId,
//   scopeKind, scopeId, lowSeq), plus when it was saved. One per (environment, server, person): the boot
//   conversation's latest page.
// - `messages`: (environmentId, serverId, principalId, consumerId, id), the plain index columns, and the
//   display fields AES-GCM encrypted (crypto.ts).
// - `principals`: (environmentId, principalId) → when /auth/me last succeeded for this person here, the start of
//   the 7-day limit on using the cache.
// Without IndexedDB every call fails and nothing is cached.

import type { CachedIndexColumns, CachedScopeKey, CachedSegment } from "./rows";
import { CACHED_FIRST_PAINT_CONSUMER_ID } from "./rows";

export interface CachedSegmentRecord extends CachedScopeKey, CachedSegment {
  savedAt: number;
}

export interface CachedMessageRecord extends CachedIndexColumns {
  environmentId: string;
  serverId: string;
  principalId: string;
  consumerId: typeof CACHED_FIRST_PAINT_CONSUMER_ID;
  scopeKind: CachedScopeKey["scopeKind"];
  scopeId: string;
  iv: Uint8Array<ArrayBuffer>;
  data: ArrayBuffer;
}

export interface CachedPrincipalRecord {
  environmentId: string;
  principalId: string;
  authCheckedAt: number;
}

export interface CachedServerPage {
  segment: CachedSegmentRecord;
  messages: CachedMessageRecord[];
}

/** Every call may fail; a failure loses the cache, never data. */
export interface CachedFirstPaintStore {
  /** Whether the database was ever made here (a launch with the flag off does not make it). */
  exists(): Promise<boolean>;
  /** The (environment, server, person)'s page, or null. */
  readPage(environmentId: string, serverId: string, principalId: string): Promise<CachedServerPage | null>;
  /** Replaces the (environment, server, person)'s page with this one, in one transaction. */
  replacePage(page: CachedServerPage): Promise<void>;
  authCheckedAt(environmentId: string, principalId: string): Promise<number | null>;
  setAuthCheckedAt(record: CachedPrincipalRecord): Promise<void>;
  /** Every (environment, person) with anything kept. */
  listPrincipals(): Promise<Array<{ environmentId: string; principalId: string }>>;
  /** Everything of this person, in every environment. */
  deletePrincipal(principalId: string): Promise<void>;
  /** Pages saved before `cutoff`. */
  deleteSavedBefore(cutoff: number): Promise<void>;
}

const DB_NAME = "raft-boot-first-paint";
const DB_VERSION = 1;
const SEGMENTS = "segments";
const MESSAGES = "messages";
const PRINCIPALS = "principals";
const BY_SERVER = "byServer";
const BY_PRINCIPAL = "byPrincipal";
const SERVER_KEY = ["environmentId", "serverId", "principalId", "consumerId"];

let opening: Promise<IDBDatabase> | null = null;

function open(): Promise<IDBDatabase> {
  opening ??= new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("no IndexedDB"));
      return;
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      const segments = db.createObjectStore(SEGMENTS, { keyPath: [...SERVER_KEY, "scopeKind", "scopeId", "lowSeq"] });
      segments.createIndex(BY_SERVER, SERVER_KEY);
      segments.createIndex(BY_PRINCIPAL, "principalId");
      const messages = db.createObjectStore(MESSAGES, { keyPath: [...SERVER_KEY, "id"] });
      messages.createIndex(BY_SERVER, SERVER_KEY);
      messages.createIndex(BY_PRINCIPAL, "principalId");
      const principals = db.createObjectStore(PRINCIPALS, { keyPath: ["environmentId", "principalId"] });
      principals.createIndex(BY_PRINCIPAL, "principalId");
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => {
        db.close();
        opening = null;
      };
      resolve(db);
    };
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error("IndexedDB blocked"));
  }).catch((error: unknown) => {
    opening = null;
    throw error;
  });
  return opening;
}

function done<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function committed(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error ?? new Error("IndexedDB transaction aborted"));
  });
}

/** Deletes every record of an index range from its cursor's own callbacks (the transaction never goes idle). */
function deleteRange(index: IDBIndex, range: IDBKeyRange): void {
  const cursor = index.openCursor(range);
  cursor.onsuccess = () => {
    const current = cursor.result;
    if (!current) return;
    current.delete();
    current.continue();
  };
}

function serverRange(environmentId: string, serverId: string, principalId: string): IDBKeyRange {
  return IDBKeyRange.only([environmentId, serverId, principalId, CACHED_FIRST_PAINT_CONSUMER_ID]);
}

export function indexedDbCachedFirstPaintStore(): CachedFirstPaintStore {
  return {
    async exists() {
      if (typeof indexedDB === "undefined") return false;
      if (typeof indexedDB.databases !== "function") return true;
      return (await indexedDB.databases()).some((db) => db.name === DB_NAME);
    },

    async readPage(environmentId, serverId, principalId) {
      const db = await open();
      const transaction = db.transaction([SEGMENTS, MESSAGES], "readonly");
      const range = serverRange(environmentId, serverId, principalId);
      const [segments, messages] = await Promise.all([
        done(transaction.objectStore(SEGMENTS).index(BY_SERVER).getAll(range)) as Promise<CachedSegmentRecord[]>,
        done(transaction.objectStore(MESSAGES).index(BY_SERVER).getAll(range)) as Promise<CachedMessageRecord[]>,
      ]);
      const segment = segments[0];
      if (!segment) return null;
      return { segment, messages: messages.filter((row) => row.scopeKind === segment.scopeKind && row.scopeId === segment.scopeId) };
    },

    async replacePage(page) {
      const db = await open();
      const transaction = db.transaction([SEGMENTS, MESSAGES], "readwrite");
      const { environmentId, serverId, principalId } = page.segment;
      const range = serverRange(environmentId, serverId, principalId);
      const segments = transaction.objectStore(SEGMENTS);
      const messages = transaction.objectStore(MESSAGES);
      // The deletes are queued before the puts in the same transaction, so they run first.
      segments.index(BY_SERVER).getAllKeys(range).onsuccess = (event) => {
        for (const key of (event.target as IDBRequest<IDBValidKey[]>).result) segments.delete(key);
        messages.index(BY_SERVER).getAllKeys(range).onsuccess = (inner) => {
          for (const key of (inner.target as IDBRequest<IDBValidKey[]>).result) messages.delete(key);
          segments.put(page.segment);
          for (const row of page.messages) messages.put(row);
        };
      };
      await committed(transaction);
    },

    async authCheckedAt(environmentId, principalId) {
      const db = await open();
      const record = (await done(db.transaction(PRINCIPALS, "readonly").objectStore(PRINCIPALS).get([environmentId, principalId]))) as CachedPrincipalRecord | undefined;
      return typeof record?.authCheckedAt === "number" ? record.authCheckedAt : null;
    },

    async setAuthCheckedAt(record) {
      const db = await open();
      const transaction = db.transaction(PRINCIPALS, "readwrite");
      transaction.objectStore(PRINCIPALS).put(record);
      await committed(transaction);
    },

    async listPrincipals() {
      const db = await open();
      const transaction = db.transaction([SEGMENTS, PRINCIPALS], "readonly");
      const [segments, principals] = await Promise.all([
        done(transaction.objectStore(SEGMENTS).getAll()) as Promise<CachedSegmentRecord[]>,
        done(transaction.objectStore(PRINCIPALS).getAll()) as Promise<CachedPrincipalRecord[]>,
      ]);
      const seen = new Map<string, { environmentId: string; principalId: string }>();
      for (const { environmentId, principalId } of [...segments, ...principals]) seen.set(JSON.stringify([environmentId, principalId]), { environmentId, principalId });
      return [...seen.values()];
    },

    async deletePrincipal(principalId) {
      const db = await open();
      const transaction = db.transaction([SEGMENTS, MESSAGES, PRINCIPALS], "readwrite");
      for (const name of [SEGMENTS, MESSAGES, PRINCIPALS]) deleteRange(transaction.objectStore(name).index(BY_PRINCIPAL), IDBKeyRange.only(principalId));
      await committed(transaction);
    },

    async deleteSavedBefore(cutoff) {
      const db = await open();
      const transaction = db.transaction([SEGMENTS, MESSAGES], "readwrite");
      const segments = transaction.objectStore(SEGMENTS);
      const messages = transaction.objectStore(MESSAGES);
      segments.getAll().onsuccess = (event) => {
        for (const segment of (event.target as IDBRequest<CachedSegmentRecord[]>).result) {
          if (segment.savedAt >= cutoff) continue;
          const range = serverRange(segment.environmentId, segment.serverId, segment.principalId);
          deleteRange(segments.index(BY_SERVER), range);
          deleteRange(messages.index(BY_SERVER), range);
        }
      };
      await committed(transaction);
    },
  };
}
