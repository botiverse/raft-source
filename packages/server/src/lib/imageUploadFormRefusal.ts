import multer from "multer";
import type { RefusalInput } from "./refusal";

export const IMAGE_UPLOAD_FORM_INVALID_CODE = "image_upload_form_invalid";

/**
 * A one-image upload (an avatar, an App's logo or monochrome icon) that multer
 * stopped for the form's shape, not the image's size: the file under another
 * field (LIMIT_UNEXPECTED_FILE, also a second file in the field), more files,
 * parts or fields than multer allows, an over-long field name or value. Each
 * route rethrew it into its catch-all, a 500 "MulterError: Unexpected field"
 * (POST /internal/agent-api/integrations/app/logo, #proj-deploy:#77); it is the
 * request's mistake, so a 400. LIMIT_FILE_SIZE keeps each route's own
 * too-large refusal, so this is null for it, and for anything not multer's.
 */
export function imageUploadFormRefusal(err: unknown, field: string): RefusalInput | null {
  if (!(err instanceof multer.MulterError) || err.code === "LIMIT_FILE_SIZE") return null;
  return {
    code: IMAGE_UPLOAD_FORM_INVALID_CODE,
    error: `This upload takes one image file in the form field ${field} and no other file: send the image under that field name.`,
  };
}
