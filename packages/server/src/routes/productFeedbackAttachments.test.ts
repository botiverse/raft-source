import assert from "node:assert/strict";
import { test } from "vitest";

import {
  PRODUCT_FEEDBACK_MAX_ZIP_ATTACHMENT_BYTES,
  productFeedbackAttachments,
  productFeedbackAttachmentType,
} from "./productFeedback";

const ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]);
const file = (mimetype: string, originalname: string, buffer: Buffer) => ({ mimetype, originalname, buffer }) as Express.Multer.File;

test("feedback attachments: images pass as-is; a real zip passes as application/zip whatever the browser labeled it", () => {
  assert.equal(productFeedbackAttachmentType(file("image/png", "a.png", Buffer.from("x"))), "image/png");
  for (const label of ["application/zip", "application/x-zip-compressed", "application/x-zip"]) {
    assert.equal(productFeedbackAttachmentType(file(label, "raft-computer-diagnostics.zip", ZIP)), "application/zip", label);
  }
  assert.equal(productFeedbackAttachmentType(file("application/octet-stream", "diag.zip", ZIP)), "application/zip");
});

test("feedback attachments: a zip label without zip bytes, an oversized zip, other types and a second zip are refused", () => {
  assert.equal(productFeedbackAttachmentType(file("application/zip", "x.zip", Buffer.from("not a zip"))), null);
  assert.equal(productFeedbackAttachmentType(file("application/octet-stream", "x.bin", ZIP)), null);
  assert.equal(productFeedbackAttachmentType(file("text/plain", "notes.txt", Buffer.from("x"))), null);
  const big = Buffer.alloc(PRODUCT_FEEDBACK_MAX_ZIP_ATTACHMENT_BYTES + 1);
  ZIP.copy(big);
  assert.equal(productFeedbackAttachmentType(file("application/zip", "big.zip", big)), null);
  assert.equal(productFeedbackAttachments([file("application/zip", "a.zip", ZIP), file("application/zip", "b.zip", ZIP)]), null);
  assert.deepEqual(
    productFeedbackAttachments([file("image/png", "a.png", Buffer.from("x")), file("application/x-zip-compressed", "d.zip", ZIP)])?.map((a) => a.contentType),
    ["image/png", "application/zip"],
  );
});
