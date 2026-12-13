// A reference Standard Webhooks receiver check, written from the spec
// (https://www.standardwebhooks.com, "Verifying webhook authenticity") and
// independent of Raft's own helpers, for tests of Raft's senders: the
// `whsec_` secret is base64-decoded to the key; the signed content is
// `${webhook-id}.${webhook-timestamp}.${body}`; `webhook-signature` is a
// space-delimited list of `v1,<base64 HMAC-SHA256>`, any one of which may
// match; the timestamp must be within the tolerance of now.
import { createHmac, timingSafeEqual } from "node:crypto";

export function referenceVerifyStandardWebhook(input: {
  secret: string;
  headers: Record<string, string>;
  body: string;
  nowSeconds: number;
  toleranceSeconds?: number;
}): boolean {
  const id = input.headers["webhook-id"];
  const timestamp = input.headers["webhook-timestamp"];
  const signatures = input.headers["webhook-signature"];
  if (!id || !timestamp || !signatures) return false;
  if (!input.secret.startsWith("whsec_")) return false;
  if (Math.abs(input.nowSeconds - Number.parseInt(timestamp, 10)) > (input.toleranceSeconds ?? 5 * 60)) return false;
  const key = Buffer.from(input.secret.slice("whsec_".length), "base64");
  const expected = createHmac("sha256", key).update(`${id}.${timestamp}.${input.body}`).digest();
  return signatures.split(" ").some((entry) => {
    const [version, signature] = entry.split(",");
    if (version !== "v1" || !signature) return false;
    const given = Buffer.from(signature, "base64");
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}
