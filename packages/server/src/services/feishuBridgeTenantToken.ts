import { and, eq } from "drizzle-orm";

import type { Database } from "../db/index";
import { externalAppRegistrationSecrets, externalAppRegistrations } from "../db/schema";
import type { FeishuOpenApi } from "./feishuBridgeOpenApi";
import type { FeishuBridgeSecretCipher } from "./feishuBridgeSecretCipher";

// tenant_access_token for a Feishu self-built app (design "飞书 bridge MVP"
// v5, 3.1-3.3): only in this process's memory, never in the database; each
// replica fetches its own (Feishu keeps the old token valid while issuing a
// new one, so replicas never invalidate each other).
//
// Every acquire first reads the registration and its App Secret row: a
// registration disconnected, disabled or purged on any replica, or an App
// Secret replaced there, is seen here before a cached token is used. The cache
// key carries the App Secret row's id and revision, so a replaced or re-entered
// secret (a reconnect writes a new row) never reuses a token fetched with the
// old one, and the old entries are dropped.
//
// A refresh that comes back from Feishu re-reads the registration and the
// exact App Secret row (id and revision) before its token is cached or handed
// out: a disconnect, replacement or reconnect on any replica while Feishu was
// answering means the token is not used. `invalidate` also stops any refresh
// already in flight for that registration from filling the cache.

const REFRESH_BELOW_MS = 25 * 60 * 1000;
const USABLE_ABOVE_MS = 5 * 60 * 1000;

export type FeishuTenantTokenAcquireResult =
  | { kind: "token"; token: string; appSecretRevision: number }
  /** The registration is not an active Feishu registration with an App Secret: nothing may be sent for it. */
  | { kind: "registration_inactive" }
  /** The App Secret row does not open on this replica (keyring mismatch): an operator problem, never the customer's. */
  | { kind: "secret_unreadable" }
  /** Feishu refused the App Secret this row (id, revision) holds: the caller marks exactly that connection. */
  | { kind: "credentials_invalid"; reasonCode: string; appSecretRowId: string; appSecretRevision: number }
  /**
   * The registration's App Secret changed (replaced, or a reconnect wrote a new row) while this request was
   * out: not a Feishu failure, so no cached token stands in for it. The caller starts over.
   */
  | { kind: "credentials_changed" }
  /** Feishu failed for a passing reason (timeout, 5xx, rate limit); authority is unchanged. */
  | { kind: "unavailable"; reasonCode: string; retryAfterMs?: number };

export interface FeishuTenantTokenCache {
  acquire(registrationId: string): Promise<FeishuTenantTokenAcquireResult>;
  /** Forget this registration's tokens (a token Feishu refused; a disconnect on this replica). */
  invalidate(registrationId: string): void;
  /** Tests: the cache keys held. */
  cachedKeys(): string[];
}

interface Entry { token: string; expiresAtMs: number }

