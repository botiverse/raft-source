import assert from "node:assert/strict";
import { test } from "vitest";
import { standardWebhookSecret } from "@botiverse/raft-shared";
import { referenceVerifyStandardWebhook } from "../test/standardWebhooksReference";
import { standardWebhookHeaders, verifyStandardWebhook } from "./standardWebhooks";

const BODY = JSON.stringify({ hello: "wörld" });
const NOW_SECONDS = 1_800_000_000;

test("standardWebhookHeaders: a reference receiver verifies them with the whsec_ form of Raft's secret", () => {
  for (const secret of [
    // An App webhook secret: raft_webhook_secret_ + 43 base64url chars (63 bytes).
    `raft_webhook_secret_${"aB3-_x9Qz".repeat(4)}${"k".repeat(7)}`,
    // A receiver-chosen inbox secret past 64 bytes: still signed.
    "R4nd0m-Inbox-S3cret_".repeat(20),
  ]) {
    const whsec = standardWebhookSecret(secret);
    assert.equal(whsec, `whsec_${Buffer.from(secret, "utf8").toString("base64")}`);
    assert.deepEqual(Buffer.from(whsec.slice("whsec_".length), "base64"), Buffer.from(secret, "utf8"), "the same key bytes");
    const headers = standardWebhookHeaders(BODY, "dlv_1", NOW_SECONDS, whsec);
    assert.equal(headers["webhook-id"], "dlv_1");
    assert.equal(headers["webhook-timestamp"], String(NOW_SECONDS));
    assert.match(headers["webhook-signature"], /^v1,[A-Za-z0-9+/]+=*$/);
    assert.equal(referenceVerifyStandardWebhook({ secret: whsec, headers, body: BODY, nowSeconds: NOW_SECONDS }), true);
    assert.equal(referenceVerifyStandardWebhook({ secret: whsec, headers, body: `${BODY} `, nowSeconds: NOW_SECONDS }), false, "tampered body");
    assert.equal(referenceVerifyStandardWebhook({ secret: standardWebhookSecret(`${secret}x`), headers, body: BODY, nowSeconds: NOW_SECONDS }), false, "wrong secret");
    assert.equal(referenceVerifyStandardWebhook({ secret: whsec, headers, body: BODY, nowSeconds: NOW_SECONDS + 301 }), false, "stale");
    // Raft's own verify half agrees.
    assert.equal(verifyStandardWebhook(Buffer.from(BODY), {
      id: headers["webhook-id"], timestamp: headers["webhook-timestamp"], signature: headers["webhook-signature"],
    }, whsec, NOW_SECONDS * 1000), "dlv_1");
  }
});
