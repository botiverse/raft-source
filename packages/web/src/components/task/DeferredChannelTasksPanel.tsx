import { Suspense } from "react";
import { useIntl } from "react-intl";
import { deferredPanel } from "../../boot/deferredUi";
import { PanelLoading } from "../layout/PanelLoading";

const LazyChannelTasksPanel = deferredPanel(() => import("./ChannelTasksPanel"));

/**
 * Deferred ChannelTasksPanel wrapper: keeps the channel Tasks side card
 * (and raft-ui SegmentedControl / fit-toolbar) out of the startup bundle.
 */
export function DeferredChannelTasksPanel({ channelId, onClose }: { channelId: string; onClose: () => void }) {
  const { formatMessage } = useIntl();
  return (
    <Suspense fallback={<PanelLoading label={formatMessage({ id: "layout.main.loading" })} />}>
      <LazyChannelTasksPanel channelId={channelId} onClose={onClose} />
    </Suspense>
  );
}
