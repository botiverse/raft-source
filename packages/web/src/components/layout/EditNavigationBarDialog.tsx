import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { useIntl } from "react-intl";
import { ArrowDown, ArrowUp, Plus, X } from "lucide-react";
import {
  Banner,
  Button,
  Dialog,
  DialogBody,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  ListRow,
  ListRowBody,
  ListRowGroup,
  ListRowIcon,
  ListRowSubtitle,
  ListRowTitle,
} from "@botiverse/raft-ui";
import { isRailKeptPlaceId } from "@botiverse/raft-shared";
import type { RailBuiltInPlaceId, RailPlace, RailPlaceApp, RailPlaceKey } from "@botiverse/raft-shared";
import AvatarSlot from "../ui/AvatarSlot";
import { DialogActions, DialogCommit, NarrowDialogContent } from "../ui/NarrowDialog";
import { useServerStore } from "../../store/serverStore";
import { railPlacesForKeys, saveRailPlaces, useRailPlacesStore } from "../../store/railPlacesStore";
import { addPlace, appsNotOnList, builtInsNotOnList, movePlace, placeKeys, removePlace } from "./railPlaceList";
import { useRailPlaces } from "./railPlaces";
import { reportRailPlacesSave } from "./railPlaceActions";
import type { RailBuiltInTab } from "./RailPlacesNav";

/**
 * Edit navigation bar (raft-design navigation.md, "The person's places"): the
 * keyboard's and the screen reader's whole path to the person's places, since
 * a context menu can't be reached from the keyboard. Search first, fixed,
 * where the rail has it (no web top bar); the places in order, each with Move
 * up, Move down and Remove, Chat and Activity with no Remove (the desktop rail
 * has no other way to them); then Add, Raft's own places and installed Apps
 * with a page that aren't on the list. Nothing changes until Save, which writes the list at the version it
 * was opened at; a list changed on another device meanwhile is shown here,
 * with a note to look again (the 409 carries it).
 *
 * The head and the footer stay put and the list scrolls between them
 * (raft-ui DialogBody's scroll area, as HandOverComputerDialog), so Save is
 * in reach in a short window however long the list is. Once the list has
 * scrolled, a seam under the head marks where it goes under it.
 */

/**
 * The head's seam, drawn only while the list has more above what shows: the scroll area's own edge state (raft-ui
 * ScrollArea sets `r-scroll-area--overflow-y-start` on DialogBody's frame, the head's next sibling, while it does),
 * so it takes no room of its own and nothing here follows the scroll.
 */
