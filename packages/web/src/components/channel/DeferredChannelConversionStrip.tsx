import { lazy, Suspense } from "react";
import { deferredModule } from "../../boot/deferredUi";
import { loadedModule } from "../../boot/sharedModule";
import { useServerPermissions } from "../../hooks/useServerPermissions";
import { useChannelConversionController } from "./useChannelConversionController";

const loadChannelConversionStatus = deferredModule(() =>
  import("./ChannelConversionStrip").then((mod) => ({ default: mod.ChannelConversionStatus })),
);
const LazyChannelConversionStatus = lazy(loadChannelConversionStatus);

export function DeferredChannelConversionStrip({ channelId, channelName }: { channelId: string; channelName: string }) {
  const { capabilities } = useServerPermissions();
  const enabled = Boolean(capabilities.federateChannels) && channelName !== "all";
  const conversion = useChannelConversionController(channelId, enabled);
  if (!enabled || !conversion.inProgress) return null;
  const Status = loadedModule(loadChannelConversionStatus)?.default ?? LazyChannelConversionStatus;
  return (
    <Suspense fallback={null}>
      <Status channelName={channelName} conversion={conversion} />
    </Suspense>
  );
}
