import type { ShortcutScope } from "./registry";

export interface ShortcutModalLayerRecord {
  scope: ShortcutScope;
  modal?: boolean;
  doc?: Document;
}

/** Shared live list of open shortcut layers (populated by `dispatcher.ts`). */
export const shortcutLayers: ShortcutModalLayerRecord[] = [];

export function layerOwnedByDocument(owner: Document | undefined, doc: Document | null): boolean {
  if (!owner) return !doc || doc === globalThis.document;
  return owner === doc;
}

/**
 * Whether a modal layer is open (a raft-ui Dialog or Drawer, useOverlayLayer): for an Esc handler outside the registry
 * (a surface's own onKeyDown) that would otherwise act on the key a modal over it closes on.
 */
export function isModalLayerOpen(doc?: Document): boolean {
  return shortcutLayers.some((layer) => layer.modal && (!doc || layerOwnedByDocument(layer.doc, doc)));
}
