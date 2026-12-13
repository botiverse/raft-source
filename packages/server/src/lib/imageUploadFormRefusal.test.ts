import assert from "node:assert/strict";
import multer from "multer";
import { test } from "vitest";
import { refusalSentenceProblem } from "@botiverse/raft-shared";
import { IMAGE_UPLOAD_FORM_INVALID_CODE, imageUploadFormRefusal } from "./imageUploadFormRefusal";

test("every multer stop but the size limit is the form's refusal, naming the field the image goes in", () => {
  for (const code of ["LIMIT_UNEXPECTED_FILE", "LIMIT_FILE_COUNT", "LIMIT_PART_COUNT", "LIMIT_FIELD_COUNT", "LIMIT_FIELD_KEY", "LIMIT_FIELD_VALUE"] as const) {
    const refusal = imageUploadFormRefusal(new multer.MulterError(code, "logo"), "avatar");
    assert.ok(refusal, code);
    assert.equal(refusal.code, IMAGE_UPLOAD_FORM_INVALID_CODE, code);
    assert.match(refusal.error, /form field avatar/, code);
    assert.equal(refusalSentenceProblem(refusal.error), null, code);
  }
});

test("the size limit keeps each route's own too-large refusal; an error that is not multer's is not this one", () => {
  assert.equal(imageUploadFormRefusal(new multer.MulterError("LIMIT_FILE_SIZE", "avatar"), "avatar"), null);
  assert.equal(imageUploadFormRefusal(new Error("Unexpected field"), "avatar"), null);
  assert.equal(imageUploadFormRefusal(undefined, "avatar"), null);
});
