import { create } from "zustand";
import type { Task } from "./taskStore";

interface LegacyTaskPanelState {
  task: Task | null;
  closeLegacyTask: () => void;
}

export const useLegacyTaskPanelStore = create<LegacyTaskPanelState>((set) => ({
  task: null,
  closeLegacyTask: () => set({ task: null }),
}));

/**
 * Show a legacy orphan task in its read-only panel. Not a store action on
 * purpose: a task opens through openObject (workspace/openObject.ts), whose
 * task opener (components/task/openTaskObject.ts) is the one caller; the app
 * lint (`no-restricted-imports` in .oxlintrc.json) refuses this import
 * anywhere else.
 */
export function openLegacyTaskPanel(task: Task): void {
  useLegacyTaskPanelStore.setState({ task });
}
