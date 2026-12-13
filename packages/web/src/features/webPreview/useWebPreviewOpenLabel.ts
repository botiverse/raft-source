import { useIntl } from "react-intl";

/** Open in new tab's name: in Raft Desktop's native view it opens the system browser. */
export function useWebPreviewOpenLabel(native: boolean): string {
  const { formatMessage } = useIntl();
  return formatMessage({ id: native ? "webPreview.openInBrowser" : "webPreview.openInNewTab" });
}
