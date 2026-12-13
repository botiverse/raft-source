import { createContext, useContext } from "react";

import type { TaskTabSurface } from "../../../features/thread/taskTabSurface";

/** The task tab's own surface, from its Provider (taskTabModule.tsx): what its label, its row and its body share. */
export const TaskTabSurfaceContext = createContext<TaskTabSurface | null>(null);

export function useTaskTabSurface(): TaskTabSurface {
  const surface = useContext(TaskTabSurfaceContext);
  if (!surface) throw new Error("A task tab's part is rendered outside its Provider");
  return surface;
}
