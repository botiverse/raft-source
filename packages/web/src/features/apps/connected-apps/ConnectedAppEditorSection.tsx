import { FormSection } from "@botiverse/raft-ui";
import type { HelperText } from "@botiverse/raft-ui";
import type { ReactNode } from "react";

/**
 * One part of the app editor: raft-ui's FormSection (small heading, its
 * status as a quiet tag, and a line only where it names a consequence) with a
 * stable anchor the editor's section list scrolls to.
 */
export function ConnectedAppEditorSection({
  sectionId,
  title,
  description,
  status,
  titleHidden = false,
  children,
}: {
  /** An ordinary App's section id, or an MCP App's. */
  sectionId: string;
  title: ReactNode;
  description?: HelperText;
  /** Where the section stands (Complete, Off …); none for a section with nothing to report (Privacy). */
  status?: string;
  /**
   * The heading is for assistive tech only, its status still shown: where a
   * tab already names the section (an App built here's Listing tab).
   */
  titleHidden?: boolean;
  children: ReactNode;
}) {
  return (
    <FormSection
      id={`connected-app-editor-${sectionId}`}
      data-testid={`connected-app-editor-section-${sectionId}`}
      title={titleHidden ? <span className="sr-only">{title}</span> : title}
      status={status}
      description={description}
    >
      {children}
    </FormSection>
  );
}
