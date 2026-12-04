// turndown-plugin-gfm ships no types (#triage:#671): the adapter that types
// its one export, so every program compiling the paste (the desktop app's
// too) sees the same type.
import type TurndownService from "turndown";
// @ts-expect-error -- untyped package; its export is typed below.
import { gfm as untypedGfm } from "turndown-plugin-gfm";

export const gfm: TurndownService.Plugin = untypedGfm;
