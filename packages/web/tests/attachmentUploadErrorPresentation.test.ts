import assert from "node:assert/strict";
import { createIntl } from "react-intl";

import { mergedMessages } from "../src/i18n/messages";
import {
  formatAttachmentUploadClientError,
  formatAttachmentUploadServerError,
} from "../src/utils/attachmentUploadErrorPresentation";
import { AttachmentUploadClientError } from "../src/utils/directAttachmentUpload";

test("upload failure reasons resolve through the active locale", () => {
  const zh = createIntl({ locale: "zh-cn", messages: mergedMessages("zh-cn") }).formatMessage;

  assert.equal(
    formatAttachmentUploadClientError(
      new AttachmentUploadClientError("UPLOAD_STALLED", "Attachment upload stalled", true),
      zh,
    ),
    "上传已停止传输。请检查网络连接后重试。",
  );
  assert.equal(
    formatAttachmentUploadServerError("Attachment storage timed out", zh),
    "没能上传这个文件。",
  );
  assert.equal(
    formatAttachmentUploadClientError(
      new AttachmentUploadClientError("UPLOAD_OBJECT_PUT_FAILED", "Direct upload failed with HTTP 403", true),
      zh,
    ),
    "没能上传这个文件。",
    "an upload step's own failure (and its HTTP status) stays off the screen",
  );
  assert.equal(
    formatAttachmentUploadServerError("A future server reason", zh),
    "A future server reason",
    "unknown server reasons must remain precise instead of collapsing to a generic error",
  );
});