export function createFeishuTenantTokenCache(dependencies: {
  db: Database;
  cipher: FeishuBridgeSecretCipher;
  api: FeishuOpenApi;
  nowMs?: () => number;
}): FeishuTenantTokenCache {
  const nowMs = dependencies.nowMs ?? Date.now;
  const entries = new Map<string, Entry>();
  const inFlight = new Map<string, Promise<FeishuTenantTokenAcquireResult>>();
  /** Bumped by invalidate: a refresh started under an older generation never fills the cache. */
  const generations = new Map<string, number>();

  const dropRegistration = (registrationId: string, keep?: string) => {
    for (const key of entries.keys()) {
      if (key.startsWith(`${registrationId}:`) && key !== keep) entries.delete(key);
    }
  };

  /** The active registration and its App Secret row, or null. */
  const readAuthority = async (registrationId: string) => {
    const [row] = await dependencies.db.select({
      registration: externalAppRegistrations,
      secret: externalAppRegistrationSecrets,
    }).from(externalAppRegistrations)
      .innerJoin(externalAppRegistrationSecrets, and(
        eq(externalAppRegistrationSecrets.registrationId, externalAppRegistrations.id),
        eq(externalAppRegistrationSecrets.purpose, "feishu_app_secret"),
      ))
      .where(and(
        eq(externalAppRegistrations.id, registrationId),
        eq(externalAppRegistrations.provider, "feishu"),
        eq(externalAppRegistrations.state, "active"),
      ))
      .limit(1);
    return row && row.registration.ownerServerId && !row.secret.revokedAt ? row : null;
  };

  const refresh = async (key: string, authority: {
    registrationId: string;
    ownerServerId: string;
    providerAppId: string;
    secret: typeof externalAppRegistrationSecrets.$inferSelect;
  }): Promise<FeishuTenantTokenAcquireResult> => {
    const appSecret = dependencies.cipher.open({
      registrationId: authority.registrationId,
      ownerServerId: authority.ownerServerId,
      providerAppId: authority.providerAppId,
      secretPurpose: "feishu_app_secret",
      secretRevision: authority.secret.secretRevision,
    }, authority.secret);
    if (appSecret === null) return { kind: "secret_unreadable" };
    const started = nowMs();
    const generation = generations.get(authority.registrationId) ?? 0;
    const outcome = await dependencies.api.requestTenantToken({ appId: authority.providerAppId, appSecret });
    switch (outcome.kind) {
      case "token": {
        // Fenced: the same active registration and the same App Secret row as when the request left.
        const current = await readAuthority(authority.registrationId);
        if (!current) {
          dropRegistration(authority.registrationId);
          return { kind: "registration_inactive" };
        }
        if (current.secret.id !== authority.secret.id || current.secret.secretRevision !== authority.secret.secretRevision) {
          return { kind: "credentials_changed" };
        }
        if ((generations.get(authority.registrationId) ?? 0) === generation) {
          entries.set(key, { token: outcome.token, expiresAtMs: started + outcome.expiresInSeconds * 1000 });
        }
        return { kind: "token", token: outcome.token, appSecretRevision: authority.secret.secretRevision };
      }
      case "credentials_invalid":
        dropRegistration(authority.registrationId);
        return {
          kind: "credentials_invalid",
          reasonCode: outcome.reasonCode,
          appSecretRowId: authority.secret.id,
          appSecretRevision: authority.secret.secretRevision,
        };
      case "rate_limited":
        return { kind: "unavailable", reasonCode: outcome.reasonCode, retryAfterMs: outcome.retryAfterMs };
      case "transient_failure":
        return { kind: "unavailable", reasonCode: outcome.reasonCode };
    }
  };

  return {
    async acquire(registrationId) {
      const row = await readAuthority(registrationId);
      if (!row || !row.registration.ownerServerId) {
        dropRegistration(registrationId);
        return { kind: "registration_inactive" };
      }
      const key = `${registrationId}:${row.secret.id}:${row.secret.secretRevision}`;
      dropRegistration(registrationId, key);
      const cached = entries.get(key);
      const remaining = cached ? cached.expiresAtMs - nowMs() : 0;
      if (cached && remaining >= REFRESH_BELOW_MS) {
        return { kind: "token", token: cached.token, appSecretRevision: row.secret.secretRevision };
      }
      let pending = inFlight.get(key);
      if (!pending) {
        pending = refresh(key, {
          registrationId,
          ownerServerId: row.registration.ownerServerId,
          providerAppId: row.registration.providerAppId,
          secret: row.secret,
        });
        const mine = pending;
        // Only this refresh's own entry: an invalidate may have let a newer one take the key.
        void mine.finally(() => { if (inFlight.get(key) === mine) inFlight.delete(key); }).catch(() => undefined);
        inFlight.set(key, mine);
      }
      const result = await pending;
      // Only a passing Feishu failure may fall back to a token with over 5 minutes left (3.2), and only after
      // re-reading that the same registration and App Secret row (id, revision) are still current: another
      // replica may have disconnected, replaced or reconnected while Feishu was answering.
      if (result.kind === "unavailable" && cached && cached.expiresAtMs - nowMs() >= USABLE_ABOVE_MS && entries.get(key) === cached) {
        const current = await readAuthority(registrationId);
        if (!current) {
          dropRegistration(registrationId);
          return { kind: "registration_inactive" };
        }
        if (current.secret.id !== row.secret.id || current.secret.secretRevision !== row.secret.secretRevision) {
          entries.delete(key);
          return { kind: "credentials_changed" };
        }
        return { kind: "token", token: cached.token, appSecretRevision: row.secret.secretRevision };
      }
      return result;
    },
    invalidate(registrationId) {
      dropRegistration(registrationId);
      generations.set(registrationId, (generations.get(registrationId) ?? 0) + 1);
      // A later acquire starts its own refresh instead of joining one started before.
      for (const key of inFlight.keys()) if (key.startsWith(`${registrationId}:`)) inFlight.delete(key);
    },
    cachedKeys() {
      return [...entries.keys()];
    },
  };
}