const HEAD_SEAM_CLASS = "relative pb-1.5 after:pointer-events-none after:absolute after:inset-x-0 after:bottom-0 after:h-px after:bg-transparent [&:has(+[data-slot=dialog-body-frame].r-scroll-area--overflow-y-start)]:after:bg-line-seam";
export function EditNavigationBarDialog({ fixed, builtIns, onClose }: {
  fixed: readonly RailBuiltInTab[];
  builtIns: Partial<Record<RailBuiltInPlaceId, RailBuiltInTab>>;
  onClose: () => void;
}) {
  const { formatMessage } = useIntl();
  const view = useRailPlaces();
  const serverId = useServerStore((s) => s.current?.id ?? null);
  const [draft, setDraft] = useState<RailPlaceKey[]>(() => placeKeys(view.places));
  const [conflict, setConflict] = useState(false);
  const [saving, setSaving] = useState(false);
  const known = useMemo(() => ({ places: view.places, placeableApps: view.placeableApps }), [view.places, view.placeableApps]);
  const places = useMemo(() => railPlacesForKeys(draft, known), [draft, known]);
  // Raft's own places this viewer can't see (a guest's Members) stay on the list unshown.
  const shown = useMemo(() => places.filter((place) => place.kind === "app" || builtIns[place.key] !== undefined), [builtIns, places]);
  const shownKeys = useMemo(() => placeKeys(shown), [shown]);
  const addBuiltIns = builtInsNotOnList(draft, (key) => builtIns[key] !== undefined);
  const addApps = appsNotOnList(draft, view.placeableApps);
  const listRef = useRef<HTMLDivElement | null>(null);
  const pendingFocus = useRef<string | null>(null);

  // Keyboard reordering keeps focus on the button that was pressed, now on the row's new spot (or the next
  // sensible control when that button went away: the first or last row's).
  useEffect(() => {
    const selector = pendingFocus.current;
    if (!selector) return;
    pendingFocus.current = null;
    const target = listRef.current?.querySelector<HTMLElement>(selector);
    (target && !target.hasAttribute("disabled") ? target : listRef.current?.querySelector<HTMLElement>("[data-edit-nav-focus]"))?.focus();
  }, [draft]);

  const move = useCallback((key: RailPlaceKey, direction: -1 | 1) => {
    setDraft((current) => movePlace(current, shownKeys, key, direction) ?? current);
    pendingFocus.current = `[data-place-key="${key}"][data-action="${direction < 0 ? "up" : "down"}"]`;
  }, [shownKeys]);
  const remove = useCallback((key: RailPlaceKey) => {
    if (isRailKeptPlaceId(key)) return;
    setDraft((current) => removePlace(current, key));
    pendingFocus.current = `[data-add-key="${key}"]`;
  }, []);
  const add = useCallback((key: RailPlaceKey) => {
    setDraft((current) => addPlace(current, key));
    pendingFocus.current = `[data-place-key="${key}"][data-action="remove"]`;
  }, []);

  const onRowAction = useCallback((key: RailPlaceKey, action: RowAction) => {
    if (action === "remove") remove(key);
    else move(key, action === "up" ? -1 : 1);
  }, [move, remove]);

  const handleOpenChange = useCallback((open: boolean) => {
    if (!open && !saving) onClose();
  }, [onClose, saving]);

  const submit = useCallback(async () => {
    if (!serverId || saving) return;
    setSaving(true);
    const result = await saveRailPlaces(serverId, draft);
    setSaving(false);
    if (result === "saved" || result === "skipped") {
      onClose();
      return;
    }
    if (result === "conflict") {
      // The list as it is now, to look at again before saving over it.
      const latest = useRailPlacesStore.getState().snapshot;
      if (latest?.serverId === serverId) setDraft(placeKeys(latest.places));
      setConflict(true);
      return;
    }
    reportRailPlacesSave(result, formatMessage);
  }, [draft, formatMessage, onClose, saving, serverId]);
  const save = useCallback(() => void submit(), [submit]);

  const title = formatMessage({ id: "layout.railPlaces.editTitle" });
  const closeLabel = formatMessage({ id: "common.close" });
  return (
    <Dialog open disablePointerDismissal onOpenChange={handleOpenChange}>
      <NarrowDialogContent
        narrow="sheet"
        size="md"
        testId="edit-navigation-bar-dialog"
        title={title}
        closeLabel={closeLabel}
        header={(
          <DialogHeader className={HEAD_SEAM_CLASS} data-testid="edit-navigation-bar-head">
            <DialogTitle>{title}</DialogTitle>
            <DialogClose aria-label={closeLabel} />
          </DialogHeader>
        )}
      >
        <DialogBody className="flex flex-col gap-4 pt-0 font-normal" unstable_scrollArea data-testid="edit-navigation-bar-body">
          {conflict ? (
            <Banner status="warning" size="sm" data-testid="edit-navigation-bar-conflict">
              {formatMessage({ id: "layout.railPlaces.editConflict" })}
            </Banner>
          ) : null}
          <section className="flex flex-col gap-2" aria-labelledby="edit-nav-on-bar">
            <h3 id="edit-nav-on-bar" className="text-subhead font-semibold text-foreground">
              {formatMessage({ id: "layout.railPlaces.editOnBar" })}
            </h3>
            <div ref={listRef}>
              <ListRowGroup data-testid="edit-navigation-bar-places">
                {fixed.map((tab) => (
                  <ListRow key={tab.id} interactive={false} variant="plain" data-testid={`edit-nav-fixed-${tab.id}`}>
                    <ListRowIcon>{tab.icon}</ListRowIcon>
                    <ListRowBody>
                      <ListRowTitle>{tab.label}</ListRowTitle>
                      <ListRowSubtitle>{formatMessage({ id: "layout.railPlaces.editFixed" })}</ListRowSubtitle>
                    </ListRowBody>
                  </ListRow>
                ))}
                {shown.map((place, index) => {
                  const name = placeName(place, builtIns);
                  const removable = !isRailKeptPlaceId(place.key);
                  return (
                    <ListRow key={place.key} interactive={false} variant="plain" data-testid="edit-nav-place" data-place={place.key}>
                      <ListRowIcon>{placeIcon(place, builtIns)}</ListRowIcon>
                      <ListRowBody>
                        <ListRowTitle>{name}</ListRowTitle>
                      </ListRowBody>
                      <span className="flex shrink-0 items-center gap-1">
                        <RowButton
                          label={formatMessage({ id: "layout.railPlaces.editMoveUp" }, { name })}
                          disabled={index === 0}
                          onAction={onRowAction}
                          placeKey={place.key}
                          action="up"
                        >
                          <ArrowUp />
                        </RowButton>
                        <RowButton
                          label={formatMessage({ id: "layout.railPlaces.editMoveDown" }, { name })}
                          disabled={index === shown.length - 1}
                          onAction={onRowAction}
                          placeKey={place.key}
                          action="down"
                          focusFallback={index === 0 && !removable}
                        >
                          <ArrowDown />
                        </RowButton>
                        {removable ? (
                          <RowButton
                            label={formatMessage({ id: "layout.railPlaces.editRemove" }, { name })}
                            onAction={onRowAction}
                            placeKey={place.key}
                            action="remove"
                            focusFallback={index === 0}
                          >
                            <X />
                          </RowButton>
                        ) : (
                          // Chat and Activity have no Remove; the space it takes keeps the arrows in line with the other rows'.
                          <span aria-hidden className="size-control-small shrink-0" data-testid="edit-nav-no-remove" />
                        )}
                      </span>
                    </ListRow>
                  );
                })}
              </ListRowGroup>
            </div>
          </section>
          {/* Add lists what isn't on the list; with everything on it, there is nothing to add and no section. */}
          {addBuiltIns.length > 0 || addApps.length > 0 ? (
            <section className="flex flex-col gap-2" aria-labelledby="edit-nav-add">
              <h3 id="edit-nav-add" className="text-subhead font-semibold text-foreground">
                {formatMessage({ id: "layout.railPlaces.editAdd" })}
              </h3>
              <ListRowGroup data-testid="edit-navigation-bar-add">
                {addBuiltIns.map((key) => (
                  <AddRow key={key} placeKey={key} name={builtIns[key]!.label} icon={builtIns[key]!.icon} onAdd={add} />
                ))}
                {addApps.map((app) => (
                  <AddRow key={app.clientId} placeKey={`app:${app.clientId}`} name={app.name} icon={<AppIcon app={app} />} onAdd={add} />
                ))}
              </ListRowGroup>
            </section>
          ) : null}
        </DialogBody>
        <DialogActions as={DialogFooter}>
          <DialogClose render={<Button size="lg" variant="ghost" />}>
            {formatMessage({ id: "common.confirm.cancel" })}
          </DialogClose>
          <DialogCommit>
            {(inHead) => (
              <Button size={inHead ? "md" : "lg"} variant="primary" loading={saving} onClick={save} data-testid="edit-navigation-bar-save">
                {formatMessage({ id: "layout.railPlaces.editSave" })}
              </Button>
            )}
          </DialogCommit>
        </DialogActions>
      </NarrowDialogContent>
    </Dialog>
  );
}

