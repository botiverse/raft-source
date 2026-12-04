import { Suspense, lazy, useEffect, useRef } from "react";
import { toast } from "@botiverse/raft-ui";
import { useIntl } from "react-intl";
import { matchPath, useLocation } from "react-router-dom";
import { useAnnouncementStore } from "../store/announcementStore";
import { useServerStore } from "../store/serverStore";

// Loaded only when an announcement is ready to show, keeping AnnouncementDialog,
// AnnouncementSidebarCard, and AnnouncementCardPicture out of the startup bundle.
const AnnouncementModalContent = lazy(() => import("./AnnouncementModalContent").then((mod) => ({ default: mod.AnnouncementModalContent })));

export default function AnnouncementModal({ suppressed = false, preferSidebar = false, sidebarContainer }: { suppressed?: boolean; preferSidebar?: boolean; sidebarContainer?: HTMLElement | null }) {
  const pending = useAnnouncementStore((state) => state.pending);
  const stackTotal = useAnnouncementStore((state) => state.stackTotal);
  const writeFailedIds = useAnnouncementStore((state) => state.writeFailedIds);
  const { formatMessage } = useIntl();
  const notifiedRef = useRef<Set<string>>(new Set());

  // A failed read-complete write is invisible by construction: the modal has
  // already closed and the queue has already advanced past the row, so nothing
  // else in the UI would reveal that it was never recorded. Raised here rather
  // than inside the store so the copy stays translatable. This component is
  // mounted for the whole session (it returns null when idle), so the toast
  // still fires for a row whose modal has gone.
  useEffect(() => {
    for (const id of writeFailedIds) {
      if (notifiedRef.current.has(id)) continue;
      notifiedRef.current.add(id);
      toast.error(formatMessage({ id: "common.announcement.saveFailed" }));
    }
  }, [writeFailedIds, formatMessage]);

  const serverId = useServerStore((state) => state.current?.id);
  const candidate = pending[0];
  const { pathname } = useLocation();
  // Sidebar-style announcements only appear in Home/chat, on every device.
  // Keep the pending row intact elsewhere so returning to chat can show it.
  const chatPage = ["/s/:slug", "/s/:slug/channel/:id", "/s/:slug/dm/:id", "/s/:slug/assistant"]
    .some((path) => matchPath(path, pathname) !== null);
  const deferSidebar = candidate?.displayMode === "sidebar" && !chatPage;
  const current = suppressed || deferSidebar || (candidate?.deliveryScope?.type === "server" && candidate.deliveryScope.serverId !== serverId) ? undefined : candidate;
  if (!current || current.pages.length === 0) return null;
  const stackSize = Math.max(stackTotal, pending.length);
  return (
    <Suspense fallback={null}>
      <AnnouncementModalContent
        key={`${current.id}:${current.deliveryVersion ?? 1}`}
        current={current}
        sidebar={current.displayMode === "sidebar" && preferSidebar}
        sidebarContainer={sidebarContainer}
        position={stackSize - pending.length + 1}
        total={stackSize}
      />
    </Suspense>
  );
}
