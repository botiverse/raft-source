import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { dbTest } from "../test/integration/dbTest";
import { signInForTest } from "../test/integration/credentials";
import { revokeAllUserSessions } from "../services/sessionService";
import {
  requireFlexAuth,
  respondInvalidOrExpiredToken,
  signAttachmentDownloadToken,
  verifyActiveAccessTokenWithAccount,
} from "./auth";

function invokeFlexAuth(req: any) {
  let statusCode: number | null = null;
  let jsonBody: unknown = null;
  const res: any = {
    status(code: number) {
      statusCode = code;
      return this;
    },
    json(body: unknown) {
      jsonBody = body;
      return this;
    },
  };
  let nextCalled = false;
  return requireFlexAuth(req, res, () => {
    nextCalled = true;
  }).then(() => ({ statusCode, jsonBody, nextCalled }));
}

dbTest("requireFlexAuth rejects general access tokens in the query string", async ({ seed }) => {
  process.env.JWT_SECRET = "test-secret";

  const human = await seed.human();
  const { token } = await signInForTest(human.id);
  const attachmentId = randomUUID();

  const result = await invokeFlexAuth({
    method: "GET",
    path: `/${attachmentId}`,
    originalUrl: `/api/attachments/${attachmentId}?token=${token}`,
    headers: {},
    query: { token },
  });

  assert.equal(result.nextCalled, false);
  assert.equal(result.statusCode, 401);
});

dbTest("requireFlexAuth accepts short-lived downloadToken only for its bound attachment download and enforces live session revocation", async ({ seed }) => {
  process.env.JWT_SECRET = "test-secret";

  const human = await seed.human();
  const { familyId } = await signInForTest(human.id);
  const attachmentId = randomUUID();
  const otherAttachmentId = randomUUID();
  const serverId = randomUUID();
  const { token: downloadToken } = signAttachmentDownloadToken({
    userId: human.id,
    familyId,
    attachmentId,
    serverId,
  });

  // Cannot be used as a general access token for requireAuth / sockets.
  assert.equal(await verifyActiveAccessTokenWithAccount(downloadToken), null);

  // Accepted for GET /<exactAttachmentId>.
  const okReq: any = {
    method: "GET",
    path: `/${attachmentId}`,
    originalUrl: `/api/attachments/${attachmentId}?downloadToken=${downloadToken}&serverId=${serverId}`,
    headers: {},
    query: { downloadToken, serverId },
  };
  const okRes = await invokeFlexAuth(okReq);
  assert.equal(okRes.nextCalled, true);
  assert.equal(okRes.statusCode, null);
  assert.equal(okReq.userId, human.id);
  assert.equal(okReq.sessionFamilyId, familyId);
  assert.deepEqual(okReq.attachmentDownloadScope, { attachmentId, serverId });

  // Refused for another attachment UUID, sub-routes, or non-GET methods.
  for (const bad of [
    { method: "GET", path: `/${otherAttachmentId}` },
    { method: "GET", path: `/${attachmentId}/url` },
    { method: "GET", path: `/${attachmentId}/preview` },
    { method: "GET", path: `/${attachmentId}/html-preview` },
    { method: "GET", path: `/${attachmentId}/comments` },
    { method: "POST", path: `/${attachmentId}` },
  ]) {
    const res = await invokeFlexAuth({
      ...bad,
      originalUrl: `/api/attachments${bad.path}?downloadToken=${downloadToken}`,
      headers: {},
      query: { downloadToken },
    });
    assert.equal(res.nextCalled, false, `${bad.method} ${bad.path} must reject downloadToken`);
    assert.equal(res.statusCode, 401, `${bad.method} ${bad.path} must 401`);
  }

  // Revoking the backing session immediately invalidates the downloadToken.
  await revokeAllUserSessions(human.id);
  const afterRevoke = await invokeFlexAuth({
    method: "GET",
    path: `/${attachmentId}`,
    originalUrl: `/api/attachments/${attachmentId}?downloadToken=${downloadToken}&serverId=${serverId}`,
    headers: {},
    query: { downloadToken, serverId },
  });
  assert.equal(afterRevoke.nextCalled, false);
  assert.equal(afterRevoke.statusCode, 401);
});

test("respondInvalidOrExpiredToken standardizes phantom-user auth failures as 401", () => {
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.body = payload;
      return this;
    },
  };

  respondInvalidOrExpiredToken(res as any);

  assert.equal(res.statusCode, 401);
  assert.deepEqual(res.body, { error: "Invalid or expired token", code: "auth_required", errorCode: "auth_required" });
});
