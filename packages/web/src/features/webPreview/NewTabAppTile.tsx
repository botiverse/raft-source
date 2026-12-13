import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { ComponentPropsWithoutRef, MouseEvent } from "react";
import type { RailPlaceApp } from "@botiverse/raft-shared";

import AvatarSlot from "../../components/ui/AvatarSlot";
import Tooltip from "../../components/ui/Tooltip";
import { NEW_TAB_CELL } from "./newTabCell";

/**
 * An App's tile on a New tab page (#proj-workspace:#445): the built-in browser's New tab (NewTabPage.tsx) and the
 * workspace tabs' New tab (workspace/newTab, #proj-workspace:#490) share it.
 */

/** A bare App icon at 36px, a quarter of its side for its corner (raft-design shape.md, App icons); initials until it loads. */
function TileIcon({ app }: { app: RailPlaceApp }) {
  const [state, setState] = useState<"loading" | "loaded" | "failed">(app.iconUrl ? "loading" : "failed");
  const imageRef = useCallback((image: HTMLImageElement | null) => {
    if (image?.complete && image.naturalWidth > 0) setState("loaded");
  }, []);
  return (
    <span className="relative inline-flex size-9 shrink-0" aria-hidden>
      {state === "loaded" ? null : (
        <AvatarSlot context="list-row" type="app" appAvatarUrl={null} appInitials={app.name.trim().slice(0, 2).toUpperCase() || "A"} className="!size-9 !rounded-[9px]" />
      )}
      {app.iconUrl && state !== "failed" ? (
        <img
          ref={imageRef}
          src={app.iconUrl}
          alt=""
          draggable={false}
          onLoad={() => setState("loaded")}
          onError={() => setState("failed")}
          className={state === "loaded" ? "block size-9 rounded-[9px] object-cover" : "absolute inset-0 size-9 opacity-0"}
        />
      ) : null}
    </span>
  );
}

/** The highlight a field's ↑↓ put on a cell (the workspace New tab's options): brand-soft, over the hover. */
const HIGHLIGHTED = "before:bg-brand-soft hover:before:bg-brand-soft";

export type NewTabAppTileProps = Omit<ComponentPropsWithoutRef<"button">, "onClick" | "children"> & {
  app: RailPlaceApp;
  onOpen: (app: RailPlaceApp, event: MouseEvent<HTMLButtonElement>) => void;
  /** The field's highlight is on it (an option of a combobox's list). */
  highlighted?: boolean;
};

/** An App's tile: its icon and its name, cut with a tooltip when it doesn't fit. */
export function NewTabAppTile({ app, onOpen, highlighted = false, className, ...props }: NewTabAppTileProps) {
  const nameRef = useRef<HTMLSpanElement | null>(null);
  const [cut, setCut] = useState(false);
  useLayoutEffect(() => {
    const name = nameRef.current;
    if (!name) return;
    const measure = () => setCut(name.scrollWidth > name.clientWidth + 0.5);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(name);
    return () => observer.disconnect();
  }, [app.name]);
  return (
    <Tooltip content={app.name} disabled={!cut}>
      <button
        type="button"
        {...props}
        onClick={(event) => onOpen(app, event)}
        className={`${NEW_TAB_CELL} flex flex-col items-center gap-1.5 px-1.5 pt-3 pb-2.5 text-center ${highlighted ? HIGHLIGHTED : ""} ${className ?? ""}`}
        data-highlighted={highlighted ? "" : undefined}
        data-testid="newtab-app"
        data-app-name={app.name}
      >
        <TileIcon key={app.iconUrl ?? ""} app={app} />
        <span ref={nameRef} className="block w-full truncate font-sans text-footnote font-medium text-foreground">{app.name}</span>
      </button>
    </Tooltip>
  );
}
