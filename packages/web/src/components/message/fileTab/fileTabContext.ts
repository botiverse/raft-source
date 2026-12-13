import { createContext, useContext } from "react";
import type { ReactNode } from "react";

import type { DocumentPreviewUnavailableReason } from "../../../store/documentPreviewStore";
import type { MessageAttachment } from "../../../store/messageStore";
import type { FileObjectRef } from "../../../workspace/openObject";
import type { DocumentAttachmentPreview } from "../attachmentPreview";
import type { PreviewCommentsHeader } from "../attachmentPreviewChrome";

/** What a file tab shows, once its preview has loaded (fileTabModule.tsx). */
export type FileTabView =
  | { kind: "document"; preview: DocumentAttachmentPreview; truncated: boolean; url: string | null }
  | { kind: "html" | "video" | "audio" | "image"; url: string };

export type FileTabLoad =
  | { state: "loading" }
  | { state: "ready"; view: FileTabView }
  /** No answer for it: gone, or not this person's (the one look). */
  | { state: "failed" }
  /** No response, or a server error (Try again). */
  | { state: "retry" }
  /** The server can't preview it: today's notice and download. */
  | { state: "fallback"; reason: DocumentPreviewUnavailableReason };

/** A view whose body is a frame (a PDF, an HTML file): it lives in the fixed layer (FrameHost). */
export function isFramed(view: FileTabView): boolean {
  return view.kind === "html" || (view.kind === "document" && view.preview.kind === "pdf");
}

/** A file tab's state, shared by its row and its body (its Provider). */
export interface FileTabValue {
  ref: FileObjectRef;
  attachment: MessageAttachment;
  load: FileTabLoad;
  commentsHeader: PreviewCommentsHeader;
  body: (children: ReactNode) => ReactNode;
  download: () => void;
  /** Load the preview again (Try again; a frame FrameHost unloaded, its address expired). */
  reload: () => void;
}

export const FileTabContext = createContext<FileTabValue | null>(null);

export function useFileTab(): FileTabValue {
  const value = useContext(FileTabContext);
  if (!value) throw new Error("useFileTab outside a file tab");
  return value;
}
