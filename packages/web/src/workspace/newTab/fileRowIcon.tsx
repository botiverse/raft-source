import type { ReactNode } from "react";

import { fileTypeIcon } from "../../components/message/ChannelFilesPanelFileRow";
import { getChannelFileType } from "../../utils/channelFiles";

/**
 * A single file's icon on the New tab (Recently seen, typed results): its file-type icon exactly as the channel's
 * Files panel rows draw it. The paperclip is only the Files panel's own row (Kirby, #proj-workspace:#490).
 */
export function fileRowIcon(file: { filename: string; mimeType: string }): ReactNode {
  const Icon = fileTypeIcon(getChannelFileType(file));
  return <Icon />;
}
