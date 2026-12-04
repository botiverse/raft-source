import { useEffect, useState } from "react";

import { getDesktopBridge } from "../../utils/desktopBridge";

type WindowsVersionNavigator = Navigator & {
  userAgentData?: { getHighEntropyValues?: (hints: string[]) => Promise<{ platformVersion?: string }> };
};

/**
 * Whether an object window draws its own 1px outer edge (raft-design #1343, Kirby): on Linux and on Windows 10 the
 * system draws no border round a frameless window, so a mini window over the main window's top bar of the same colour
 * has no visible top or left. macOS and Windows 11 draw their own border, and a second line would double it. The
 * window controls are drawn over the page on Windows / Linux, so the top edge stops at their area by itself.
 *
 * Windows 11 is told from 10 by Chromium's platformVersion (13 and up is 11; 10 reports 1 to 10); until it answers,
 * or where it can't, no edge.
 */
export function useObjectWindowEdge(): boolean {
  const platform = getDesktopBridge()?.platform ?? null;
  const [windows10, setWindows10] = useState(false);
  useEffect(() => {
    if (platform !== "win32") return;
    let live = true;
    const ask = (navigator as WindowsVersionNavigator).userAgentData?.getHighEntropyValues?.(["platformVersion"]);
    void ask?.then(({ platformVersion }) => {
      const major = Number.parseInt(platformVersion ?? "", 10);
      if (live && Number.isFinite(major) && major > 0 && major < 13) setWindows10(true);
    }, () => {});
    return () => {
      live = false;
    };
  }, [platform]);
  return platform === "linux" || windows10;
}
