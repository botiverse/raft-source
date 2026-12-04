import { useIntl } from "react-intl";
import { Separator } from "@botiverse/raft-ui";
import Banner from "../../components/ui/Banner";
import Tooltip from "../../components/ui/Tooltip";
import type { RecoveryView } from "../../utils/directAttachmentUpload";
import { RecoverableUploadCancelButton } from "./RecoverableUploadCancelButton";

/** Uploads from an earlier session this composer can still cancel; nothing while there are none. */
export function RecoverableUploadsBanner({ uploads, onCancel }: {
  uploads: RecoveryView[];
  onCancel: (uploadId: string) => Promise<void>;
}) {
  const { formatMessage } = useIntl();
  if (uploads.length === 0) return null;
  return (
    <Banner
      intent="warning"
      density="sm"
      className="min-w-0 font-normal"
      data-testid="composer-recoverable-uploads"
    >
      <div className="min-w-0 stack-y-2">
        <div className="font-bold">
          {formatMessage(
            { id: "message.composer.recoverableUploadsTitle" },
            { count: uploads.length },
          )}
        </div>
        <div className="break-words">
          {formatMessage({ id: "message.composer.recoverableUploadsDescription" })}
        </div>
        <ul className="stack-y-1.5">
          {uploads.map((upload) => (
            <li key={upload.uploadId}>
              <Separator className="mb-1.5" />
              <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                <Tooltip content={upload.filename}>
                  <span className="min-w-0 flex-1 truncate font-bold">
                    {upload.filename}
                  </span>
                </Tooltip>
                <RecoverableUploadCancelButton
                  uploadId={upload.uploadId}
                  filename={upload.filename}
                  onCancel={onCancel}
                />
              </div>
            </li>
          ))}
        </ul>
      </div>
    </Banner>
  );
}
