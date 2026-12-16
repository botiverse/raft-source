// A keepalive request (api/keepaliveRequest.ts) that answers 401 goes again through the api client,
// which stamps the access token stored by then. Not when that token is another person's: another
// tab signed in meanwhile, and the request would go out as them (#triage:#826).
import "./helpers/memoryLocalStorage";
import assert from "node:assert/strict";

import { sendKeepalive } from "../src/api/keepaliveRequest";

// A readable access token, as the server signs them: its subject is the person.
function accessToken(sub: string, jti: string): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${part({ alg: "HS256", typ: "JWT" })}.${part({ sub, type: "access", jti })}.sig`;
}

const originalFetch = globalThis.fetch;
const originalDocument = Object.getOwnPropertyDescriptor(globalThis, "document");

beforeEach(() => {
  Object.defineProperty(globalThis, "document", { configurable: true, value: { visibilityState: "visible" } });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalDocument) Object.defineProperty(globalThis, "document", originalDocument);
  else Reflect.deleteProperty(globalThis, "document");
  localStorage.removeItem("slock_access_token");
});

// Sends a keepalive DELETE as `sentAs` that answers 401 once `storedBy401` is the stored token.
async function deleteThrough401(sentAs: string, storedBy401: string) {
  localStorage.setItem("slock_access_token", sentAs);
  const sentWith: string[] = [];
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    sentWith.push((init.headers as Record<string, string>).Authorization ?? "");
    localStorage.setItem("slock_access_token", storedBy401);
    return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401 });
  }) as typeof fetch;
  let throughApiClient = 0;
  const outcome = await sendKeepalive("DELETE", "/messages/m-1", undefined, async () => {
    throughApiClient += 1;
    return "sent again";
  }).then((value) => value, (error: { response?: { status?: number } }) => error);
  return { outcome, sentWith, throughApiClient };
}

test("a 401 is not sent again through the api client once another person signed in", async () => {
  const personX = accessToken("person-x", "x1");
  const { outcome, sentWith, throughApiClient } = await deleteThrough401(personX, accessToken("person-y", "y1"));
  assert.deepEqual(sentWith, [`Bearer ${personX}`]);
  assert.equal(throughApiClient, 0);
  assert.equal((outcome as { response?: { status?: number } }).response?.status, 401);
  // A stored token that names no person can't be shown to be person-x's: not sent again either.
  const unreadable = await deleteThrough401(personX, "token-2");
  assert.equal(unreadable.throughApiClient, 0);
});

test("a 401 is sent again through the api client for the same person, or a token that names none", async () => {
  const same = await deleteThrough401(accessToken("person-x", "x1"), accessToken("person-x", "x2"));
  assert.equal(same.throughApiClient, 1);
  assert.equal(same.outcome, "sent again");
  const opaque = await deleteThrough401("token-1", "token-2");
  assert.equal(opaque.throughApiClient, 1);
  assert.equal(opaque.outcome, "sent again");
});