function placeName(place: RailPlace, builtIns: Partial<Record<RailBuiltInPlaceId, RailBuiltInTab>>): string {
  return place.kind === "app" ? place.app.name : builtIns[place.key]?.label ?? place.key;
}

function placeIcon(place: RailPlace, builtIns: Partial<Record<RailBuiltInPlaceId, RailBuiltInTab>>): ReactNode {
  return place.kind === "app" ? <AppIcon app={place.app} /> : builtIns[place.key]?.icon ?? null;
}

function AppIcon({ app }: { app: RailPlaceApp }) {
  return (
    <AvatarSlot
      context="menu-item"
      type="app"
      appAvatarUrl={app.iconUrl}
      appInitials={app.name.trim().slice(0, 2).toUpperCase() || "A"}
      className="!size-5 !rounded-[5px]"
    />
  );
}

type RowAction = "up" | "down" | "remove";

function RowButton({ label, disabled = false, onAction, placeKey, action, focusFallback = false, children }: {
  label: string;
  disabled?: boolean;
  onAction: (key: RailPlaceKey, action: RowAction) => void;
  placeKey: RailPlaceKey;
  action: RowAction;
  focusFallback?: boolean;
  children: ReactNode;
}) {
  const onClick = useCallback(() => onAction(placeKey, action), [action, onAction, placeKey]);
  return (
    <Button
      type="button"
      size="icon-md"
      variant="ghost"
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
      data-place-key={placeKey}
      data-action={action}
      data-edit-nav-focus={focusFallback ? "" : undefined}
    >
      {children}
    </Button>
  );
}

function AddRow({ placeKey, name, icon, onAdd }: { placeKey: RailPlaceKey; name: string; icon: ReactNode; onAdd: (key: RailPlaceKey) => void }) {
  const { formatMessage } = useIntl();
  const onClick = useCallback(() => onAdd(placeKey), [onAdd, placeKey]);
  return (
    <ListRow interactive={false} variant="plain" data-testid="edit-nav-add-row" data-place={placeKey}>
      <ListRowIcon>{icon}</ListRowIcon>
      <ListRowBody>
        <ListRowTitle>{name}</ListRowTitle>
      </ListRowBody>
      <Button
        type="button"
        size="md"
        variant="outline"
        aria-label={formatMessage({ id: "layout.railPlaces.editAddPlace" }, { name })}
        onClick={onClick}
        data-add-key={placeKey}
      >
        <Plus />
        {formatMessage({ id: "layout.railPlaces.editAddButton" })}
      </Button>
    </ListRow>
  );
}
